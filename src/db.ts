import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = DatabaseSync;

const SCHEMA = `
create table if not exists markets (
  id text primary key,            -- the coin mint
  symbol text not null,
  name text not null,
  image_url text,
  launchpad text,
  pool text,
  graduated_at integer not null,  -- ms
  opened_at integer not null,     -- ms, buys before this do not count
  closes_at integer not null,     -- ms, no first buy by then = void and refund
  mcap_usd real,
  liq_usd real,
  status text not null default 'open',  -- open | settled | void
  winner text,                    -- kol id
  proof_sig text,
  proof_slot integer,
  proof_time integer,             -- ms, block time of the winning buy
  settled_at integer,
  void_reason text,
  source text,
  created_at integer not null
);
create index if not exists markets_status on markets(status, graduated_at);

create table if not exists bets (
  id integer primary key autoincrement,
  market_id text not null references markets(id),
  wallet text not null,
  kol text not null,
  amount integer not null,        -- base units (WPM_DECIMALS)
  placed_at integer not null,
  status text not null default 'open',  -- open | won | lost | refunded
  payout integer not null default 0,
  fee integer not null default 0
);
create index if not exists bets_market on bets(market_id);
create index if not exists bets_wallet on bets(wallet, placed_at);

create table if not exists users (
  wallet text primary key,
  balance integer not null default 0,   -- demo mode virtual balance, base units
  created_at integer not null
);

create table if not exists ledger (
  id integer primary key autoincrement,
  wallet text not null,
  kind text not null,             -- faucet | bet | payout | refund | deposit | withdraw
  amount integer not null,        -- signed, base units
  ref text,
  at integer not null
);

create table if not exists fees (
  market_id text primary key,
  total integer not null,
  team integer not null,
  buybacks integer not null,
  winners_pot integer not null,
  marketing integer not null,
  at integer not null
);

create table if not exists nonces (
  wallet text primary key,
  message text not null,
  expires_at integer not null
);

create table if not exists sessions (
  token text primary key,
  wallet text not null,
  expires_at integer not null
);

create table if not exists watch_cursor (
  wallet text primary key,
  last_sig text,
  last_slot integer,
  updated_at integer
);

create table if not exists seen_buys (
  signature text not null,
  wallet text not null,
  mint text not null,
  slot integer not null,
  tx_index integer not null default 0,
  block_time integer not null,    -- ms
  amount text not null,
  primary key (signature, wallet, mint)
);
create index if not exists seen_buys_mint on seen_buys(mint, slot);

create table if not exists ata_watch (
  ata text primary key,
  market_id text not null,
  kol text not null,
  wallet text not null,
  present integer not null,
  amount text not null,
  last_sig text,
  updated_at integer not null
);

create table if not exists meta (k text primary key, v text);
`;

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
  db.exec(SCHEMA);
  const cols = (db.prepare("pragma table_info(markets)").all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("token_program")) db.exec("alter table markets add column token_program text");
  return db;
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec("begin immediate");
  try { const r = fn(); db.exec("commit"); return r; }
  catch (e) { db.exec("rollback"); throw e; }
}

export function setMeta(db: DB, k: string, v: unknown) {
  db.prepare("insert into meta(k, v) values (?, ?) on conflict(k) do update set v = excluded.v").run(k, JSON.stringify(v));
}
export function getMeta<T>(db: DB, k: string): T | null {
  const r = db.prepare("select v from meta where k = ?").get(k) as { v: string } | undefined;
  return r ? JSON.parse(r.v) as T : null;
}
