// Platform adapters — Telegram, Bale, Rubika, Eitaa (via EitaaYar).
// Ported behaviour from the Muse panel (pnl-ntshr-hmzmn), verified live 2026-12-06/07:
//  - Telegram: official Bot API, api.telegram.org/bot<token>/
//  - Bale: mirrors Telegram, tapi.bale.ai/bot<token>/ (same method names)
//  - Rubika: POST-only API, botapi.rubika.ir/v3/{token}/{method}; sendFile
//    takes the caption as `text`, NOT `caption` (verified fix 2026-12-06);
//    channel is addressed by GUID (c0...), never by username; getUpdates
//    is POST-only — a browser GET returns only the version string "1.0.67".
//  - Eitaa: NO official Bot API. Route is EitaaYar (eitaayar.ir): main API
//    token, its SENDER bot must be channel admin, channel id is numeric.
//    EitaaYar is send-only (no edit/delete), has NO sendAudio method and
//    NO title/performer parameter (Title is only shown inside the EitaaYar
//    dashboard). Audio therefore goes via sendFile and Eitaa renders it
//    from the uploaded file name + ID3 tags — see media.ts. EitaaYar is
//    credit-based; a credit error must be surfaced, never silently swallowed.

export type Platform = "telegram" | "bale" | "rubika" | "eitaa";
export type MediaKind = "text" | "photo" | "audio" | "video" | "document";

export interface SendInput {
  text: string; // caption / message text (already footer-deduped, see buttons.ts)
  kind: MediaKind;
  file?: { bytes: Uint8Array; name: string; mime: string };
  buttons?: { text: string; url: string }[]; // Telegram + Bale only (inline keyboards)
  title?: string; // audio title (Telegram/Bale performer/title params)
  performer?: string; // audio artist
  duration?: number; // audio seconds
  thumb?: Uint8Array; // audio cover (Telegram/Bale thumb)
}

export interface SendResult {
  ok: boolean;
  externalId?: string;
  error?: string;
  retryable?: boolean; // network/timeout/5xx — safe to retry; 4xx validation is not
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url: string, init: RequestInit, timeoutMs: number): Promise<{ status: number; json: any }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    let json: any = null;
    try { json = await res.json(); } catch { /* non-JSON body */ }
    return { status: res.status, json };
  } finally { clearTimeout(t); }
}

