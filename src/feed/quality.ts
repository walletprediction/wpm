/*
  Real-coin quality. Jupiter's pool `baseAsset.fees` is in SOL and is a proxy for
  global fees paid (the same kind of signal Axiom surfaces). A coin needs at least
  minFeesSol of fees, and its fees/mcap ratio must also clear the floor when we
  can compute it. Coins with almost no fees and a huge cap, or a chart that has
  already crashed, do not get a market.
  Nothing here invents a figure: a missing field is unknown, not zero, except a
  present fees value of 0 which means no fees have been paid.
*/
import { config } from "../config.ts";
import { isSolanaAddress } from "../lib/base58.ts";

const UA = { "user-agent": "wpm-feed/1.0", accept: "application/json" };
const SOL_MINT = "So11111111111111111111111111111111111111112";

export type Quality = {
  mint: string;
  feesSol: number | null;
  mcapUsd: number | null;
  liqUsd: number | null;
  priceChange1h: number | null;
  priceChange6h: number | null;
  priceChange24h: number | null;
  liqChange1h: number | null;
  fetched: boolean;
};

export type QualityFail = "fees" | "crash" | "drain";

export const emptyQuality = (mint: string): Quality => ({
  mint, feesSol: null, mcapUsd: null, liqUsd: null,
  priceChange1h: null, priceChange6h: null, priceChange24h: null, liqChange1h: null, fetched: false,
});

function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function parsePool(p: any, mint?: string): Quality | null {
  const b = p?.baseAsset ?? {};
  const id = String(b.id ?? mint ?? "");
  if (!id) return null;
  return {
    mint: id,
    feesSol: num(b.fees),
    mcapUsd: num(b.mcap ?? b.fdv),
    liqUsd: num(p.liquidity ?? b.liquidity),
    priceChange1h: num(b.stats1h?.priceChange),
    priceChange6h: num(b.stats6h?.priceChange),
    priceChange24h: num(b.stats24h?.priceChange),
    liqChange1h: num(b.stats1h?.liquidityChange),
    fetched: true,
  };
}

export function feesToMcap(feesSol: number | null, mcapUsd: number | null, solUsd: number | null): number | null {
  if (feesSol == null || mcapUsd == null || mcapUsd <= 0 || solUsd == null || solUsd <= 0) return null;
  return (feesSol * solUsd) / mcapUsd;
}

/* null means the coin passes, or that we do not yet know enough to fail it. */
export function qualityFail(q: Quality, solUsd: number | null, rules = config.feed): QualityFail | null {
  if (!q.fetched) return null;
  const hour = q.priceChange1h;
  if (hour != null && hour <= -rules.maxHourDropPct) return "crash";
  for (const n of [q.priceChange24h, q.priceChange6h]) {
    if (n != null && n <= -rules.maxDrawdownPct) return "crash";
  }
  if (q.liqChange1h != null && q.liqChange1h <= -rules.maxHourLiqDropPct) return "drain";
  const fees = q.feesSol;
  if (fees == null) return "fees";
  /* minFeesSol is a hard floor: a coin under it fails even if its fees/mcap ratio would pass. */
  if (fees < rules.minFeesSol) return "fees";
  /* the ratio is an extra requirement on top of the floor, when we have the numbers to check it. */
  const ratio = feesToMcap(fees, q.mcapUsd, solUsd);
  if (ratio != null && ratio < rules.minFeesToMcap) return "fees";
  return null;
}

export function qualityReasonText(why: QualityFail): string {
  if (why === "crash") return "This coin's price dropped hard from its recent high, so the open round was refunded and the market closed.";
  if (why === "drain") return "This coin's liquidity dropped hard, so the open round was refunded and the market closed.";
  return "This coin has not paid enough trading fees to look like a real runner, so the open round was refunded and the market closed.";
}

let solCache: { price: number; at: number } | null = null;
let fetcher: typeof fetch = globalThis.fetch.bind(globalThis);
export function setQualityFetch(fn: typeof fetch | null) { fetcher = fn ?? globalThis.fetch.bind(globalThis); }
export function resetQualityCache() { solCache = null; }

export async function getSolUsd(): Promise<number | null> {
  if (solCache && Date.now() - solCache.at < 60_000) return solCache.price;
  try {
    const res = await fetcher(`https://api.jup.ag/price/v3?ids=${SOL_MINT}`, { headers: UA, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return solCache?.price ?? null;
    const j = await res.json() as Record<string, { usdPrice?: number } | undefined>;
    const n = Number(j?.[SOL_MINT]?.usdPrice);
    if (Number.isFinite(n) && n > 0) { solCache = { price: n, at: Date.now() }; return n; }
  } catch { /* keep the last price if we have one */ }
  return solCache?.price ?? null;
}

export async function fetchQuality(mints: string[]): Promise<Map<string, Quality>> {
  const out = new Map<string, Quality>();
  const ids = [...new Set(mints.filter((m) => isSolanaAddress(m)))];
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    try {
      const res = await fetcher(`https://datapi.jup.ag/v1/pools?assetIds=${chunk.join(",")}`, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const j = await res.json() as { pools?: any[] };
      const best = new Map<string, { q: Quality; liq: number }>();
      for (const p of j.pools ?? []) {
        const q = parsePool(p);
        if (!q) continue;
        const liq = q.liqUsd ?? 0;
        const prev = best.get(q.mint);
        if (!prev || liq > prev.liq) best.set(q.mint, { q, liq });
      }
      for (const [mint, v] of best) out.set(mint, v.q);
    } catch { /* a later pass will try again */ }
  }
  return out;
}
