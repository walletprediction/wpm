import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { verify, createPublicKey } from "node:crypto";
import { openDb, getMeta, type DB } from "../src/db.ts";
import { config } from "../src/config.ts";
import { createMarket, currentRound, settleRound, closeMarket, placeBet } from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { generateKeypair, parseSecret, compileMessage, serializeTx, transferChecked, memoIx, createAtaIdempotent } from "../src/lib/solana-tx.ts";
import { b58encode, b58decode } from "../src/lib/base58.ts";
import { associatedTokenAddress } from "../src/lib/pda.ts";
import { RealEscrow, realBet, processPayouts, memoFor, potStatus, sweepExcess, liabilities, type Chain } from "../src/escrow/real.ts";
import { publicConfig } from "../src/server.ts";

const MINT = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const WPM = "7rkHLpwY5Ns2fuwLE8vwbULL5Zx1sUsYW7ZvL1dNpump"; /* stands in for the $WPM mint */
const A = "3yFi7bfsDaqer5pv3Q2yxW8wgbSSpaZcApCV5FFShFMx";
const B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const [k1, k2] = [KOLS[0].id, KOLS[1].id];
const pot = generateKeypair();
const U = 1e6;
config.betCutoffSeconds = 0;
config.minBuy.lamports = 40_000_000;

class FakeChain implements Chain {
  txs = new Map<string, any>();
  sent: string[] = [];           /* raw txs handed to the network, in order */
  landed = new Map<string, number>(); /* signature -> times it executed */
  balance: bigint | null = 10_000_000n * 1000n;
  height = 100;
  failSend = 0;                  /* throw from sendRaw this many times AFTER the tx is on the network (a crash mid send) */
  dropSends = false;             /* the network never sees it */
  async transaction(sig: string) { return this.txs.get(sig) ?? null; }
  async mintInfo() { return { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", decimals: 6 }; }
  async latestBlockhash() { return { blockhash: b58encode(new Uint8Array(32).fill(7)), lastValidBlockHeight: this.height + 150 }; }
  async blockHeight() { return this.height; }
  async sendRaw(b64: string) {
    this.sent.push(b64);
    const raw = Buffer.from(b64, "base64");
    const sig = b58encode(raw.subarray(1, 65));
    if (!this.dropSends && !this.landed.has(sig)) this.landed.set(sig, 1);
    if (this.failSend > 0) { this.failSend--; throw new Error("socket hang up"); }
    return sig;
  }
  async sigStatus(sig: string) { return this.landed.has(sig) ? { err: null, confirmationStatus: "finalized" } : null; }
  async tokenBalance() { return this.balance; }
}

function setup() {
  const db = openDb(":memory:");
  const esc = new RealEscrow(db, pot, WPM, 6);
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  return { db, esc, chain: new FakeChain() };
}

let n = 0;
/* a finalized, jsonParsed deposit tx as Helius returns it. Each field can be overridden to build a bad one. */
function deposit(chain: FakeChain, esc: RealEscrow, o: { wallet?: string; amount?: number; mint?: string; dest?: string; authority?: string; memo?: string | null; err?: unknown; age?: number; kind?: string; program?: string } = {}) {
  const wallet = o.wallet ?? A;
  const sig = b58encode(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? 1 : (n >> (i % 8)) & 255) ^ (i + n) & 255)); n++;
  const ixs: any[] = [{ program: "spl-token", programId: esc.tokenProgram, parsed: { type: o.kind ?? "transferChecked", info: {
    source: associatedTokenAddress(wallet, WPM), destination: o.dest ?? esc.potAta, mint: o.mint ?? WPM, authority: o.authority ?? wallet,
    tokenAmount: { amount: String(o.amount ?? 100 * U), decimals: 6 } } } }];
  if (o.memo !== null) ixs.push({ program: "spl-memo", programId: "Memo", parsed: o.memo ?? memoFor(MINT, 1, k1) });
  chain.txs.set(sig, { blockTime: Math.floor(Date.now() / 1000) - (o.age ?? 5), meta: { err: o.err ?? null },
    transaction: { signatures: [sig], message: { accountKeys: [{ pubkey: wallet, signer: true }, { pubkey: esc.potAta, signer: false }], instructions: ixs } } });
  return sig;
}
const bet = (db: DB, esc: RealEscrow, chain: FakeChain, sig: string, amount = 100, wallet = A, kol = k1) => realBet(db, esc, chain, wallet, MINT, { kol, amount, sig });
const rejects = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, re);
const count = (db: DB, t: string, w = "") => (db.prepare(`select count(*) n from ${t} ${w}`).get() as { n: number }).n;

