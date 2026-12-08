// Watch buttons + link-finder + channel footer.
// Rules from the user's live bot (کتابخوانی معنوی), verified 2026-12-06:
//  - Telegram + Bale ONLY (Rubika/Eitaa have no inline buttons in this panel).
//  - One watch button per video link, in post order, max 4:
//    Aparat «📺 تماشای ویدیو در آپارات», YouTube «▶️ تماشای ویدیو در یوتیوب»,
//    Instagram video «📸 تماشای ویدیو در اینستاگرام», Instagram profile
//    «📸 صفحه اینستاگرام ما», live «🔴 تماشای لایو در …».
//    Website «🛍️ اینلایت شاپ» for inlightshops.com links (added 2026-12-08:
//    the shop site is a website, but it gets a button like the video links).
//    Raw link + linked text removed from post text; other formatting kept.
//    Aparat playlists and non-video links get NO button.
//  - Link-finder: a post with NO watch button gets ONE «🔎 لینک‌یاب …»
//    button, never next to watch buttons.
//  - Guards: if text names a video platform but no link is extracted, leave
//    the post completely untouched; if a post already has buttons, the
//    link-finder never replaces them.
//  - If a Telegram post already carries its OWN inline buttons, mirror them
//    verbatim to Bale and do not add panel buttons; the self-audit skips them.
//  - Channel footer: every post ends with its own channel's link, exactly
//    once, in ANY form (full URL, scheme-less, http, or @handle — normalised
//    in place; links to specific posts are left untouched).

export interface WatchButton { text: string; url: string }

const PLATFORM_NAMES = ["آپارات", "aparat", "یوتیوب", "youtube", "اینستاگرام", "instagram", "لایو", "live"];

export function extractWatchButtons(text: string): { buttons: WatchButton[]; cleanedText: string; blocked: boolean } {
  const links = [...text.matchAll(/https?:\/\/[^\s)>\]]+/g)].map((m) => m[0]);
  const mentionsPlatform = PLATFORM_NAMES.some((p) => text.toLowerCase().includes(p));
  const buttons: WatchButton[] = [];
  let cleaned = text;
  for (const url of links) {
    if (buttons.length >= 4) break;
    const u = url.toLowerCase();
    let label: string | null = null;
    if (u.includes("aparat.com/v/") || u.includes("aparat.com/w/")) label = "📺 تماشای ویدیو در آپارات";
    else if (u.includes("youtube.com/watch") || u.includes("youtu.be/")) label = "▶️ تماشای ویدیو در یوتیوب";
    else if (u.includes("instagram.com/reel") || u.includes("instagram.com/p/")) label = "📸 تماشای ویدیو در اینستاگرام";
    else if (u.includes("instagram.com/")) label = "📸 صفحه اینستاگرام ما";
    else if (u.includes("inlightshops.com")) label = "🛍️ اینلایت شاپ";
    else if (u.includes("live") || u.includes("لایو")) {
      // «🔴 تماشای لایو در …» — platform name from the link's host.
      label = u.includes("aparat.com") ? "🔴 تماشای لایو در آپارات"
        : u.includes("youtube.com") || u.includes("youtu.be") ? "🔴 تماشای لایو در یوتیوب"
        : u.includes("instagram.com") ? "🔴 تماشای لایو در اینستاگرام"
        : "🔴 تماشای لایو";
    }
    if (!label) continue; // playlists + non-video links: no button
    buttons.push({ text: label, url });
    cleaned = cleaned.replace(url, "").replace(/[ \t]*\n[ \t]*\n/g, "\n\n").trim();
  }
  // Guard: platform named but no link extracted → leave the post untouched.
  if (mentionsPlatform && buttons.length === 0) return { buttons: [], cleanedText: text, blocked: true };
  return { buttons, cleanedText: cleaned, blocked: false };
}

