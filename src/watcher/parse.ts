/*
  First-buy detection from a raw getTransaction result (json or jsonParsed encoding).

  A tx counts as a BUY of mint M by wallet W when all of these hold:
    the tx succeeded (meta.err is null)
    W's balance of M went up (sum over every token account W owns, pre vs post)
    W paid for it: W's SOL went down by more than the network fee, or W's WSOL, USDC or USDT went down
  SOL can only leave W if W signed, so a SOL buy is always W's own. A quote token can also leave
  through a delegate (some trading bots work that way), which still counts as W buying.
  Plain transfers and airdrops into W fail the "paid" test, so they never settle a market.
*/

export const QUOTE_MINTS = new Set([
  "So11111111111111111111111111111111111111112", // WSOL
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
]);

export type Buy = {
  wallet: string;
  mint: string;
  amount: bigint;        // raw token units gained
  signature: string;
  slot: number;
  blockTime: number;     // ms
  paidLamports: bigint;  // SOL spent excluding the fee, 0 if paid in a quote token
};

type TokenBal = { mint: string; owner?: string; uiTokenAmount: { amount: string } };
type AnyKey = string | { pubkey: string; signer?: boolean };

export function accountKeys(tx: any): { keys: string[]; signers: Set<string> } {
  const msg = tx?.transaction?.message ?? {};
  const raw: AnyKey[] = msg.accountKeys ?? msg.staticAccountKeys ?? [];
  const keys = raw.map((k) => (typeof k === "string" ? k : k.pubkey));
  const signers = new Set<string>();
  const nSig: number | undefined = msg.header?.numRequiredSignatures;
  raw.forEach((k, i) => {
    if (typeof k !== "string") { if (k.signer) signers.add(k.pubkey); }
    else if (nSig !== undefined && i < nSig) signers.add(k);
  });
  if (signers.size === 0 && keys[0]) signers.add(keys[0]); // fee payer always signs
  const loaded = tx?.meta?.loadedAddresses;
  if (loaded && raw.length && typeof raw[0] === "string") keys.push(...(loaded.writable ?? []), ...(loaded.readonly ?? []));
  return { keys, signers };
}

function tokenDeltas(pre: TokenBal[] = [], post: TokenBal[] = [], wallet: string) {
  const d = new Map<string, bigint>();
  for (const b of pre) if (b.owner === wallet) d.set(b.mint, (d.get(b.mint) ?? 0n) - BigInt(b.uiTokenAmount.amount));
  for (const b of post) if (b.owner === wallet) d.set(b.mint, (d.get(b.mint) ?? 0n) + BigInt(b.uiTokenAmount.amount));
  return d;
}

export function detectBuys(tx: any, wallet: string): Buy[] {
  if (!tx || !tx.meta || tx.meta.err) return [];
  const { keys, signers } = accountKeys(tx);
  const idx = keys.indexOf(wallet);
  const fee = BigInt(tx.meta.fee ?? 0);
  const isFeePayer = keys[0] === wallet && signers.has(wallet);
  let lamportDelta = 0n;
  if (idx >= 0 && tx.meta.preBalances && tx.meta.postBalances) {
    lamportDelta = BigInt(tx.meta.postBalances[idx]) - BigInt(tx.meta.preBalances[idx]);
  }
  const spentLamports = -(lamportDelta + (isFeePayer ? fee : 0n)); // > 0 means SOL left the wallet beyond the fee
  const deltas = tokenDeltas(tx.meta.preTokenBalances, tx.meta.postTokenBalances, wallet);
  let paidInQuote = false;
  for (const [m, v] of deltas) if (QUOTE_MINTS.has(m) && v < 0n) paidInQuote = true;
  const paid = spentLamports > 0n || paidInQuote;
  if (!paid) return [];
  const sig = tx.transaction?.signatures?.[0] ?? "";
  const out: Buy[] = [];
  for (const [mint, v] of deltas) {
    if (v <= 0n || QUOTE_MINTS.has(mint)) continue;
    out.push({
      wallet, mint, amount: v, signature: sig, slot: Number(tx.slot ?? 0),
      blockTime: Number(tx.blockTime ?? 0) * 1000,
      paidLamports: spentLamports > 0n ? spentLamports : 0n,
    });
  }
  return out;
}

/* earliest buy wins: lower slot first, then lower position inside the block */
export function earliest<T extends { slot: number; txIndex?: number; signature: string }>(c: T[]): T | undefined {
  return [...c].sort((a, b) => a.slot - b.slot || (a.txIndex ?? 0) - (b.txIndex ?? 0) || (a.signature < b.signature ? -1 : 1))[0];
}
