#!/usr/bin/env node
// Stdio MCP server entry point. stdout = MCP protocol only (REQ-OP-05).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dbPathFromEnv, openExistingDb, type DB } from "./db.js";
import { log } from "./logger.js";
import { createServer } from "./app.js";

// Anything that accidentally writes with console.log must not corrupt stdout.
console.log = (...args: unknown[]) => log.warn("console.log redirected to stderr", { args: args.map(String) });

async function main() {
  const dbPath = dbPathFromEnv();
  let db: DB;
  try {
    db = openExistingDb(dbPath);
  } catch (e) {
    log.error("startup failed", { reason: e instanceof Error ? e.message : String(e) });
    process.exit(1);
  }
  // Read once at startup from trusted launch config; resolved against the DB on every call.
  const staffId = process.env.CB_STAFF_ID;
  if (!staffId) log.warn("CB_STAFF_ID is not set; every tool call will return UNAUTHENTICATED");
  const server = createServer(db, staffId);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("server started", { db_path: dbPath, staff_id: staffId ?? null, transport: "stdio" });

  const shutdown = () => {
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
}

main().catch((e) => {
  log.error("fatal", { err: e instanceof Error ? e.stack : String(e) });
  process.exit(1);
});
