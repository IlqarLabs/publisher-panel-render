// Node 22 without the DOM lib: the WebCrypto types the verbatim lib files
// (src/lib/crypto.ts) use. This file adds nothing at runtime.
type CryptoKey = import("node:crypto").webcrypto.CryptoKey;
