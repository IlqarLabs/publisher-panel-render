// Publisher Panel — Render port (Node 22 + Express + SQLite).
// Port of cloudflare-panel/src/index.ts with these deliberate differences:
//  - Files are stored ON DISK (DATA_DIR/files/<postId>/) so file posts CAN
//    be retried from history and CAN be scheduled (unlike Cloudflare).
//  - Oversize files are transcoded SERVER-SIDE with ffmpeg (src/transcode.ts):
//    original -> Telegram, variant -> Bale/Rubika/Eitaa.
//  - Smart poll runs every POLL_INTERVAL_MS (default 15s) via setInterval,
//    not a 1-minute Workers Cron.
//  - Upload cap is MAX_UPLOAD_MB (default 200), not the 50 MB Workers cap.
//  - NOTE (Render free tier): there is NO persistent disk, so DATA_DIR lives
//    on the container's ephemeral filesystem — the DB and uploaded files are
//    LOST on every redeploy/restart. File retries/scheduling only work while
//    the same instance keeps running. A paid plan + persistent disk fixes this.
// Auth, buttons, platform adapters, smart-poll logic and the API surface
// are otherwise identical to the Cloudflare panel.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { openDb, type D1Like } from "./db";
import { transcodeBytes, transcodeFile, type TranscodeKind } from "./transcode";
import { decryptToken, encryptToken, hashPassword, importTokenKey, newSalt, signSession, verifySession } from "./lib/crypto";
import { buildPlatformText, type WatchButton } from "./lib/buttons";
import { canonicalAudioName, compressionPlan, DEFAULT_TARGET_MB, eitaaAudioName, parseId3, rebuildId3v23 } from "./lib/media";
import { downloadTelegramFile, downloadTimeoutMs, isOversizeForTelegramDownload, normalizeChannelPost, type NormalizedPost, type PendingEntry, type TelegramUpdate } from "./lib/smart";
import { deletePlatformMessage, editPlatformMessage, editTelegramButtons, sendMediaGroup, sendToPlatform, testConnection, type MediaKind, type Platform, type SendInput } from "./lib/platforms";

// ---------------------------------------------------------------------------
// Config — secrets come from env only. Fail loudly when one is missing.
// ---------------------------------------------------------------------------
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.resolve(process.cwd(), "data");
const PORT = Number(process.env.PORT ?? 3000);
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS ?? 15_000);
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB ?? 200);
const EITAAYAR_API_URL = process.env.EITAAYAR_API_URL ?? "https://eitaayar.ir/api";
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "javad.rashidi.1995@gmail.com";
const SESSION_SECRET = process.env.SESSION_SECRET;
const TOKEN_KEY = process.env.TOKEN_KEY;

if (!SESSION_SECRET) { console.error("FATAL: SESSION_SECRET env var is missing — set a random 32+ char secret."); process.exit(1); }
if (!TOKEN_KEY) { console.error("FATAL: TOKEN_KEY env var is missing — generate one with: openssl rand -base64 32"); process.exit(1); }
try {
  const raw = Buffer.from(TOKEN_KEY, "base64");
  if (raw.length !== 32) { console.error(`FATAL: TOKEN_KEY must decode to 32 bytes (got ${raw.length}) — generate one with: openssl rand -base64 32`); process.exit(1); }
} catch {
  console.error("FATAL: TOKEN_KEY is not valid base64 — generate one with: openssl rand -base64 32");
  process.exit(1);
}

const { db } = openDb(DATA_DIR);
const UPLOAD_TMP = path.join(DATA_DIR, "uploads");
const FILES_DIR = path.join(DATA_DIR, "files");
const TMP_DIR = path.join(DATA_DIR, "tmp");
for (const d of [UPLOAD_TMP, FILES_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

export interface Env {
  DB: D1Like;
  SESSION_SECRET: string;
  TOKEN_KEY: string;
  ADMIN_EMAIL?: string;
  EITAAYAR_API_URL?: string;
}

const env: Env = { DB: db, SESSION_SECRET, TOKEN_KEY, ADMIN_EMAIL, EITAAYAR_API_URL };

const PLATFORMS: Platform[] = ["telegram", "bale", "rubika", "eitaa"];
const uid = () => crypto.randomUUID();
const MB = 1024 * 1024;

type StoredFile = { kind: string; bytes: Uint8Array; name: string; mime: string };
type VariantFile = StoredFile;

function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9._\u0600-\u06FF-]+/g, "_").slice(0, 120) || "file";
}

function kindOfMime(mime: string, fallbackName = ""): MediaKind {
  if (mime.startsWith("image/")) return "photo";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  const ext = fallbackName.split(".").pop()?.toLowerCase() ?? "";
  if (["jpg", "jpeg", "png", "webp", "gif", "bmp", "heic"].includes(ext)) return "photo";
  if (["mp3", "ogg", "wav", "m4a", "flac", "opus"].includes(ext)) return "audio";
  if (["mp4", "mov", "mkv", "webm"].includes(ext)) return "video";
  return "document";
}

function mimeForKind(kind: string, name: string): string {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const byExt: Record<string, string> = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
    mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4", flac: "audio/flac",
    mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm",
    pdf: "application/pdf",
  };
  return byExt[ext] ?? (kind === "photo" ? "image/jpeg" : kind === "audio" ? "audio/mpeg" : kind === "video" ? "video/mp4" : "application/octet-stream");
}

/** Persist uploaded/delivered files for a post under DATA_DIR/files/<postId>/ and record them in post_files. */
function savePostFiles(postId: string, files: { kind: string; name: string; mime: string; bytes?: Uint8Array; tmpPath?: string }[]): { kind: string; name: string; mime: string; path: string; size: number }[] {
  const dir = path.join(FILES_DIR, postId);
  fs.mkdirSync(dir, { recursive: true });
  const saved: { kind: string; name: string; mime: string; path: string; size: number }[] = [];
  files.forEach((f, i) => {
    const dest = path.join(dir, `${i}-${sanitizeName(f.name)}`);
    const rowId = uid();
    // DB row first (post already exists — FK), then move the file; if the
    // move fails the row is removed again so no orphan rows remain.
    const size = f.tmpPath ? fs.statSync(f.tmpPath).size : (f.bytes?.length ?? 0);
    db.prepare("INSERT OR REPLACE INTO post_files (id, post_id, path, kind, file_name, size, sort) VALUES (?,?,?,?,?,?,?)")
      .bind(rowId, postId, dest, f.kind, f.name, size, i).run();
    try {
      if (f.tmpPath) fs.renameSync(f.tmpPath, dest);
      else if (f.bytes) fs.writeFileSync(dest, f.bytes);
      else throw new Error("no file content");
    } catch (e) {
      db.prepare("DELETE FROM post_files WHERE id = ?").bind(rowId).run();
      throw e;
    }
    saved.push({ kind: f.kind, name: f.name, mime: f.mime, path: dest, size });
  });
  return saved;
}

/** Load a post's stored files from disk (for retry / scheduled delivery). Missing files are skipped, never fatal. */
function loadPostFiles(postId: string): StoredFile[] {
  const { results } = db.prepare("SELECT * FROM post_files WHERE post_id = ? ORDER BY sort").bind(postId).all();
  const out: StoredFile[] = [];
  for (const row of (results ?? []) as any[]) {
    try {
      const bytes = new Uint8Array(fs.readFileSync(row.path));
      out.push({ kind: row.kind, bytes, name: row.file_name, mime: mimeForKind(row.kind, row.file_name) });
    } catch (e) {
      console.error(`[files] stored file missing for post ${postId}: ${row.path}`);
    }
  }
  return out;
}

