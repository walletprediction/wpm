import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openDb, type DB } from "../src/db.ts";
import { DemoEscrow, type Escrow } from "../src/escrow/index.ts";
import {
  createMarket, placeBet, settleRound, closeMarket, marketDetail, getMarket, closeExpired, closeIfOffFilters, currentRound, getRound,
  myBets, roundResult, buyersOf, updateMarketStats, listMarkets, recentPaid, offFilterReason,
} from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { config } from "../src/config.ts";
import { Watcher } from "../src/watcher/watcher.ts";
import type { Rpc } from "../src/watcher/rpc.ts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM } from "../src/lib/pda.ts";

/* these tests use a real 0.04 SOL fixture swap and bets placed right before the buy, so the size floor and the bet cutoff
   are set to what the fixtures need. rules.test.ts covers both rules with their real defaults. */
config.minBuy.lamports = 40_000_000;
config.betCutoffSeconds = 0;
config.maxRoundsPerMarket = 100; /* rules.test.ts covers the round limit */

const MINT = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const A = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
const B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const C = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const [k1, k2, k3, k4] = [KOLS[0].id, KOLS[1].id, KOLS[2].id, KOLS[3].id];

function setup() {
  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  return { db, escrow };
}
const rid = (db: DB) => currentRound(db, MINT)!.id;
const win = (kol: string, n: number, blockTime = Date.now() + 1) => ({ kol, signature: `sig${n}`, slot: n, blockTime });
/* money that exists: user balances plus everything the fee split holds (the split includes rounding dust) */
function totalMoney(db: DB) {
  const u = (db.prepare("select coalesce(sum(balance), 0) n from users").get() as { n: number }).n;
  const f = (db.prepare("select coalesce(sum(team + buybacks + winners_pot + marketing), 0) n from round_fees").get() as { n: number }).n;
  return u + f;
}

test("a new market starts with round 1 and bets debit the virtual balance and move the odds", () => {
  const { db, escrow } = setup();
  assert.equal(currentRound(db, MINT)!.number, 1);
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  assert.equal(escrow.balance(A), 700 * 1e6);
  const d = marketDetail(db, MINT, A);
  assert.equal(d.round.number, 1);
  assert.equal(d.volume, 400);
  assert.equal(d.outcomes[0].kol.id, k1);
  assert.equal(d.outcomes[0].pct, 0.75);
  assert.equal(d.myBets.length, 1);
  escrow.ensureAccount(C);
  db.prepare("update users set balance = ? where wallet = ?").run(100e6, C);
  assert.throws(() => placeBet(db, escrow, C, MINT, k2, 400), /Not enough/);
  assert.throws(() => placeBet(db, escrow, A, MINT, "nobody", 50), /Unknown/);
  assert.equal(escrow.balance(A), 700 * 1e6, "failed bet must not move money");
});

test("round 1 settles on the first buy: winner paid minus 2% of winnings, losers lose, late bets refunded, round 2 opens", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  const buyTime = Date.now() + 1;
  const late = Date.now() + 5; /* placed after the buy landed on chain */
  db.prepare("insert into bets(market_id, round_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?, ?)").run(MINT, rid(db), C, k2, 50e6, late);
  const r = settleRound(db, escrow, MINT, win(k1, 1, buyTime));
  assert.ok(r);
  assert.equal(r!.round, 1);
  assert.equal(r!.next, 2);
  assert.equal(r!.late, 1);
  assert.equal(r!.fee, 2e6); /* 2% of the 100 won */
  assert.equal(escrow.balance(A), 700e6 + 300e6 + 100e6 - 2e6);
  assert.equal(escrow.balance(B), 900e6);
  const r1 = getRound(db, MINT, 1)!;
  assert.equal(r1.status, "settled");
  assert.equal(r1.winner, k1);
  assert.equal(r1.proof_sig, "sig1");
  assert.equal(r1.pool, 400e6);
  assert.equal(r1.winnings, 98e6);
  const fees = db.prepare("select * from round_fees where round_id = ?").get(r1.id) as Record<string, number>;
  assert.equal(fees.total, 2e6);
  assert.equal(fees.team + fees.buybacks + fees.winners_pot + fees.marketing, 2e6);
  assert.equal(myBets(db, A)[0].status, "won");
  assert.equal(myBets(db, A)[0].round, 1);
  assert.equal(getMarket(db, MINT)!.status, "open", "the market keeps going");
  assert.equal(currentRound(db, MINT)!.number, 2);
  assert.equal(settleRound(db, escrow, MINT, win(k1, 2)), null, "a wallet that is already in cannot settle again");
});

