/*
  Replays a real past coin against live chain data, round by round.
  Opens a market at the coin's real graduation time, scans the chain once to learn when each listed
  wallet really bought, places demo bets inside every round window, then runs the real watcher. The
  watcher settles each round on the earliest buy of a wallet that was not in yet, opens the next
  round at that buy's time, and keeps going until every wallet that bought is in. Each settled round
  links the real transaction as proof. Settlement here is the production code path, only the bets are demo.

  node scripts/replay.ts [--mint <mint>] [--reset] [--bettor <address>]
*/
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { createMarket, getMarket, marketDetail } from "../src/markets/service.ts";
import { KOL_BY_WALLET, KOLS } from "../src/kols.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { Watcher } from "../src/watcher/watcher.ts";
import { fromJupiter } from "../src/feed/graduated.ts";
import { KOL_BY_ID } from "../src/kols.ts";
import { demoBet, demoWallet } from "./demo-lib.ts";

const arg = (k: string, d = "") => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const mint = arg("--mint", "F48FcVZSX7yj17mN8ig4GQKY6gM4QK3gzRgxTrTegam4");
const db = openDb(config.dbPath);
const escrow = new DemoEscrow(db);

if (process.argv.includes("--reset")) {
  for (const t of ["round_fees", "bets", "market_buyers", "ata_watch", "rounds"]) db.prepare(`delete from ${t} where market_id = ?`).run(mint);
  db.prepare("delete from seen_buys where mint = ?").run(mint);
  db.prepare("delete from markets where id = ?").run(mint);
}

if (!getMarket(db, mint)) {
  const g = (await fromJupiter()).find((x) => x.mint === mint);
  let meta = g ? { symbol: g.symbol, name: g.name, image: g.image, launchpad: g.launchpad, pool: g.pool, graduatedAt: g.graduatedAt, mcap: g.mcapUsd, liq: g.liqUsd } : null;
  if (!meta) {
    const r = await (await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`)).json() as { baseToken: { symbol: string; name: string }; info?: { imageUrl?: string }; pairCreatedAt: number; pairAddress: string; marketCap?: number; liquidity?: { usd?: number } }[];
    const p = r.sort((a, b) => a.pairCreatedAt - b.pairCreatedAt)[0];
    if (!p) throw new Error("coin not found on Jupiter or DexScreener");
    meta = { symbol: p.baseToken.symbol, name: p.baseToken.name, image: p.info?.imageUrl ?? null, launchpad: null, pool: p.pairAddress, graduatedAt: p.pairCreatedAt, mcap: p.marketCap ?? null, liq: p.liquidity?.usd ?? null };
  }
  createMarket(db, { mint, symbol: meta.symbol, name: meta.name, imageUrl: meta.image, launchpad: meta.launchpad, pool: meta.pool, graduatedAt: meta.graduatedAt, openedAt: meta.graduatedAt, mcapUsd: meta.mcap, liqUsd: meta.liq, source: "replay" });
}
const m = getMarket(db, mint)!;
const rpc = new Rpc(config.rpcUrl, config.rpcRps);

/* 1. scan only: learn when each listed wallet really bought, settle nothing */
const scan = new Watcher(db, rpc, escrow, "ata", { replay: true, scanOnly: true });
for (let i = 0; i < 2; i++) { const s = await scan.cycle(); console.log(`scan: ${s.accountsChecked} accounts, ${s.txFetched} tx, ${s.buysSeen} buys${s.errors.length ? " errors " + s.errors.join("; ") : ""}`); }

/* the order the wallets bought in, one entry per wallet, from the stored chain data */
const seen = db.prepare("select wallet, slot, block_time from seen_buys where mint = ? and block_time >= ? order by slot, tx_index, signature").all(mint, m.opened_at) as { wallet: string; block_time: number }[];
const plan: { kol: string; at: number }[] = [];
for (const r of seen) { const k = KOL_BY_WALLET.get(r.wallet); if (k && !plan.some((x) => x.kol === k.id)) plan.push({ kol: k.id, at: r.block_time }); }
console.log(`${plan.length} listed wallets bought ${m.symbol} so far`);

/* 2. demo bets inside a round's window: some on the wallet that really buys next, some on later ones */
const AMTS = [400, 250, 650, 120, 300, 90, 175, 200];
let amtI = 0;
/* optional: a bettor address that backs the wallet that really buys next, in every round */
const bettor = arg("--bettor");
function betRound(n: number, opensAt: number) {
  const next = plan[n - 1];
  if (!next || next.at - opensAt < 4000) return;
  const inIds = new Set(plan.slice(0, n - 1).map((x) => x.kol));
  const others = KOLS.map((k) => k.id).filter((id) => !inIds.has(id) && id !== next.kol);
  const pickIds = [next.kol, others[(n * 3) % others.length], others[(n * 3 + 7) % others.length], next.kol, others[(n * 3 + 13) % others.length]];
  const gap = next.at - opensAt;
  if (bettor) demoBet(db, escrow, bettor, mint, next.kol, 250, opensAt + Math.floor(gap * 0.5));
  pickIds.forEach((kol, i) => demoBet(db, escrow, demoWallet(), mint, kol, AMTS[amtI++ % AMTS.length], opensAt + Math.floor(gap * (0.1 + 0.2 * i))));
}
betRound(1, m.opened_at);

/* 3. the real watcher settles round after round, bets for the next round go in as each one opens */
const w = new Watcher(db, rpc, escrow, "ata", {
  replay: true,
  onSettle: (id, r) => { if (id === mint && r.next) { const row = db.prepare("select opened_at from rounds where market_id = ? and number = ?").get(id, r.next) as { opened_at: number }; betRound(r.next, row.opened_at); } },
});
for (let i = 0; i < 4 && getMarket(db, mint)!.status === "open"; i++) {
  const s = await w.cycle();
  console.log(`watcher pass: ${s.accountsChecked} accounts, ${s.accountsChanged} changed, ${s.txFetched} tx, ${s.buysSeen} buys, settled ${s.settled.length}${s.errors.length ? " errors " + s.errors.join("; ") : ""}`);
  if (!s.settled.length && !s.errors.length) break;
}

const d = marketDetail(db, mint);
console.log(`$${d.symbol} market is ${d.status}, ${d.roundsSettled} rounds settled, round ${d.round.number} ${d.status === "open" ? "open" : "last"}, ${d.alreadyIn} of ${d.listed} wallets in`);
for (const r of [...d.rounds].reverse()) {
  if (r.winner && r.proof) console.log(`round ${r.number}: ${r.winner.name} bought ${r.proof.secondsAfterOpen}s after open, pool ${r.pool} $WPM, paid ${r.paid} $WPM, proof ${r.proof.solscan}`);
  else console.log(`round ${r.number}: refunded, ${r.voidReason}`);
}
for (const a of d.alsoIn) console.log(`also bought between rounds: ${a.kol.name} ${a.solscan}`);