/** For stored files, compute (cached) server-side variants for oversize ones, aligned by index. */
async function variantsForStoredFiles(postId: string, targetMb: number): Promise<(VariantFile | null)[]> {
  const { results } = db.prepare("SELECT * FROM post_files WHERE post_id = ? ORDER BY sort").bind(postId).all();
  const out: (VariantFile | null)[] = [];
  for (const row of (results ?? []) as any[]) {
    const v = await transcodeFile(row.path, row.kind as TranscodeKind, targetMb);
    if (!v) { out.push(null); continue; }
    try {
      out.push({ kind: row.kind, bytes: new Uint8Array(fs.readFileSync(v.path)), name: row.file_name, mime: v.mime });
    } catch { out.push(null); }
  }
  return out;
}

function deletePostFiles(postId: string): void {
  try { fs.rmSync(path.join(FILES_DIR, postId), { recursive: true, force: true }); } catch { /* best effort */ }
  db.prepare("DELETE FROM post_files WHERE post_id = ?").bind(postId).run();
}

// ---------------------------------------------------------------------------
// Auth + workspace helpers (same as Cloudflare)
// ---------------------------------------------------------------------------
interface AuthUser { id: string; email: string; role: string; ownerId: string | null }

async function currentUser(req: Request): Promise<AuthUser | null> {
  const cookie = req.headers.cookie ?? "";
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;
  const userId = await verifySession(env.SESSION_SECRET, m[1]);
  if (!userId) return null;
  const row: any = env.DB.prepare("SELECT id, email, role, owner_id FROM users WHERE id = ?").bind(userId).first();
  if (!row) return null;
  return { id: row.id, email: row.email, role: row.role ?? "owner", ownerId: row.owner_id ?? null };
}

function workspaceOwnerId(auth: AuthUser): string {
  return auth.role === "admin" && auth.ownerId ? auth.ownerId : auth.id;
}
function isOwner(auth: AuthUser): boolean {
  return auth.role !== "admin";
}

async function getChannels(env: Env, userId: string, hideTokens = false) {
  const { results } = await env.DB.prepare("SELECT id, platform, name, address, token_hint, link_finder_url, channel_link, enabled FROM channels WHERE user_id = ?").bind(userId).all();
  const rows = (results ?? []) as any[];
  if (hideTokens) return rows.map(({ token_hint, ...rest }: any) => rest);
  return rows;
}

async function getToken(env: Env, userId: string, platform: Platform): Promise<string | null> {
  const row: any = await env.DB.prepare("SELECT token_enc FROM channels WHERE user_id = ? AND platform = ?").bind(userId, platform).first();
  if (!row?.token_enc) return null;
  return decryptToken(await importTokenKey(env.TOKEN_KEY), row.token_enc);
}

async function getSettings(env: Env, userId: string): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE user_id = ?").bind(userId).all();
  const out: Record<string, string> = {};
  for (const r of results ?? []) out[(r as any).key] = (r as any).value;
  return out;
}

const DEFAULT_LINK_FINDER: Record<Platform, string> = {
  telegram: "https://t.me/spiritual_mind/6597",
  bale: "https://ble.ir/spiritual_mind1/8651059482215140053/1731314884370",
  rubika: "",
  eitaa: "",
};

function linkFinderFor(channels: any[], settings: Record<string, string>, platform: Platform): string {
  const ch = channels.find((x) => x.platform === platform);
  return String(ch?.link_finder_url || settings[`${platform}_link_finder_url`] || DEFAULT_LINK_FINDER[platform] || "");
}

function applyHeaderSignature(settings: Record<string, string>, platform: Platform, text: string): string {
  const header = String(settings[`header_${platform}`] ?? "").trim();
  const signature = String(settings[`signature_${platform}`] ?? "").trim();
  let out = text;
  if (header) out = header + "\n\n" + out;
  if (signature) out = out.replace(/\s+$/, "") + "\n\n" + signature;
  return out;
}

function footerFor(channels: any[], platform: Platform): { link: string; handle: string } {
  const c = channels.find((x) => x.platform === platform);
  const defaults: Record<Platform, string> = {
    telegram: "https://t.me/spiritual_mind",
    bale: "https://ble.ir/spiritual_mind1",
    rubika: "https://rubika.ir/spiritual_mind",
    eitaa: "https://eitaa.com/spiritual_mind1",
  };
  return { link: c?.channel_link || defaults[platform], handle: (c?.address ?? "").replace(/^@/, "") };
}

// ---------------------------------------------------------------------------
// Delivery (ported from Cloudflare deliver/deliverAlbum)
// ---------------------------------------------------------------------------
async function deliverAlbum(env: Env, userId: string, post: any, files: StoredFile[], opts?: { only?: Platform[]; variants?: VariantFile[]; ownButtons?: WatchButton[] }): Promise<void> {
  const channels = await getChannels(env, userId);
  const settings = await getSettings(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  for (const platform of PLATFORMS) {
    if (opts?.only && !opts.only.includes(platform)) continue;
    const ch = channels.find((c: any) => c.platform === platform && c.enabled);
    if (!ch) continue;
    const token = await getToken(env, userId, platform);
    if (!token) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", "توکن وارد نشده است", 0, Date.now()).run();
      continue;
    }
    const useFiles = (platform !== "telegram" && opts?.variants?.length === files.length) ? opts.variants : files;
    const chunks: typeof useFiles[] = [];
    for (let i = 0; i < useFiles.length; i += 10) chunks.push(useFiles.slice(i, i + 10));
    const needsTranscode = platform !== "telegram" && useFiles.some((f) => compressionPlan(f.kind as MediaKind, f.bytes.length, targetMb).action === "transcode_needed");
    if (needsTranscode) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", "یکی از فایل‌های آلبوم بزرگ است و تبدیل سرور ناموفق بود — دوباره تلاش کنید.", 0, Date.now()).run();
      continue;
    }
    const footer = footerFor(channels, platform);
    const linkFinder = linkFinderFor(channels, settings, platform);
    const platformText = (post.platform_texts as Record<string, string> | undefined)?.[platform];
    const { text, buttons } = buildPlatformText({
      platform, text: applyHeaderSignature(settings, platform, platformText ?? post.text), footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinder, ownButtons: opts?.ownButtons,
    });
    const caption = text.length > 1024 ? text.slice(0, 1024) : text;
    const followUp = text.length > 1024 ? text.slice(1024) : null;
    let ok = true; let error: string | undefined; let externalId: string | undefined;
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const res = await sendMediaGroup(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, {
        text: ci === 0 ? caption : "", files: chunk,
        buttons: ci === 0 && (platform === "telegram" || platform === "bale") ? buttons : undefined,
      });
      if (!res.ok) { ok = false; error = res.error; break; }
      if (ci === 0) externalId = res.externalId;
    }
    if (ok && followUp) {
      const r = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, { text: followUp, kind: "text" });
      if (!r.ok) { ok = false; error = r.error; }
    }
    await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(uid(), post.id, platform, ok ? "sent" : "failed", externalId ?? null, error ?? null, 1, Date.now()).run();
  }
}

