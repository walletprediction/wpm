import type { DB } from "../db.ts";
import { setMeta } from "../db.ts";
import { config } from "../config.ts";
import { getMarket, closeIfDead, closeIfOffFilters, createMarket, evictWeakest, openMarkets, updateMarketStats } from "../markets/service.ts";
import type { Escrow } from "../escrow/index.ts";
import { dexStats, fetchGraduated, pickNew } from "./graduated.ts";

export async function ingestOnce(db: DB, escrow: Escrow) {
  const { coins, source, error } = await fetchGraduated();
  const fresh = pickNew(coins);
  const open = openMarkets(db);
  let room = Math.max(0, config.feed.maxOpenMarkets - open.length);
  const added: string[] = [];
  const evicted: string[] = [];
  for (const g of fresh) {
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
  for (const m of openMarkets(db)) if (closeIfOffFilters(db, escrow, m) || (stats.has(m.id) && closeIfDead(db, escrow, getMarket(db, m.id)!))) closed.push(`${m.symbol} ${m.id}`);
  const res = { at: Date.now(), source, error, seen: coins.length, eligible: fresh.length, added, closed, evicted };
  setMeta(db, "feed_last", res);
  return res;
}
