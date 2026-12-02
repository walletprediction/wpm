/*
  Everything that comes from outside (coin names and tickers from token feeds, image URLs) is
  untrusted text. It is cleaned once on the way in, always bound as a SQL parameter, and escaped
  again when the page draws it. None of it is ever executed, interpolated into SQL, or read as config.
*/

/* control characters, zero width characters and bidi overrides */
const BAD = /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFC]/g;

export function cleanLabel(input: unknown, max: number): string {
  if (typeof input !== "string") return "";
  return input.normalize("NFKC").replace(BAD, "").replace(/\s+/g, " ").trim().slice(0, max);
}

/* an image URL is only ever fetched by the server when it is plain https to a public host name */
export function safeImageUrl(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 500) return null;
  let u: URL;
  try { u = new URL(input); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localhost") || h === "localhost") return null;
  if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return null; /* no IP literals */
  return u.toString();
}
