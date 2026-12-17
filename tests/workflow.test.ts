// State changes and funding math: AC-01..AC-04, AC-21; REQ-WF-01..05, WF-08, MN-01, MN-03, IN-04.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CW, FIN, PM, assertInvariants, createReq, freshDb, fund, must, type TestDb } from "./helpers.js";

let t: TestDb;
beforeEach(() => { t = freshDb(); });
afterEach(() => { assertInvariants(t.db); t.close(); });

describe("request lifecycle and fund figures", () => {
  it("AC-01 create: pending, reserves nothing, shows as pending_requested (REQ-WF-01/02)", () => {
    const r = createReq(t.db, { amount_cents: 30_000 });
    expect(r.status).toBe("pending");
    expect(r.amount_cents).toBe(30_000);
    expect(r.amount_display).toBe("$300.00");
    expect(r.created_by).toBe(CW);
    expect(r.id).toMatch(/^req_/);
    const f = fund(t.db, "cb_f_rent");
    expect(f).toMatchObject({ allocation_cents: 1_000_000, committed_cents: 0, paid_cents: 0, available_cents: 1_000_000, pending_requested_cents: 30_000 });
  });

  it("AC-02 approve: committed $300, available $9,700 (REQ-WF-03, MN-03)", () => {
    const r = createReq(t.db);
    const out = must(t.db, PM, "approve_request", { request_id: r.id });
    expect(out.replayed).toBe(false);
    expect(out.request).toMatchObject({ status: "approved", decided_by: PM });
    expect(out.request.decided_at).toBeTruthy();
    expect(out.fund).toMatchObject({ committed_cents: 30_000, paid_cents: 0, available_cents: 970_000, pending_requested_cents: 0 });
    expect(out.fund.available_display).toBe("$9,700.00");
  });

  it("AC-03 pay: committed moves to paid, available unchanged (REQ-WF-05)", () => {
    const r = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: r.id });
    const out = must(t.db, FIN, "record_payment", { request_id: r.id });
    expect(out.request).toMatchObject({ status: "paid", paid_by: FIN });
    expect(out.request.payment_reference).toMatch(/^sim_pay_/);
    expect(out.fund).toMatchObject({ committed_cents: 0, paid_cents: 30_000, available_cents: 970_000 });
    // brief's worked example, via the summary tool too
    const s = must(t.db, FIN, "get_funding_summary", {});
    const rent = s.funds.find((f: any) => f.fund_id === "cb_f_rent");
    expect(rent).toMatchObject({ allocation_cents: 1_000_000, committed_cents: 0, paid_cents: 30_000, available_cents: 970_000 });
  });

  it("AC-04 reject: rejected with reason, fund figures unchanged (REQ-WF-04)", () => {
    const r = createReq(t.db, { amount_cents: 20_000 });
    const before = fund(t.db, "cb_f_rent");
    const out = must(t.db, PM, "reject_request", { request_id: r.id, reason: "Duplicate of earlier request" });
    expect(out.request).toMatchObject({ status: "rejected", rejection_reason: "Duplicate of earlier request", decided_by: PM });
    const after = fund(t.db, "cb_f_rent");
    for (const k of ["allocation_cents", "committed_cents", "paid_cents", "available_cents"]) expect(after[k]).toBe(before[k]);
    expect(after.pending_requested_cents).toBe(0);
    expect(after.available_cents).toBe(1_000_000);
  });

  it("AC-21 exact cents: $0.10 + $0.20 on a $0.30 fund leaves exactly 0 (REQ-MN-01)", () => {
    t.db.prepare("INSERT INTO funds (id, nonprofit_id, name, allocation_cents, active) VALUES ('cb_f_tiny','np_cb','Tiny',30,1)").run();
    const a = createReq(t.db, { fund_id: "cb_f_tiny", amount_cents: 10 });
    const b = createReq(t.db, { fund_id: "cb_f_tiny", amount_cents: 20 });
    must(t.db, PM, "approve_request", { request_id: a.id });
    const out = must(t.db, PM, "approve_request", { request_id: b.id });
    expect(out.fund.available_cents).toBe(0);
    expect(out.fund.committed_cents).toBe(30);
    expect(out.fund.available_display).toBe("$0.00");
    // and one more cent is refused
    const c = createReq(t.db, { fund_id: "cb_f_tiny", amount_cents: 1 });
    const r = must(t.db, CW, "get_request", { request_id: c.id });
    expect(r.request.status).toBe("pending");
  });

  it("mixed portfolio: figures and totals follow REQ-MN-03 exactly", () => {
    const p = createReq(t.db, { amount_cents: 12_345 }); // stays pending
    const a = createReq(t.db, { amount_cents: 50_001 }); // approved
    const d = createReq(t.db, { amount_cents: 99_999 }); // paid
    const x = createReq(t.db, { amount_cents: 77_777 }); // rejected
    must(t.db, PM, "approve_request", { request_id: a.id });
    must(t.db, PM, "approve_request", { request_id: d.id });
    must(t.db, FIN, "record_payment", { request_id: d.id });
    must(t.db, PM, "reject_request", { request_id: x.id });
    const f = fund(t.db, "cb_f_rent");
    expect(f).toMatchObject({
      committed_cents: 50_001,
      paid_cents: 99_999,
      available_cents: 1_000_000 - 50_001 - 99_999,
      pending_requested_cents: 12_345,
    });
    const s = must(t.db, PM, "get_funding_summary", {});
    // totals cover all CB funds (rent 10,000 + small 500 + closed 5,000)
    expect(s.nonprofit_id).toBe("np_cb");
    expect(s.totals.allocation_cents).toBe(1_000_000 + 50_000 + 500_000);
    expect(s.totals.committed_cents).toBe(50_001);
    expect(s.totals.paid_cents).toBe(99_999);
    expect(s.totals.available_cents).toBe(1_550_000 - 150_000);
    expect(s.totals.pending_requested_cents).toBe(12_345);
    expect(p.status).toBe("pending");
  });

  it("every successful mutation writes one audit event (REQ-IN-04)", () => {
    const r = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: r.id });
    must(t.db, FIN, "record_payment", { request_id: r.id });
    const rows = t.db.prepare("SELECT actor_staff_id, action, from_status, to_status, amount_cents FROM audit_events WHERE request_id = ? ORDER BY id").all(r.id);
    expect(rows).toEqual([
      { actor_staff_id: CW, action: "create_request", from_status: null, to_status: "pending", amount_cents: 30_000 },
      { actor_staff_id: PM, action: "approve_request", from_status: "pending", to_status: "approved", amount_cents: 30_000 },
      { actor_staff_id: FIN, action: "record_payment", from_status: "approved", to_status: "paid", amount_cents: 30_000 },
    ]);
  });
});

