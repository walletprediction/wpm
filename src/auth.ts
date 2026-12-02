/*
  Sign in with a Solana wallet. The server issues a one-time message, the wallet signs it
  (Phantom or Solflare signMessage), and the server checks the ed25519 signature against the
  wallet's public key. No password, no transaction, nothing leaves the wallet.
*/
import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { DB } from "./db.ts";
import { b58decode, isSolanaAddress } from "./lib/base58.ts";
import { config, site } from "./config.ts";
import { HttpError } from "./escrow/index.ts";

const NONCE_TTL = 5 * 60_000;

export function buildMessage(wallet: string, nonce: string, issuedAt: Date) {
  return `${site.domain} wants you to sign in with your Solana account:\n${wallet}\n\nSign in to ${site.name}. This does not send a transaction or cost anything.\n\nURI: https://${site.domain}\nNonce: ${nonce}\nIssued At: ${issuedAt.toISOString()}`;
}

export function issueNonce(db: DB, wallet: string) {
  if (!isSolanaAddress(wallet)) throw new HttpError(400, "That is not a Solana address.");
  const nonce = randomBytes(12).toString("hex");
  const message = buildMessage(wallet, nonce, new Date());
  db.prepare("insert into nonces(wallet, message, expires_at) values (?, ?, ?) on conflict(wallet) do update set message = excluded.message, expires_at = excluded.expires_at")
    .run(wallet, message, Date.now() + NONCE_TTL);
  return { message };
}

export function verifyEd25519(wallet: string, message: string, signature: Uint8Array): boolean {
  const pub = b58decode(wallet);
  if (pub.length !== 32 || signature.length !== 64) return false;
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pub).toString("base64url") }, format: "jwk" });
  return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature));
}

function decodeSig(s: string): Uint8Array {
  if (/^[0-9a-f]{128}$/i.test(s)) return Buffer.from(s, "hex");
  if (/^[A-Za-z0-9+/=]{86,88}$/.test(s) && s.endsWith("=")) return Buffer.from(s, "base64");
  return b58decode(s);
}

export function verifySignIn(db: DB, wallet: string, signature: string) {
  const row = db.prepare("select message, expires_at from nonces where wallet = ?").get(wallet) as { message: string; expires_at: number } | undefined;
  if (!row || row.expires_at < Date.now()) throw new HttpError(401, "Sign-in expired. Try again.");
  let ok = false;
  try { ok = verifyEd25519(wallet, row.message, decodeSig(signature)); } catch { ok = false; }
  if (!ok) throw new HttpError(401, "Signature did not match this wallet.");
  db.prepare("delete from nonces where wallet = ?").run(wallet);
  const token = randomBytes(24).toString("base64url");
  db.prepare("insert into sessions(token, wallet, expires_at) values (?, ?, ?)").run(token, wallet, Date.now() + config.sessionDays * 86400_000);
  return { token, wallet };
}

export function sessionWallet(db: DB, token: string | null | undefined): string | null {
  if (!token) return null;
  const r = db.prepare("select wallet, expires_at from sessions where token = ?").get(token) as { wallet: string; expires_at: number } | undefined;
  if (!r || r.expires_at < Date.now()) return null;
  return r.wallet;
}

export function endSession(db: DB, token: string | null | undefined) {
  if (token) db.prepare("delete from sessions where token = ?").run(token);
}
