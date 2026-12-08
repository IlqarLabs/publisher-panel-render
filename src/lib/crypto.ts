// Per-user token encryption + password hashing (WebCrypto, Workers-safe).
// Tokens are NEVER stored in plaintext and NEVER committed to git.
// TOKEN_KEY is a base64 32-byte secret set via `wrangler secret put TOKEN_KEY`.

export async function importTokenKey(b64: string): Promise<CryptoKey> {
  const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptToken(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(plaintext));
  const out = new Uint8Array(12 + data.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(data), 12);
  return btoa(String.fromCharCode(...out));
}

export async function decryptToken(key: CryptoKey, enc: string): Promise<string> {
  const bytes = Uint8Array.from(atob(enc), (c) => c.charCodeAt(0));
  const data = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
  return new TextDecoder().decode(data);
}

// Passwords: PBKDF2-SHA256, 100k iterations — Cloudflare Workers WebCrypto
// rejects iteration counts above 100,000 (NotSupportedError), so 200k broke
// every login/setup with a 500. v1 single-owner login only.
export async function hashPassword(password: string, saltB64: string): Promise<string> {
  const salt = Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100_000, hash: "SHA-256" }, key, 256);
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

export function newSalt(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

// Signed session cookie: HMAC-SHA256(user_id + exp, SESSION_SECRET).
export async function signSession(secret: string, userId: string, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const msg = `${userId}.${exp}`;
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg));
  return `${msg}.${btoa(String.fromCharCode(...new Uint8Array(sig)))}`;
}

export async function verifySession(secret: string, cookie: string): Promise<string | null> {
  const parts = cookie.split(".");
  if (parts.length !== 3) return null;
  const [userId, expStr, sig] = parts;
  if (Date.now() > Number(expStr) * 1000) return null;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("HMAC", key, Uint8Array.from(atob(sig), (c) => c.charCodeAt(0)), new TextEncoder().encode(`${userId}.${expStr}`));
  return ok ? userId : null;
}
