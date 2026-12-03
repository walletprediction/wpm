/* Just enough Solana transaction code to send SPL payouts and read keys, with no SDK: legacy messages, ed25519 via node:crypto. */
import { createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { b58decode, b58encode } from "./base58.ts";
import { ATA_PROGRAM, TOKEN_PROGRAM } from "./pda.ts";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

export type Keypair = { secret: Uint8Array /* 64 bytes: seed + public key */; seed: Uint8Array; publicKey: Uint8Array; address: string };

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const privateKeyObj = (seed: Uint8Array) => createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed)]), format: "der", type: "pkcs8" });

export function publicFromSeed(seed: Uint8Array): Uint8Array {
  const der = createPublicKey(privateKeyObj(seed)).export({ format: "der", type: "spki" }) as Buffer;
  return new Uint8Array(der.subarray(der.length - 32));
}

/* accepts the solana-keygen JSON array of 64 bytes, or a base58 string of the 64 byte secret. Never logs the input. */
export function parseSecret(raw: string): Keypair {
  const s = raw.trim();
  let bytes: Uint8Array;
  if (s.startsWith("[")) bytes = Uint8Array.from(JSON.parse(s) as number[]);
  else bytes = b58decode(s);
  if (bytes.length !== 64) throw new Error("pot secret must be a 64 byte keypair");
  const seed = bytes.slice(0, 32);
  const publicKey = publicFromSeed(seed);
  if (Buffer.compare(Buffer.from(publicKey), Buffer.from(bytes.slice(32))) !== 0) throw new Error("pot secret public half does not match its seed");
  return { secret: bytes, seed, publicKey, address: b58encode(publicKey) };
}

export function generateKeypair(): Keypair {
  const seed = new Uint8Array(32); crypto.getRandomValues(seed);
  const publicKey = publicFromSeed(seed);
  const secret = new Uint8Array(64); secret.set(seed); secret.set(publicKey, 32);
  return { secret, seed, publicKey, address: b58encode(publicKey) };
}

export const signBytes = (kp: Keypair, msg: Uint8Array): Uint8Array => new Uint8Array(edSign(null, Buffer.from(msg), privateKeyObj(kp.seed)));

function shortvec(n: number): number[] {
  const out: number[] = [];
  let v = n;
  for (;;) { const b = v & 0x7f; v >>= 7; if (v === 0) { out.push(b); return out; } out.push(b | 0x80); }
}

export type Ix = { program: string; keys: { pubkey: string; signer: boolean; writable: boolean }[]; data: Uint8Array };

/* legacy message: fee payer first, then writable signers, readonly signers, writable, readonly */
export function compileMessage(payer: string, ixs: Ix[], blockhash: string): Uint8Array {
  type M = { signer: boolean; writable: boolean };
  const metas = new Map<string, M>();
  const add = (k: string, signer: boolean, writable: boolean) => { const m = metas.get(k); if (m) { m.signer ||= signer; m.writable ||= writable; } else metas.set(k, { signer, writable }); };
  add(payer, true, true);
  for (const ix of ixs) { for (const k of ix.keys) add(k.pubkey, k.signer, k.writable); add(ix.program, false, false); }
  const rank = (m: M) => (m.signer ? (m.writable ? 0 : 1) : (m.writable ? 2 : 3));
  const keys = [...metas.keys()].sort((a, b) => a === payer ? -1 : b === payer ? 1 : rank(metas.get(a)!) - rank(metas.get(b)!));
  const nSign = keys.filter((k) => metas.get(k)!.signer).length;
  const nROSign = keys.filter((k) => metas.get(k)!.signer && !metas.get(k)!.writable).length;
  const nROUn = keys.filter((k) => !metas.get(k)!.signer && !metas.get(k)!.writable).length;
  const out: number[] = [nSign, nROSign, nROUn, ...shortvec(keys.length)];
  for (const k of keys) out.push(...b58decode(k));
  out.push(...b58decode(blockhash));
  out.push(...shortvec(ixs.length));
  for (const ix of ixs) {
    out.push(keys.indexOf(ix.program), ...shortvec(ix.keys.length), ...ix.keys.map((k) => keys.indexOf(k.pubkey)), ...shortvec(ix.data.length), ...ix.data);
  }
  return Uint8Array.from(out);
}

export function serializeTx(message: Uint8Array, signatures: Uint8Array[]): Uint8Array {
  return Uint8Array.from([...shortvec(signatures.length), ...signatures.flatMap((s) => [...s]), ...message]);
}

/* sign with one keypair that is the fee payer and the only signer */
export function signSingle(kp: Keypair, message: Uint8Array): { raw: Uint8Array; signature: string } {
  const sig = signBytes(kp, message);
  return { raw: serializeTx(message, [sig]), signature: b58encode(sig) };
}

const u64le = (n: bigint) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(n); return b; };

export function transferChecked(opts: { source: string; mint: string; dest: string; authority: string; amount: bigint; decimals: number; tokenProgram?: string }): Ix {
  return {
    program: opts.tokenProgram ?? TOKEN_PROGRAM,
    keys: [{ pubkey: opts.source, signer: false, writable: true }, { pubkey: opts.mint, signer: false, writable: false }, { pubkey: opts.dest, signer: false, writable: true }, { pubkey: opts.authority, signer: true, writable: false }],
    data: Uint8Array.from([12, ...u64le(opts.amount), opts.decimals]),
  };
}

export function createAtaIdempotent(opts: { payer: string; ata: string; owner: string; mint: string; tokenProgram?: string }): Ix {
  return {
    program: ATA_PROGRAM,
    keys: [
      { pubkey: opts.payer, signer: true, writable: true }, { pubkey: opts.ata, signer: false, writable: true }, { pubkey: opts.owner, signer: false, writable: false },
      { pubkey: opts.mint, signer: false, writable: false }, { pubkey: SYSTEM_PROGRAM, signer: false, writable: false }, { pubkey: opts.tokenProgram ?? TOKEN_PROGRAM, signer: false, writable: false },
    ],
    data: Uint8Array.from([1]),
  };
}

export function memoIx(text: string, signer?: string): Ix {
  return { program: MEMO_PROGRAM, keys: signer ? [{ pubkey: signer, signer: true, writable: false }] : [], data: new TextEncoder().encode(text) };
}