/** Normalise any form of a channel address to the canonical link, once.
 *  BUG FIX (2026-12-08): the old second replace `(?:https?://)?host` also
 *  matched the `https://host` prefix of the canonical link the first
 *  replace had just inserted, corrupting it to
 *  `https://t.me/spiritual_mind/spiritual_mind`. The bare-host replace now
 *  requires the host NOT to be followed by `/`, so an inserted canonical
 *  link is never touched again. Links to specific posts (…/12345) are
 *  left untouched, as before. */
export function applyChannelFooter(text: string, canonicalLink: string, handle: string): string {
  if (!canonicalLink) return text;
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const host = canonicalLink.replace(/^https?:\/\//, "").split("/")[0];
  const h = handle.replace(/^@/, "");
  let out = text
    // Full channel URL in any form (http/https, www) — but NOT a post link (/12345).
    .replace(new RegExp(`https?://(?:www\\.)?${esc(host)}/[^\\s]*`, "g"), (m) => {
      // A link to a specific post (…/6597) is left untouched; a plain
      // channel link (…/spiritual_mind) is normalised to the canonical one.
      return /\/\d/.test(m) ? m : canonicalLink;
    })
    // Scheme-less channel address (t.me/spiritual_mind) — also a post link
    // (…/6597) is left untouched. The (^|\s) anchor keeps this from ever
    // matching inside a canonical link inserted above (preceded by "//").
    .replace(new RegExp(`(^|\\s)${esc(host)}/[^\\s]*`, "g"), (m, pre) => (/\/\d/.test(m) ? m : pre + canonicalLink))
    // Bare host (with or without scheme), NOT followed by "/" — so the
    // canonical link inserted above is never matched again.
    .replace(new RegExp(`(?:https?://)?${esc(host)}(?!/)`, "g"), canonicalLink);
  // @handle → canonical link (exact handle only; @spiritual_mind must not
  // match inside @spiritual_mind1).
  if (h) out = out.replace(new RegExp(`@${esc(h)}(?![A-Za-z0-9_])`, "g"), canonicalLink);
  // Dedupe: keep only the last occurrence (the footer).
  const parts = out.split(canonicalLink);
  if (parts.length > 2) out = parts.slice(0, -1).join("").replace(/\s+$/, "") + "\n\n" + canonicalLink;
  if (!out.includes(canonicalLink)) out = out.replace(/\s+$/, "") + "\n\n" + canonicalLink;
  return out;
}

/** Build the per-platform text: buttons (TG/Bale), link-finder, footer, Eitaa credit line. */
export function buildPlatformText(opts: {
  platform: string; text: string; footerLink: string; footerHandle: string;
  linkFinderUrl?: string; linkFinderLabel?: string;
  ownButtons?: WatchButton[]; // mirrored Telegram buttons (Bale)
  audioCredit?: string; // "🎵 علی مقدم - <title>" — Eitaa artist line (EitaaYar has no artist param)
}): { text: string; buttons: WatchButton[] } {
  let text = opts.text;
  let buttons: WatchButton[] = [];
  if (opts.platform === "telegram" || opts.platform === "bale") {
    if (opts.ownButtons?.length) {
      buttons = opts.ownButtons; // mirror verbatim; no panel buttons, no audit touch
    } else {
      const { buttons: wb, cleanedText, blocked } = extractWatchButtons(text);
      if (!blocked) {
        text = cleanedText;
        buttons = wb;
        if (buttons.length === 0 && opts.linkFinderUrl) {
          buttons = [{ text: opts.linkFinderLabel ?? "🔎 لینک‌یاب کانال کتابخوانی معنوی", url: opts.linkFinderUrl }];
        }
      }
    }
  }
  if (opts.platform === "eitaa" && opts.audioCredit) {
    text = `${opts.audioCredit}\n${text}`; // Eitaa always shows the caption, so the artist is always visible
  }
  text = applyChannelFooter(text, opts.footerLink, opts.footerHandle);
  return { text, buttons };
}
