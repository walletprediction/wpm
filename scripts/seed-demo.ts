/*
  Demo only: places demo bets from throwaway addresses on the open markets so odds, charts and
  activity have something to show. Every bet goes through the normal demo ledger. Never run with ESCROW_MODE=token.
  node scripts/seed-demo.ts [bets per market, default 8]
*/
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { openMarkets } from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { demoBet, demoWallet } from "./demo-lib.ts";

if (config.escrowMode !== "demo") throw new Error("seed-demo only runs in demo mode");
const per = Number(process.argv[2] ?? 8);
const db = openDb(config.dbPath);
const escrow = new DemoEscrow(db);
const now = Date.now();
const fav = ["cupseyy", "cented7", "dior100x", "chairman_dn", "memeretire", "ga__ke", "slingoorio", "flippingprofits", "proofofely", "theunipcs"];
let n = 0;
for (const m of openMarkets(db)) {
  const span = Math.max(60_000, now - m.opened_at - 5_000);
  for (let i = 0; i < per; i++) {
    const kol = Math.random() < 0.8 ? fav[Math.floor(Math.random() ** 1.6 * fav.length)] : KOLS[Math.floor(Math.random() * KOLS.length)].id;
    const amt = [25, 50, 75, 100, 150, 250, 400, 500][Math.floor(Math.random() * 8)];
    const at = Math.min(now - 1000, m.opened_at + Math.floor(((i + Math.random()) / per) * span));
    demoBet(db, escrow, demoWallet(), m.id, kol, amt, at);
    n++;
  }
}
console.log(`placed ${n} demo bets on ${openMarkets(db).length} open markets`);
