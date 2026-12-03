/*
  Versioned migrations. PRAGMA user_version holds the number of the last migration applied.

  Rules:
    - every migration is idempotent on its own tables and columns, because databases that predate this system
      (user_version 0) already have some of them
    - each migration runs in its own transaction together with the user_version bump, so a crash leaves the
      database at the last whole version, never half way
    - before the first pending migration touches a database file that already holds data, the whole database is
      copied with VACUUM INTO to <file>.bak-v<from>-<timestamp>
    - data is only ever added, converted or backfilled, never dropped, except the stale caches noted in a migration
*/
import { mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { DB } from "../db.ts";
import { KOLS } from "../kols.ts";

export const BASELINE_SCHEMA = `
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

const cols = (db: DB, table: string) => (db.prepare("select name from pragma_table_info(?)").all(table) as { name: string }[]).map((c) => c.name);
/* DDL cannot take bound parameters. The names are constants in this file, and are checked anyway. */
const IDENT = /^[a-z_][a-z0-9_]*$/;
const TYPE = /^(text|integer|real)( default [0-9]+)?$/;
function addCol(db: DB, table: string, col: string, def: string) {
  if (!IDENT.test(table) || !IDENT.test(col) || !TYPE.test(def)) throw new Error("bad column definition");
  if (!cols(db, table).includes(col)) db.exec(["alter table", table, "add column", col, def].join(" "));
}

/* 1. everything up to and including rounds. Old databases (before rounds) are converted. */
function m1Baseline(db: DB) {
  db.exec(BASELINE_SCHEMA);
  addCol(db, "markets", "token_program", "text");
  addCol(db, "markets", "closed_at", "integer");
  addCol(db, "markets", "vol24_usd", "real");
  migrateRounds(db);
}

export function migrateRounds(db: DB) {
  const betCols = (db.prepare("pragma table_info(bets)").all() as { name: string }[]).map((c) => c.name);
  if (!betCols.includes("round_id")) {
    db.exec("alter table bets add column round_id integer");
    const now = Date.now();
    const win = Number(process.env.MARKET_WINDOW_HOURS || 24) * 3600_000;
    {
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
    }
  }
  db.exec("create index if not exists bets_round on bets(round_id)");
}


/* 2. double settlement guards, same slot ties, minimum buy size columns, audit cursor */
function m2Guards(db: DB) {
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


/* 3. kols table, coins and round history views, settlements, on-chain link columns for the escrow program */
function m3Directory(db: DB) {
  db.exec(`
    create table if not exists kols (
      id text primary key,
      handle text not null,
      name text not null,
      wallet text not null unique,
      pfp text not null,
      lane text not null,
      active integer not null default 1,   -- 0 takes the wallet out of markets, bets and the watcher
      created_at integer not null,
      updated_at integer not null
    );

    create table if not exists settlements (
      id integer primary key autoincrement,
      round_id integer not null unique references rounds(id),
      market_id text not null references markets(id),
      round_number integer not null,
      winning_kol text not null,            -- the first of the winners
      winners text not null,                -- every winning kol id, comma separated (more than one on a same slot tie)
      buy_sig text not null,                -- the buy transaction that settled the round
      slot integer not null,
      block_time integer not null,          -- ms
      solscan_url text not null,
      pool integer not null default 0,
      winnings integer not null default 0,
      fee integer not null default 0,
      payout_tx_sig text,                   -- on chain payout, null while ESCROW_MODE=demo
      resolve_tx_sig text,                  -- on chain resolve of the round, null while ESCROW_MODE=demo
      settled_at integer not null
    );
    create index if not exists settlements_market on settlements(market_id, round_number);
  `);
  /* on chain links for the Anchor escrow program, all null while ESCROW_MODE=demo */
  addCol(db, "rounds", "round_pda", "text");
  addCol(db, "rounds", "vault_address", "text");
  addCol(db, "rounds", "resolve_tx_sig", "text");
  addCol(db, "bets", "position_address", "text");
  addCol(db, "bets", "deposit_tx_sig", "text");
  addCol(db, "bets", "claim_tx_sig", "text");
  /* the tracked graduated coins: a markets row is the coin, so this is a view, not a second copy to keep in step */
  db.exec(`
    drop view if exists coins;
    create view coins as
      select id as mint, symbol, name, image_url as image, launchpad, pool, graduated_at, opened_at, closed_at, status, mcap_usd, liq_usd, vol24_usd
      from markets;
    drop view if exists round_history;
    create view round_history as
      select r.market_id, m.symbol, r.number as round, r.status, r.opened_at, r.settled_at,
             s.winning_kol, k.name as winner_name, s.winners, s.buy_sig, s.slot, s.block_time, s.solscan_url,
             r.pool, r.winnings as paid, r.void_reason
      from rounds r
      join markets m on m.id = r.market_id
      left join settlements s on s.round_id = r.id
      left join kols k on k.id = s.winning_kol
      where r.status != 'open';
  `);
  seedKols(db);
  /* backfill: every round settled before this migration gets its settlement row */
  db.exec(`insert or ignore into settlements(round_id, market_id, round_number, winning_kol, winners, buy_sig, slot, block_time, solscan_url, pool, winnings, fee, settled_at)
    select id, market_id, number, winner, coalesce(winners, winner), proof_sig, coalesce(proof_slot, 0), coalesce(proof_time, 0), 'https://solscan.io/tx/' || proof_sig, pool, winnings, fee, coalesce(settled_at, 0)
    from rounds where status = 'settled' and winner is not null and proof_sig is not null`);
}

/* kols.json is the seed. Names and wallets follow the file. The table keeps the active flag for wallets still listed; anyone no longer in the file is deactivated. Open bets on a dropped wallet are refunded (no fake settle). */
export function seedKols(db: DB) {
  const now = Date.now();
  const up = db.prepare(`insert into kols(id, handle, name, wallet, pfp, lane, active, created_at, updated_at) values (?, ?, ?, ?, ?, ?, 1, ?, ?)
    on conflict(id) do update set handle = excluded.handle, name = excluded.name, wallet = excluded.wallet, pfp = excluded.pfp, lane = excluded.lane, updated_at = excluded.updated_at`);
  for (const k of KOLS) up.run(k.id, k.handle, k.name, k.wallet, k.pfp, k.lane, now, now);
  const keep = new Set(KOLS.map((k) => k.id));
  const drop = db.prepare("update kols set active = 0, updated_at = ? where id = ? and active = 1");
  for (const row of db.prepare("select id from kols").all() as { id: string }[]) {
    if (!keep.has(row.id)) drop.run(now, row.id);
  }
  refundOpenBetsOnDroppedKols(db);
}

function refundOpenBetsOnDroppedKols(db: DB) {
  const rows = db.prepare("select id, wallet, amount from bets where status = 'open' and kol not in (select id from kols where active = 1)").all() as { id: number; wallet: string; amount: number }[];
  const now = Date.now();
  const upd = db.prepare("update bets set status = 'refunded', payout = amount, fee = 0 where id = ? and status = 'open'");
  const cred = db.prepare("update users set balance = balance + ? where wallet = ?");
  const led = db.prepare("insert into ledger(wallet, kind, amount, ref, at) values (?, 'refund', ?, ?, ?)");
  for (const b of rows) {
    if (upd.run(b.id).changes !== 1) continue;
    cred.run(b.amount, b.wallet);
    led.run(b.wallet, b.amount, `bet#${b.id} refund`, now);
  }
  const ata = db.prepare("select name from sqlite_master where type = 'table' and name = 'ata_watch'").get();
  if (ata) db.exec("delete from ata_watch where kol not in (select id from kols where active = 1)");
}

