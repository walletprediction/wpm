/*
  Where $WPM stakes live.

  demo   live now. Each wallet that signs in gets a virtual $WPM balance in the ledger.
         Bets debit it, payouts and refunds credit it. Nothing touches the chain.

  token  pending the $WPM mint. Stakes are real SPL transfers into an escrow wallet and
         payouts are sent back from it. The shape is here so the API and UI do not change.
*/
import type { DB } from "../db.ts";
import { config } from "../config.ts";

export interface Escrow {
  mode: "demo" | "token";
  ensureAccount(wallet: string): void;
  balance(wallet: string): number;
  /* take the stake for a bet; throws if the wallet cannot cover it */
  debit(wallet: string, amount: number, ref: string): void;
  /* pay out a win or a refund */
  credit(wallet: string, amount: number, kind: "payout" | "refund", ref: string): void;
}

export class DemoEscrow implements Escrow {
  mode = "demo" as const;
  db: DB;
  constructor(db: DB) { this.db = db; }
  ensureAccount(wallet: string) {
    const r = this.db.prepare("select wallet from users where wallet = ?").get(wallet);
    if (r) return;
    const start = config.demoStartBalance * 10 ** config.wpmDecimals;
    const now = Date.now();
    this.db.prepare("insert into users(wallet, balance, created_at) values (?, ?, ?)").run(wallet, start, now);
    this.db.prepare("insert into ledger(wallet, kind, amount, ref, at) values (?, 'faucet', ?, 'demo start balance', ?)").run(wallet, start, now);
  }
  balance(wallet: string) {
    const r = this.db.prepare("select balance from users where wallet = ?").get(wallet) as { balance: number } | undefined;
    return r?.balance ?? 0;
  }
  debit(wallet: string, amount: number, ref: string) {
    const res = this.db.prepare("update users set balance = balance - ? where wallet = ? and balance >= ?").run(amount, wallet, amount);
    if (res.changes !== 1) throw new HttpError(400, "Not enough $WPM for that bet.");
    this.db.prepare("insert into ledger(wallet, kind, amount, ref, at) values (?, 'bet', ?, ?, ?)").run(wallet, -amount, ref, Date.now());
  }
  credit(wallet: string, amount: number, kind: "payout" | "refund", ref: string) {
    if (amount <= 0) return;
    this.db.prepare("update users set balance = balance + ? where wallet = ?").run(amount, wallet);
    this.db.prepare("insert into ledger(wallet, kind, amount, ref, at) values (?, ?, ?, ?, ?)").run(wallet, kind, amount, ref, Date.now());
  }
}

export class TokenEscrow implements Escrow {
  mode = "token" as const;
  constructor() {
    if (!config.wpmMint) throw new Error("ESCROW_MODE=token needs WPM_MINT. Set it once $WPM is minted, or use ESCROW_MODE=demo.");
    if (!config.escrowWallet) throw new Error("ESCROW_MODE=token needs ESCROW_WALLET (the public key that holds stakes).");
  }
  ensureAccount(_wallet: string) {
    /* TODO(WPM_MINT): nothing to create; the user's $WPM token account is theirs. */
  }
  balance(_wallet: string): number {
    /* TODO(WPM_MINT): read the user's $WPM balance with getTokenAccountsByOwner(wallet, { mint: WPM_MINT }). */
    throw new HttpError(501, "Real $WPM balances go live after the mint.");
  }
  debit(_wallet: string, _amount: number, _ref: string) {
    /*
      TODO(WPM_MINT): the client builds and signs an SPL transferChecked of `amount` $WPM
      from the user to ESCROW_WALLET's token account, with a memo of `ref` (market id and pick).
      The API takes the signature, fetches the tx with getTransaction (finalized), and checks:
        mint == WPM_MINT, destination owner == ESCROW_WALLET, amount and decimals match,
        signer == wallet, memo == ref, signature not used before.
      Only then is the bet row written.
    */
    throw new HttpError(501, "On-chain $WPM bets go live after the mint.");
  }
  credit(_wallet: string, _amount: number, _kind: "payout" | "refund", _ref: string) {
    /*
      TODO(WPM_MINT): queue a payout. A separate signer process (never this web server) holds the
      escrow key, sends transferChecked to the winner, and writes the payout signature back so the
      won screen can link it. Fees move from escrow to the team, buyback, winners pot and marketing
      wallets in the same batch using splitFee().
    */
    throw new HttpError(501, "On-chain payouts go live after the mint.");
  }
}

/* devnet mode: same flow as TokenEscrow but against the wpm_escrow program on devnet with a test mint standing in for $WPM.
   Config only for now: the program id, test mint and public devnet RPC are wired, the bet/claim calls still go through the
   TODO paths above. Never reads the mainnet RPC url. */
export class DevnetEscrow extends TokenEscrow {
  mode = "devnet" as unknown as "token";
  constructor() {
    if (!config.escrowProgramId) throw new Error("ESCROW_MODE=devnet needs ESCROW_PROGRAM_ID (the deployed wpm_escrow program id).");
    super();
    if (/mainnet|helius/i.test(config.devnetRpcUrl)) throw new Error("ESCROW_MODE=devnet must use a devnet RPC url (DEVNET_RPC_URL).");
  }
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function makeEscrow(db: DB): Escrow {
  if (config.escrowMode === "devnet") return new DevnetEscrow();
  return config.escrowMode === "token" ? new TokenEscrow() : new DemoEscrow(db);
}