async function deliver(env: Env, userId: string, post: any, files: StoredFile[], only?: Platform[], variant?: VariantFile, extra?: { ownButtons?: WatchButton[]; variants?: VariantFile[] }): Promise<void> {
  if (files.length > 1) { await deliverAlbum(env, userId, post, files, { only, variants: extra?.variants, ownButtons: extra?.ownButtons }); return; }
  const channels = await getChannels(env, userId);
  const settings = await getSettings(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  const file = files[0];
  const kind: MediaKind = (post.kind as MediaKind) ?? "text";
  let meta: { title?: string; artist?: string; album?: string } = {};
  let canonicalName = post.file_name;
  if (file && kind === "audio") {
    meta = parseId3(file.bytes);
    canonicalName = canonicalAudioName(meta, post.file_name ?? "audio.mp3");
  } else if (!file && variant && kind === "audio") {
    meta = parseId3(variant.bytes);
    canonicalName = canonicalAudioName(meta, post.file_name ?? "audio.mp3");
  }
  for (const platform of PLATFORMS) {
    if (only && !only.includes(platform)) continue;
    const ch = channels.find((c: any) => c.platform === platform && c.enabled);
    if (!ch) continue;
    const token = await getToken(env, userId, platform);
    if (!token) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", "توکن وارد نشده است", 0, Date.now()).run();
      continue;
    }
    const footer = footerFor(channels, platform);
    const linkFinder = linkFinderFor(channels, settings, platform);
    const audioCredit = kind === "audio" && meta.artist && meta.title ? `🎵 ${meta.artist} - ${meta.title}` : undefined;
    const baseFile = (platform !== "telegram" && variant) ? variant : file;
    let sendBytes = baseFile?.bytes;
    if (baseFile && kind === "audio" && platform !== "telegram") sendBytes = rebuildId3v23(baseFile.bytes);
    const sendFile = baseFile ? {
      ...baseFile,
      bytes: sendBytes ?? baseFile.bytes,
      name: platform === "eitaa" && kind === "audio" ? eitaaAudioName(meta, baseFile.name) : (kind === "audio" ? canonicalName : baseFile.name),
    } : undefined;
    const platformText = (post.platform_texts as Record<string, string> | undefined)?.[platform];
    const { text, buttons } = buildPlatformText({
      platform, text: applyHeaderSignature(settings, platform, platformText ?? post.text), footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinder, audioCredit, ownButtons: extra?.ownButtons,
    });
    const input: SendInput = {
      text, kind, file: sendFile, buttons: buttons.length ? buttons : undefined,
      title: meta.title, performer: meta.artist,
    };
    if (sendFile && platform !== "telegram" && compressionPlan(kind, sendFile.bytes.length, targetMb).action === "transcode_needed") {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, platform, "failed", `فایل بزرگ است و تبدیل سرور ناموفق بود (${(sendFile.bytes.length / 1048576).toFixed(1)} مگابایت) — دوباره تلاش کنید.`, 0, Date.now()).run();
      continue;
    }
    const res = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, input);
    let finalOk = res.ok;
    let finalError = res.error;
    if (res.ok && sendFile && (platform === "rubika" || platform === "eitaa") && text.length > 1024) {
      const follow = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, { text: text.slice(1024), kind: "text" });
      if (!follow.ok) { finalOk = false; finalError = follow.error; }
    }
    await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(uid(), post.id, platform, finalOk ? "sent" : "failed", res.externalId ?? null, finalError ?? null, 1, Date.now()).run();
  }
}

// ---------------------------------------------------------------------------
// Maintenance + smart poll (runs on every setInterval tick, even when smart
// publishing is off — scheduling is independent of the smart toggle).
// Render difference vs Cloudflare: file posts CAN be scheduled and CAN be
// retried, because their files live on disk (post_files).
// ---------------------------------------------------------------------------
async function runScheduledAndRetries(env: Env, userId: string): Promise<void> {
  const now = Date.now();
  const { results: due } = await env.DB.prepare(
    "SELECT * FROM posts WHERE user_id = ? AND status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 5")
    .bind(userId, now).all();
  for (const post of (due ?? []) as any[]) {
    await env.DB.prepare("UPDATE posts SET status='published' WHERE id=?").bind(post.id).run();
    const platformTexts = post.platform_texts ? JSON.parse(post.platform_texts) : undefined;
    const settings = await getSettings(env, userId);
    const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
    const files = loadPostFiles(post.id);
    const variants = await variantsForStoredFiles(post.id, targetMb);
    const variant = files.length === 1 ? (variants[0] ?? undefined) : undefined;
    const albumVariants = files.length > 1 ? files.map((f, i) => variants[i] ?? f) : undefined;
    await deliver(env, userId, { ...post, platform_texts: platformTexts }, files, undefined, variant, { variants: albumVariants });
  }
  const { results: failed } = await env.DB.prepare(
    "SELECT d.post_id, d.platform, d.attempts, d.updated_at, d.error, p.text, p.kind, p.file_name, p.platform_texts, p.created_at FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? AND d.status='failed' AND p.created_at > ? AND d.attempts < 6 AND d.updated_at < ? ORDER BY d.updated_at LIMIT 5")
    .bind(userId, now - 48 * 3600 * 1000, now - 3 * 60 * 1000).all();
  for (const f of (failed ?? []) as any[]) {
    const err = String(f.error ?? "");
    if (/معتبر نیست|INVALID_INPUT|توکن وارد نشده|فایل بزرگ|نیاز به فشرده/.test(err)) {
      await env.DB.prepare("UPDATE deliveries SET attempts=6 WHERE post_id=? AND platform=?").bind(f.post_id, f.platform).run();
      continue;
    }
    const settings = await getSettings(env, userId);
    const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
    const files = f.kind === "text" ? [] : loadPostFiles(f.post_id);
    if (f.kind !== "text" && files.length === 0) {
      // File is gone from disk — cannot retry; stop trying forever.
      await env.DB.prepare("UPDATE deliveries SET attempts=6 WHERE post_id=? AND platform=?").bind(f.post_id, f.platform).run();
      continue;
    }
    const variants = await variantsForStoredFiles(f.post_id, targetMb);
    const variant = files.length === 1 ? (variants[0] ?? undefined) : undefined;
    const albumVariants = files.length > 1 ? files.map((x, i) => variants[i] ?? x) : undefined;
    const platformTexts = f.platform_texts ? JSON.parse(f.platform_texts) : undefined;
    await deliver(env, userId, { id: f.post_id, text: f.text, kind: f.kind, file_name: f.file_name, platform_texts: platformTexts }, files, [f.platform as Platform], variant, { variants: albumVariants });
    await env.DB.prepare("UPDATE deliveries SET attempts=?, updated_at=? WHERE post_id=? AND platform=?").bind(f.attempts + 1, now, f.post_id, f.platform).run();
  }
}

/** One smart-publish poll tick for every owner workspace. Ported from the
 *  Cloudflare scheduled() handler; cadence is POLL_INTERVAL_MS (15s). */