/** Telegram-style send (Telegram + Bale share this shape). */
async function telegramStyleSend(base: string, token: string, chatId: string, input: SendInput): Promise<SendResult> {
  const cap = input.text.length > 1024 && input.kind !== "text";
  // Captions >1024 chars: file first, long text as a separate message (mirrors Telegram).
  const caption = cap ? input.text.slice(0, 1024) : input.text;
  const followUp = cap ? input.text.slice(1024) : null;

  // The multipart form is built fresh per attempt (see below): a FormData
  // body can be consumed by a failed fetch, so re-sending the same object
  // on retry risks an empty body on the second attempt.
  const buildForm = () => {
    const form = new FormData();
    form.append("chat_id", chatId);
    if (input.buttons?.length) {
      form.append("reply_markup", JSON.stringify({ inline_keyboard: input.buttons.map((b) => [{ text: b.text, url: b.url }]) }));
    }
    if (input.kind === "text") {
      form.append("text", input.text);
    } else {
      if (!input.file) throw new Error("nofile");
      form.append({ photo: "photo", audio: "audio", video: "video", document: "document" }[input.kind],
        new Blob([input.file.bytes], { type: input.file.mime }), input.file.name);
      form.append("caption", caption);
      if (input.kind === "audio") {
        if (input.title) form.append("title", input.title);
        if (input.performer) form.append("performer", input.performer);
        if (input.duration) form.append("duration", String(input.duration));
        if (input.thumb) form.append("thumb", new Blob([input.thumb], { type: "image/jpeg" }), "cover.jpg");
      }
    }
    return form;
  };
  let method = "sendMessage";
  if (input.kind !== "text") {
    if (!input.file) return { ok: false, error: "فایل ضمیمه نشده است", retryable: false };
    method = { photo: "sendPhoto", audio: "sendAudio", video: "sendVideo", document: "sendDocument" }[input.kind];
  }
  // A 20–50 MB file upload to Telegram/Bale routinely exceeds 30s, so a
  // media send gets 90s per attempt (text stays at 30s). The old 30s cap
  // made large composer uploads fail on every attempt.
  // BUG FIX (2026-12-08): Bale video sends failed 5/5 in D1 with the
  // generic "ارسال ناموفق بود", which hid the real cause. The last
  // attempt's real status/description is now returned instead.
  const timeoutMs = input.file ? 90_000 : 30_000;
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { status, json } = await fetchJson(`${base}/bot${token}/${method}`, { method: "POST", body: buildForm() }, timeoutMs);
      if (json?.ok) {
        const id = String(json.result?.message_id ?? "");
        if (followUp) {
          await fetchJson(`${base}/bot${token}/sendMessage`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, text: followUp }),
          }, 20_000);
        }
        return { ok: true, externalId: id };
      }
      lastError = json?.description ? `خطای ${status}: ${json.description}` : `خطای ${status}`;
      const retryable = status >= 500 || status === 429;
      if (!retryable) return { ok: false, error: lastError, retryable: false };
      await sleep(1000 * (attempt + 1));
    } catch (e) {
      lastError = "ارتباط با سرور پیام‌رسان برقرار نشد یا مهلتش تمام شد؛ دوباره تلاش کنید.";
      if (attempt === 2) return { ok: false, error: lastError, retryable: true };
      await sleep(1000 * (attempt + 1));
    }
  }
  return { ok: false, error: lastError || "ارسال ناموفق بود", retryable: true };
}

