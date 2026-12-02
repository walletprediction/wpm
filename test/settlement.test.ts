import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import { openDb } from "../src/db.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { createMarket, placeBet, settleMarket, voidMarket, marketDetail, getMarket, closeExpired, myBets } from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { Watcher } from "../src/watcher/watcher.ts";
import type { Rpc } from "../src/watcher/rpc.ts";
import { issueNonce, verifySignIn, sessionWallet } from "../src/auth.ts";
import { b58encode } from "../src/lib/base58.ts";
import { associatedTokenAddress, TOKEN_2022_PROGRAM } from "../src/lib/pda.ts";

const MINT = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const A = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
const B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const C = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T";
const [k1, k2] = [KOLS[0].id, KOLS[1].id];

function setup() {
  const db = openDb(":memory:");
  const escrow = new DemoEscrow(db);
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  return { db, escrow };
}

test("bets debit the virtual balance and move the odds", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  assert.equal(escrow.balance(A), 700 * 1e6);
  const d = marketDetail(db, MINT, A);
  assert.equal(d.volume, 400);
  assert.equal(d.outcomes[0].kol.id, k1);
  assert.equal(d.outcomes[0].pct, 0.75);
  assert.equal(d.myBets.length, 1);
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 5000), /Not enough/);
  assert.throws(() => placeBet(db, escrow, A, MINT, "nobody", 50), /Unknown/);
  assert.equal(escrow.balance(A), 700 * 1e6, "failed bet must not move money");
});

test("settle pays the winner, takes 2% of winnings and refunds late bets", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300);
  placeBet(db, escrow, B, MINT, k2, 100);
  const buyTime = Date.now() + 1;
  // a bet placed after the buy landed on chain is refunded, not counted
  const late = Date.now() + 5;
  db.prepare("insert into bets(market_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?)").run(MINT, C, k2, 50e6, late);
  const r = settleMarket(db, escrow, MINT, { kol: k1, signature: "sig", slot: 1, blockTime: buyTime });
  assert.ok(r);
  assert.equal(r!.late, 1);
  assert.equal(r!.fee, 2e6); // 2% of the 100 won
  assert.equal(escrow.balance(A), 700e6 + 300e6 + 100e6 - 2e6);
  assert.equal(escrow.balance(B), 900e6);
  const m = getMarket(db, MINT)!;
  assert.equal(m.status, "settled");
  assert.equal(m.winner, k1);
  assert.equal(m.proof_sig, "sig");
  const fees = db.prepare("select * from fees where market_id = ?").get(MINT) as Record<string, number>;
  assert.equal(fees.total, 2e6);
  assert.equal(fees.team + fees.buybacks + fees.winners_pot + fees.marketing, 2e6);
  assert.equal(myBets(db, A)[0].status, "won");
  assert.equal(settleMarket(db, escrow, MINT, { kol: k2, signature: "x", slot: 2, blockTime: buyTime }), null, "settles once");
});

test("void refunds everything", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 300);
  assert.ok(voidMarket(db, escrow, MINT, "test"));
  assert.equal(escrow.balance(A), 1000e6);
  assert.throws(() => placeBet(db, escrow, A, MINT, k1, 10), /closed/);
});

test("expired markets void on their own", () => {
  const { db, escrow } = setup();
  placeBet(db, escrow, A, MINT, k1, 100);
  db.prepare("update markets set closes_at = ? where id = ?").run(Date.now() - 1, MINT);
  assert.equal(closeExpired(db, escrow), 1);
  assert.equal(getMarket(db, MINT)!.status, "void");
  assert.equal(escrow.balance(A), 1000e6);
});

