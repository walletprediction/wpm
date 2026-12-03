/*
  Move pot funds above what is owed (open bets, held payouts, queued payouts, plus a buffer) to the cold / Squads address.
  Manual only; there is no HTTP route for this. Needs POT_WALLET_SECRET in the environment.

    node scripts/pot-sweep.ts <dest address> [keepWpm]          dry run, prints how much would move
    node scripts/pot-sweep.ts <dest address> [keepWpm] --yes    does it
*/
import { openDb } from "../src/db.ts";
import { config } from "../src/config.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { RealEscrow, RpcChain, loadPot, sweepExcess, potStatus } from "../src/escrow/real.ts";

const args = process.argv.slice(2).filter((a) => a !== "--yes");
const dest = args[0] || config.sweepAddress;
if (!dest || !config.wpmMint) { console.error("usage: pot-sweep.ts <dest> [keepWpm] [--yes]  (WPM_MINT must be set)"); process.exit(1); }
const db = openDb(config.dbPath);
const esc = new RealEscrow(db, loadPot(), config.wpmMint, config.wpmDecimals, config.wpmTokenProgram || undefined);
const chain = new RpcChain(new Rpc(config.rpcUrl, 2));
console.log(await potStatus(db, chain, esc));
const r = await sweepExcess(db, chain, esc, dest, { keepWpm: Number(args[1] ?? config.potMinBufferWpm), execute: process.argv.includes("--yes") });
console.log(r.sig ? `swept ${r.excess} $WPM, tx ${r.sig}` : `would sweep ${r.excess} $WPM (add --yes to send)`);
