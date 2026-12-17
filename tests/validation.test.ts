// Invalid input: amounts, enums, lengths, types, unknown properties, unknown tool.
// AC-17; REQ-MN-02, REQ-OP-02, REQ-IN-01.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CW, PM, assertInvariants, call, createReq, expectErr, freshDb, must, snapshot, type TestDb } from "./helpers.js";

let t: TestDb;
beforeEach(() => { t = freshDb(); });
afterEach(() => { assertInvariants(t.db); t.close(); });

const base = { participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "Emergency rent", amount_cents: 30_000 };

describe("create_request validation", () => {
  it.each([
    ["zero", 0],
    ["negative", -5],
    ["above $25,000 cap", 2_500_001],
    ["fractional cents", 10.5],
    ["string", "300"],
    ["dollars-as-string", "$300.00"],
    ["boolean", true],
    ["null", null],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("AC-17 amount_cents %s is rejected and nothing is stored", (_label, amount) => {
    const before = snapshot(t.db);
    const e = expectErr(call(t.db, CW, "create_request", { ...base, amount_cents: amount }), "VALIDATION_ERROR");
    expect(e.details.field).toBe("amount_cents");
    expect(snapshot(t.db)).toEqual(before);
  });

  it("boundary amounts 1 and 2,500,000 are accepted", () => {
    expect(must(t.db, CW, "create_request", { ...base, amount_cents: 1 }).request.amount_display).toBe("$0.01");
    expect(must(t.db, CW, "create_request", { ...base, amount_cents: 2_500_000 }).request.amount_display).toBe("$25,000.00");
  });

  it.each([
    ["unknown category", { category: "groceries" }, "category"],
    ["empty description", { description: "" }, "description"],
    ["whitespace description", { description: "   " }, "description"],
    ["501-char description", { description: "a".repeat(501) }, "description"],
    ["empty participant id", { participant_id: "" }, "participant_id"],
    ["numeric fund id", { fund_id: 123 }, "fund_id"],
    ["bad idempotency key", { idempotency_key: "has space" }, "idempotency_key"],
  ])("%s -> VALIDATION_ERROR on the right field", (_l, patch, field) => {
    const e = expectErr(call(t.db, CW, "create_request", { ...base, ...patch }), "VALIDATION_ERROR");
    expect(e.details.field).toBe(field);
  });

  it("missing required fields", () => {
    for (const k of Object.keys(base)) {
      const args: Record<string, unknown> = { ...base };
      delete args[k];
      const e = expectErr(call(t.db, CW, "create_request", args), "VALIDATION_ERROR");
      expect(e.details.field).toBe(k);
    }
    expectErr(call(t.db, CW, "create_request", undefined), "VALIDATION_ERROR");
  });

  it("500-char description (after trimming) is accepted and stored trimmed", () => {
    const r = must(t.db, CW, "create_request", { ...base, description: "  " + "b".repeat(500) + "  " }).request;
    expect(r.description).toBe("b".repeat(500));
  });
});

describe("other tools", () => {
  it("unknown ids return NOT_FOUND, not a crash", () => {
    expectErr(call(t.db, PM, "approve_request", { request_id: "req_nope" }), "NOT_FOUND");
    expectErr(call(t.db, CW, "create_request", { ...base, participant_id: "cb_p_999" }), "NOT_FOUND");
    expectErr(call(t.db, CW, "create_request", { ...base, fund_id: "cb_f_none" }), "NOT_FOUND");
  });

  it("list_requests rejects bad paging and status values", () => {
    expectErr(call(t.db, PM, "list_requests", { limit: 0 }), "VALIDATION_ERROR");
    expectErr(call(t.db, PM, "list_requests", { limit: 101 }), "VALIDATION_ERROR");
    expectErr(call(t.db, PM, "list_requests", { offset: -1 }), "VALIDATION_ERROR");
    expectErr(call(t.db, PM, "list_requests", { status: "done" }), "VALIDATION_ERROR");
  });

  it("reject reason over 500 chars is refused and the request stays pending", () => {
    const r = createReq(t.db);
    expectErr(call(t.db, PM, "reject_request", { request_id: r.id, reason: "x".repeat(501) }), "VALIDATION_ERROR");
    expect(must(t.db, PM, "get_request", { request_id: r.id }).request.status).toBe("pending");
  });

  it("unknown properties are rejected on read tools too", () => {
    expectErr(call(t.db, PM, "whoami", { as: "cb_fin_cara" }), "VALIDATION_ERROR");
    expectErr(call(t.db, PM, "get_funding_summary", { nonprofit_id: "np_hh" }), "VALIDATION_ERROR");
  });

  it("unknown tool name returns VALIDATION_ERROR", () => {
    expectErr(call(t.db, PM, "delete_everything", {}), "VALIDATION_ERROR");
  });
});
