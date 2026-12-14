// Small crypto helpers for OAuth 2.1. Web Crypto works in Workers, in Node 22
// and in the local dev server, so one implementation covers all three.

const encoder = new TextEncoder();

export function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32) {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return b64url(buffer);
}

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(value)));
  return hex(digest);
}

// PKCE S256: BASE64URL(SHA256(verifier)), no padding.
export async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(verifier)));
  return b64url(new Uint8Array(digest));
}

export async function hmacHex(key, value) {
  const imported = await crypto.subtle.importKey(
    "raw",
    encoder.encode(String(key)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", imported, encoder.encode(String(value))));
}

export function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

// Passwords are compared as hashes, so the compare does not leak the length.
export async function passwordMatches(given, expected) {
  if (!given || !expected) return false;
  return safeEqual(await sha256Hex(`password:${given}`), await sha256Hex(`password:${expected}`));
}