describe("reads (REQ-WF-08)", () => {
  it("whoami, search_participants, list_funds, get_request, list_requests filters and paging", () => {
    expect(must(t.db, CW, "whoami")).toMatchObject({ staff_id: CW, role: "case_worker", nonprofit_id: "np_cb" });
    const ps = must(t.db, CW, "search_participants", { query: "lopez" }).participants;
    expect(ps.map((p: any) => p.id)).toEqual(["cb_p_001"]);
    const active = must(t.db, CW, "search_participants", {}).participants.map((p: any) => p.id);
    expect(active).not.toContain("cb_p_003");
    const all = must(t.db, CW, "search_participants", { include_inactive: true }).participants.map((p: any) => p.id);
    expect(all).toContain("cb_p_003");
    const funds = must(t.db, CW, "list_funds", {}).funds.map((f: any) => f.fund_id);
    expect(funds.sort()).toEqual(["cb_f_rent", "cb_f_small"]);
    expect(must(t.db, CW, "list_funds", { include_inactive: true }).funds).toHaveLength(3);

    const a = createReq(t.db, { amount_cents: 100 });
    const b = createReq(t.db, { amount_cents: 200, fund_id: "cb_f_small", participant_id: "cb_p_002" });
    must(t.db, PM, "approve_request", { request_id: b.id });
    expect(must(t.db, FIN, "get_request", { request_id: a.id }).request.id).toBe(a.id);
    const listed = must(t.db, FIN, "list_requests", {});
    expect(listed.total).toBe(2);
    expect(must(t.db, FIN, "list_requests", { status: "approved" }).requests.map((r: any) => r.id)).toEqual([b.id]);
    expect(must(t.db, FIN, "list_requests", { fund_id: "cb_f_rent" }).requests.map((r: any) => r.id)).toEqual([a.id]);
    expect(must(t.db, FIN, "list_requests", { participant_id: "cb_p_002" }).requests.map((r: any) => r.id)).toEqual([b.id]);
    const page = must(t.db, FIN, "list_requests", { limit: 1, offset: 1 });
    expect(page.requests).toHaveLength(1);
    expect(page.total).toBe(2);
  });
});

describe("immutability and pinned deps (REQ-WF-07, REQ-OP-06)", () => {
  it("transitions change only status and decision/payment fields; no edit or delete tool exists", async () => {
    const r = createReq(t.db, { description: "Original text", amount_cents: 4_321 });
    must(t.db, PM, "approve_request", { request_id: r.id });
    const after = must(t.db, FIN, "record_payment", { request_id: r.id }).request;
    for (const k of ["id", "participant_id", "fund_id", "category", "description", "amount_cents", "created_by", "created_at"]) {
      expect(after[k]).toEqual(r[k]);
    }
    const { TOOLS } = await import("../src/tools.js");
    expect(TOOLS.map((x) => x.name).filter((n) => /update|edit|delete|cancel/.test(n))).toEqual([]);
  });

  it("every dependency is pinned to an exact version and a lock file exists", async () => {
    const { readFileSync, existsSync } = await import("node:fs");
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    for (const [name, v] of Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })) {
      expect(v, name).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(existsSync(new URL("../package-lock.json", import.meta.url))).toBe(true);
  });
});
