#!/usr/bin/env node
// REQ-OP-04: separate, repeatable setup/reset command. Wipes the DB at
// CB_DB_PATH (default ./data/grants.db) and loads the §5.3 seed data.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { dbPathFromEnv, openForReset } from "./db.js";
import { resetDatabase, SEED } from "./seed.js";
import { log } from "./logger.js";

const dbPath = dbPathFromEnv();
mkdirSync(path.dirname(dbPath), { recursive: true });
const db = openForReset(dbPath);
try {
  resetDatabase(db);
  log.info("database reset and seeded", {
    db_path: dbPath,
    nonprofits: SEED.nonprofits.length,
    staff: SEED.staff.length,
    participants: SEED.participants.length,
    funds: SEED.funds.length,
  });
} finally {
  db.close();
}
