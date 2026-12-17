// REQ-OP-03 persistent SQLite storage; REQ-OP-04 normal startup never creates
// or migrates the schema.
import Database from "better-sqlite3";
import { existsSync } from "node:fs";
import path from "node:path";

export type DB = Database.Database;

export const DEFAULT_DB_PATH = "./data/grants.db";

export function dbPathFromEnv(): string {
  return path.resolve(process.env.CB_DB_PATH || DEFAULT_DB_PATH);
}

export const SCHEMA_SQL = `
CREATE TABLE nonprofits (
  id   TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE staff (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  name         TEXT NOT NULL,
  role         TEXT NOT NULL CHECK (role IN ('case_worker','program_manager','finance')),
  active       INTEGER NOT NULL CHECK (active IN (0,1))
);
CREATE TABLE participants (
  id           TEXT PRIMARY KEY,
  nonprofit_id TEXT NOT NULL REFERENCES nonprofits(id),
  first_name   TEXT NOT NULL,
  last_name    TEXT NOT NULL,
  active       INTEGER NOT NULL CHECK (active IN (0,1))
);
CREATE TABLE funds (
  id               TEXT PRIMARY KEY,
  nonprofit_id     TEXT NOT NULL REFERENCES nonprofits(id),
  name             TEXT NOT NULL,
  allocation_cents INTEGER NOT NULL CHECK (typeof(allocation_cents) = 'integer' AND allocation_cents > 0),
  active           INTEGER NOT NULL CHECK (active IN (0,1))
);
CREATE TABLE requests (
  id                TEXT PRIMARY KEY,
  nonprofit_id      TEXT NOT NULL REFERENCES nonprofits(id),
  participant_id    TEXT NOT NULL REFERENCES participants(id),
  fund_id           TEXT NOT NULL REFERENCES funds(id),
  category          TEXT NOT NULL CHECK (category IN ('rent','utilities','transportation','other')),
  description       TEXT NOT NULL,
  amount_cents      INTEGER NOT NULL CHECK (typeof(amount_cents) = 'integer' AND amount_cents > 0),
  status            TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','paid')),
  created_by        TEXT NOT NULL REFERENCES staff(id),
  created_at        TEXT NOT NULL,
  decided_by        TEXT REFERENCES staff(id),
  decided_at        TEXT,
  rejection_reason  TEXT,
  paid_by           TEXT REFERENCES staff(id),
  paid_at           TEXT,
  payment_reference TEXT UNIQUE
);
CREATE INDEX requests_np_status ON requests(nonprofit_id, status);
CREATE INDEX requests_fund ON requests(fund_id, status);
CREATE TABLE audit_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  nonprofit_id   TEXT NOT NULL,
  actor_staff_id TEXT NOT NULL,
  action         TEXT NOT NULL,
  request_id     TEXT NOT NULL,
  from_status    TEXT,
  to_status      TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE TABLE idempotency_keys (
  staff_id    TEXT NOT NULL,
  key         TEXT NOT NULL,
  tool        TEXT NOT NULL,
  args_hash   TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (staff_id, key)
);
`;

function configure(db: DB): DB {
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000"); // §4.2: contending writers wait, not fail
  return db;
}

/** Open an existing, initialised database. Throws a clear error otherwise (AC-24). */
export function openExistingDb(dbPath: string): DB {
  if (!existsSync(dbPath)) {
    throw new Error(
      `Database not found at ${dbPath}. Run "npm run reset" (with the same CB_DB_PATH) to create and seed it.`,
    );
  }
  const db = configure(new Database(dbPath, { fileMustExist: true }));
  const row = db
    .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name IN ('nonprofits','requests','funds','staff')")
    .get() as { n: number };
  if (row.n !== 4) {
    db.close();
    throw new Error(
      `Database at ${dbPath} is not initialised. Run "npm run reset" (with the same CB_DB_PATH) first.`,
    );
  }
  return db;
}

/** Used only by the reset command. */
export function openForReset(dbPath: string): DB {
  return configure(new Database(dbPath));
}