async function pollAll(): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id AS user_id FROM users WHERE owner_id IS NULL").bind().all();
  for (const u of results ?? []) {
    const userId = (u as any).user_id;
    try { await runScheduledAndRetries(env, userId); } catch (e) { console.error("[poll] maintenance failed:", e); }
    try {
      const state: any = await env.DB.prepare("SELECT * FROM smart_state WHERE user_id = ?").bind(userId).first();
      if (!state) continue;
      const settings = await getSettings(env, userId);
      if (settings.smart_enabled === "0") continue;
      if (Date.now() < (state.poll_lock_until ?? 0)) continue;
      await env.DB.prepare("UPDATE smart_state SET poll_lock_until = ? WHERE user_id = ?").bind(Date.now() + 90_000, userId).run();
      try {
        const token = await getToken(env, userId, "telegram");
        if (!token) continue;
        const forwarded: number[] = JSON.parse(state.forwarded_ids ?? "[]");
        const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${state.telegram_offset + 1}&timeout=30`, { signal: AbortSignal.timeout(35_000) });
        const data: any = await res.json().catch(() => null);
        if (data?.error_code === 409) {
          await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { method: "POST" });
          await env.DB.prepare("UPDATE smart_state SET webhook_active=1, last_note=? WHERE user_id = ?").bind("وب‌هوک دیگری روی همین ربات فعال بود و حذف شد؛ انتشار هوشمند با ربات جدا برای هر دو لازم است.", userId).run();
          continue;
        }
        const updates: TelegramUpdate[] = data?.result ?? [];
        let maxOffset = state.telegram_offset;
        let count = 0;
        const pollStart = Date.now();
        let queue: PendingEntry[] = [];
        try { queue = JSON.parse(state.pending_queue ?? "[]") as PendingEntry[]; } catch { queue = []; }
        const groupsSeenThisPoll = new Set<string>();
        const forwardedSet = new Set<number>(forwarded);

        const pollChannels = await getChannels(env, userId);
        const footerBits = [...new Set([...pollChannels.map((c: any) => c.channel_link).filter(Boolean),
          "https://t.me/spiritual_mind", "https://ble.ir/spiritual_mind1",
          "https://rubika.ir/spiritual_mind", "https://eitaa.com/spiritual_mind1",
          "@spiritual_mind", "@spiritual_mind1"])];
        const { results: recentPanel } = await env.DB.prepare(
          "SELECT text, kind, file_name FROM posts WHERE user_id = ? AND source = 'panel' AND created_at > ? ORDER BY created_at DESC LIMIT 20")
          .bind(userId, Date.now() - 60 * 60 * 1000).all();
        const panelPosts = (recentPanel ?? []) as any[];
        const ownGroups = new Set<string>();
        const stripFooter = (t: string) => { let s = t ?? ""; for (const b of footerBits) s = s.split(b).join(""); return s.trim(); };
        const isOwnCopy = (n: NormalizedPost) => {
          if (n.groupId && ownGroups.has(n.groupId)) return true;
          const stripped = stripFooter(n.text);
          const hit = panelPosts.some((p) => (p.text ?? "").trim() === stripped && p.kind === (n.media?.kind ?? "text")
            && ((n.media?.fileName ?? null) === (p.file_name ?? null) || n.media?.kind === "photo"));
          if (hit && n.groupId) ownGroups.add(n.groupId);
          return hit;
        };

        const ownButtonsOf = (n: NormalizedPost): WatchButton[] | undefined => {
          const kb = n.replyMarkup?.inline_keyboard ?? [];
          const btns: WatchButton[] = [];
          for (const row of kb) for (const b of row) if (b.url) btns.push({ text: b.text, url: b.url });
          return btns.length ? btns : undefined;
        };
        const prePassButtons = async (n: NormalizedPost): Promise<void> => {
          if (ownButtonsOf(n)) return;
          const chs = await getChannels(env, userId);
          const st = await getSettings(env, userId);
          const footer = footerFor(chs, "telegram");
          const { buttons } = buildPlatformText({
            platform: "telegram", text: n.text, footerLink: footer.link, footerHandle: footer.handle,
            linkFinderUrl: linkFinderFor(chs, st, "telegram"),
          });
          if (!buttons.length) return;
          const tgCh = chs.find((c: any) => c.platform === "telegram");
          if (!tgCh) return;
          const r = await editTelegramButtons("https://api.telegram.org", token, String(tgCh.address), n.messageId, buttons);
          if (!r.ok) {
            await env.DB.prepare("UPDATE smart_state SET last_note=? WHERE user_id = ?")
              .bind("ویرایش دکمه‌های تلگرام ناموفق بود: " + (r.error ?? ""), userId).run();
          }
        };
        const recordTelegramSource = async (postId: string, messageId: number) => {
          await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
            .bind(uid(), postId, "telegram", "sent", String(messageId), null, 1, Date.now()).run();
        };
        const OTHER3: Platform[] = ["bale", "rubika", "eitaa"];
        const pollSettings = await getSettings(env, userId);
        const pollTargetMb = Number(pollSettings.compress_target_mb ?? DEFAULT_TARGET_MB);

        const forwardSingle = async (norm: NormalizedPost): Promise<void> => {
          const media = norm.media;
          const text = norm.text;
          const postId = uid();
          const missing: { name: string; size?: number; reason: string }[] = [];
          let fileBytes: Uint8Array | null = null;
          const fileName = media?.fileName ?? `file_${norm.messageId}`;
          await prePassButtons(norm);
          if (media) {
            if (isOversizeForTelegramDownload(media.size)) {
              missing.push({ name: fileName, size: media.size, reason: "فایل بزرگ‌تر از ۲۰ مگابایت است و ربات تلگرام آن را تحویل نمی‌دهد" });
            } else {
              fileBytes = await downloadTelegramFile(token, media.fileId, downloadTimeoutMs(media.size));
              if (!fileBytes) missing.push({ name: fileName, size: media.size, reason: "دانلود از تلگرام ناموفق بود" });
            }
          }
          await env.DB.prepare("INSERT INTO posts (id, user_id, source, telegram_message_id, text, kind, file_name, status, missing_files, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .bind(postId, userId, "telegram", norm.messageId, text, media?.kind ?? "text", fileName, "published", JSON.stringify(missing), Date.now()).run();
          await recordTelegramSource(postId, norm.messageId);
          if (fileBytes && media) {
            // Render: keep the downloaded file on disk so it can be retried,
            // and transcode it server-side when it is over the target.
            savePostFiles(postId, [{ kind: media.kind, bytes: fileBytes, name: fileName, mime: "application/octet-stream" }]);
            const file = { kind: media.kind, bytes: fileBytes, name: fileName, mime: "application/octet-stream" };
            const tb = await transcodeBytes(fileBytes, media.kind as TranscodeKind, fileName, pollTargetMb, TMP_DIR);
            const variant: VariantFile | undefined = tb ? { kind: media.kind, ...tb } : undefined;
            await deliver(env, userId, { id: postId, text, kind: media.kind, file_name: fileName },
              [file], OTHER3, variant, { ownButtons: ownButtonsOf(norm) });
          } else if (media) {
            for (const p of ["bale", "rubika", "eitaa"]) {
              await env.DB.prepare("INSERT INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
                .bind(uid(), postId, p, "failed", missing[0]?.reason ?? "فایل ناقص", 0, Date.now()).run();
            }
          } else {
            await deliver(env, userId, { id: postId, text, kind: "text", file_name: null }, [], OTHER3, undefined, { ownButtons: ownButtonsOf(norm) });
          }
          forwarded.push(norm.messageId);
          forwardedSet.add(norm.messageId);
          count++;
        };

        const forwardAlbum = async (group: Extract<PendingEntry, { type: "group" }>): Promise<void> => {
          const items = group.items;
          const caption = items.map((i) => i.text).find((t) => t) ?? "";
          const postId = uid();
          const missing: { name: string; size?: number; reason: string }[] = [];
          const downloaded: StoredFile[] = [];
          await prePassButtons(items[0]);
          for (const item of items) {
            const media = item.media;
            if (!media) continue;
            const fileName = media.fileName ?? (media.kind === "photo" ? `photo_${item.messageId}.jpg` : media.kind === "video" ? `video_${item.messageId}.mp4` : `file_${item.messageId}`);
            if (isOversizeForTelegramDownload(media.size)) {
              missing.push({ name: fileName, size: media.size, reason: "فایل بزرگ‌تر از ۲۰ مگابایت است و ربات تلگرام آن را تحویل نمی‌دهد" });
              continue;
            }
            const bytes = await downloadTelegramFile(token, media.fileId, downloadTimeoutMs(media.size));
            if (!bytes) { missing.push({ name: fileName, size: media.size, reason: "دانلود از تلگرام ناموفق بود" }); continue; }
            downloaded.push({ kind: media.kind, bytes, name: fileName, mime: "application/octet-stream" });
          }
          const firstName = downloaded[0]?.name ?? `album_${items[0]?.messageId ?? 0}`;
          await env.DB.prepare("INSERT INTO posts (id, user_id, source, telegram_message_id, text, kind, file_name, status, missing_files, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .bind(postId, userId, "telegram", items[0]?.messageId ?? null, caption, "album", firstName, "published", JSON.stringify(missing), Date.now()).run();
          await recordTelegramSource(postId, items[0]?.messageId ?? 0);
          if (downloaded.length === 0) {
            for (const p of ["bale", "rubika", "eitaa"]) {
              await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
                .bind(uid(), postId, p, "failed", missing[0]?.reason ?? "فایل ناقص", 0, Date.now()).run();
            }
          } else {
            savePostFiles(postId, downloaded);
            const variants = await Promise.all(downloaded.map(async (f) => {
              const v = await transcodeBytes(f.bytes, f.kind as TranscodeKind, f.name, pollTargetMb, TMP_DIR);
              return v ? { kind: f.kind, ...v } : f;
            }));
            await deliver(env, userId, { id: postId, text: caption, kind: "album", file_name: firstName }, downloaded, OTHER3, undefined, { variants, ownButtons: ownButtonsOf(items[0]) });
          }
          for (const item of items) { forwarded.push(item.messageId); forwardedSet.add(item.messageId); }
          count++;
        };

        for (const upd of updates) {
          maxOffset = Math.max(maxOffset, upd.update_id);
          const post = upd.channel_post;
          if (!post || forwardedSet.has(post.message_id)) continue;
          const norm = normalizeChannelPost(post, upd.update_id);
          if (isOwnCopy(norm)) { forwarded.push(post.message_id); forwardedSet.add(post.message_id); continue; }
          if (norm.groupId) {
            groupsSeenThisPoll.add(norm.groupId);
            const existing = queue.find((e): e is Extract<PendingEntry, { type: "group" }> => e.type === "group" && e.groupId === norm.groupId);
            if (existing) {
              if (!existing.items.some((i) => i.messageId === norm.messageId)) existing.items.push(norm);
              existing.items.sort((a, b) => a.messageId - b.messageId);
              existing.lastSeenAt = Date.now();
            } else {
              queue.push({ type: "group", groupId: norm.groupId, items: [norm], createdAt: Date.now(), lastSeenAt: Date.now() });
            }
          } else if (!queue.some((e) => e.type === "single" && e.post.messageId === norm.messageId)) {
            queue.push({ type: "single", post: norm });
          }
        }

        const remaining: PendingEntry[] = [];
        let blocked = false;
        for (const entry of queue) {
          if (blocked) { remaining.push(entry); continue; }
          try {
            if (entry.type === "single") {
              await forwardSingle(entry.post);
            } else {
              const complete = entry.items.length >= 10
                || (Date.now() - entry.createdAt > 10 * 60 * 1000)
                || (entry.createdAt < pollStart && !groupsSeenThisPoll.has(entry.groupId));
              if (!complete) { blocked = true; remaining.push(entry); continue; }
              await forwardAlbum(entry);
            }
          } catch (e) {
            await env.DB.prepare("UPDATE smart_state SET last_note=? WHERE user_id = ?")
              .bind("خطا در فوروارد یک پست: " + String(e), userId).run();
            remaining.push(entry);
          }
        }
        await env.DB.prepare("UPDATE smart_state SET telegram_offset=?, forwarded_ids=?, pending_queue=?, last_run_at=?, last_note=?, poll_lock_until=0 WHERE user_id = ?")
          .bind(maxOffset, JSON.stringify(forwarded.slice(-500)), JSON.stringify(remaining), Date.now(), count ? `${count} پست تازه فوروارد شد` : (remaining.length ? "آلبوم در حال کامل شدن است — در بررسی بعد فوروارد می‌شود." : "پست تازه‌ای در کانال تلگرام نیست."), userId).run();
      } catch (e) {
        console.error("[poll] error:", e);
        try {
          await env.DB.prepare("UPDATE smart_state SET last_note=?, poll_lock_until=0 WHERE user_id = ?").bind("خطا در بررسی: " + String(e), userId).run();
        } catch { /* DB also down — nothing to do */ }
      }
    } catch (e) {
      console.error("[poll] user tick failed:", e);
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP layer (Express)
// ---------------------------------------------------------------------------
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "1mb" }));

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, UPLOAD_TMP),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}-${sanitizeName(file.originalname)}`),
  }),
  limits: { fileSize: MAX_UPLOAD_MB * MB, files: 25 },
});

