/*
  Clears demo pollution from a demo database: every closed market and every market that has a finished round
  (with rounds, bets, settlements), all bets on the markets that stay, every demo account and its ledger. The markets
  that stay are open coins on their first, still open round. Backs the database up first. Demo mode only.
  node scripts/clean-demo.ts
*/
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { purgeMarket } from "./demo-lib.ts";

if (config.escrowMode !== "demo") throw new Error("clean-demo only runs in demo mode");
const db = openDb(config.dbPath);
db.prepare("vacuum into ?").run(config.dbPath + ".bak-preclean-" + new Date().toISOString().replace(/[:.]/g, "-"));
const closed = db.prepare("select id from markets m where status = 'closed' or exists (select 1 from rounds r where r.market_id = m.id and r.status != 'open')").all() as { id: string }[];
for (const m of closed) purgeMarket(db, m.id);
/* open markets: drop their bets, rounds go back to a clean round with no bets */
db.exec("delete from payout_holds; delete from round_fees where round_id in (select id from rounds where status = 'open'); delete from bets;");
db.exec("delete from users; delete from ledger;");
db.exec("delete from wallet_checks; delete from wallet_blocks where source != 'manual'");
console.log(`purged ${closed.length} markets; ${(db.prepare("select count(*) n from markets").get() as { n: number }).n} open markets remain`);