/** Rubika send. sendFile caption field is `text` (NOT `caption`). */
async function rubikaSend(token: string, chatId: string, input: SendInput): Promise<SendResult> {
  const base = `https://botapi.rubika.ir/v3/${token}`;
  if (input.kind === "text") {
    const { json } = await fetchJson(`${base}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: input.text }),
    }, 20_000);
    if (json?.data) return { ok: true, externalId: String(json.data.message_id ?? "") };
    return { ok: false, error: json?.status ? `روبیکا: ${json.status}` : "روبیکا خطا داد", retryable: false };
  }
  if (!input.file) return { ok: false, error: "فایل ضمیمه نشده است", retryable: false };
  // 1) request upload address, 2) upload bytes, 3) sendFile — fresh URL per attempt, max 3.
  // BUG FIX (2026-12-08): the old code called requestSendFile with
  // {file_name, mime, size} and uploaded with PUT + raw bytes. The official
  // docs (rubika.ir/botapi/methods) say requestSendFile takes ONLY
  // {type: "Image"|"Video"|"Music"|"File"|"Voice"|"Gif"} — any other params
  // return {"status":"INVALID_INPUT"} with no data, so EVERY Rubika file
  // send failed with "روبیکا آدرس آپلود نداد" (6/6 file deliveries in D1).
  // The upload itself is a multipart POST with field `file`, and the
  // response carries file_id. Video must be MP4.
  // FULL-AUDIT FIX (2026-12-08): the 388f500 fix only fixed step 1 — step 3
  // still called sendImage/sendVideo/sendMusic, which DO NOT EXIST in the
  // official docs at all (the methods page lists only sendFile, with
  // {chat_id, file_id, text}). The old Muse panel proved sendFile works
  // for photo AND video (live deliveries 2026-12-06). So every file kind
  // now goes through sendFile with {chat_id, file_id, text}.
  const typeByKind = { photo: "Image", audio: "Music", video: "Video", document: "File" } as const;
  let lastDetail = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const up = await fetchJson(`${base}/requestSendFile`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: typeByKind[input.kind] }),
      }, 30_000);
      const uploadUrl = up.json?.data?.upload_url ?? up.json?.data?.url ?? up.json?.upload_url;
      if (!uploadUrl) {
        lastDetail = up.json?.status ? `روبیکا: ${up.json.status}` : "روبیکا آدرس آپلود نداد";
        if (up.json?.status === "INVALID_INPUT") return { ok: false, error: "روبیکا ورودی را نپذیرفت (INVALID_INPUT) — نوع فایل پشتیبانی نمی‌شود", retryable: false };
        await sleep(1000 * (attempt + 1));
        continue;
      }
      const fd = new FormData();
      fd.append("file", new Blob([input.file.bytes], { type: input.file.mime }), input.file.name);
      const upRes = await fetchJson(uploadUrl, { method: "POST", body: fd }, 60_000);
      const fileId = upRes.json?.data?.file_id ?? upRes.json?.file_id ?? upRes.json?.data?.id;
      if (!fileId) { lastDetail = "روبیکا بعد از آپلود شناسه فایل نداد"; await sleep(1000 * (attempt + 1)); continue; }
      const send = await fetchJson(`${base}/sendFile`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, file_id: fileId, text: input.text.slice(0, 1024) }),
      }, 30_000);
      if (send.json?.data) return { ok: true, externalId: String(send.json.data.message_id ?? "") };
      const msg = JSON.stringify(send.json ?? {});
      if (msg.includes("INVALID_INPUT")) return { ok: false, error: "روبیکا ورودی را نپذیرفت (INVALID_INPUT)", retryable: false };
      lastDetail = send.json?.status ? `روبیکا: ${send.json.status}` : "روبیکا پیام را ثبت نکرد";
    } catch { lastDetail = "ارتباط با روبیکا برقرار نشد"; }
    await sleep(1000 * (attempt + 1));
  }
  return { ok: false, error: lastDetail || "روبیکا در دسترس نبود؛ دوباره تلاش کنید.", retryable: true };
}

/** Eitaa via EitaaYar — send-only. No sendAudio, no title/performer params.
 *  Root cause of the 2026-12-08 failure (post «یانور», text-only): this
 *  function sent EVERYTHING — including plain text — to /sendFile with no
 *  file attached, and EitaaYar rejected it. Text must go to /sendMessage.
 *  Two more bugs hid the real cause: (1) EitaaYar answers in Telegram
 *  shape {ok, error_code, description} — the code only read json.message,
 *  so the real error was swallowed and replaced by a generic fallback;
 *  (2) the documented URL form is /api/TOKEN/METHOD — token in the path,
 *  not only in the body. Both are fixed here. */
export async function eitaaSend(apiUrl: string, token: string, channelId: string, input: SendInput): Promise<SendResult> {
  const endpoint = apiUrl.replace(/\/$/, "");
  const isText = input.kind === "text" || !input.file;
  const method = isText ? "sendMessage" : "sendFile";
  // Text: 3 attempts x 20s; file: 2 attempts (size-based timeout). Transient/5xx only.
  const attempts = isText ? 3 : 2;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const form = new FormData();
      form.append("token", token);
      form.append("chat_id", channelId);
      form.append("text", input.text);
      if (!isText && input.file) form.append("file", new Blob([input.file.bytes], { type: input.file.mime }), input.file.name);
      const { status, json } = await fetchJson(`${endpoint}/${token}/${method}`, { method: "POST", body: form },
        isText ? 20_000 : 90_000);
      if (json?.ok || json?.status === "ok") return { ok: true };
      if (status >= 500) { await sleep(1000 * (attempt + 1)); continue; }
      // EitaaYar error shape is Telegram-like: {ok:false, error_code, description}.
      const detail = json?.description ?? json?.message ?? json?.error ?? null;
      const code = json?.error_code ?? status;
      if (code === 401 || code === 403) return { ok: false, error: `توکن ایتایار معتبر نیست (خطای ${code}) — توکن را دوباره وارد کنید`, retryable: false };
      return { ok: false, error: detail ? `ایتایار خطا داد (${code}): ${detail}` : `ایتایار خطا داد (کد ${code}) — اعتبار یا توکن را بررسی کنید`, retryable: false };
    } catch {
      if (attempt === attempts - 1) return { ok: false, error: "ارتباط با سرور ایتایار برقرار نشد یا مهلتش تمام شد؛ دوباره تلاش کنید.", retryable: true };
      await sleep(1000 * (attempt + 1));
    }
  }
  return { ok: false, error: "ارسال به ایتا ناموفق بود", retryable: true };
}

export interface MediaGroupFile { kind: "photo" | "video"; bytes: Uint8Array; name: string; mime: string }
export interface MediaGroupInput {
  text: string; // caption (already footer-deduped); only the first item carries it
  files: { kind: string; bytes: Uint8Array; name: string; mime: string }[];
  buttons?: { text: string; url: string }[]; // Telegram + Bale only
}

/**
 * Button pre-pass (old panel, 2026-12-07): edit the SOURCE Telegram
 * message's inline keyboard with the watch buttons / link-finder BEFORE any
 * file download, so the link under the Telegram post appears fast. Retried
 * once on failure; the real error is returned (never swallowed) and the
 * caller records it — a failed edit never blocks the forward itself.
 */
export async function editTelegramButtons(base: string, token: string, chatId: string, messageId: number, buttons: { text: string; url: string }[]): Promise<{ ok: boolean; error?: string }> {
  if (!buttons.length) return { ok: true };
  const body = JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: buttons.map((b) => [{ text: b.text, url: b.url }]) } });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { json } = await fetchJson(`${base}/bot${token}/editMessageReplyMarkup`, { method: "POST", headers: { "content-type": "application/json" }, body }, 20_000);
      if (json?.ok) return { ok: true };
      const err = json?.description ? `تلگرام: ${json.description}` : "ویرایش دکمه‌های تلگرام ناموفق بود";
      if (attempt === 1) return { ok: false, error: err };
    } catch {
      if (attempt === 1) return { ok: false, error: "ارتباط با تلگرام برقرار نشد (ویرایش دکمه‌ها)" };
    }
    await sleep(1000);
  }
  return { ok: false, error: "ویرایش دکمه‌های تلگرام ناموفق بود" };
}

/** Edit a sent message's text (text posts) or caption (media posts) on
 *  Telegram/Bale. Returns {ok, error} — Eitaa/Rubika edits are not
 *  attempted here; the caller reports them as unsupported. */
export async function editPlatformMessage(platform: Platform, creds: { token: string; chatId: string }, messageId: number, newText: string, kind: MediaKind): Promise<{ ok: boolean; error?: string }> {
  if (platform !== "telegram" && platform !== "bale") return { ok: false, error: platform === "eitaa" ? "ایتا ویرایش پیام را پشتیبانی نمی‌کند — پیام را دستی در ایتا ویرایش کنید" : "روبیکا ویرایش پیام را در این پنل پشتیبانی نمی‌کند" };
  const base = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
  const method = kind === "text" ? "editMessageText" : "editMessageCaption";
  const field = kind === "text" ? "text" : "caption";
  try {
    const { json } = await fetchJson(`${base}/bot${creds.token}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: creds.chatId, message_id: messageId, [field]: newText }),
    }, 20_000);
    if (json?.ok) return { ok: true };
    return { ok: false, error: json?.description ?? "ویرایش ناموفق بود" };
  } catch {
    return { ok: false, error: "ارتباط با سرور پیام‌رسان برقرار نشد" };
  }
}