const json = (res: Response, data: unknown, status = 200): void => { res.status(status).json(data); };
const wrap = (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, _next: NextFunction) => {
  fn(req, res).catch((e) => { console.error("[api]", req.method, req.path, e); if (!res.headersSent) json(res, { ok: false, error: "خطای سرور — دوباره تلاش کنید." }, 500); });
};

async function requireAuth(req: Request, res: Response): Promise<{ auth: AuthUser; userId: string; ownerOnly: boolean } | null> {
  const auth = await currentUser(req);
  if (!auth) { json(res, { ok: false, error: "وارد شوید" }, 401); return null; }
  return { auth, userId: workspaceOwnerId(auth), ownerOnly: !isOwner(auth) };
}

function sessionCookie(req: Request, cookie: string): string {
  const secure = req.secure || req.get("x-forwarded-proto") === "https";
  return `session=${cookie}; Path=/; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Lax; Max-Age=${30 * 24 * 3600}`;
}

// Static frontend
app.use(express.static(path.join(__dirname, "..", "public")));
app.get(["/", "/index.html"], (_req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

// --- Auth ---
app.post("/api/setup", wrap(async (req, res) => {
  const { email, password } = req.body as any;
  if (email !== (env.ADMIN_EMAIL ?? "javad.rashidi.1995@gmail.com")) return json(res, { ok: false, error: "ایمیل مجاز نیست" }, 403);
  if (typeof password !== "string" || password.length < 6) return json(res, { ok: false, error: "رمز عبور باید حداقل ۶ حرف باشد" }, 400);
  const existing: any = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json(res, { ok: false, error: "حساب قبلاً ساخته شده است" }, 409);
  const salt = newSalt();
  const id = uid();
  await env.DB.prepare("INSERT INTO users (id, email, password_hash, password_salt, plan, role, owner_id, created_at) VALUES (?,?,?,?,?,?,NULL,?)")
    .bind(id, email, await hashPassword(password, salt), salt, "owner", "owner", Date.now()).run();
  await env.DB.prepare("INSERT OR IGNORE INTO smart_state (user_id) VALUES (?)").bind(id).run();
  return json(res, { ok: true });
}));

app.post("/api/login", wrap(async (req, res) => {
  const { email, password } = req.body as any;
  const user: any = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!user || (await hashPassword(password, user.password_salt)) !== user.password_hash) return json(res, { ok: false, error: "ایمیل یا رمز اشتباه است" }, 401);
  const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  const cookie = await signSession(env.SESSION_SECRET, user.id, exp);
  const role = user.role ?? "owner";
  res.setHeader("Set-Cookie", sessionCookie(req, cookie));
  return json(res, { ok: true, role, email: user.email });
}));

app.get("/api/me", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  return json(res, { ok: true, email: ctx.auth.email, role: ctx.auth.role, isAdmin: ctx.auth.role === "admin" });
}));

