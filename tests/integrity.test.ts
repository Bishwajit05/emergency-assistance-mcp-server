// Insufficient funds, repeated approvals/payments, invalid transitions,
// idempotency, failed calls leave state unchanged.
// AC-05..AC-10; REQ-WF-03, WF-05, WF-06, IN-01, IN-02, IN-03.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CW, FIN, PM, assertInvariants, call, createReq, expectErr, freshDb, fund, must, snapshot, type TestDb } from "./helpers.js";

let t: TestDb;
beforeEach(() => { t = freshDb(); });
afterEach(() => { assertInvariants(t.db); t.close(); });

describe("insufficient funds", () => {
  it("AC-05 approving $600 on the $500 fund fails with details and changes nothing (REQ-WF-03, IN-01)", () => {
    const r = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 60_000 });
    const before = snapshot(t.db);
    const e = expectErr(call(t.db, PM, "approve_request", { request_id: r.id }), "INSUFFICIENT_FUNDS");
    expect(e.details).toMatchObject({ fund_id: "cb_f_small", available_cents: 50_000, requested_cents: 60_000 });
    expect(snapshot(t.db)).toEqual(before);
    expect(must(t.db, PM, "get_request", { request_id: r.id }).request.status).toBe("pending");
  });

  it("approving exactly the available amount succeeds; the next cent fails", () => {
    const a = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 50_000 });
    const b = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 1 });
    expect(must(t.db, PM, "approve_request", { request_id: a.id }).fund.available_cents).toBe(0);
    expectErr(call(t.db, PM, "approve_request", { request_id: b.id }), "INSUFFICIENT_FUNDS");
  });

  it("paid money stays spent: after paying $500, a new $1 approval fails", () => {
    const a = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 50_000 });
    must(t.db, PM, "approve_request", { request_id: a.id });
    must(t.db, FIN, "record_payment", { request_id: a.id });
    const b = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 1 });
    expectErr(call(t.db, PM, "approve_request", { request_id: b.id }), "INSUFFICIENT_FUNDS");
  });

  it("a rejected request frees nothing because it never reserved anything", () => {
    const a = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 50_000 });
    must(t.db, PM, "reject_request", { request_id: a.id });
    const b = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 50_000 });
    expect(must(t.db, PM, "approve_request", { request_id: b.id }).fund.available_cents).toBe(0);
  });
});

describe("repeated approvals and payments", () => {
  it("AC-06 approving twice: INVALID_STATE_TRANSITION, committed still $300 (REQ-IN-02)", () => {
    const r = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: r.id });
    const before = snapshot(t.db);
    const e = expectErr(call(t.db, PM, "approve_request", { request_id: r.id }), "INVALID_STATE_TRANSITION");
    expect(e.details).toMatchObject({ current_status: "approved", attempted: "approve" });
    expect(snapshot(t.db)).toEqual(before);
    expect(fund(t.db, "cb_f_rent").committed_cents).toBe(30_000);
  });

  it("AC-07 paying twice without a key: second fails, paid still $300 (REQ-WF-05, IN-02)", () => {
    const r = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: r.id });
    must(t.db, FIN, "record_payment", { request_id: r.id });
    const before = snapshot(t.db);
    const e = expectErr(call(t.db, FIN, "record_payment", { request_id: r.id }), "INVALID_STATE_TRANSITION");
    expect(e.details).toMatchObject({ current_status: "paid", attempted: "pay" });
    expect(snapshot(t.db)).toEqual(before);
    expect(fund(t.db, "cb_f_rent")).toMatchObject({ paid_cents: 30_000, committed_cents: 0 });
  });

  it("AC-08 paying again with the same idempotency key replays the original result (REQ-IN-03)", () => {
    const r = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: r.id });
    const first = must(t.db, FIN, "record_payment", { request_id: r.id, idempotency_key: "pay-1" });
    const before = snapshot(t.db);
    const second = must(t.db, FIN, "record_payment", { request_id: r.id, idempotency_key: "pay-1" });
    expect(second.replayed).toBe(true);
    expect(second.request).toEqual(first.request);
    expect(second.request.payment_reference).toBe(first.request.payment_reference);
    expect(snapshot(t.db)).toEqual(before);
    expect(fund(t.db, "cb_f_rent").paid_cents).toBe(30_000);
  });

  it("idempotent create: same key and args create one request only", () => {
    const args = { participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "x", amount_cents: 500, idempotency_key: "create-1" };
    const a = must(t.db, CW, "create_request", args);
    const b = must(t.db, CW, "create_request", args);
    expect(b.replayed).toBe(true);
    expect(b.request.id).toBe(a.request.id);
    expect(must(t.db, CW, "list_requests", {}).total).toBe(1);
  });

  it("AC-09 same key with a different request id: IDEMPOTENCY_CONFLICT, state unchanged (REQ-IN-03)", () => {
    const r1 = createReq(t.db);
    const r2 = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: r1.id });
    must(t.db, PM, "approve_request", { request_id: r2.id });
    must(t.db, FIN, "record_payment", { request_id: r1.id, idempotency_key: "k1" });
    const before = snapshot(t.db);
    expectErr(call(t.db, FIN, "record_payment", { request_id: r2.id, idempotency_key: "k1" }), "IDEMPOTENCY_CONFLICT");
    expect(snapshot(t.db)).toEqual(before);
  });

  it("a failed call does not store its key, so a retry re-executes", () => {
    const r = createReq(t.db, { fund_id: "cb_f_small", amount_cents: 60_000 });
    expectErr(call(t.db, PM, "approve_request", { request_id: r.id, idempotency_key: "k" }), "INSUFFICIENT_FUNDS");
    expectErr(call(t.db, PM, "approve_request", { request_id: r.id, idempotency_key: "k" }), "INSUFFICIENT_FUNDS");
    expect(snapshot(t.db).idem).toBe(0);
  });
});

describe("invalid transitions (REQ-WF-06)", () => {
  it("AC-10 pay pending, approve rejected, reject paid, reject approved, pay rejected: all fail, nothing changes", () => {
    const pending = createReq(t.db);
    const rejected = createReq(t.db);
    must(t.db, PM, "reject_request", { request_id: rejected.id });
    const paid = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: paid.id });
    must(t.db, FIN, "record_payment", { request_id: paid.id });
    const approved = createReq(t.db);
    must(t.db, PM, "approve_request", { request_id: approved.id });

    const before = snapshot(t.db);
    const cases: [string, string, string, string][] = [
      [FIN, "record_payment", pending.id, "pending"],
      [PM, "approve_request", rejected.id, "rejected"],
      [PM, "reject_request", paid.id, "paid"],
      [PM, "reject_request", approved.id, "approved"],
      [FIN, "record_payment", rejected.id, "rejected"],
      [PM, "approve_request", paid.id, "paid"],
      [PM, "reject_request", rejected.id, "rejected"],
    ];
    for (const [who, tool, id, status] of cases) {
      const e = expectErr(call(t.db, who, tool, { request_id: id }), "INVALID_STATE_TRANSITION");
      expect(e.details.current_status).toBe(status);
    }
    expect(snapshot(t.db)).toEqual(before);
  });
});
