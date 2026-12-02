/*
  Replays a real past market against live chain data.
  Opens a market for a coin that already graduated (opened at its real graduation time), places demo bets
  timed before the first KOL buy, then runs the real watcher once. The watcher reads the chain and settles
  the market on whichever listed wallet actually bought first, with that transaction as proof.

  node scripts/replay.ts [--mint <mint>] [--bettor <address> --pick <kol id> --amount 250]
*/
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { DemoEscrow } from "../src/escrow/index.ts";
import { createMarket, getMarket, marketDetail } from "../src/markets/service.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { Watcher } from "../src/watcher/watcher.ts";
import { fromJupiter } from "../src/feed/graduated.ts";
import { KOL_BY_ID } from "../src/kols.ts";
import { demoBet, demoWallet } from "./demo-lib.ts";

const arg = (k: string, d = "") => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const mint = arg("--mint", "F48FcVZSX7yj17mN8ig4GQKY6gM4QK3gzRgxTrTegam4");
const db = openDb(config.dbPath);
const escrow = new DemoEscrow(db);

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
  const m = getMarket(db, mint)!;
  /* demo bettors, all placed in the first 9 minutes after open */
  const picks: [string, number][] = [["dior100x", 400], ["cupseyy", 650], ["cented7", 300], ["chairman_dn", 250], ["flippingprofits", 120], ["memeretire", 90], ["dior100x", 150], ["slingoorio", 200], ["ga__ke", 80], ["cupseyy", 175]];
  picks.forEach(([kol, amt], i) => { if (KOL_BY_ID.has(kol)) demoBet(db, escrow, demoWallet(), mint, kol, amt, m.opened_at + 40_000 + i * 50_000); });
  const bettor = arg("--bettor");
  if (bettor) demoBet(db, escrow, bettor, mint, arg("--pick", "dior100x"), Number(arg("--amount", "250")), m.opened_at + 300_000);
  console.log(`opened replay market $${m.symbol} at its graduation time ${new Date(m.opened_at).toISOString()}`);
}

const w = new Watcher(db, new Rpc(config.rpcUrl, config.rpcRps), escrow, "ata");
for (let i = 0; i < 4 && getMarket(db, mint)!.status === "open"; i++) {
  const s = await w.cycle();
  console.log(`watcher pass: ${s.accountsChecked} accounts, ${s.accountsChanged} changed, ${s.txFetched} tx, ${s.buysSeen} buys, settled ${s.settled.length}${s.errors.length ? " errors " + s.errors.join("; ") : ""}`);
}
const d = marketDetail(db, mint);
if (d.status === "settled") console.log(`settled: ${d.winner!.name} bought $${d.symbol} first, ${d.proof!.secondsAfterOpen}s after open. proof ${d.proof!.solscan}`);
else console.log(`still ${d.status}`);