test("rounds chain: each buy settles the live round, the next round leaves out wallets that already bought", () => {
  const { db, escrow } = setup();
  const start = totalMoney(db);
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  assert.ok(settleRound(db, escrow, MINT, win(k1, 1)));
  /* round 2: k1 is greyed out and cannot be bet on */
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 50), /already bought/);
  const d2 = marketDetail(db, MINT, A);
  assert.equal(d2.round.number, 2);
  assert.equal(d2.outcomes.find((o) => o.kol.id === k1)!.in, true);
  assert.equal(d2.outcomes[d2.outcomes.length - 1].in, true, "wallets that are in sit last");
  assert.ok(!d2.top.some((o) => o.kol.id === k1));
  assert.equal(d2.rounds.length, 1);
  assert.equal(d2.rounds[0].winner!.id, k1);
  assert.equal(d2.rounds[0].proof!.solscan, "https://solscan.io/tx/sig1");
  placeBet(db, escrow, C, MINT, k2, 200);
  placeBet(db, escrow, A, MINT, k3, 100);
  const r2 = settleRound(db, escrow, MINT, win(k2, 2, Date.now() + 1));
  assert.equal(r2!.round, 2);
  assert.equal(r2!.next, 3);
  assert.equal(myBets(db, C).find((b) => b.round === 2)!.status, "won");
  assert.equal(myBets(db, A).find((b) => b.round === 2)!.status, "lost");
  assert.equal(currentRound(db, MINT)!.number, 3);
  assert.deepEqual(buyersOf(db, MINT).map((b) => b.kol), [k1, k2]);
  assert.equal(totalMoney(db), start + 3000e6 /* A, B, C each got 1000 demo */ - 0, "no unit is created or lost across rounds");
  assert.equal(recentPaid(db, 5).length, 2);
  assert.equal(listMarkets(db, { status: "settled" }).length, 1);
});

test("if nobody picked the winner the round is refunded with no fee and the next round still opens", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k2, 300);
  const r = settleRound(db, escrow, MINT, win(k1, 1));
  assert.equal(r!.refundedAll, true);
  assert.equal(r!.fee, 0);
  assert.equal(escrow.balance(A), 1000e6);
  assert.equal(myBets(db, A)[0].status, "refunded");
  assert.equal(currentRound(db, MINT)!.number, 2);
});

test("late bets in a later round are refunded too", () => {
  const { db, escrow } = setup();
  settleRound(db, escrow, MINT, win(k1, 1));
  placeBet(db, escrow, A, MINT, k2, 100);
  const buyTime = Date.now() - 1; /* the buy landed on chain before the bet was placed */
  placeBet(db, escrow, B, MINT, k3, 100);
  const r = settleRound(db, escrow, MINT, win(k3, 2, buyTime));
  assert.equal(r!.late, 2);
  assert.equal(escrow.balance(A), 1000e6);
  assert.equal(escrow.balance(B), 1000e6);
  assert.ok(myBets(db, A).every((b) => b.status === "refunded"));
});

test("closing the market refunds the open round and stops new bets", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300);
  assert.ok(closeMarket(db, escrow, MINT, "test"));
  assert.equal(escrow.balance(A), 1000e6);
  assert.equal(getMarket(db, MINT)!.status, "closed");
  assert.equal(getRound(db, MINT, 1)!.status, "void");
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 10), /closed/);
  assert.equal(closeMarket(db, escrow, MINT, "again"), false);
});