// --- Admins (owner only) ---
app.get("/api/admins", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک" }, 403);
  const { results } = await env.DB.prepare("SELECT id, email, created_at FROM users WHERE owner_id = ? AND role = 'admin' ORDER BY created_at").bind(ctx.auth.id).all();
  return json(res, { ok: true, admins: results ?? [] });
}));
app.post("/api/admins", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک" }, 403);
  const { email, password } = req.body as any;
  if (typeof email !== "string" || !email.includes("@")) return json(res, { ok: false, error: "ایمیل معتبر نیست" }, 400);
  if (typeof password !== "string" || password.length < 6) return json(res, { ok: false, error: "رمز عبور باید حداقل ۶ حرف باشد" }, 400);
  const existing: any = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json(res, { ok: false, error: "این ایمیل قبلاً ثبت شده است" }, 409);
  const salt = newSalt();
  const id = uid();
  await env.DB.prepare("INSERT INTO users (id, email, password_hash, password_salt, plan, role, owner_id, created_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(id, email, await hashPassword(password, salt), salt, "admin", "admin", ctx.auth.id, Date.now()).run();
  return json(res, { ok: true });
}));
app.delete("/api/admins", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک" }, 403);
  const id = String(req.query.id ?? "");
  if (!id) return json(res, { ok: false, error: "شناسه ادمین لازم است" }, 400);
  await env.DB.prepare("DELETE FROM users WHERE id = ? AND owner_id = ? AND role = 'admin'").bind(id, ctx.auth.id).run();
  return json(res, { ok: true });
}));

