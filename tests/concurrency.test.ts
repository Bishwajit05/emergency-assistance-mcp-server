// Competing approvals and payments from separate server processes (each with
// its own SQLite connection), fired at the same time through the MCP client.
// AC-19, AC-20; REQ-MN-04, MN-05, IN-02.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openExistingDb } from "../src/db.js";
import { assertInvariants } from "../src/service.js";
import { RESET_JS, connect, errCode, requireBuild, sc, type Session } from "./mcp-helpers.js";

let dir: string;
let dbFile: string;
let sessions: Session[] = [];

beforeEach(() => {
  requireBuild();
  dir = mkdtempSync(path.join(tmpdir(), "cb-conc-"));
  dbFile = path.join(dir, "grants.db");
  const r = spawnSync(process.execPath, [RESET_JS], { env: { PATH: process.env.PATH ?? "", CB_DB_PATH: dbFile }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
});
afterEach(async () => {
  await Promise.all(sessions.map((s) => s.close()));
  sessions = [];
  const db = openExistingDb(dbFile);
  try { assertInvariants(db); } finally { db.close(); }
  rmSync(dir, { recursive: true, force: true });
});

async function open(staff: string, n: number) {
  const s = await Promise.all(Array.from({ length: n }, () => connect(staff, dbFile)));
  sessions.push(...s);
  return s;
}

const ROUNDS = Number(process.env.CB_CONCURRENCY_ROUNDS ?? 3);

describe("concurrency", () => {
  it(`AC-19 ten simultaneous $100 approvals on the $500 fund from ten processes: exactly 5 win (x${ROUNDS} rounds)`, async () => {
    const [cw] = await open("cb_cw_ana", 1);
    const pms = await open("cb_pm_ben", 10);
    const [fin] = await open("cb_fin_cara", 1);
    let committedSoFar = 0;
    for (let round = 0; round < ROUNDS; round++) {
      // each round uses its own fresh $500 fund (round 0 is the seeded cb_f_small)
      const fundId = round === 0 ? "cb_f_small" : `cb_f_race_${round}`;
      if (round > 0) {
        const db = openExistingDb(dbFile);
        db.prepare("INSERT INTO funds (id, nonprofit_id, name, allocation_cents, active) VALUES (?, 'np_cb', ?, 50000, 1)").run(fundId, fundId);
        db.close();
      }
      const ids: string[] = [];
      for (let i = 0; i < 10; i++) {
        const r = await cw!.call("create_request", { participant_id: "cb_p_001", fund_id: fundId, category: "other", description: `race ${round}.${i}`, amount_cents: 10_000 });
        ids.push(sc(r).request.id);
      }
      const results = await Promise.all(pms.map((pm, i) => pm.call("approve_request", { request_id: ids[i] })));
      const ok = results.filter((r) => !r.isError);
      const insufficient = results.filter((r) => errCode(r) === "INSUFFICIENT_FUNDS");
      expect(ok).toHaveLength(5);
      expect(insufficient).toHaveLength(5);
      const f = sc(await fin!.call("get_funding_summary", { fund_id: fundId })).funds[0];
      expect(f).toMatchObject({ committed_cents: 50_000, available_cents: 0, paid_cents: 0, pending_requested_cents: 50_000 });
      committedSoFar += 50_000;
    }
    expect(committedSoFar).toBe(50_000 * ROUNDS);
  });

  it("AC-19b ten processes race to approve the SAME request: exactly one succeeds, committed counted once", async () => {
    const [cw] = await open("cb_cw_ana", 1);
    const pms = await open("cb_pm_ben", 10);
    const id = sc(await cw!.call("create_request", { participant_id: "cb_p_002", fund_id: "cb_f_rent", category: "rent", description: "same", amount_cents: 70_000 })).request.id;
    const results = await Promise.all(pms.map((pm) => pm.call("approve_request", { request_id: id })));
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    expect(results.filter((r) => errCode(r) === "INVALID_STATE_TRANSITION")).toHaveLength(9);
    const f = sc(await pms[0]!.call("get_funding_summary", { fund_id: "cb_f_rent" })).funds[0];
    expect(f.committed_cents).toBe(70_000);
  });

  it("AC-20 concurrent payments of the same approved request: exactly one success, paid counted once", async () => {
    const [cw] = await open("cb_cw_ana", 1);
    const [pm] = await open("cb_pm_ben", 1);
    const fins = await open("cb_fin_cara", 6);
    const id = sc(await cw!.call("create_request", { participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "pay race", amount_cents: 30_000 })).request.id;
    await pm!.call("approve_request", { request_id: id });
    const results = await Promise.all(fins.map((f) => f.call("record_payment", { request_id: id })));
    expect(results.filter((r) => !r.isError)).toHaveLength(1);
    const losers = results.filter((r) => r.isError);
    expect(losers.every((r) => errCode(r) === "INVALID_STATE_TRANSITION")).toBe(true);
    const f = sc(await fins[0]!.call("get_funding_summary", { fund_id: "cb_f_rent" })).funds[0];
    expect(f).toMatchObject({ committed_cents: 0, paid_cents: 30_000, available_cents: 970_000 });
    const db = openExistingDb(dbFile);
    const n = (db.prepare("SELECT count(*) AS n FROM audit_events WHERE request_id = ? AND action = 'record_payment'").get(id) as { n: number }).n;
    db.close();
    expect(n).toBe(1);
  });

  it("AC-20b concurrent payments with the same idempotency key: one effect, the rest replay or see the paid state", async () => {
    const [cw] = await open("cb_cw_ana", 1);
    const [pm] = await open("cb_pm_ben", 1);
    const fins = await open("cb_fin_cara", 4);
    const id = sc(await cw!.call("create_request", { participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "retry storm", amount_cents: 12_345 })).request.id;
    await pm!.call("approve_request", { request_id: id });
    const results = await Promise.all(fins.map((f) => f.call("record_payment", { request_id: id, idempotency_key: "storm-1" })));
    const fresh = results.filter((r) => !r.isError && sc(r).replayed === false);
    expect(fresh).toHaveLength(1);
    for (const r of results) {
      if (r.isError) expect(errCode(r)).toBe("INVALID_STATE_TRANSITION");
      else expect(sc(r).request.payment_reference).toBe(sc(fresh[0]).request.payment_reference);
    }
    const f = sc(await fins[0]!.call("get_funding_summary", { fund_id: "cb_f_rent" })).funds[0];
    expect(f.paid_cents).toBe(12_345);
  });
});
