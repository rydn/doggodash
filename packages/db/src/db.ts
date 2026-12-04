import { existsSync, statSync } from "node:fs";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

export type Db = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  /** The raw connection, for pragmas, VACUUM INTO and hand-written SQL. */
  sqlite: Database.Database;
  db: Db;
  /** The database file path (":memory:" for an in-memory database). */
  file: string;
}

/** Pragmas applied on every open. Node is the only writer. */
export const CONNECTION_PRAGMAS = {
  journal_mode: "wal",
  synchronous: 1, // NORMAL
  foreign_keys: 1,
  busy_timeout: 5000,
  temp_store: 2, // MEMORY
} as const;

/**
 * Opens (creating if needed) the database. A new file gets auto_vacuum=INCREMENTAL before any
 * table exists (it cannot be switched later without a full VACUUM).
 */
export function openDb(file: string): DbHandle {
  const isNew = file === ":memory:" || !existsSync(file) || statSync(file).size === 0;
  const sqlite = new Database(file);
  try {
    if (isNew) sqlite.pragma("auto_vacuum = INCREMENTAL");
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.pragma("busy_timeout = 5000");
    sqlite.pragma("temp_store = MEMORY");
  } catch (err) {
    sqlite.close();
    throw err;
  }
  return { sqlite, db: drizzle(sqlite, { schema }), file };
}
