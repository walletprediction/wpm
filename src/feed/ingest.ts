import type { DB } from "../db.ts";
import { setMeta } from "../db.ts";
import { config } from "../config.ts";
import { createMarket, openMarkets, updateMarketStats } from "../markets/service.ts";
import { dexStats, fetchGraduated, pickNew } from "./graduated.ts";

export async function ingestOnce(db: DB) {
  const { coins, source, error } = await fetchGraduated();
  const fresh = pickNew(coins);
  const open = openMarkets(db);
  let room = Math.max(0, config.feed.maxOpenMarkets - open.length);
  const added: string[] = [];
  for (const g of fresh) {
    if (room <= 0) break;
    const ok = createMarket(db, {
      mint: g.mint, symbol: g.symbol, name: g.name, imageUrl: g.image, launchpad: g.launchpad, pool: g.pool,
      graduatedAt: g.graduatedAt, mcapUsd: g.mcapUsd, liqUsd: g.liqUsd, source: g.source,
    });
    if (ok) { added.push(`${g.symbol} ${g.mint}`); room--; }
  }
  const stats = await dexStats(openMarkets(db).map((m) => m.id));
  for (const [mint, s] of stats) updateMarketStats(db, mint, s.mcap, s.liq);
  const res = { at: Date.now(), source, error, seen: coins.length, eligible: fresh.length, added };
  setMeta(db, "feed_last", res);
  return res;
}