test("a round with no buy for 24 hours is refunded and the market closes", () => {
  const { db, escrow } = setup();
  settleRound(db, escrow, MINT, win(k1, 1)); /* round 2 is live */
  placeBet(db, escrow, A, MINT, k2, 100);
  assert.equal(closeExpired(db, escrow), 0);
  db.prepare("update rounds set closes_at = ? where id = ?").run(Date.now() - 1, rid(db));
  assert.equal(closeExpired(db, escrow), 1);
  assert.equal(getMarket(db, MINT)!.status, "closed");
  assert.equal(getRound(db, MINT, 2)!.status, "void");
  assert.equal(getRound(db, MINT, 1)!.status, "settled", "earlier rounds keep their result");
  assert.equal(escrow.balance(A), 1000e6);
  const res = roundResult(db, MINT, A);
  assert.equal(res.round, 2);
  assert.equal(res.status, "void");
});

test("the market closes when every listed wallet has bought", () => {
  const { db, escrow } = setup();
  KOLS.forEach((k, i) => {
    if (i < KOLS.length - 1) { assert.ok(settleRound(db, escrow, MINT, win(k.id, i + 1)), `round ${i + 1}`); assert.equal(getMarket(db, MINT)!.status, "open"); }
  });
  placeBet(db, escrow, A, MINT, KOLS[KOLS.length - 1].id, 100);
  const last = settleRound(db, escrow, MINT, win(KOLS[KOLS.length - 1].id, 99));
  assert.equal(last!.closed, true);
  assert.equal(last!.next, null);
  assert.equal(getMarket(db, MINT)!.status, "closed");
  assert.equal(currentRound(db, MINT), undefined);
  assert.equal(escrow.balance(A), 1000e6, "sole bettor on the last wallet gets the stake back");
});

test("a coin that falls out of the filters closes its market with a refund; healthy coins stay", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 100);
  updateMarketStats(db, MINT, 90_000, 30_000);
  assert.equal(closeIfOffFilters(db, escrow, getMarket(db, MINT)!), false);
  updateMarketStats(db, MINT, 12_000, 30_000); /* market cap below the minimum */
  assert.equal(closeIfOffFilters(db, escrow, getMarket(db, MINT)!), true);
  assert.equal(getMarket(db, MINT)!.status, "closed");
  assert.equal(escrow.balance(A), 1000e6);
  assert.match(getMarket(db, MINT)!.void_reason!, /filters/);
});

test("payouts and refunds only ever go to the wallet that placed the bet", () => {
  const { db } = setup();
  const credits: { wallet: string; amount: number }[] = [];
  const real = new DemoEscrow(db);
  const spy: Escrow = {
    mode: "demo", ensureAccount: (w) => real.ensureAccount(w), balance: (w) => real.balance(w), debit: (w, a, r) => real.debit(w, a, r),
    credit: (w, a, kind, ref) => { credits.push({ wallet: w, amount: a }); real.credit(w, a, kind, ref); },
  };
  placeBet(db, spy, A, MINT, k1, 300);
  placeBet(db, spy, B, MINT, k2, 100);
  placeBet(db, spy, C, MINT, k1, 100);
  settleRound(db, spy, MINT, win(k1, 1));
  placeBet(db, spy, B, MINT, k3, 100);
  closeMarket(db, spy, MINT, "test");
  const bettors = new Set([A, B, C]);
  assert.ok(credits.length >= 3);
  for (const c of credits) assert.ok(bettors.has(c.wallet), "credit went to a bettor");
  const each = (w: string) => credits.filter((c) => c.wallet === w).reduce((a, c) => a + c.amount, 0);
  const staked = (w: string) => (db.prepare("select coalesce(sum(amount), 0) n from bets where wallet = ?").get(w) as { n: number }).n;
  for (const w of bettors) assert.ok(each(w) <= staked(w) * 2, "nobody is paid more than the pool allows");
});

/* ---------- the watcher ---------- */

function stubRpc() {
  return { calls: 0, credits: 0, throttled: 0, async finalizedSlot() { return 10_000_000; }, async signatures() { return []; }, async transaction() { return null; }, async multipleAccounts(a: string[]) { return { context: { slot: 1_000_000 }, value: a.map(() => null) }; } } as unknown as Rpc;
}
const seen = (db: DB, wallet: string, sig: string, slot: number, blockTime: number) =>
  db.prepare("insert into seen_buys(signature, wallet, mint, slot, tx_index, block_time, amount, paid_lamports, paid_stable) values (?, ?, ?, ?, 0, ?, '1', '1000000000', '0')").run(sig, wallet, MINT, slot, blockTime);

