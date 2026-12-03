/*
  Live $WPM price, cached on the server for 30 seconds.
  Jupiter Price API v3 first, DexScreener as a fallback. No mint means no price.
  Nothing here invents a number: a failed or empty response is null.
*/
import { config } from "../config.ts";
import { isSolanaAddress } from "../lib/base58.ts";

const TTL_MS = 30_000;
const UA = { "user-agent": "wpm-price/1.0", accept: "application/json" };

export type PriceCache = { mint: string; priceUsd: number; at: number };

let cache: PriceCache | null = null;
let inflight: Promise<number | null> | null = null;
let fetcher: typeof fetch = globalThis.fetch.bind(globalThis);

export function setPriceFetch(fn: typeof fetch | null) {
  fetcher = fn ?? globalThis.fetch.bind(globalThis);
}

export function resetPriceCache() {
  cache = null;
  inflight = null;
}

export function cachedWpmPrice(): number | null {
  if (!config.wpmMint || !cache || cache.mint !== config.wpmMint) return null;
  return cache.priceUsd;
}

export function cachedWpmPriceAt(): number | null {
  if (cachedWpmPrice() == null) return null;
  return cache!.at;
}

function setCache(mint: string, priceUsd: number) {
  cache = { mint, priceUsd, at: Date.now() };
}

async function fromJupiter(mint: string): Promise<number | null> {
  const res = await fetcher(`https://api.jup.ag/price/v3?ids=${encodeURIComponent(mint)}`, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const j = await res.json() as Record<string, { usdPrice?: number } | undefined>;
  const n = Number(j?.[mint]?.usdPrice);
  return Number.isFinite(n) && n > 0 ? n : null;
}

async function fromDexscreener(mint: string): Promise<number | null> {
  const res = await fetcher(`https://api.dexscreener.com/tokens/v1/solana/${encodeURIComponent(mint)}`, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const pairs = await res.json() as { priceUsd?: string | number; liquidity?: { usd?: number } }[];
  if (!Array.isArray(pairs) || !pairs.length) return null;
  let best: { price: number; liq: number } | null = null;
  for (const p of pairs) {
    const price = Number(p.priceUsd);
    if (!Number.isFinite(price) || price <= 0) continue;
    const liq = Number(p.liquidity?.usd ?? 0);
    if (!best || liq > best.liq) best = { price, liq };
  }
  return best?.price ?? null;
}

async function fetchPrice(mint: string): Promise<number | null> {
  try {
    const jup = await fromJupiter(mint);
    if (jup != null) { setCache(mint, jup); return jup; }
  } catch { /* try the fallback */ }
  try {
    const dex = await fromDexscreener(mint);
    if (dex != null) { setCache(mint, dex); return dex; }
  } catch { /* no live price */ }
  return cache && cache.mint === mint ? cache.priceUsd : null;
}

export async function getWpmPriceUsd(): Promise<number | null> {
  const mint = config.wpmMint;
  if (!mint || !isSolanaAddress(mint)) {
    cache = null;
    return null;
  }
  if (cache && cache.mint === mint && Date.now() - cache.at < TTL_MS) return cache.priceUsd;
  if (inflight) return inflight;
  inflight = fetchPrice(mint).finally(() => { inflight = null; });
  return inflight;
}

export function formatUsd(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n === 0) return "$0.00";
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return "$" + (m >= 10 ? m.toFixed(0) : m.toFixed(1).replace(/\.0$/, "")) + "M";
  }
  if (n >= 10_000) return "$" + Math.round(n).toLocaleString("en-US");
  if (n >= 1) return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (n >= 0.01) return "$" + n.toFixed(2);
  if (n >= 0.0001) return "$" + n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  return "<$0.0001";
}

function shortAmt(n: number): string {
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, "") + "K";
  return Math.floor(n).toLocaleString("en-US");
}

/* "about $12.40" when a live price exists. Never invents a USD figure. */
export function aboutUsd(amount: number, priceUsd: number | null): string {
  if (priceUsd == null || !Number.isFinite(priceUsd) || priceUsd <= 0 || !Number.isFinite(amount)) return "";
  const u = formatUsd(amount * priceUsd);
  return u ? "about " + u : "";
}

/* shown next to an amount in the UI. No mint means no number, just the launch note. */
export function usdHint(amount: number, priceUsd: number | null, mintSet: boolean): string {
  if (!mintSet) return "USD shows at launch";
  return aboutUsd(amount, priceUsd);
}

/* "250 $WPM" or "250 $WPM (about $12.40)" when a live price exists. Never invents a USD figure. */
export function wpmWithUsd(amount: number, priceUsd: number | null, compact = false): string {
  const body = (compact ? shortAmt(amount) : Math.floor(amount).toLocaleString("en-US")) + " $WPM";
  const u = aboutUsd(amount, priceUsd);
  return u ? `${body} (${u})` : body;
}