// --- Channels ---
app.get("/api/channels", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  return json(res, { ok: true, channels: await getChannels(env, ctx.userId, ctx.ownerOnly) });
}));
app.post("/api/channels", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک می‌تواند کانال‌ها را تغییر دهد" }, 403);
  const { platform, name, address, token, link_finder_url, channel_link } = req.body as any;
  if (!PLATFORMS.includes(platform)) return json(res, { ok: false, error: "پلتفرم نامعتبر" }, 400);
  const key = await importTokenKey(env.TOKEN_KEY);
  const id = uid();
  await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, link_finder_url, channel_link, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id, platform) DO UPDATE SET name=excluded.name, address=excluded.address,
    token_enc=COALESCE(excluded.token_enc, channels.token_enc), token_hint=excluded.token_hint,
    link_finder_url=excluded.link_finder_url, channel_link=excluded.channel_link`)
    .bind(id, ctx.userId, platform, name, address, token ? await encryptToken(key, token) : null, token ? token.slice(-4) : null, link_finder_url ?? null, channel_link ?? null, Date.now()).run();
  return json(res, { ok: true });
}));
app.post("/api/test-connection", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک" }, 403);
  const { platform, token: bodyToken } = req.body as any;
  const token = (typeof bodyToken === "string" && bodyToken.trim())
    ? bodyToken.trim()
    : await getToken(env, ctx.userId, platform);
  if (!token) return json(res, { ok: false, error: "اول توکن را وارد و «ذخیره» را بزنید، بعد «تست اتصال»" }, 400);
  return json(res, await testConnection(platform, token, env.EITAAYAR_API_URL));
}));

app.post("/api/upload", wrap(async (_req, res) => {
  return json(res, { ok: false, error: "بارگذاری جداگانه حذف شده است — فایل را همراه با انتشار بفرستید (multipart /api/publish)." }, 410);
}));

// --- Publish ---
// Multipart (text + file / file_0..9) or JSON {text, kind} for text-only.
// Render: files are stored on disk, so file posts CAN be scheduled and
// CAN be retried. Oversize files are transcoded server-side (ffmpeg):
// original -> Telegram, variant -> Bale/Rubika/Eitaa.
app.post("/api/publish", upload.any(), wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { userId } = ctx;
  const isMultipart = (req.headers["content-type"] ?? "").includes("multipart/form-data");
  let text = "";
  let kind: string = "text";
  let fileName: string | null = null;
  let only: Platform[] | undefined;
  let scheduledAt: number | null = null;
  let platformTexts: Record<string, string> = {};
  const uploaded = (req.files as Express.Multer.File[] | undefined) ?? [];
  const byField = (name: string) => uploaded.find((f) => f.fieldname === name);
  if (isMultipart) {
    text = String(req.body.text ?? "");
    const onlyRaw = String(req.body.only ?? "");
    if (onlyRaw) only = onlyRaw.split(",").map((s) => s.trim()).filter((s) => (PLATFORMS as string[]).includes(s)) as Platform[];
    const schedRaw = String(req.body.scheduled_at ?? "");
    if (schedRaw) {
      const n = Number(schedRaw);
      scheduledAt = Number.isFinite(n) && n > 0 ? n : Date.parse(schedRaw);
      if (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now()) return json(res, { ok: false, error: "زمان زمان‌بندی باید در آینده باشد" }, 400);
    }
    try { platformTexts = JSON.parse(String(req.body.platform_texts ?? "{}")); } catch { platformTexts = {}; }
    kind = String(req.body.kind ?? "text") as MediaKind || "text";
  } else {
    const body = req.body as any;
    if (body.file_key) return json(res, { ok: false, error: "فایل ذخیره‌شده پشتیبانی نمی‌شود — فایل را همراه با انتشار بفرستید (multipart)." }, 400);
    text = body.text ?? "";
    kind = body.kind ?? "text";
    fileName = body.file_name ?? null;
    if (body.scheduled_at) {
      const n = Number(body.scheduled_at);
      scheduledAt = Number.isFinite(n) && n > 0 ? n : Date.parse(String(body.scheduled_at));
      if (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now()) return json(res, { ok: false, error: "زمان زمان‌بندی باید در آینده باشد" }, 400);
    }
    if (body.platform_texts && typeof body.platform_texts === "object") platformTexts = body.platform_texts;
  }
  // Collect uploaded files in order: single "file", then file_0..9.
  const picked: Express.Multer.File[] = [];
  const single = byField("file");
  if (single) picked.push(single);
  for (let i = 0; i < 10; i++) {
    const fi = byField(`file_${i}`);
    if (fi) picked.push(fi);
  }
  const postId = uid();
  const files: StoredFile[] = [];
  let savedPaths: { kind: string; path: string }[] = [];
  if (picked.length > 0) {
    kind = picked.length > 1 ? "album" : kindOfMime(picked[0].mimetype, picked[0].originalname);
    fileName = picked[0].originalname;
  }
  // Insert the post row FIRST: post_files references posts(id) (FK).
  await env.DB.prepare("INSERT INTO posts (id, user_id, source, text, kind, file_name, file_size, platform_texts, status, scheduled_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
    .bind(postId, userId, "panel", text, kind, fileName, picked[0] ? picked[0].size : null, JSON.stringify(platformTexts), scheduledAt ? "scheduled" : "published", scheduledAt, Date.now()).run();
  if (picked.length > 0) {
    const saved = savePostFiles(postId, picked.map((f) => ({
      kind: kindOfMime(f.mimetype, f.originalname), name: f.originalname, mime: f.mimetype || "application/octet-stream", tmpPath: f.path,
    })));
    savedPaths = saved.map((s) => ({ kind: s.kind, path: s.path }));
    for (const s of saved) {
      files.push({ kind: s.kind, bytes: new Uint8Array(fs.readFileSync(s.path)), name: s.name, mime: s.mime });
    }
  }
  if (scheduledAt) return json(res, { ok: true, post_id: postId, scheduled: true, scheduled_at: scheduledAt, deliveries: [] });
  const settings = await getSettings(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  // Server-side transcode of oversize files (cached on disk next to the original).
  const variants: (VariantFile | null)[] = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const v = await transcodeFile(savedPaths[i].path, f.kind as TranscodeKind, targetMb);
    variants.push(v ? { kind: f.kind, bytes: new Uint8Array(fs.readFileSync(v.path)), name: f.name, mime: v.mime } : null);
  }
  const variant = files.length === 1 ? (variants[0] ?? undefined) : undefined;
  const albumVariants = files.length > 1 ? files.map((f, i) => variants[i] ?? f) : undefined;
  await deliver(env, userId, { id: postId, text, kind, file_name: fileName, platform_texts: platformTexts }, files, only, variant, { variants: albumVariants });
  const { results: dels } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
  return json(res, { ok: true, post_id: postId, deliveries: dels ?? [] });
}));

// --- Publish phase 2 (compat): a converted copy to Bale/Rubika/Eitaa only.
// The server now transcodes itself, so the frontend no longer calls this —
// but it still works, and the uploaded variant is kept on disk so later
// retries can reuse it instead of re-transcoding.
app.post("/api/publish-variant", upload.single("file_ir"), wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const postId = String(req.body.post_id ?? "");
  const fv = req.file;
  if (!postId || !fv || fv.size === 0) return json(res, { ok: false, error: "پست یا فایل کم‌حجم پیدا نشد — از اول منتشر کنید." }, 400);
  const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(postId, ctx.userId).first();
  if (!post) return json(res, { ok: false, error: "پست پیدا نشد" }, 404);
  const variant: VariantFile = { kind: post.kind, bytes: new Uint8Array(fs.readFileSync(fv.path)), name: post.file_name ?? fv.originalname, mime: fv.mimetype || "application/octet-stream" };
  // Keep the variant on disk next to the original (derived variant path).
  try {
    const { results } = await env.DB.prepare("SELECT path FROM post_files WHERE post_id = ? ORDER BY sort LIMIT 1").bind(postId).all();
    const orig = (results ?? [])[0] as any;
    if (orig?.path) {
      const ext = post.kind === "video" ? ".mp4" : post.kind === "audio" ? ".mp3" : ".jpg";
      fs.copyFileSync(fv.path, `${orig.path}.variant${ext}`);
    }
  } catch { /* variant already delivered from memory; disk copy is a bonus */ }
  try { fs.unlinkSync(fv.path); } catch { /* tmp cleanup */ }
  await deliver(env, ctx.userId, post, [], ["bale", "rubika", "eitaa"], variant);
  const { results } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
  return json(res, { ok: true, post_id: postId, deliveries: results ?? [] });
}));

// --- Retry a failed delivery — file posts CAN be retried now (files on disk). ---
app.post("/api/retry", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { post_id, platform } = req.body as any;
  const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(post_id, ctx.userId).first();
  if (!post) return json(res, { ok: false, error: "پست پیدا نشد" }, 404);
  const { results: drows } = await env.DB.prepare("SELECT platform FROM deliveries WHERE post_id = ? AND status = 'failed'").bind(post_id).all();
  let targets = (drows ?? []).map((d: any) => d.platform as Platform);
  if (typeof platform === "string" && PLATFORMS.includes(platform as Platform)) targets = [platform as Platform];
  if (!targets.length) return json(res, { ok: false, error: "این پست تحویل ناموفقی ندارد" }, 400);
  const files = post.kind === "text" ? [] : loadPostFiles(post_id);
  if (post.kind !== "text" && files.length === 0) return json(res, { ok: false, error: "فایل این پست روی سرور پیدا نشد — برای ارسال دوباره، از اول منتشر کنید." }, 400);
  const settings = await getSettings(env, ctx.userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  const variants = await variantsForStoredFiles(post_id, targetMb);
  const variant = files.length === 1 ? (variants[0] ?? undefined) : undefined;
  const albumVariants = files.length > 1 ? files.map((f, i) => variants[i] ?? f) : undefined;
  const platformTexts = post.platform_texts ? JSON.parse(post.platform_texts) : undefined;
  await deliver(env, ctx.userId, { ...post, platform_texts: platformTexts }, files, targets, variant, { variants: albumVariants });
  const { results: after } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(post_id).all();
  return json(res, { ok: true, deliveries: after ?? [] });
}));

// --- Complete a post with missing media ("افزودن فایل و ارسال کامل") ---
// Telegram already has the original, so it is never re-sent.
app.post("/api/attach-missing-file", upload.single("file"), wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const postId = String(req.body.post_id ?? "");
  const f = req.file;
  if (!postId || !f || f.size === 0) return json(res, { ok: false, error: "پست یا فایل پیدا نشد" }, 400);
  const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(postId, ctx.userId).first();
  if (!post) return json(res, { ok: false, error: "پست پیدا نشد" }, 404);
  const kind = kindOfMime(f.mimetype, f.originalname);
  const bytes = new Uint8Array(fs.readFileSync(f.path));
  const saved = savePostFiles(postId, [{ kind, name: f.originalname, mime: f.mimetype || "application/octet-stream", tmpPath: f.path }]);
  const settings = await getSettings(env, ctx.userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  const v = saved[0] ? await transcodeFile(saved[0].path, kind as TranscodeKind, targetMb) : null;
  const variant: VariantFile | undefined = v ? { kind, bytes: new Uint8Array(fs.readFileSync(v.path)), name: f.originalname, mime: v.mime } : undefined;
  await env.DB.prepare("UPDATE posts SET missing_files='[]', kind=? WHERE id=?").bind(kind, postId).run();
  await deliver(env, ctx.userId, { ...post, kind, file_name: f.originalname, platform_texts: post.platform_texts ? JSON.parse(post.platform_texts) : undefined },
    [{ kind, bytes, name: f.originalname, mime: f.mimetype || "application/octet-stream" }], ["bale", "rubika", "eitaa"], variant);
  const { results } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
  return json(res, { ok: true, post_id: postId, deliveries: results ?? [] });
}));

// --- Drafts ---
app.post("/api/drafts", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { text } = req.body as any;
  if (!text || !String(text).trim()) return json(res, { ok: false, error: "متن پیش‌نویس خالی است" }, 400);
  const id = uid();
  await env.DB.prepare("INSERT INTO posts (id, user_id, source, text, kind, status, created_at) VALUES (?,?,?,?, 'text', 'draft', ?)")
    .bind(id, ctx.userId, "panel", String(text), Date.now()).run();
  return json(res, { ok: true, id });
}));
app.get("/api/drafts", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { results } = await env.DB.prepare("SELECT id, text, created_at FROM posts WHERE user_id = ? AND status = 'draft' ORDER BY created_at DESC LIMIT 20").bind(ctx.userId).all();
  return json(res, { ok: true, drafts: results ?? [] });
}));
app.delete("/api/drafts", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const id = String(req.query.id ?? "");
  if (!id) return json(res, { ok: false, error: "شناسه لازم است" }, 400);
  await env.DB.prepare("DELETE FROM posts WHERE id = ? AND user_id = ? AND status = 'draft'").bind(id, ctx.userId).run();
  return json(res, { ok: true });
}));

// --- Templates ---
app.get("/api/templates", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { results } = await env.DB.prepare("SELECT id, name, text, created_at FROM templates WHERE user_id = ? ORDER BY created_at DESC").bind(ctx.userId).all();
  return json(res, { ok: true, templates: results ?? [] });
}));
app.post("/api/templates", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { name, text } = req.body as any;
  if (!text || !String(text).trim()) return json(res, { ok: false, error: "متن قالب خالی است" }, 400);
  const id = uid();
  await env.DB.prepare("INSERT INTO templates (id, user_id, name, text, created_at) VALUES (?,?,?,?,?)")
    .bind(id, ctx.userId, String(name || "قالب").slice(0, 60), String(text), Date.now()).run();
  return json(res, { ok: true, id });
}));
app.delete("/api/templates", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const id = String(req.query.id ?? "");
  if (!id) return json(res, { ok: false, error: "شناسه لازم است" }, 400);
  await env.DB.prepare("DELETE FROM templates WHERE id = ? AND user_id = ?").bind(id, ctx.userId).run();
  return json(res, { ok: true });
}));

// --- Preview / stats ---
app.post("/api/preview", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { text } = req.body as any;
  const channels = await getChannels(env, ctx.userId);
  const settings = await getSettings(env, ctx.userId);
  const out: Record<string, { text: string; buttons: WatchButton[] }> = {};
  for (const platform of PLATFORMS) {
    const footer = footerFor(channels, platform);
    out[platform] = buildPlatformText({
      platform, text: applyHeaderSignature(settings, platform, String(text ?? "")), footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinderFor(channels, settings, platform),
    });
  }
  return json(res, { ok: true, preview: out });
}));
app.get("/api/stats", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { results } = await env.DB.prepare(
    "SELECT d.platform, d.status, COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? GROUP BY d.platform, d.status")
    .bind(ctx.userId).all();
  const stats: Record<string, { sent: number; failed: number }> = {};
  for (const p of PLATFORMS) stats[p] = { sent: 0, failed: 0 };
  for (const r of (results ?? []) as any[]) {
    if (stats[r.platform]) stats[r.platform][r.status === "sent" ? "sent" : "failed"] = r.c;
  }
  const { results: tp } = await env.DB.prepare("SELECT COUNT(*) c FROM posts WHERE user_id=?").bind(ctx.userId).all();
  return json(res, { ok: true, stats, totalPosts: (tp?.[0] as any)?.c ?? 0 });
}));

// --- Edit / delete a post ---
app.patch("/api/posts", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { post_id, text } = req.body as any;
  const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(post_id, ctx.userId).first();
  if (!post) return json(res, { ok: false, error: "پست پیدا نشد" }, 404);
  if (typeof text !== "string" || !text.trim()) return json(res, { ok: false, error: "متن جدید خالی است" }, 400);
  const channels = await getChannels(env, ctx.userId);
  const settings = await getSettings(env, ctx.userId);
  const { results: dels } = await env.DB.prepare("SELECT platform, external_id FROM deliveries WHERE post_id = ? AND status = 'sent'").bind(post_id).all();
  const results: { platform: string; ok: boolean; error?: string }[] = [];
  for (const d of (dels ?? []) as any[]) {
    const platform = d.platform as Platform;
    const ch = channels.find((c: any) => c.platform === platform);
    if (!ch || !d.external_id) { results.push({ platform, ok: false, error: "شناسه پیام ثبت نشده" }); continue; }
    const token = await getToken(env, ctx.userId, platform);
    if (!token) { results.push({ platform, ok: false, error: "توکن وارد نشده است" }); continue; }
    const footer = footerFor(channels, platform);
    const { text: newText } = buildPlatformText({
      platform, text: applyHeaderSignature(settings, platform, text), footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinderFor(channels, settings, platform),
    });
    const r = await editPlatformMessage(platform, { token, chatId: String(ch.address) }, Number(d.external_id), newText, (post.kind ?? "text") as MediaKind);
    results.push({ platform, ok: r.ok, error: r.error });
  }
  await env.DB.prepare("UPDATE posts SET text=? WHERE id=?").bind(text, post_id).run();
  return json(res, { ok: true, results });
}));
app.delete("/api/posts", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const id = String(req.query.id ?? "");
  if (!id) return json(res, { ok: false, error: "شناسه لازم است" }, 400);
  const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(id, ctx.userId).first();
  if (!post) return json(res, { ok: false, error: "پست پیدا نشد" }, 404);
  const channels = await getChannels(env, ctx.userId);
  const { results: dels } = await env.DB.prepare("SELECT platform, external_id FROM deliveries WHERE post_id = ? AND status = 'sent'").bind(id).all();
  const results: { platform: string; ok: boolean; error?: string }[] = [];
  for (const d of (dels ?? []) as any[]) {
    const platform = d.platform as Platform;
    const ch = channels.find((c: any) => c.platform === platform);
    if (!ch || !d.external_id) { results.push({ platform, ok: false, error: "شناسه پیام ثبت نشده" }); continue; }
    const token = await getToken(env, ctx.userId, platform);
    if (!token) { results.push({ platform, ok: false, error: "توکن وارد نشده است" }); continue; }
    const r = await deletePlatformMessage(platform, { token, chatId: String(ch.address) }, Number(d.external_id));
    results.push({ platform, ok: r.ok, error: r.error });
  }
  await env.DB.prepare("DELETE FROM deliveries WHERE post_id=?").bind(id).run();
  await env.DB.prepare("DELETE FROM posts WHERE id=? AND user_id=?").bind(id, ctx.userId).run();
  deletePostFiles(id);
  return json(res, { ok: true, results });
}));

// --- History / smart status / settings ---
app.get("/api/posts", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const { results } = await env.DB.prepare("SELECT * FROM posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(ctx.userId).all();
  const posts = results ?? [];
  for (const p of posts as any[]) {
    const { results: d } = await env.DB.prepare("SELECT platform, status, error, external_id FROM deliveries WHERE post_id = ?").bind(p.id).all();
    p.deliveries = d ?? [];
  }
  return json(res, { ok: true, posts });
}));
app.get("/api/smart-status", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  const row: any = await env.DB.prepare("SELECT * FROM smart_state WHERE user_id = ?").bind(ctx.userId).first();
  const settings = await getSettings(env, ctx.userId);
  return json(res, { ok: true, lastRunAt: row?.last_run_at ?? null, lastNote: row?.last_note ?? null, offset: row?.telegram_offset ?? 0, webhookActive: !!row?.webhook_active, smartEnabled: settings.smart_enabled !== "0" });
}));
app.get("/api/settings", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک می‌تواند تنظیمات را ببیند" }, 403);
  return json(res, { ok: true, settings: await getSettings(env, ctx.userId) });
}));
app.post("/api/settings", wrap(async (req, res) => {
  const ctx = await requireAuth(req, res);
  if (!ctx) return;
  if (ctx.ownerOnly) return json(res, { ok: false, error: "فقط مالک می‌تواند تنظیمات را تغییر دهد" }, 403);
  const body = req.body as any;
  for (const [k, v] of Object.entries(body)) {
    await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value").bind(ctx.userId, k, String(v)).run();
  }
  return json(res, { ok: true });
}));

// Multer errors (e.g. file over MAX_UPLOAD_MB) -> JSON, not an HTML page.
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  if (err?.code === "LIMIT_FILE_SIZE") return json(res, { ok: false, error: `حجم فایل از ${MAX_UPLOAD_MB} مگابایت بیشتر است` }, 400);
  if (err) return json(res, { ok: false, error: err.message ?? "خطا در بارگذاری فایل" }, 400);
  _next();
});

// 404 for unknown API routes
app.use("/api", (_req, res) => json(res, { ok: false, error: "یافت نشد" }, 404));

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------
app.listen(PORT, () => {
  console.log(`[panel] listening on :${PORT} — data dir ${DATA_DIR}, poll every ${POLL_INTERVAL_MS}ms, upload cap ${MAX_UPLOAD_MB}MB`);
  setInterval(() => { pollAll().catch((e) => console.error("[poll] tick failed:", e)); }, POLL_INTERVAL_MS);
  setTimeout(() => { pollAll().catch((e) => console.error("[poll] first tick failed:", e)); }, 2000);
});