function m6DropRemovedKols(db: DB) {
  /* existing open markets drop any candidate no longer in kols.json; open bets on them are refunded */
  seedKols(db);
}

/* 4. wallet checks (who may bet), blocks, and payouts held for review */
function m4Gate(db: DB) {
  db.exec(`
    create table if not exists wallet_checks (
      wallet text primary key,
      verdict text not null,                -- ok | fresh | linked | kol | error
      reason text,
      first_tx_time integer,                -- ms, the wallet's oldest transaction found
      funders text,                         -- json: the SOL sources found, with the hop they were found at
      checked_at integer not null
    );
    create table if not exists wallet_blocks (
      wallet text primary key,
      reason text not null,
      source text not null,                 -- kol | funding | review | manual
      created_at integer not null
    );
    create table if not exists payout_holds (
      id integer primary key autoincrement,
      bet_id integer not null unique references bets(id),
      wallet text not null,
      round_id integer not null,
      amount integer not null,              -- base units that were not paid out (stake plus winnings)
      stake integer not null,
      reason text not null,
      status text not null default 'held',  -- held | released | rejected
      created_at integer not null,
      reviewed_at integer,
      note text
    );
    create index if not exists payout_holds_status on payout_holds(status);
  `);
}

export type Migration = { version: number; name: string; up: (db: DB) => void };
function m5Quality(db: DB) {
  addCol(db, "markets", "fees_sol", "real");
  addCol(db, "markets", "fees_to_mcap", "real");
  addCol(db, "markets", "price_change_1h", "real");
  addCol(db, "markets", "price_change_24h", "real");
  addCol(db, "markets", "liq_change_1h", "real");
  addCol(db, "markets", "quality_fail", "text");
  addCol(db, "markets", "quality_at", "integer");
}


