import { randomBytes } from "node:crypto";
import type { DB } from "../src/db.ts";
import { tx } from "../src/db.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { currentRound, toUnits } from "../src/markets/service.ts";

/* a random 32 byte address for a demo bettor (no private key exists for it) */
export function demoWallet(): string {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + randomBytes(32).toString("hex")), s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  return s;
}

/* a demo bet on the open round with a chosen time, going through the same ledger as a real demo bet */
export function demoBet(db: DB, escrow: DemoEscrow, wallet: string, market: string, kol: string, wpm: number, at: number) {
  return tx(db, () => {
    escrow.ensureAccount(wallet);
    const amount = toUnits(wpm);
    const round = currentRound(db, market);
    if (!round) throw new Error("no open round on " + market);
    const r = db.prepare("insert into bets(market_id, round_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?, ?)").run(market, round.id, wallet, kol, amount, at);
    escrow.debit(wallet, amount, `bet ${r.lastInsertRowid} ${market} ${kol}`);
    return Number(r.lastInsertRowid);
  });
}

/* removes a market and everything that hangs off it. Demo and replay data only; real settled rounds are never purged by the app. */
export function purgeMarket(db: DB, id: string) {
  tx(db, () => {
    db.prepare("delete from payout_holds where round_id in (select id from rounds where market_id = ?)").run(id);
    db.prepare("delete from settlements where market_id = ?").run(id);
    for (const t of ["round_fees", "bets", "market_buyers", "ata_watch", "rounds"]) db.prepare(`delete from ${t} where market_id = ?`).run(id);
    db.prepare("delete from seen_buys where mint = ?").run(id);
    db.prepare("delete from markets where id = ?").run(id);
  });
}
