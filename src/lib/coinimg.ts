/*
  Coin art. The image comes from token feeds, so it is treated as hostile: raster types only, https to a public
  host only, redirects followed by hand (two at most, each checked again), size capped. A file that passed is kept
  on disk and served from there. A coin gets a letter disc only when every source has failed, and that disc is
  never stored, so the next request tries the real sources again.
*/
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { config, ROOT } from "../config.ts";
import { safeImageUrl } from "./text.ts";

export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/* next to the database, so a redeploy on a persistent disk keeps the art */
export const IMG_CACHE = resolve(config.dbPath.startsWith(ROOT) ? resolve(ROOT, "data") : dirname(config.dbPath), "img-cache");
mkdirSync(IMG_CACHE, { recursive: true });

const UA = { "user-agent": "wpm-img/1.0" };

async function grab(url: string, hops = 0): Promise<{ buf: Buffer; type: string } | null> {
  const u = safeImageUrl(url);
  if (!u) return null;
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(10000), redirect: "manual", headers: UA });
    if (r.status >= 300 && r.status < 400 && hops < 2) {
      const loc = r.headers.get("location");
      return loc ? grab(new URL(loc, u).toString(), hops + 1) : null;
    }
    const type = (r.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!r.ok || !IMAGE_TYPES.has(type)) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length > 8 && buf.length <= 3_000_000 ? { buf, type } : null;
  } catch { return null; }
}

async function json(url: string): Promise<any> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: UA });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/* image urls to try, best first. Lookups run only when the cheaper sources failed. */
async function* sources(mint: string, feedUrl: string | null | undefined): AsyncGenerator<string> {
  if (feedUrl) yield feedUrl;
  yield `https://images.pump.fun/coin-image/${mint}?imageWidth=256&imageHeight=256`;
  yield `https://dd.dexscreener.com/ds-data/tokens/solana/${mint}.png`;
  const jup = await json(`https://lite-api.jup.ag/tokens/v2/search?query=${mint}`);
  const hit = Array.isArray(jup) ? jup.find((t: any) => t?.id === mint) : null;
  if (typeof hit?.icon === "string") yield hit.icon;
  const dex = await json(`https://api.dexscreener.com/tokens/v1/solana/${mint}`);
  const pair = Array.isArray(dex) ? dex.find((p: any) => p?.info?.imageUrl) : null;
  if (typeof pair?.info?.imageUrl === "string") yield pair.info.imageUrl;
}

export function cachedCoinImage(mint: string): { buf: Buffer; type: string } | null {
  const file = resolve(IMG_CACHE, mint);
  if (!existsSync(file) || statSync(file).size === 0) return null;
  const type = existsSync(file + ".type") ? readFileSync(file + ".type", "utf8").trim() : "image/png";
  return IMAGE_TYPES.has(type) ? { buf: readFileSync(file), type } : null;
}

const inflight = new Map<string, Promise<{ buf: Buffer; type: string } | null>>();
export function coinImage(mint: string, feedUrl: string | null | undefined): Promise<{ buf: Buffer; type: string } | null> {
  const hit = cachedCoinImage(mint);
  if (hit) return Promise.resolve(hit);
  let p = inflight.get(mint);
  if (!p) {
    p = (async () => {
      for await (const u of sources(mint, feedUrl)) {
        const img = await grab(u);
        if (img) {
          const file = resolve(IMG_CACHE, mint);
          writeFileSync(file, img.buf); writeFileSync(file + ".type", img.type);
          return img;
        }
      }
      return null;
    })().finally(() => inflight.delete(mint));
    inflight.set(mint, p);
  }
  return p;
}
