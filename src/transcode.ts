// Server-side transcoding with the system ffmpeg (Render image installs
// it — see Dockerfile). No fluent-ffmpeg dependency: plain child_process.
// The browser no longer converts anything; the server does it once per
// file and caches the variant next to the original, so retries and
// scheduled posts reuse it instead of transcoding again.
//
// Recipes (verified on real files, 2026-12-06):
//   MP4: ffmpeg -i in.mp4 -vf scale=854:-2 -c:v libx264 -preset veryfast
//        -crf 26 -c:a aac -b:a 96k out.mp4   (31 MB 1080p -> 6.0 MB 854x480)
//   MP3: ffmpeg -i in.mp3 -map 0:a -map_metadata 0 -c:a libmp3lame -b:a 128k
//        -id3v2_version 3 -write_id3v2 1 out.mp3
//   JPG: ffmpeg -i in.jpg -vf scale=2560:-2 -q:v 6 out.jpg

import { spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

export type TranscodeKind = "photo" | "audio" | "video" | "document";

const MB = 1024 * 1024;

function runFfmpeg(args: string[], timeoutMs = 10 * 60 * 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("ffmpeg", ["-y", "-v", "error", ...args], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    proc.stderr?.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => { proc.kill("SIGKILL"); reject(new Error("ffmpeg timeout")); }, timeoutMs);
    proc.on("error", (err) => { clearTimeout(timer); reject(err); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(0, 500)}`));
    });
  });
}

function outExt(kind: TranscodeKind): string {
  return kind === "video" ? ".mp4" : kind === "audio" ? ".mp3" : ".jpg";
}

function outMime(kind: TranscodeKind): string {
  return kind === "video" ? "video/mp4" : kind === "audio" ? "audio/mpeg" : "image/jpeg";
}

export function variantPathFor(inPath: string, kind: TranscodeKind): string {
  return `${inPath}.variant${outExt(kind)}`;
}

/**
 * Transcode `inPath` down to `targetMb` when it is over the target.
 * Returns { path, size, mime } of the variant, or null when the file is
 * already under the target, the kind needs no transcode (document), or
 * transcoding failed (logged, never throws into publish).
 * A cached variant (newer than the input) is reused.
 */
export async function transcodeFile(
  inPath: string,
  kind: TranscodeKind,
  targetMb: number,
): Promise<{ path: string; size: number; mime: string } | null> {
  if (kind === "document") return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(inPath);
  } catch {
    return null;
  }
  if (stat.size <= targetMb * MB) return null;
  const outPath = variantPathFor(inPath, kind);
  try {
    const cached = fs.statSync(outPath);
    if (cached.mtimeMs >= stat.mtimeMs && cached.size > 0 && cached.size < stat.size) {
      return { path: outPath, size: cached.size, mime: outMime(kind) };
    }
  } catch { /* no usable cache — transcode */ }
  const tmpOut = `${outPath}.tmp${outExt(kind)}`; // keep a real extension so ffmpeg can guess the muxer
  try {
    if (kind === "video") {
      await runFfmpeg(["-i", inPath, "-vf", "scale=854:-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-c:a", "aac", "-b:a", "96k", tmpOut]);
    } else if (kind === "audio") {
      try {
        await runFfmpeg(["-i", inPath, "-map", "0:a", "-map_metadata", "0", "-c:a", "libmp3lame", "-b:a", "128k", "-id3v2_version", "3", "-write_id3v2", "1", tmpOut]);
      } catch (e) {
        // Attached cover streams can break MP3 output — retry audio-only.
        console.error(`[transcode] audio full-pass failed for ${path.basename(inPath)}, retrying plain:`, (e as Error).message);
        await runFfmpeg(["-i", inPath, "-map", "0:a", "-c:a", "libmp3lame", "-b:a", "128k", "-id3v2_version", "3", tmpOut]);
      }
    } else {
      await runFfmpeg(["-i", inPath, "-vf", "scale=2560:-2", "-q:v", "6", tmpOut]);
    }
    const outStat = fs.statSync(tmpOut);
    if (outStat.size <= 0 || outStat.size >= stat.size) {
      fs.unlinkSync(tmpOut);
      console.error(`[transcode] ${path.basename(inPath)}: output not smaller (${outStat.size} vs ${stat.size}), discarding`);
      return null;
    }
    fs.renameSync(tmpOut, outPath);
    return { path: outPath, size: outStat.size, mime: outMime(kind) };
  } catch (e) {
    try { fs.unlinkSync(tmpOut); } catch { /* already gone */ }
    console.error(`[transcode] failed for ${path.basename(inPath)} (${kind}):`, (e as Error).message);
    return null;
  }
}

/** Transcode in-memory bytes (smart-forwarded Telegram downloads) by
 *  spilling them to a temp file first. Returns variant bytes or null. */
export async function transcodeBytes(
  bytes: Uint8Array,
  kind: TranscodeKind,
  name: string,
  targetMb: number,
  tmpDir: string,
): Promise<{ bytes: Uint8Array; name: string; mime: string } | null> {
  if (kind === "document" || bytes.length <= targetMb * MB) return null;
  fs.mkdirSync(tmpDir, { recursive: true });
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "file";
  const inPath = path.join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2)}-${safe}`);
  try {
    fs.writeFileSync(inPath, bytes);
    const out = await transcodeFile(inPath, kind, targetMb);
    if (!out) return null;
    const outBytes = new Uint8Array(fs.readFileSync(out.path));
    return { bytes: outBytes, name: safe.replace(/\.[^.]+$/, outExt(kind)), mime: out.mime };
  } catch (e) {
    console.error("[transcode] transcodeBytes failed:", (e as Error).message);
    return null;
  } finally {
    for (const p of [inPath, variantPathFor(inPath, kind)]) {
      try { fs.unlinkSync(p); } catch { /* gone */ }
    }
  }
}
