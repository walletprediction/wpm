/*
  Dry run of real betting against a local or devnet validator with a TEST mint (never mainnet):
    E2E_RPC=http://127.0.0.1:8899 E2E_MINT=<test mint> E2E_KEYS=<dir with bettor1.json bettor2.json funder.json> node scripts/real-e2e.ts
  Uses a throwaway pot key and an in-memory database.
*/
import { readFileSync } from "node:fs";
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { createMarket, settleRound, currentRound } from "../src/markets/service.ts";
import { KOLS } from "../src/kols.ts";
import { RealEscrow, RpcChain, buildBetTx, realBet, processPayouts, potStatus } from "../src/escrow/real.ts";
import { generateKeypair, parseSecret, signSingle, transferChecked, compileMessage } from "../src/lib/solana-tx.ts";
import { associatedTokenAddress } from "../src/lib/pda.ts";

const RPC = process.env.E2E_RPC!, MINT = process.env.E2E_MINT!, KEYS = process.env.E2E_KEYS!;
if (!/127\.0\.0\.1|localhost|devnet/.test(RPC)) throw new Error("e2e runs on localhost or devnet only");
const kp = (n: string) => parseSecret(readFileSync(`${KEYS}/${n}.json`, "utf8"));
const [b1, b2] = [kp("bettor1"), kp("bettor2")];
config.betCutoffSeconds = 0; config.minBuy.lamports = 40_000_000;
const rpc = new Rpc(RPC, 20); const chain = new RpcChain(rpc);
const db = openDb(":memory:");
const pot = generateKeypair();
const esc = new RealEscrow(db, pot, MINT, 6);
const COIN = "w6FCHtofEuKEj8hebwRcb4iyrj4JHCbFpCoeSAzpump";
const [k1, k2] = [KOLS[0].id, KOLS[1].id];
createMarket(db, { mint: COIN, symbol: "Warren", name: "Warren", graduatedAt: Date.now() - 60_000, openedAt: Date.now() - 30_000, source: "e2e" });
const log = (...a: unknown[]) => console.log(...a);
const bal = async (w: string) => Number((await chain.tokenBalance(associatedTokenAddress(w, MINT))) ?? 0n) / 1e6;

/* fund the pot with SOL for fees by moving it from bettor1 (sol only; the pot has no $WPM until bets arrive) */
{
  const bh = await chain.latestBlockhash();
  const data = Buffer.alloc(12); data.writeUInt32LE(2, 0); data.writeBigUInt64LE(50_000_000n, 4);
  const msg = compileMessage(b1.address, [{ program: "11111111111111111111111111111111", keys: [{ pubkey: b1.address, signer: true, writable: true }, { pubkey: pot.address, signer: false, writable: true }], data }], bh.blockhash);
  await chain.sendRaw(Buffer.from(signSingle(b1, msg).raw).toString("base64"));
}
async function place(w: typeof b1, kol: string, amount: number) {
  const round = currentRound(db, COIN)!.number;
  const t = await buildBetTx(esc, chain, w.address, COIN, round, kol, amount * 1e6);
  const { raw, signature } = signSingle(w, t.msg);
  await chain.sendRaw(Buffer.from(raw).toString("base64"));
  log(`deposit tx ${signature}`);
  for (let i = 0; i < 60; i++) {
    try { const r = await realBet(db, esc, chain, w.address, COIN, { kol, amount, sig: signature }); log(`  bet recorded`, r); return signature; }
    catch (e) { if ((e as any).status !== 202) throw e; await new Promise((r) => setTimeout(r, 2000)); }
  }
  throw new Error("never finalized");
}
log("pot", pot.address, "mint", MINT);
const before = [await bal(b1.address), await bal(b2.address)];
const s1 = await place(b1, k1, 300);
await place(b2, k2, 100);
try { await realBet(db, esc, chain, b1.address, COIN, { kol: k1, amount: 300, sig: s1 }); log("REPLAY ACCEPTED (bad)"); process.exit(1); } catch (e) { log("replay refused:", (e as Error).message); }
log("pot holds", await bal(pot.address), "$WPM");
settleRound(db, esc, COIN, { kol: k1, signature: "e2e-buy", slot: 1, blockTime: Date.now() + 1 });
for (let i = 0; i < 5; i++) { await processPayouts(db, chain, esc); await new Promise((r) => setTimeout(r, 1500)); }
const after = [await bal(b1.address), await bal(b2.address)];
log("bettor1 net", after[0] - before[0], "(expected +98)");
log("bettor2 net", after[1] - before[1], "(expected -100)");
log("payouts", db.prepare("select key, amount, status, tx_sig from payouts").all());
log(await potStatus(db, chain, esc));
if (Math.abs(after[0] - before[0] - 98) > 1e-6 || Math.abs(after[1] - before[1] + 100) > 1e-6) { log("E2E FAILED"); process.exit(1); }
log("E2E OK");
