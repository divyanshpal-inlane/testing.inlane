/**
 * A random UUID v4.
 *
 * `crypto.randomUUID()` exists only in a *secure context* (HTTPS, or
 * localhost). It is `undefined` when the app is opened over plain HTTP on a
 * network address — which is exactly how a dev or staging build is often
 * reached (Vite `--host`, a LAN IP, an internal domain). Calling it then
 * throws "crypto.randomUUID is not a function".
 *
 * These ids are not secrets: they group rows (a booking batch), label a
 * learning session, or tag an analytics event. Any sufficiently unique string
 * works, so fall back to a hand-rolled v4 when the native one is missing.
 */
export function uuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();

  // RFC 4122 v4 from random bytes, with a Math.random fallback for the rare
  // environment that also lacks getRandomValues.
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex
    .slice(6, 8)
    .join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}`;
}