test("watcher settles a market from a parsed on-chain buy (real tx, buyer swapped to a listed KOL wallet)", async () => {
  const { db, escrow } = setup();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const kol = KOLS[2];
  const tx = JSON.parse(JSON.stringify(fx.tx).replaceAll(fx.wallet, kol.wallet));
  db.prepare("update markets set opened_at = ? where id = ?").run(tx.blockTime * 1000 - 60_000, MINT);
  db.prepare("update markets set closes_at = ? where id = ?").run(Date.now() + 3600_000, MINT);
  db.prepare("insert into bets(market_id, wallet, kol, amount, placed_at) values (?, ?, ?, ?, ?)").run(MINT, A, kol.id, 100e6, tx.blockTime * 1000 - 30_000);
  db.prepare("insert into users(wallet, balance, created_at) values (?, ?, ?)").run(A, 0, Date.now());
  const fake = {
    calls: 0, throttled: 0,
    async signatures(w: string) {
      return w === kol.wallet ? [{ signature: fx.signature, slot: tx.slot, err: null, blockTime: tx.blockTime, transactionIndex: 7 }] : [];
    },
    async transaction() { return tx; },
  } as unknown as Rpc;
  const w = new Watcher(db, fake, escrow, "wallet");
  const s = await w.cycle();
  assert.equal(s.buysSeen, 1);
  assert.equal(s.settled.length, 1);
  const m = getMarket(db, MINT)!;
  assert.equal(m.winner, kol.id);
  assert.equal(m.proof_sig, fx.signature);
  assert.equal(escrow.balance(A), 100e6, "sole winner gets the stake back");
});

test("sign in by message signature (ed25519)", () => {
  const db = openDb(":memory:");
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x as string, "base64url");
  const wallet = b58encode(raw);
  const { message } = issueNonce(db, wallet);
  assert.match(message, /walletpredictionmarket\.com wants you to sign in/);
  const sig = b58encode(sign(null, Buffer.from(message), privateKey));
  const s = verifySignIn(db, wallet, sig);
  assert.equal(sessionWallet(db, s.token), wallet);
  // nonce is single use
  assert.throws(() => verifySignIn(db, wallet, sig), /expired/);
  // wrong key fails
  issueNonce(db, wallet);
  const other = generateKeyPairSync("ed25519");
  assert.throws(() => verifySignIn(db, wallet, b58encode(sign(null, Buffer.from("x"), other.privateKey))), /did not match/);
});

test("ata mode: only a changed token account is read, and its buy settles the market", async () => {
  const { db, escrow } = setup();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const kol = KOLS[5];
  const tx = JSON.parse(JSON.stringify(fx.tx).replaceAll(fx.wallet, kol.wallet));
  db.prepare("update markets set opened_at = ?, closes_at = ? where id = ?").run(tx.blockTime * 1000 - 60_000, Date.now() + 3600_000, MINT);
  const ata = associatedTokenAddress(kol.wallet, MINT, TOKEN_2022_PROGRAM);
  const asked: string[] = [];
  const fake = {
    calls: 0, throttled: 0,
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
  assert.equal(getMarket(db, MINT)!.winner, kol.id);
  const again = await w.cycle();
  assert.equal(again.accountsChanged, 0, "no change, no reads");
});

test("ata mode: a buy newer than the safe slot waits for the next pass", async () => {
  const { db, escrow } = setup();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/real_buy_pumpswap.json", import.meta.url), "utf8"));
  const kol = KOLS[5];
  const tx = JSON.parse(JSON.stringify(fx.tx).replaceAll(fx.wallet, kol.wallet));
  db.prepare("update markets set opened_at = ?, closes_at = ? where id = ?").run(tx.blockTime * 1000 - 60_000, Date.now() + 3600_000, MINT);
  const ata = associatedTokenAddress(kol.wallet, MINT, TOKEN_2022_PROGRAM);
  const fake = {
    calls: 0, throttled: 0,
    async multipleAccounts(addrs: string[]) {
      return { context: { slot: tx.slot - 1 }, value: addrs.map((a) => a === MINT ? { owner: TOKEN_2022_PROGRAM, data: {}, lamports: 1 } : a === ata ? { owner: TOKEN_2022_PROGRAM, lamports: 1, data: { parsed: { info: { tokenAmount: { amount: "5" } } } } } : null) };
    },
    async signatures(a: string) { return a === ata ? [{ signature: fx.signature, slot: tx.slot, err: null, blockTime: tx.blockTime }] : []; },
    async transaction() { return tx; },
  } as unknown as Rpc;
  const s = await new Watcher(db, fake, escrow, "ata").cycle();
  assert.equal(s.buysSeen, 1);
  assert.equal(s.settled.length, 0);
  assert.equal(getMarket(db, MINT)!.status, "open");
});
