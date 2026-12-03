/*
  Graduated coin feed. A coin "graduates" when its launchpad bonding curve completes and it
  moves to an AMM pool. Every new graduation that passes the filters becomes one market.

  Primary source: Jupiter datapi gems, graduated bucket (pump.fun, letsbonk, meteora dbc and more,
  with the exact graduation time). Fallback: pump.fun's public coin list (complete=true).
  DexScreener refreshes market cap and liquidity for open markets.
*/
import { config } from "../config.ts";

export type Graduated = {
  mint: string; symbol: string; name: string; image: string | null; launchpad: string | null;
  pool: string | null; graduatedAt: number; mcapUsd: number | null; liqUsd: number | null; source: string; sus?: boolean;
  feesSol?: number | null; priceChange1h?: number | null; priceChange6h?: number | null; priceChange24h?: number | null; liqChange1h?: number | null;
};

const UA = { "user-agent": "wpm-feed/1.0", accept: "application/json" };

export async function fromJupiter(): Promise<Graduated[]> {
  const res = await fetch("https://datapi.jup.ag/v1/pools/gems", {
    method: "POST",
    headers: { ...UA, "content-type": "application/json" },
    body: JSON.stringify({ graduated: { timeframe: "24h", minMcap: config.feed.minMcapUsd, minLiquidity: config.feed.minLiquidityUsd } }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`jupiter gems ${res.status}`);
  const j = await res.json() as any;
  return (j?.graduated?.pools ?? []).map((p: any) => {
    const b = p.baseAsset ?? {};
    return {
      mint: b.id, symbol: String(b.symbol ?? "").trim(), name: String(b.name ?? "").trim(), image: b.icon ?? null,
      launchpad: b.launchpad ?? null, pool: b.graduatedPool ?? p.id ?? null,
      graduatedAt: Date.parse(b.graduatedAt ?? p.createdAt), mcapUsd: b.mcap ?? b.fdv ?? null, liqUsd: p.liquidity ?? b.liquidity ?? null,
      source: "jupiter", sus: !!b.audit?.isSus,
      feesSol: Number.isFinite(Number(b.fees)) ? Number(b.fees) : null,
      priceChange1h: Number.isFinite(Number(b.stats1h?.priceChange)) ? Number(b.stats1h.priceChange) : null,
      priceChange6h: Number.isFinite(Number(b.stats6h?.priceChange)) ? Number(b.stats6h.priceChange) : null,
      priceChange24h: Number.isFinite(Number(b.stats24h?.priceChange)) ? Number(b.stats24h.priceChange) : null,
      liqChange1h: Number.isFinite(Number(b.stats1h?.liquidityChange)) ? Number(b.stats1h.liquidityChange) : null,
    } as Graduated;
  }).filter((g: Graduated) => g.mint && g.symbol && Number.isFinite(g.graduatedAt));
}

export async function fromPumpFun(): Promise<Graduated[]> {
  const url = "https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=last_trade_timestamp&order=DESC&includeNsfw=false&complete=true";
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`pump.fun ${res.status}`);
  const list = await res.json() as any[];
  /* pump.fun does not expose the graduation time here, so the last curve trade (marked_timestamp) is used when present */
  return list.filter((c) => c.complete && !c.is_banned).map((c) => ({
    mint: c.mint, symbol: String(c.symbol ?? "").trim(), name: String(c.name ?? "").trim(), image: c.image_uri ?? null,
    launchpad: "pump.fun", pool: c.pump_swap_pool ?? c.pool_address ?? null,
    graduatedAt: Number(c.marked_timestamp || c.king_of_the_hill_timestamp || c.created_timestamp),
    mcapUsd: c.usd_market_cap ?? null, liqUsd: c.canonical_pool_liquidity_usd ?? null, source: "pump.fun",
  }));
}

export async function dexStats(mints: string[]): Promise<Map<string, { mcap: number | null; liq: number | null; image: string | null; vol24: number | null }>> {
  const out = new Map<string, { mcap: number | null; liq: number | null; image: string | null; vol24: number | null }>();
  const vols = new Map<string, number>();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    try {
      const res = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${chunk.join(",")}`, { headers: UA, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const pairs = await res.json() as any[];
      for (const p of pairs) {
        const m = p.baseToken?.address; if (!m) continue;
        const prev = out.get(m);
        const liq = p.liquidity?.usd ?? null;
        const v = Number(p.volume?.h24);
        if (Number.isFinite(v)) vols.set(m, (vols.get(m) ?? 0) + v); /* 24h volume across every pool of the coin */
        if (!prev || (liq ?? 0) > (prev.liq ?? 0)) out.set(m, { mcap: p.marketCap ?? p.fdv ?? null, liq, image: p.info?.imageUrl ?? null, vol24: null });
      }
    } catch { /* stats are optional */ }
  }
  for (const [m, v] of vols) { const o = out.get(m); if (o) o.vol24 = v; }
  return out;
}

export function saneCap(mcap: number | null | undefined, liq: number | null | undefined): boolean {
  if (!mcap || !liq) return true;
  return mcap / liq <= config.feed.maxMcapToLiq;
}

export function pickNew(list: Graduated[], now = Date.now()): Graduated[] {
  const seen = new Set<string>();
  return list
    .filter((g) => now - g.graduatedAt <= config.feed.maxAgeMin * 60_000)
    .filter((g) => (g.mcapUsd ?? 0) >= config.feed.minMcapUsd && (g.liqUsd ?? 0) >= config.feed.minLiquidityUsd)
    .filter((g) => saneCap(g.mcapUsd, g.liqUsd))
    .filter((g) => !(process.env.FEED_SKIP_SUS === "1" && g.sus))
    .filter((g) => (seen.has(g.mint) ? false : (seen.add(g.mint), true)))
    .sort((a, b) => b.graduatedAt - a.graduatedAt);
}

export async function fetchGraduated(): Promise<{ coins: Graduated[]; source: string; error?: string }> {
  try { return { coins: await fromJupiter(), source: "jupiter" }; }
  catch (e) {
    try { return { coins: await fromPumpFun(), source: "pump.fun", error: String(e) }; }
    catch (e2) { return { coins: [], source: "none", error: `${e}; ${e2}` }; }
  }
}