function m7BuySnapshot(db: DB) {
  addCol(db, "seen_buys", "symbol", "text");
  addCol(db, "seen_buys", "image_url", "text");
  addCol(db, "seen_buys", "mcap_usd", "real");
  addCol(db, "seen_buys", "liq_usd", "real");
  addCol(db, "seen_buys", "fees_sol", "real");
  addCol(db, "seen_buys", "graduated_at", "integer");
  addCol(db, "seen_buys", "quality_ok", "integer");
}

/* real (custodial) betting: every verified deposit and every payout, each unique so nothing counts or pays twice */
function m8Custody(db: DB) {
  db.exec(`
    create table if not exists deposits (
      sig text primary key,                 -- the finalized $WPM transfer into the pot; one row per tx, ever
      wallet text not null,
      amount integer not null,
      market_id text not null,
      round_number integer not null,
      kol text not null,
      bet_id integer unique,                -- null until a bet row uses it
      status text not null default 'bet',   -- bet | refund_queued
      at integer not null
    );
    create table if not exists payouts (
      id integer primary key autoincrement,
      key text not null unique,             -- 'bet#12 payout' | 'bet#12 refund' | 'dep:<sig> refund'
      bet_id integer unique,                -- at most one payout per bet
      wallet text not null,
      amount integer not null,
      kind text not null,                   -- payout | refund
      status text not null default 'pending', -- pending | sending | sent | blocked
      attempts integer not null default 0,
      raw_tx text,                          -- the signed tx we are sending, kept so a retry re-sends the SAME tx
      tx_sig text,
      last_valid_height integer,
      note text,
      created_at integer not null,
      updated_at integer not null
    );
    create index if not exists payouts_status on payouts(status);
  `);
}

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "baseline schema and rounds", up: m1Baseline },
  { version: 2, name: "settlement guards, ties, minimum buy size", up: m2Guards },
  { version: 3, name: "kols, coins, settlements, round history, on chain links", up: m3Directory },
  { version: 4, name: "wallet checks, blocks, payout holds", up: m4Gate },
  { version: 5, name: "real-coin quality fields", up: m5Quality },
  { version: 6, name: "drop wallets removed from the watch list", up: m6DropRemovedKols },
  { version: 7, name: "tracked buy quality snapshot for off-board coins", up: m7BuySnapshot },
  { version: 8, name: "custodial deposits and payouts", up: m8Custody },
];
export const LATEST = MIGRATIONS[MIGRATIONS.length - 1].version;

export const schemaVersion = (db: DB) => (db.prepare("pragma user_version").get() as { user_version: number }).user_version;

const hasData = (db: DB) => (db.prepare("select count(*) n from sqlite_master where type = 'table' and name not like 'sqlite_%'").get() as { n: number }).n > 0;

/* returns the backup path when one was written */
export function runMigrations(db: DB, file: string, target = LATEST): { from: number; to: number; backup: string | null } {
  const from = schemaVersion(db);
  const pending = MIGRATIONS.filter((m) => m.version > from && m.version <= target);
  let backup: string | null = null;
  if (pending.length && file !== ":memory:" && hasData(db)) {
    backup = `${file}.bak-v${from}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    if (existsSync(backup)) throw new Error("backup already exists: " + backup);
    mkdirSync(dirname(backup), { recursive: true });
    db.prepare("vacuum into ?").run(backup);
  }
  for (const m of pending) {
    db.exec("begin immediate");
    try {
      m.up(db);
      db.exec("pragma user_version = " + Number(m.version));
      db.exec("commit");
    } catch (e) { db.exec("rollback"); throw new Error(`migration ${m.version} (${m.name}) failed: ${(e as Error).message}`); }
  }
  return { from, to: schemaVersion(db), backup };
}
