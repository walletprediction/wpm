import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { runMigrations, seedKols } from "./db/migrations.ts";

export type DB = DatabaseSync;
export { schemaVersion, LATEST, MIGRATIONS } from "./db/migrations.ts";

/* opens the database and brings it to the latest version, backing it up first if a migration has to run */
export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal; pragma foreign_keys = on; pragma busy_timeout = 5000;");
  runMigrations(db, path);
  seedKols(db); /* data/kols.json is the seed: new wallets appear, wallets no longer in the file are taken off the watch list, and the active flag on everyone still listed stays as set */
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
