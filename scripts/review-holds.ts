/*
  Local review tool for held payouts, wallet blocks and the active flag on kols. Runs on the box against the database
  file; there is deliberately no HTTP route for any of this.

    node scripts/review-holds.ts list                       held payouts waiting for a decision
    node scripts/review-holds.ts show <id>                  one hold with the wallet's check and bets
    node scripts/review-holds.ts release <id> [note]        pay it as it would have been
    node scripts/review-holds.ts reject <id> [note]         refund the stake, forfeit the winnings, block the wallet
    node scripts/review-holds.ts block <wallet> [reason]    add a wallet to the block list
    node scripts/review-holds.ts unblock <wallet>
    node scripts/review-holds.ts kol <kol id> on|off        put a listed wallet in or out of play
*/
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { makeEscrow } from "../src/escrow/index.ts";
import * as q from "../src/db/queries.ts";
import { releaseHold, rejectHold, fromUnits } from "../src/markets/service.ts";
import { isSolanaAddress } from "../src/lib/base58.ts";

const db = openDb(config.dbPath);
const [cmd, a, ...rest] = process.argv.slice(2);
const note = rest.join(" ");
const fmt = (u: number) => fromUnits(u).toLocaleString("en-US");

if (cmd === "list") {
  const rows = q.heldPayouts(db);
  if (!rows.length) console.log("nothing held");
  for (const h of rows) console.log(`#${h.id}  ${h.wallet}  ${fmt(h.amount)} $WPM (stake ${fmt(h.stake)})  ${h.reason}  ${new Date(h.created_at).toLocaleString("en-US")}`);
  console.log(`held total ${fmt(q.heldTotal(db))} $WPM`);
} else if (cmd === "show" && a) {
  const h = q.getHold(db, Number(a));
  if (!h) { console.log("no such hold"); process.exit(1); }
  console.log(h);
  console.log("check", q.getWalletCheck(db, h.wallet));
  console.log("block", q.getWalletBlock(db, h.wallet) ?? null);
  console.table(db.prepare("select id, round_id, kol, amount, placed_at, status, payout from bets where wallet = ? order by id desc limit 20").all(h.wallet));
} else if (cmd === "release" && a) {
  console.log(releaseHold(db, makeEscrow(db), Number(a), note) ?? "not held (already decided or unknown)");
} else if (cmd === "reject" && a) {
  console.log(rejectHold(db, makeEscrow(db), Number(a), note) ?? "not held (already decided or unknown)");
} else if (cmd === "block" && a) {
  if (!isSolanaAddress(a)) { console.log("not a Solana address"); process.exit(1); }
  q.putWalletBlock(db, a, note || "manual", "manual"); console.log("blocked", a);
} else if (cmd === "unblock" && a) {
  db.prepare("delete from wallet_blocks where wallet = ?").run(a);
  db.prepare("delete from wallet_checks where wallet = ?").run(a); console.log("unblocked, will be checked again before its next bet", a);
} else if (cmd === "kol" && a && (rest[0] === "on" || rest[0] === "off")) {
  q.setKolActive(db, a, rest[0] === "on"); console.log(a, rest[0]);
} else {
  console.log("usage: list | show <id> | release <id> [note] | reject <id> [note] | block <wallet> [reason] | unblock <wallet> | kol <id> on|off");
  process.exit(1);
}