/* ---------------- deposits ---------------- */

test("a finalized transfer with the right mint, amount, pot account, signer and memo becomes a bet, and the tx can never be used twice", async () => {
  const { db, esc, chain } = setup();
  const sig = deposit(chain, esc);
  const r = await bet(db, esc, chain, sig);
  assert.equal(r.round, 1);
  assert.equal((db.prepare("select amount, deposit_tx_sig from bets").get() as any).deposit_tx_sig, sig);
  /* replay: same sig again, and the same sig from another wallet's session */
  await rejects(bet(db, esc, chain, sig), /already used/);
  await rejects(bet(db, esc, chain, sig, 100, B), /signed by your wallet|already used/);
  assert.equal(count(db, "bets"), 1);
  assert.equal(count(db, "deposits"), 1);
});

test("two requests for the same tx at the same moment make one bet", async () => {
  const { db, esc, chain } = setup();
  const sig = deposit(chain, esc);
  const res = await Promise.allSettled([bet(db, esc, chain, sig), bet(db, esc, chain, sig), bet(db, esc, chain, sig)]);
  assert.equal(res.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(count(db, "bets"), 1);
  assert.equal(count(db, "payouts"), 0, "a duplicate is not refunded: the first one holds the money");
});

test("wrong mint, wrong amount, wrong destination, wrong signer, wrong memo, plain transfer, failed tx and old tx are all refused", async () => {
  const { db, esc, chain } = setup();
  await rejects(bet(db, esc, chain, deposit(chain, esc, { mint: MINT })), /not \$WPM/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { amount: 99 * U })), /amount does not match/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { amount: 101 * U })), /amount does not match/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { dest: associatedTokenAddress(B, WPM) })), /exactly one/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { authority: B })), /not signed by your wallet/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { wallet: B })), /not signed by your wallet/); /* someone else's transfer cannot be claimed as mine */
  await rejects(bet(db, esc, chain, deposit(chain, esc, { memo: memoFor(MINT, 1, k2) })), /memo/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { memo: memoFor(MINT, 2, k1) })), /memo/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { memo: null })), /memo/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { kind: "transfer" })), /checked token transfer/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { err: { InstructionError: [0, "Custom"] } })), /failed on chain/);
  await rejects(bet(db, esc, chain, deposit(chain, esc, { age: 7200 })), /too old/);
  await rejects(bet(db, esc, chain, "1".repeat(64)), /transaction signature|finalize|memo|signature/);
  await rejects(bet(db, esc, chain, "not a signature"), /signature/);
  assert.equal(count(db, "bets"), 0);
  assert.equal(count(db, "payouts"), 0, "a transfer that fails verification is never refunded automatically (it may not be ours)");
});

test("a transfer that is not finalized yet answers 202 and records nothing", async () => {
  const { db, esc, chain } = setup();
  const sig = b58encode(new Uint8Array(64).fill(9));
  await assert.rejects(bet(db, esc, chain, sig), (e: any) => e.status === 202);
  assert.equal(count(db, "deposits"), 0);
});

test("a verified transfer whose bet is then refused (round pool cap, closed market) is refunded exactly once", async () => {
  const { db, esc, chain } = setup();
  const was = config.maxRoundPool; config.maxRoundPool = 150;
  try {
    await bet(db, esc, chain, deposit(chain, esc));
    const sig = deposit(chain, esc, { wallet: B });
    await rejects(bet(db, esc, chain, sig, 100, B), /capped.*refunded automatically/);
    await rejects(bet(db, esc, chain, sig, 100, B), /refunded automatically|already used/);
    const p = db.prepare("select * from payouts").all() as any[];
    assert.equal(p.length, 1);
    assert.equal(p[0].kind, "refund"); assert.equal(p[0].amount, 100 * U); assert.equal(p[0].wallet, B);
    const r = await processPayouts(db, chain, esc);
    assert.equal(r.sent, 1);
    await processPayouts(db, chain, esc);
    assert.equal(chain.landed.size, 1);
  } finally { config.maxRoundPool = was; }
});

/* ---------------- payouts ---------------- */

async function settledPool() {
  const s = setup();
  await bet(s.db, s.esc, s.chain, deposit(s.chain, s.esc, { wallet: A, amount: 300 * U, memo: memoFor(MINT, 1, k1) }), 300, A, k1);
  await bet(s.db, s.esc, s.chain, deposit(s.chain, s.esc, { wallet: B, amount: 100 * U, memo: memoFor(MINT, 1, k2) }), 100, B, k2);
  settleRound(s.db, s.esc, MINT, { kol: k1, signature: "buy1", slot: 1, blockTime: Date.now() + 1 });
  return s;
}

