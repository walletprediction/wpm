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
  closes_at integer not null,     -- ms, the open round's deadline, no buy by then = refund and close
  mcap_usd real,
  liq_usd real,
  vol24_usd real,                 -- 24h volume from the last fresh stats, null until known
  status text not null default 'open',  -- open | closed (settled rounds live in the rounds table)
  winner text,                    -- legacy, unused since rounds
  proof_sig text,                 -- legacy
  proof_slot integer,             -- legacy
  proof_time integer,             -- legacy
  settled_at integer,             -- legacy
  void_reason text,               -- why the market closed
  source text,
  created_at integer not null
);
create index if not exists markets_status on markets(status, graduated_at);

create table if not exists rounds (
  id integer primary key autoincrement,
  market_id text not null references markets(id),
  number integer not null,
  opened_at integer not null,     -- ms, buys before this do not count for this round
  closes_at integer not null,     -- ms, no buy by then = refund this round and close the market
  status text not null default 'open',  -- open | settled | void
  winner text,                    -- kol id whose buy settled the round (with a same slot tie, the first of the winners)
  winners text,                   -- every winning kol id, comma separated, more than one only on a same slot tie
  proof_sig text,
  proof_slot integer,
  proof_time integer,             -- ms, block time of the winning buy
  settled_at integer,
  void_reason text,
  pool integer not null default 0,      -- base units staked in bets that counted
  winnings integer not null default 0,  -- base units paid to winners on top of their stakes, after the fee
  fee integer not null default 0,
  unique (market_id, number)
);
create index if not exists rounds_market on rounds(market_id, status);

create table if not exists market_buyers (
  market_id text not null references markets(id),
  kol text not null,
  signature text not null,
  slot integer not null,
  block_time integer not null,    -- ms
  round_id integer,               -- the round this buy settled, null when it landed between rounds
  primary key (market_id, kol)
);

create table if not exists bets (
  id integer primary key autoincrement,
  market_id text not null references markets(id),
  round_id integer,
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

create table if not exists fees (   -- legacy, replaced by round_fees
  market_id text primary key,
  total integer not null,
  team integer not null,
  buybacks integer not null,
  winners_pot integer not null,
  marketing integer not null,
  at integer not null
);

create table if not exists round_fees (
  round_id integer primary key references rounds(id),
  market_id text not null,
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
  paid_lamports text,             -- SOL and WSOL the wallet spent in the tx (null: row from before the minimum buy size)
  paid_stable text,               -- USDC and USDT spent, 6 decimal units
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

create table if not exists audit_cursor (
  ata text primary key,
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
  if (!cols.includes("closed_at")) db.exec("alter table markets add column closed_at integer");
  if (!cols.includes("vol24_usd")) db.exec("alter table markets add column vol24_usd real");
  migrateRounds(db);
  migrateGuards(db);
  return db;
}

/*
  Databases from before rounds: every market becomes round 1. A market that had settled keeps going
  with a fresh round 2 that leaves out the wallet that already bought. A void market is closed.
*/
export function migrateRounds(db: DB) {
  const betCols = (db.prepare("pragma table_info(bets)").all() as { name: string }[]).map((c) => c.name);
  if (!betCols.includes("round_id")) {
    db.exec("alter table bets add column round_id integer");
    const now = Date.now();
    const win = Number(process.env.MARKET_WINDOW_HOURS || 24) * 3600_000;
    db.exec("begin immediate");
    try {
      const ms = db.prepare("select * from markets").all() as Record<string, any>[];
      for (const m of ms) {
        const settled = m.status === "settled", void_ = m.status === "void";
        const r1 = db.prepare(`insert into rounds(market_id, number, opened_at, closes_at, status, winner, proof_sig, proof_slot, proof_time, settled_at, void_reason)
          values (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.id, m.opened_at, m.closes_at, settled ? "settled" : void_ ? "void" : "open", m.winner, m.proof_sig, m.proof_slot, m.proof_time, m.settled_at, m.void_reason);
        const rid = Number(r1.lastInsertRowid);
        db.prepare("update bets set round_id = ? where market_id = ?").run(rid, m.id);
        db.prepare("insert or ignore into round_fees(round_id, market_id, total, team, buybacks, winners_pot, marketing, at) select ?, market_id, total, team, buybacks, winners_pot, marketing, at from fees where market_id = ?").run(rid, m.id);
        if (settled) {
          db.prepare("insert or ignore into market_buyers(market_id, kol, signature, slot, block_time, round_id) values (?, ?, ?, ?, ?, ?)").run(m.id, m.winner, m.proof_sig, m.proof_slot ?? 0, m.proof_time ?? 0, rid);
          db.prepare("insert into rounds(market_id, number, opened_at, closes_at) values (?, 2, ?, ?)").run(m.id, now, now + win);
          db.prepare("update markets set status = 'open', closes_at = ? where id = ?").run(now + win, m.id);
        } else if (void_) {
          db.prepare("update markets set status = 'closed', closed_at = coalesce(settled_at, ?) where id = ?").run(now, m.id);
        }
      }
      db.exec("commit");
    } catch (e) { db.exec("rollback"); throw e; }
  }
  db.exec("create index if not exists bets_round on bets(round_id)");
}

/*
  Guards that make double settlement impossible at the database level, not just in code:
    one open round per market, one payout or refund per bet, and the winners column for same slot ties.
  Rows read before the minimum buy size existed are dropped so the watcher re-reads them with the check on.
*/
export function migrateGuards(db: DB) {
  const rc = (db.prepare("pragma table_info(rounds)").all() as { name: string }[]).map((c) => c.name);
  if (!rc.includes("winners")) { db.exec("alter table rounds add column winners text"); db.exec("update rounds set winners = winner where winner is not null"); }
  const sc = (db.prepare("pragma table_info(seen_buys)").all() as { name: string }[]).map((c) => c.name);
  if (!sc.includes("paid_lamports")) {
    db.exec("alter table seen_buys add column paid_lamports text; alter table seen_buys add column paid_stable text;");
    db.exec("delete from seen_buys; delete from ata_watch; delete from watch_cursor;");
  }
  db.exec(`create unique index if not exists rounds_one_open on rounds(market_id) where status = 'open';
    create unique index if not exists ledger_bet_once on ledger(ref) where ref glob 'bet#*';`);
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
