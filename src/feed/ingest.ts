import type { DB } from "../db.ts";
import { setMeta } from "../db.ts";
import { config } from "../config.ts";
import { getMarket, closeIfDead, closeIfOffFilters, createMarket, evictWeakest, openMarkets, updateMarketStats, updateMarketQuality, applyQualityFail } from "../markets/service.ts";
import type { Escrow } from "../escrow/index.ts";
import { dexStats, fetchGraduated, pickNew } from "./graduated.ts";
import { emptyQuality, fetchQuality, feesToMcap, getSolUsd, qualityFail, qualityReasonText, type Quality } from "./quality.ts";

export async function ingestOnce(db: DB, escrow: Escrow) {
  const { coins, source, error } = await fetchGraduated();
  const fresh = pickNew(coins);
  const open = openMarkets(db);
  const solUsd = await getSolUsd();
  const quality = new Map<string, Quality>();
  for (const g of fresh) {
    if (g.source === "jupiter" && (g.feesSol != null || g.priceChange24h != null || g.priceChange1h != null)) {
      quality.set(g.mint, {
        mint: g.mint, feesSol: g.feesSol ?? null, mcapUsd: g.mcapUsd, liqUsd: g.liqUsd,
        priceChange1h: g.priceChange1h ?? null, priceChange6h: g.priceChange6h ?? null,
        priceChange24h: g.priceChange24h ?? null, liqChange1h: g.liqChange1h ?? null, fetched: true,
      });
    }
  }
  const need = [...new Set([...fresh.map((g) => g.mint), ...open.map((m) => m.id)])].filter((id) => !quality.has(id));
  if (need.length) for (const [id, q] of await fetchQuality(need)) quality.set(id, q);
  let room = Math.max(0, config.feed.maxOpenMarkets - open.length);
  const added: string[] = [];
  const evicted: string[] = [];
  const rejected: string[] = [];
  for (const g of fresh) {
    const fail = qualityFail(quality.get(g.mint) ?? emptyQuality(g.mint), solUsd);
    if (fail) { rejected.push(`${g.symbol} ${fail}`); continue; }
    if (room <= 0) {
      /* full board: only a clearly stronger coin gets in, by replacing the weakest idle market (at most 3 a pass) */
      if (evicted.length >= 3 || openMarkets(db).some((m) => m.id === g.mint) || !g.liqUsd) continue;
      const out = evictWeakest(db, escrow, g.liqUsd);
      if (!out) continue;
      evicted.push(out); room++;
    }
    const ok = createMarket(db, {
      mint: g.mint, symbol: g.symbol, name: g.name, imageUrl: g.image, launchpad: g.launchpad, pool: g.pool,
      graduatedAt: g.graduatedAt, mcapUsd: g.mcapUsd, liqUsd: g.liqUsd, source: g.source,
    });
    if (ok) { added.push(`${g.symbol} ${g.mint}`); room--; }
  }
  const stats = await dexStats(openMarkets(db).map((m) => m.id));
  for (const [mint, s] of stats) updateMarketStats(db, mint, s.mcap, s.liq, s.vol24);
  /* a coin that is too old, or that fell out of the live cap/liquidity filters, closes and refunds the open round. Age does not need a stats refresh. */
  const closed: string[] = [];
  const hidden: string[] = [];
  for (const m of openMarkets(db)) if (closeIfOffFilters(db, escrow, m) || (stats.has(m.id) && closeIfDead(db, escrow, getMarket(db, m.id)!))) closed.push(`${m.symbol} ${m.id}`);
  for (const m of openMarkets(db)) {
    const q = quality.get(m.id);
    if (!q?.fetched) continue;
    const fail = qualityFail(q, solUsd);
    updateMarketQuality(db, m.id, {
      feesSol: q.feesSol, feesToMcap: feesToMcap(q.feesSol, q.mcapUsd ?? m.mcap_usd, solUsd),
      priceChange1h: q.priceChange1h, priceChange24h: q.priceChange24h, liqChange1h: q.liqChange1h, fail,
    });
    if (!fail) continue;
    const how = applyQualityFail(db, escrow, getMarket(db, m.id)!, qualityReasonText(fail));
    (how === "closed" ? closed : hidden).push(`${m.symbol} ${fail}`);
  }
  const res = { at: Date.now(), source, error, seen: coins.length, eligible: fresh.length, added, closed, evicted, rejected, hidden };
  setMeta(db, "feed_last", res);
  return res;
}