test("watcher settles several rounds in one pass, in slot order, and a buy between rounds only marks the wallet as in", async () => {
  const { db, escrow } = setup();
  const t = Date.now();
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  db.prepare("update bets set placed_at = ?").run(t - 20_000); /* both bets were placed before any buy */
  /* k1 buys first and k4 right after, both before round 2 can exist; k2 and k3 buy once round 2 and 3 are live */
  seen(db, KOLS[0].wallet, "b1", 100, t - 5000);
  seen(db, KOLS[3].wallet, "b4", 101, t - 4000);
  seen(db, KOLS[1].wallet, "b2", 200, t + 60_000);
  seen(db, KOLS[2].wallet, "b3", 300, t + 120_000);
  const placed: string[] = [];
  const w = new Watcher(db, stubRpc(), escrow, "wallet", {
    onSettle: (_m, r) => {
      if (r.round === 1) { placeBet(db, escrow, C, MINT, k2, 200); placed.push("r2 bet"); }
      if (r.round === 2) { placeBet(db, escrow, A, MINT, k3, 100); placed.push("r3 bet"); }
    },
  });
  const s = await w.cycle();
  assert.deepEqual(s.settled.map((x) => [x.round, x.kol]), [[1, k1], [2, k2], [3, k3]]);
  assert.deepEqual(placed, ["r2 bet", "r3 bet"]);
  assert.equal(getRound(db, MINT, 1)!.proof_sig, "b1");
  assert.equal(getRound(db, MINT, 2)!.proof_sig, "b2");
  assert.equal(getRound(db, MINT, 3)!.proof_sig, "b3");
  assert.equal(myBets(db, A).find((b) => b.round === 1)!.status, "won");
  assert.equal(myBets(db, C).find((b) => b.round === 2)!.status, "won");
  assert.equal(myBets(db, A).find((b) => b.round === 3)!.status, "won");
  const d = marketDetail(db, MINT);
  assert.equal(d.round.number, 4);
  assert.deepEqual(d.alsoIn.map((x) => x.kol.id), [k4], "the k4 buy before round 2 is shown as already in, with proof");
  assert.equal(buyersOf(db, MINT).find((b) => b.kol === k4)!.round_id, null);
  assert.equal(d.outcomes.filter((o) => o.in).length, 4);
  assert.throws(() => placeBet(db, escrow, B, MINT, k4, 50), /already bought/);
  const again = await w.cycle();
  assert.equal(again.settled.length, 0, "nothing settles twice");
});

test("watcher waits for a finalized slot before settling a round", async () => {
  const { db, escrow } = setup();
  seen(db, KOLS[0].wallet, "late", 5000, Date.now() + 1000);
  const fake = { ...stubRpc(), async signatures() { throw new Error("rpc down"); } } as unknown as Rpc;
  const s = await new Watcher(db, fake, escrow, "wallet").cycle();
  assert.equal(s.settled.length, 0, "an rpc error means nothing is proven, so nothing settles");
  assert.equal(currentRound(db, MINT)!.number, 1);
});