test("settling queues one payout per bet; the winner gets stake plus winnings minus the 2% cut, and a second run pays nobody twice", async () => {
  const { db, esc, chain } = await settledPool();
  const rows = db.prepare("select * from payouts order by id").all() as any[];
  assert.equal(rows.length, 1, "the loser has nothing to be paid");
  assert.equal(rows[0].wallet, A);
  assert.equal(rows[0].amount, 300 * U + Math.floor(100 * U * 0.98));
  const r1 = await processPayouts(db, chain, esc);
  assert.equal(r1.sent, 1);
  const r2 = await processPayouts(db, chain, esc);
  assert.equal(r2.sent, 0);
  assert.equal(chain.sent.length, 1);
  assert.equal((db.prepare("select status from payouts").get() as any).status, "sent");
  /* settling again changes nothing */
  settleRound(db, esc, MINT, { kol: k1, signature: "buy1", slot: 1, blockTime: Date.now() + 1 });
  assert.equal(count(db, "payouts"), 1);
});

test("the payout tx is signed by the pot, moves the exact amount to the winner's own token account, and the signature is valid", async () => {
  const { db, esc, chain } = await settledPool();
  await processPayouts(db, chain, esc);
  const raw = Buffer.from(chain.sent[0], "base64");
  const sig = raw.subarray(1, 65), msg = raw.subarray(65);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pot.publicKey)]);
  assert.ok(verify(null, msg, createPublicKey({ key: spki, format: "der", type: "spki" }), sig));
  const amount = (db.prepare("select amount from payouts").get() as any).amount;
  const want = Buffer.concat([Buffer.from([12]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(amount)); return b; })(), Buffer.from([6])]);
  assert.ok(raw.includes(want), "transferChecked of the exact amount");
  assert.ok(raw.includes(Buffer.from(b58decode(associatedTokenAddress(A, WPM)))), "to the winner's own ATA");
  assert.ok(!raw.includes(Buffer.from(b58decode(associatedTokenAddress(B, WPM)))), "and nobody else's");
  assert.equal((db.prepare("select claim_tx_sig from bets where wallet = ?").get(A) as any).claim_tx_sig, b58encode(sig));
});

test("crash after the tx was sent but before we noted it: the retry re-sends the SAME tx and pays once", async () => {
  const { db, esc, chain } = await settledPool();
  chain.failSend = 1; /* the network got it, our call blew up */
  await processPayouts(db, chain, esc);
  const row = db.prepare("select * from payouts").get() as any;
  assert.equal(row.status, "sending");
  assert.ok(row.raw_tx && row.tx_sig, "the signed tx was stored before sending");
  await processPayouts(db, chain, esc);
  assert.equal((db.prepare("select status from payouts").get() as any).status, "sent");
  assert.equal(chain.landed.size, 1);
  assert.equal([...chain.landed.values()][0], 1);
  assert.ok(chain.sent.every((s) => s === chain.sent[0]), "every send was the identical tx");
});

test("crash while sending, tx never reached the network, blockhash still valid: re-sent, not rebuilt; once it expires it is rebuilt exactly once", async () => {
  const { db, esc, chain } = await settledPool();
  chain.dropSends = true;
  await processPayouts(db, chain, esc);
  const first = db.prepare("select * from payouts").get() as any;
  assert.equal(first.status, "sending");
  await processPayouts(db, chain, esc);
  assert.equal((db.prepare("select tx_sig from payouts").get() as any).tx_sig, first.tx_sig, "same tx while its blockhash can still land");
  chain.height += 1000; /* blockhash expired and the sig is unknown: it can never land */
  await processPayouts(db, chain, esc);
  assert.equal((db.prepare("select status from payouts").get() as any).status, "pending");
  chain.dropSends = false;
  await processPayouts(db, chain, esc);
  await processPayouts(db, chain, esc);
  assert.equal((db.prepare("select status from payouts").get() as any).status, "sent");
  assert.equal(chain.landed.size, 1, "exactly one payout reached the chain");
});

test("two payout workers at once cannot both send the same row", async () => {
  const { db, esc, chain } = await settledPool();
  const [a, b] = await Promise.all([processPayouts(db, chain, esc), processPayouts(db, chain, esc)]);
  assert.equal(a.sent + b.sent, 1);
  assert.equal(chain.landed.size, 1);
  /* and a second process sharing the database loses the claim */
  const row = db.prepare("select id from payouts").get() as any;
  assert.equal(Number(db.prepare("update payouts set status = 'sending' where id = ? and status = 'pending'").run(row.id).changes), 0);
});

