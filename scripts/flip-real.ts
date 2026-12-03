/* Pre-flip check for real betting. Prints the exact Render env to set for a mint. Changes nothing.
   node scripts/flip-real.ts <WPM mint>                                                         */
import { config } from "../src/config.ts";
import { Rpc } from "../src/watcher/rpc.ts";
import { RpcChain } from "../src/escrow/real.ts";
import { associatedTokenAddress } from "../src/lib/pda.ts";
import { isSolanaAddress } from "../src/lib/base58.ts";

const mint = process.argv[2] ?? "";
if (!isSolanaAddress(mint)) { console.error("usage: flip-real.ts <mint>"); process.exit(1); }
const POT = "fYJ3ozKsS7fkrg4ufR53gV848pHabRCBBaDXN54GNyk";
const rpc = new Rpc(config.rpcUrl, 3), chain = new RpcChain(rpc);
const mi = await chain.mintInfo(mint);
if (!mi) { console.error("mint not found on this RPC (not launched yet?)"); process.exit(2); }
const prog = mi.owner === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" ? "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" : mi.owner === "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" ? "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" : "";
if (!prog) { console.error("mint owner is not a token program:", mi.owner); process.exit(3); }
const sol = (await rpc.call<any>("getBalance", [POT, { commitment: "confirmed" }])).value / 1e9;
console.log(`pot ${POT} has ${sol} SOL (needs >= 0.02)`);
console.log(`pot token account ${associatedTokenAddress(POT, mint, prog)} (created by the first bettor's transfer)`);
console.log("set on Render:");
console.log(`  WPM_MINT=${mint}\n  WPM_DECIMALS=${mi.decimals}\n  WPM_TOKEN_PROGRAM=${prog}\n  BETTING_MODE=real`);
console.log(prog.startsWith("Tokenz") ? "token program: Token-2022" : "token program: classic SPL");