/** Delete a sent message. Telegram/Bale: deleteMessage. Rubika: deleteMessage
 *  is attempted (same shape); Eitaa: honestly unsupported — no delete API. */
export async function deletePlatformMessage(platform: Platform, creds: { token: string; chatId: string }, messageId: number): Promise<{ ok: boolean; error?: string }> {
  if (platform === "eitaa") return { ok: false, error: "ایتا حذف پیام را پشتیبانی نمی‌کند — پیام را دستی در ایتا حذف کنید" };
  try {
    if (platform === "rubika") {
      const { json } = await fetchJson(`https://botapi.rubika.ir/v3/${creds.token}/deleteMessage`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: creds.chatId, message_id: messageId }),
      }, 20_000);
      return json?.data ? { ok: true } : { ok: false, error: json?.status ? `روبیکا: ${json.status}` : "روبیکا حذف را نپذیرفت" };
    }
    const base = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
    const { json } = await fetchJson(`${base}/bot${creds.token}/deleteMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: creds.chatId, message_id: messageId }),
    }, 20_000);
    return json?.ok ? { ok: true } : { ok: false, error: json?.description ?? "حذف ناموفق بود" };
  } catch {
    return { ok: false, error: "ارتباط با سرور پیام‌رسان برقرار نشد" };
  }
}

async function deleteTelegramMessage(base: string, token: string, chatId: string, messageId: number): Promise<void> {
  try {
    await fetchJson(`${base}/bot${token}/deleteMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    }, 15_000);
  } catch { /* best effort — the singles are already the failure mode */ }
}