test("no winner: everyone is refunded their exact stake, and a voided market refunds too", async () => {
  const { db, esc, chain } = setup();
  await bet(db, esc, chain, deposit(chain, esc, { wallet: A, amount: 50 * U }), 50, A, k1);
  settleRound(db, esc, MINT, { kol: k2, signature: "b", slot: 1, blockTime: Date.now() + 1 });
  const p = db.prepare("select * from payouts").all() as any[];
  assert.equal(p.length, 1); assert.equal(p[0].amount, 50 * U); assert.equal(p[0].kind, "refund");
  const s2 = setup();
  await bet(s2.db, s2.esc, s2.chain, deposit(s2.chain, s2.esc, { wallet: B, amount: 70 * U, memo: memoFor(MINT, 1, k1) }), 70, B, k1);
  closeMarket(s2.db, s2.esc, MINT, "void test");
  const q = s2.db.prepare("select * from payouts").all() as any[];
  assert.equal(q.length, 1); assert.equal(q[0].amount, 70 * U);
  await processPayouts(s2.db, s2.chain, s2.esc);
  assert.equal(s2.chain.landed.size, 1);
});

/* ---------------- safety rails ---------------- */

test("a payout over the single cap is blocked for a human, not sent", async () => {
  const { db, esc, chain } = await settledPool();
  const was = config.maxPayoutWpm; config.maxPayoutWpm = 100;
  try { await processPayouts(db, chain, esc); } finally { config.maxPayoutWpm = was; }
  assert.equal((db.prepare("select status from payouts").get() as any).status, "blocked");
  assert.equal(chain.sent.length, 0);
  assert.ok(getMeta<any>(db, "pot_alert")?.msg.includes("blocked"));
});

test("the 24 hour payout cap stops further payouts", async () => {
  const { db, esc, chain } = await settledPool();
  const was = config.dailyPayoutCapWpm; config.dailyPayoutCapWpm = 100;
  try { await processPayouts(db, chain, esc); } finally { config.dailyPayoutCapWpm = was; }
  assert.equal(chain.sent.length, 0);
  assert.equal((db.prepare("select status from payouts").get() as any).status, "pending");
});

test("a pot without enough $WPM alerts and does not overdraw; topping up lets it pay", async () => {
  const { db, esc, chain } = await settledPool();
  chain.balance = 10n * 1000000n;
  await processPayouts(db, chain, esc);
  assert.equal(chain.sent.length, 0);
  assert.match(getMeta<any>(db, "pot_alert").msg, /too low/);
  chain.balance = 100_000n * 1000000n;
  await processPayouts(db, chain, esc);
  assert.equal(chain.landed.size, 1);
  chain.balance = null; /* token account missing */
  const s = await settledPool();
  s.chain.balance = null;
  await processPayouts(s.db, s.chain, s.esc);
  assert.equal(s.chain.sent.length, 0);
});

test("a payout the books do not back (forged row, wrong wallet, too much, no deposit) is blocked, never sent", async () => {
  const { db, esc, chain } = await settledPool();
  const now = Date.now();
  const ins = (key: string, bet: number | null, wallet: string, amount: number) => db.prepare("insert into payouts(key, bet_id, wallet, amount, kind, created_at, updated_at) values (?, ?, ?, ?, 'payout', ?, ?)").run(key, bet, wallet, amount, now, now);
  ins("evil1", null, B, 5 * U);                                                   /* no bet behind it */
  const bBet = (db.prepare("select id from bets where wallet = ?").get(B) as any).id; /* B lost: owed 0 */
  ins("bet#" + bBet + " payout", bBet, B, 100 * U);
  const aBet = (db.prepare("select id from bets where wallet = ?").get(A) as any).id;
  db.prepare("update payouts set status = 'sent' where bet_id = ?").run(aBet);
  assert.throws(() => ins("evil3", aBet, A, 1), /UNIQUE/); /* a second payout for a bet that already has one is refused by the database */
  await processPayouts(db, chain, esc);
  assert.equal(chain.sent.length, 0);
  assert.equal(count(db, "payouts", "where status = 'blocked'"), 2);
});

test("a payout with a bad recipient address is blocked", async () => {
  const { db, esc, chain } = await settledPool();
  db.prepare("update payouts set wallet = 'nope'").run();
  await processPayouts(db, chain, esc);
  assert.equal(chain.sent.length, 0);
  assert.equal((db.prepare("select status from payouts").get() as any).status, "blocked");
});