test("watcher settles a round from a parsed on-chain buy (real tx, buyer swapped to a listed KOL wallet)", async () => {
  const { db, escrow } = setup();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const kol = KOLS[2];
  const tx = JSON.parse(JSON.stringify(fx.tx).replaceAll(fx.wallet, kol.wallet));
  db.prepare("update markets set opened_at = ? where id = ?").run(tx.blockTime * 1000 - 60_000, MINT);
  db.prepare("update rounds set opened_at = ?, closes_at = ? where market_id = ?").run(tx.blockTime * 1000 - 60_000, Date.now() + 3600_000, MINT);
  db.prepare("insert into bets(market_id, round_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?, ?)").run(MINT, rid(db), A, kol.id, 100e6, tx.blockTime * 1000 - 30_000);
  db.prepare("insert into users(wallet, balance, created_at) values (?, ?, ?)").run(A, 0, Date.now());
  const fake = {
    calls: 0, credits: 0, throttled: 0, async finalizedSlot() { return tx.slot + 50; },
    async signatures(w: string) {
      return w === kol.wallet ? [{ signature: fx.signature, slot: tx.slot, err: null, blockTime: tx.blockTime, transactionIndex: 7 }] : [];
    },
    async transaction() { return tx; },
  } as unknown as Rpc;
  const w = new Watcher(db, fake, escrow, "wallet");
  const s = await w.cycle();
  assert.equal(s.buysSeen, 1);
  assert.equal(s.settled.length, 1);
  const r1 = getRound(db, MINT, 1)!;
  assert.equal(r1.winner, kol.id);
  assert.equal(r1.proof_sig, fx.signature);
  assert.equal(escrow.balance(A), 100e6, "sole winner gets the stake back");
  assert.equal(currentRound(db, MINT)!.number, 2, "round 2 is open without that wallet");
});

test("ata mode: only a changed token account is read, its buy settles round 1, and that wallet is no longer watched", async () => {
  const { db, escrow } = setup();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const kol = KOLS[5];
  const tx = JSON.parse(JSON.stringify(fx.tx).replaceAll(fx.wallet, kol.wallet));
  db.prepare("update markets set opened_at = ? where id = ?").run(tx.blockTime * 1000 - 60_000, MINT);
  db.prepare("update rounds set opened_at = ?, closes_at = ? where market_id = ?").run(tx.blockTime * 1000 - 60_000, Date.now() + 3600_000, MINT);
  const ata = associatedTokenAddress(kol.wallet, MINT, TOKEN_2022_PROGRAM);
  const asked: string[] = [];
  const fake = {
    calls: 0, credits: 0, throttled: 0,
    async multipleAccounts(addrs: string[]) {
      return { context: { slot: tx.slot + 50 }, value: addrs.map((a) =>
        a === MINT ? { owner: TOKEN_2022_PROGRAM, data: {}, lamports: 1 }
        : a === ata ? { owner: TOKEN_2022_PROGRAM, lamports: 1, data: { parsed: { info: { tokenAmount: { amount: "885035015" } } } } }
        : null) };
    },
    async signatures(a: string) { asked.push(a); return a === ata ? [{ signature: fx.signature, slot: tx.slot, err: null, blockTime: tx.blockTime, transactionIndex: 3 }] : []; },
    async transaction() { return tx; },
  } as unknown as Rpc;
  const w = new Watcher(db, fake, escrow, "ata");
  const s = await w.cycle();
  assert.deepEqual(asked, [ata], "only the one changed account is read");
  assert.equal(s.accountsChecked, KOLS.length);
  assert.equal(s.settled.length, 1);
  assert.equal(getRound(db, MINT, 1)!.winner, kol.id);
  const again = await w.cycle();
  assert.equal(again.accountsChanged, 0, "no change, no reads");
  assert.equal(again.accountsChecked, KOLS.length - 1, "the wallet that is already in is no longer checked");
});

test("ata mode: a buy newer than the safe slot waits for the next pass", async () => {
  const { db, escrow } = setup();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const kol = KOLS[5];
  const tx = JSON.parse(JSON.stringify(fx.tx).replaceAll(fx.wallet, kol.wallet));
  db.prepare("update markets set opened_at = ? where id = ?").run(tx.blockTime * 1000 - 60_000, MINT);
  db.prepare("update rounds set opened_at = ?, closes_at = ? where market_id = ?").run(tx.blockTime * 1000 - 60_000, Date.now() + 3600_000, MINT);
  const ata = associatedTokenAddress(kol.wallet, MINT, TOKEN_2022_PROGRAM);
  const fake = {
    calls: 0, credits: 0, throttled: 0,
    async multipleAccounts(addrs: string[]) {
      return { context: { slot: tx.slot - 1 }, value: addrs.map((a) => a === MINT ? { owner: TOKEN_2022_PROGRAM, data: {}, lamports: 1 } : a === ata ? { owner: TOKEN_2022_PROGRAM, lamports: 1, data: { parsed: { info: { tokenAmount: { amount: "5" } } } } } : null) };
    },
    async signatures(a: string) { return a === ata ? [{ signature: fx.signature, slot: tx.slot, err: null, blockTime: tx.blockTime }] : []; },
    async transaction() { return tx; },
  } as unknown as Rpc;
  const s = await new Watcher(db, fake, escrow, "ata").cycle();
  assert.equal(s.buysSeen, 1);
  assert.equal(s.settled.length, 0);
  assert.equal(currentRound(db, MINT)!.number, 1);
});