/** Real sendMediaGroup (Telegram + Bale). Verifies the response is ONE
 *  group: result must be an array with exactly one message per item and a
 *  single shared media_group_id. If the platform instead returns split
 *  singles (different media_group_id per message, or a short array), the
 *  singles are deleted and the group is sent once more; a second split
 *  is reported as a failure instead of leaving singles behind. */
async function telegramStyleSendMediaGroup(base: string, token: string, chatId: string, input: MediaGroupInput): Promise<SendResult> {
  const files = input.files.filter((f) => f.kind === "photo" || f.kind === "video") as MediaGroupFile[];
  if (files.length !== input.files.length) return { ok: false, error: "آلبوم فقط عکس و ویدیو را گروهی می‌فرستد", retryable: false };
  const caption = input.text.length > 1024 ? input.text.slice(0, 1024) : input.text;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const form = new FormData();
      form.append("chat_id", chatId);
      form.append("media", JSON.stringify(files.map((f, i) => ({
        type: f.kind, media: `attach://f${i}`, ...(i === 0 && caption ? { caption } : {}),
      }))));
      if (input.buttons?.length) {
        form.append("reply_markup", JSON.stringify({ inline_keyboard: input.buttons.map((b) => [{ text: b.text, url: b.url }]) }));
      }
      files.forEach((f, i) => form.append(`f${i}`, new Blob([f.bytes], { type: f.mime }), f.name));
      const { status, json } = await fetchJson(`${base}/bot${token}/sendMediaGroup`, { method: "POST", body: form }, 60_000);
      if (!json?.ok || !Array.isArray(json.result)) {
        if (status >= 500 || status === 429) { await sleep(1000 * (attempt + 1)); continue; }
        return { ok: false, error: json?.description ?? `خطای ${status}`, retryable: false };
      }
      const msgs: any[] = json.result;
      const groupIds = new Set(msgs.map((m) => m.media_group_id).filter(Boolean));
      const split = msgs.length !== files.length || groupIds.size > 1;
      if (!split) return { ok: true, externalId: String(msgs[0]?.message_id ?? "") };
      // Split singles: delete them, then re-send grouped once.
      for (const m of msgs) if (m.message_id) await deleteTelegramMessage(base, token, chatId, Number(m.message_id));
      if (attempt === 0) continue;
      return { ok: false, error: "پلتفرم آلبوم را تکی فرستاد؛ گروهی ارسال نشد", retryable: true };
    } catch {
      if (attempt === 0) { await sleep(1000); continue; }
      return { ok: false, error: "ارتباط با سرور پیام‌رسان برقرار نشد یا مهلتش تمام شد؛ دوباره تلاش کنید.", retryable: true };
    }
  }
  return { ok: false, error: "ارسال آلبوم ناموفق بود", retryable: true };
}