test("pot status reports balance versus what is owed, and a sweep keeps everything owed in the pot", async () => {
  const { db, esc, chain } = await settledPool();
  const owed = liabilities(db);
  assert.ok(owed > 0);
  chain.balance = BigInt(owed + 5_000 * U);
  const st = await potStatus(db, chain, esc);
  assert.equal(st.pot, pot.address);
  assert.equal(st.pending, 1);
  const dry = await sweepExcess(db, chain, esc, B);
  assert.equal(dry.excess, 5_000); assert.equal(dry.sig, null); assert.equal(chain.sent.length, 0);
  const done = await sweepExcess(db, chain, esc, B, { execute: true });
  assert.equal(done.excess, 5_000); assert.ok(done.sig);
  chain.balance = BigInt(owed);
  assert.equal((await sweepExcess(db, chain, esc, B, { execute: true })).excess, 0);
  await assert.rejects(sweepExcess(db, chain, esc, pot.address), /bad sweep/);
});

test("a round pool cap applies to real bets", async () => {
  const { db, esc, chain } = setup();
  const was = config.maxRoundPool; config.maxRoundPool = 120;
  try {
    await bet(db, esc, chain, deposit(chain, esc));
    await rejects(bet(db, esc, chain, deposit(chain, esc, { wallet: B }), 100, B), /capped/);
  } finally { config.maxRoundPool = was; }
});

/* ---------------- secrets and surface ---------------- */

test("the pot secret is read only from the environment, never appears in public config, status, or source, and demo mode ignores it", () => {
  const secret = JSON.stringify([...pot.secret]);
  assert.equal(parseSecret(secret).address, pot.address);
  assert.throws(() => parseSecret("[1,2,3]"), /64 byte/);
  assert.ok(!JSON.stringify(publicConfig()).includes(b58encode(pot.secret)));
  assert.ok(!JSON.stringify(publicConfig()).includes(secret));
  assert.ok(!JSON.stringify(publicConfig()).includes("POT_WALLET_SECRET"));
  const SRC = join(import.meta.dirname, "..", "src");
  const files: string[] = [];
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  walk(SRC); walk(join(import.meta.dirname, "..", "web"));
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    const hits = t.match(/POT_WALLET_SECRET/g)?.length ?? 0;
    if (!f.endsWith("escrow/real.ts")) assert.equal(hits, 0, `${f} must not touch the secret`);
    assert.ok(!/console\.\w+\([^)]*secret/i.test(t.replace(/\/\*[\s\S]*?\*\//g, "")), `${f} logs a secret`);
  }
  assert.equal(config.bettingMode, "demo", "default is demo");
});

test("tx building: shortvec, account ordering and signatures round-trip", () => {
  const payer = generateKeypair();
  const dest = generateKeypair().address;
  const msg = compileMessage(payer.address, [createAtaIdempotent({ payer: payer.address, ata: dest, owner: A, mint: WPM }), transferChecked({ source: dest, mint: WPM, dest, authority: payer.address, amount: 5n, decimals: 6 }), memoIx("hi")], b58encode(new Uint8Array(32)));
  assert.equal(msg[0], 1, "one signer");
  assert.deepEqual([...msg.subarray(4, 36)], [...payer.publicKey], "fee payer is the first account");
  const raw = serializeTx(msg, [new Uint8Array(64)]);
  assert.equal(raw.length, 1 + 64 + msg.length);
});

test("the write routes and the pot status route are protected: no admin/withdraw route, status needs a long token", () => {
  const server = readFileSync(join(import.meta.dirname, "..", "src", "server.ts"), "utf8");
  assert.match(server, /timingSafeEqual/);
  assert.match(server, /want\.length >= 24/);
  assert.ok(!/POST" && p === "\/api\/ops/.test(server));
  const bets = server.slice(server.indexOf("/bets$/"));
  assert.match(bets.slice(0, 600), /limit\(req\)/);
});

test("before launch nothing can be staked and nobody has a balance: the default escrow is closed", async () => {
  const { makeEscrow } = await import("../src/escrow/index.ts");
  const db = openDb(":memory:");
  createMarket(db, { mint: MINT, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "test" });
  const e = makeEscrow(db);
  assert.equal(e.mode, "closed");
  assert.throws(() => placeBet(db, e, A, MINT, k1, 100), /opens at launch/);
  assert.equal(count(db, "bets"), 0);
  assert.equal(count(db, "users"), 0);
});
