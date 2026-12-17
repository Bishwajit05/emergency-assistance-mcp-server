// Shared test helpers. In-process tests go through callTool(), the same
// authorization wrapper the MCP server uses, so identity -> role ->
// validation -> scoped lookup -> business rule is exercised on every call.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openForReset, type DB } from "../src/db.js";
import { resetDatabase } from "../src/seed.js";
import { callTool } from "../src/tools.js";
import { assertInvariants } from "../src/service.js";

export const CW = "cb_cw_ana";
export const PM = "cb_pm_ben";
export const FIN = "cb_fin_cara";
export const HH_CW = "hh_cw_dev";
export const HH_PM = "hh_pm_eli";
export const HH_FIN = "hh_fin_fay";

export interface TestDb {
  db: DB;
  file: string;
  close(): void;
}

/** A fresh, seeded SQLite file in a temp dir (spec §5.3 seed). */
export function freshDb(): TestDb {
  const dir = mkdtempSync(path.join(tmpdir(), "cb-grants-test-"));
  const file = path.join(dir, "grants.db");
  const db = openForReset(file);
  resetDatabase(db);
  return {
    db,
    file,
    close() {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type Ok = { ok: true; data: any; isError: false };
export type Err = { ok: false; code: string; details: any; message: string; isError: true };

/** Call a tool as a fixture identity and normalise the result. */
export function call(db: DB, staffId: string | undefined, tool: string, args: unknown = {}): Ok | Err {
  const r = callTool(db, staffId, tool, args);
  if (r.isError) {
    const e = (r.structuredContent as any).error;
    return { ok: false, isError: true, code: e.code, details: e.details, message: e.message };
  }
  return { ok: true, isError: false, data: r.structuredContent };
}

/** Like call() but throws if the tool failed; returns structuredContent. */
export function must(db: DB, staffId: string, tool: string, args: unknown = {}): any {
  const r = call(db, staffId, tool, args);
  if (!r.ok) throw new Error(`${tool} as ${staffId} failed: ${r.code} ${r.message}`);
  return r.data;
}

export function expectErr(r: Ok | Err, code: string): Err {
  if (r.ok) throw new Error(`expected ${code}, got success: ${JSON.stringify(r.data)}`);
  if (r.code !== code) throw new Error(`expected ${code}, got ${r.code}: ${r.message}`);
  return r;
}

export function createReq(db: DB, opts: Partial<{ participant_id: string; fund_id: string; amount_cents: number; category: string; description: string; staff: string }> = {}) {
  const { staff = CW, ...rest } = opts;
  return must(db, staff, "create_request", {
    participant_id: "cb_p_001",
    fund_id: "cb_f_rent",
    category: "rent",
    description: "Emergency rent",
    amount_cents: 30_000,
    ...rest,
  }).request;
}

/** Raw figures for one fund, straight from the summary tool. */
export function fund(db: DB, fundId: string, staffId = PM) {
  return must(db, staffId, "get_funding_summary", { fund_id: fundId }).funds[0];
}

/** "State unchanged" per spec §8: request rows, fund figures and audit count. */
export function snapshot(db: DB) {
  return {
    requests: db.prepare("SELECT * FROM requests ORDER BY id").all(),
    audit: (db.prepare("SELECT count(*) AS n FROM audit_events").get() as { n: number }).n,
    idem: (db.prepare("SELECT count(*) AS n FROM idempotency_keys").get() as { n: number }).n,
    funds: db
      .prepare(
        `SELECT f.id,
                COALESCE(SUM(CASE WHEN r.status='approved' THEN r.amount_cents END),0) AS committed,
                COALESCE(SUM(CASE WHEN r.status='paid' THEN r.amount_cents END),0) AS paid
           FROM funds f LEFT JOIN requests r ON r.fund_id = f.id GROUP BY f.id ORDER BY f.id`,
      )
      .all(),
  };
}

export { assertInvariants };