/** Send an album to one platform. Telegram + Bale: real sendMediaGroup
 *  (verified, see above). Rubika + Eitaa have no album method: consecutive
 *  files, caption only on the first, no extra message between them. */
export async function sendMediaGroup(platform: Platform, creds: { token: string; chatId: string; eitaaApiUrl?: string }, input: MediaGroupInput): Promise<SendResult> {
  if ((platform === "telegram" || platform === "bale") && input.files.every((f) => f.kind === "photo" || f.kind === "video")) {
    const base = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
    return telegramStyleSendMediaGroup(base, creds.token, creds.chatId, input);
  }
  // Rubika / Eitaa (no album method), and mixed-kind groups: sequential,
  // caption only on the first file, no extra message between files.
  let firstId: string | undefined;
  for (let i = 0; i < input.files.length; i++) {
    const f = input.files[i];
    const res = await sendToPlatform(platform, creds, {
      text: i === 0 ? input.text : "", kind: f.kind as MediaKind,
      file: { bytes: f.bytes, name: f.name, mime: f.mime },
    });
    if (!res.ok) return { ok: false, error: res.error, retryable: res.retryable };
    if (i === 0) firstId = res.externalId;
  }
  return { ok: true, externalId: firstId };
}

export async function sendToPlatform(platform: Platform, creds: { token: string; chatId: string; eitaaApiUrl?: string }, input: SendInput): Promise<SendResult> {
  switch (platform) {
    case "telegram": return telegramStyleSend("https://api.telegram.org", creds.token, creds.chatId, input);
    case "bale": return telegramStyleSend("https://tapi.bale.ai", creds.token, creds.chatId, input);
    case "rubika": return rubikaSend(creds.token, creds.chatId, input);
    case "eitaa": return eitaaSend(creds.eitaaApiUrl ?? "https://eitaayar.ir/api", creds.token, creds.chatId, input);
  }
}

/** Connection test: Telegram/Bale getMe, Rubika getMe (POST), EitaaYar getMe.
 * Rubika getMe is a real method (rubika.ir/botapi/methods: POST, no params,
 * output field `bot`) — its response is {data:{bot:{username,...}}}, so the
 * name lives under data.bot, not data.username. */
export async function testConnection(platform: Platform, token: string, eitaaApiUrl?: string): Promise<{ ok: boolean; name?: string; error?: string }> {
  try {
    if (platform === "rubika") {
      const { json } = await fetchJson(`https://botapi.rubika.ir/v3/${token}/getMe`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }, 20_000);
      const bot = json?.data?.bot ?? json?.data;
      if (json?.data && bot) return { ok: true, name: bot.username ?? bot.first_name ?? json.data.username };
      return { ok: false, error: "توکن روبیکا معتبر نیست" };
    }
    if (platform === "eitaa") {
      // Documented form: /api/TOKEN/getMe (token in the path). EitaaYar
      // errors are Telegram-shaped: {ok:false, error_code, description}.
      const base = (eitaaApiUrl ?? "https://eitaayar.ir/api").replace(/\/$/, "");
      const { json } = await fetchJson(`${base}/${token}/getMe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }, 20_000);
      if (json?.ok) return { ok: true };
      const detail = json?.description ?? json?.message ?? json?.error;
      return { ok: false, error: detail ? `ایتایار: ${detail} (کد ${json?.error_code ?? "؟"})` : "توکن ایتایار معتبر نیست" };
    }
    const base = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
    const { status, json } = await fetchJson(`${base}/bot${token}/getMe`, { method: "GET" }, 20_000);
    if (json?.ok) return { ok: true, name: json.result?.username };
    if (status === 401) return { ok: false, error: "توکن اشتباه است (خطای ۴۰۱ تلگرام/بله)" };
    return { ok: false, error: json?.description ?? "توکن معتبر نیست" };
  } catch {
    return { ok: false, error: "ارتباط برقرار نشد؛ دوباره تلاش کنید." };
  }
}