test("a database from before rounds is migrated: settled markets keep their result and continue with round 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "wpm-mig-"));
  const file = join(dir, "old.db");
  const old = new DatabaseSync(file);
  /* the shape before rounds: results on the market row, no round_id on bets */
  old.exec(`create table markets (id text primary key, symbol text not null, name text not null, image_url text, launchpad text, pool text, graduated_at integer not null,
    opened_at integer not null, closes_at integer not null, mcap_usd real, liq_usd real, status text not null default 'open', winner text, proof_sig text, proof_slot integer,
    proof_time integer, settled_at integer, void_reason text, source text, created_at integer not null);
    create table bets (id integer primary key autoincrement, market_id text not null, wallet text not null, kol text not null, amount integer not null, placed_at integer not null,
    status text not null default 'open', payout integer not null default 0, fee integer not null default 0);`);
  const now = Date.now();
  old.prepare(`insert into markets(id, symbol, name, graduated_at, opened_at, closes_at, status, winner, proof_sig, proof_slot, proof_time, settled_at, created_at)
    values (?, 'Old', 'Old', ?, ?, ?, 'settled', ?, 'oldsig', 7, ?, ?, ?)`).run(MINT, now - 9e6, now - 9e6, now - 9e6 + 864e5, k1, now - 8e6, now - 8e6, now - 9e6);
  old.prepare("insert into bets(market_id, wallet, kol, amount, placed_at, status, payout) values (?, ?, ?, 100, ?, 'won', 150)").run(MINT, A, k1, now - 8.5e6);
  old.close();
  const db = openDb(file);
  assert.equal(getRound(db, MINT, 1)!.status, "settled");
  assert.equal(getRound(db, MINT, 1)!.winner, k1);
  assert.equal(currentRound(db, MINT)!.number, 2);
  assert.deepEqual(buyersOf(db, MINT).map((b) => b.kol), [k1]);
  assert.equal(myBets(db, A)[0].round, 1);
  assert.equal(getMarket(db, MINT)!.status, "open");
  db.close();
  openDb(file).close(); /* opening again changes nothing */
  rmSync(dir, { recursive: true, force: true });
});

const OLD = "So11111111111111111111111111111111111111112";

test("a market past 24 hours since graduation closes with a refund, and the open list hides stale or small coins", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 100);
  const now = Date.now();
  db.prepare("update markets set graduated_at = ? where id = ?").run(now - 25 * 3600_000, MINT);
  assert.equal(closeIfOffFilters(db, escrow, getMarket(db, MINT)!, now), true);
  assert.equal(getMarket(db, MINT)!.status, "closed");
  assert.match(getMarket(db, MINT)!.void_reason!, /graduated more than 24 hours/);
  assert.equal(escrow.balance(A), 1000e6);

  const { db: db2, escrow: e2 } = setup();
  const young = Date.now() - 2 * 3600_000;
  createMarket(db2, { mint: OLD, symbol: "Oldie", name: "Oldie", graduatedAt: Date.now() - 25 * 3600_000, openedAt: young, source: "test" });
  updateMarketStats(db2, MINT, 90_000, 20_000);
  updateMarketStats(db2, OLD, 90_000, 20_000);
  const open = listMarkets(db2, { status: "open" });
  assert.deepEqual(open.map((m) => m.symbol), ["Warren"]);
  updateMarketStats(db2, MINT, 12_000, 20_000);
  assert.equal(listMarkets(db2, { status: "open" }).length, 0);
  assert.equal(listMarkets(db2, { status: "all" }).length, 2, "history still lists them");
});
