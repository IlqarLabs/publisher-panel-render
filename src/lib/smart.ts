// Smart publishing: Telegram channel → Bale / Rubika / Eitaa.
// Verified behaviour from the Muse panel (2026-12-06/07):
//  - Source is the Telegram channel (posts the user/admin publish there).
//  - Poll via getUpdates (long-polling; a Make.com webhook on the SAME bot
//    makes Telegram return 409 and kills smart publishing — the poll detects
//    a webhook and deletes it, and warns in the status; running both needs
//    a separate bot).
//  - Dedupe/order: ONE poll at a time (D1 poll_lock_until), forwarded
//    telegram_message_id values are remembered and never re-forwarded,
//    telegram_offset is monotonic and never rewinds, items are processed
//    strictly in Telegram order, albums are grouped into ONE post.
//  - Albums: items sharing a media_group_id are buffered in a persistent
//    pending queue (smart_state.pending_queue) until the album is complete
//    — no new item for that group in a whole poll, or 10 items, or 10 min
//    old — then forwarded as ONE grouped post: Telegram + Bale via real
//    sendMediaGroup (response verified, split singles deleted + re-sent),
//    Rubika + Eitaa sequentially with the caption only on the first file.
//    Singles after an incomplete album wait behind it, so order is kept.
//  - The Telegram link-button edit (watch buttons / link-finder) runs FIRST,
//    before any download, so the link under the Telegram post appears fast
//    even when a file download is slow. (Cron is 1 min on Workers — see
//    wrangler.toml — so worst-case link delay is ~1 min, not 15 s.)
//  - Missing media: Telegram Bot API cannot download > 20 MB. If a download
//    fails, the file is NOT silently dropped: the post is recorded with
//    missing_files [{name,size,reason}], its Bale/Rubika/Eitaa deliveries
//    are marked FAILED with that reason (never "sent"), and the history card
//    offers "افزودن فایل و ارسال کامل" — upload the original (up to 50 MB)
//    once in the panel and the complete post is sent with compression +
//    metadata preserved. Retry re-attempts the download first.
//  - Eitaa transient failures (timeout/5xx) are auto-retried by the poll
//    (one per run, >=3 min spacing, max 6 attempts, <=48 h).

export interface TelegramUpdate {
  update_id: number;
  channel_post?: {
    message_id: number; text?: string; caption?: string;
    photo?: { file_id: string; file_size?: number }[];
    audio?: { file_id: string; file_name?: string; file_size?: number; title?: string; performer?: string; duration?: number };
    video?: { file_id: string; file_name?: string; file_size?: number; duration?: number };
    video_note?: { file_id: string; file_size?: number };
    document?: { file_id: string; file_name?: string; file_size?: number; mime_type?: string };
    media_group_id?: string;
    reply_markup?: { inline_keyboard?: { text: string; url: string }[][] };
  };
}

export interface PollOutcome {
  forwarded: number;
  repairedButtons: number;
  retriedEitaa: number;
  note: string;
  webhookActive: boolean;
}

/** Size-aware download timeout: 20 MB file gets more time than a 1 MB one. */
export function downloadTimeoutMs(fileSize?: number): number {
  if (!fileSize) return 60_000;
  const mb = fileSize / 1048576;
  return Math.min(30_000 + mb * 3_000, 180_000);
}

export function isOversizeForTelegramDownload(fileSize?: number): boolean {
  return !!fileSize && fileSize > 20 * 1024 * 1024;
}

/** Extract the media item of a channel_post, trusting Telegram's own kind
 *  first (never the download MIME — application/octet-stream misclassified
 *  photos/videos as documents in the Muse panel, 2026-12-06). */
export function mediaOf(post: NonNullable<TelegramUpdate["channel_post"]>):
  | { kind: "photo" | "audio" | "video" | "document"; fileId: string; fileName?: string; size?: number; title?: string; performer?: string; duration?: number }
  | null {
  if (post.photo?.length) {
    const p = post.photo[post.photo.length - 1];
    return { kind: "photo", fileId: p.file_id, size: p.file_size };
  }
  if (post.audio) return { kind: "audio", fileId: post.audio.file_id, fileName: post.audio.file_name, size: post.audio.file_size, title: post.audio.title, performer: post.audio.performer, duration: post.audio.duration };
  if (post.video) return { kind: "video", fileId: post.video.file_id, fileName: post.video.file_name, size: post.video.file_size, duration: post.video.duration };
  if (post.video_note) return { kind: "video", fileId: post.video_note.file_id, size: post.video_note.file_size };
  if (post.document) return { kind: "document", fileId: post.document.file_id, fileName: post.document.file_name, size: post.document.file_size };
  return null;
}

/** One normalised channel_post, as stored in the pending queue while an
 *  album is still arriving. Only the fields the forward needs are kept. */
export interface NormalizedPost {
  messageId: number;
  updateId: number;
  text: string; // caption ?? text
  media: { kind: "photo" | "audio" | "video" | "document"; fileId: string; fileName?: string; size?: number; title?: string; performer?: string } | null;
  groupId?: string;
  replyMarkup?: { inline_keyboard?: { text: string; url: string }[][] };
}

export type PendingEntry =
  | { type: "single"; post: NormalizedPost }
  | { type: "group"; groupId: string; items: NormalizedPost[]; createdAt: number; lastSeenAt: number };

export function normalizeChannelPost(post: NonNullable<TelegramUpdate["channel_post"]>, updateId: number): NormalizedPost {
  return {
    messageId: post.message_id,
    updateId,
    text: post.caption ?? post.text ?? "",
    media: mediaOf(post),
    groupId: post.media_group_id,
    replyMarkup: post.reply_markup,
  };
}

/** Download a Telegram file via getFile + file path. Returns null on ANY failure. */
export async function downloadTelegramFile(token: string, fileId: string, timeoutMs: number): Promise<Uint8Array | null> {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    const info = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`, { signal: ctrl.signal });
    const infoJson: any = await info.json().catch(() => null);
    clearTimeout(t);
    const path = infoJson?.result?.file_path;
    if (!path) return null;
    const ctrl2 = new AbortController();
    const t2 = setTimeout(() => ctrl2.abort(), timeoutMs);
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, { signal: ctrl2.signal });
    clearTimeout(t2);
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  } catch {
    return null;
  }
}
