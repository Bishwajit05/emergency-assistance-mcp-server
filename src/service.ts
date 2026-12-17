// Business logic (spec §3, §4). Every query is scoped by the caller's
// nonprofit_id (REQ-SEC-04). Mutations run in BEGIN IMMEDIATE transactions
// with conditional status updates (REQ-MN-05, REQ-IN-01).
import { createHash, randomUUID } from "node:crypto";
import type { DB } from "./db.js";
import { AppError } from "./errors.js";
import type { Caller } from "./identity.js";
import { formatCents } from "./money.js";

export type Status = "pending" | "approved" | "rejected" | "paid";
export type Category = "rent" | "utilities" | "transportation" | "other";

interface RequestRow {
  id: string;
  nonprofit_id: string;
  participant_id: string;
  fund_id: string;
  category: Category;
  description: string;
  amount_cents: number;
  status: Status;
  created_by: string;
  created_at: string;
  decided_by: string | null;
  decided_at: string | null;
  rejection_reason: string | null;
  paid_by: string | null;
  paid_at: string | null;
  payment_reference: string | null;
}

export function toRequestDto(r: RequestRow) {
  return {
    id: r.id,
    participant_id: r.participant_id,
    fund_id: r.fund_id,
    category: r.category,
    description: r.description,
    amount_cents: r.amount_cents,
    amount_display: formatCents(r.amount_cents),
    status: r.status,
    created_by: r.created_by,
    created_at: r.created_at,
    decided_by: r.decided_by,
    decided_at: r.decided_at,
    rejection_reason: r.rejection_reason,
    paid_by: r.paid_by,
    paid_at: r.paid_at,
    payment_reference: r.payment_reference,
  };
}
export type RequestDto = ReturnType<typeof toRequestDto>;

// ---------- fund figures (REQ-MN-03) ----------

const FUND_FIGURES_SQL = `
SELECT f.id AS fund_id, f.name, f.active, f.allocation_cents,
       COALESCE(SUM(CASE WHEN r.status = 'approved' THEN r.amount_cents END), 0) AS committed_cents,
       COALESCE(SUM(CASE WHEN r.status = 'paid'     THEN r.amount_cents END), 0) AS paid_cents,
       COALESCE(SUM(CASE WHEN r.status = 'pending'  THEN r.amount_cents END), 0) AS pending_requested_cents
  FROM funds f
  LEFT JOIN requests r ON r.fund_id = f.id AND r.nonprofit_id = f.nonprofit_id
 WHERE f.nonprofit_id = ?`;

interface FundAgg {
  fund_id: string;
  name: string;
  active: number;
  allocation_cents: number;
  committed_cents: number;
  paid_cents: number;
  pending_requested_cents: number;
}

function toFundFigures(a: FundAgg) {
  const available = a.allocation_cents - a.committed_cents - a.paid_cents;
  return {
    fund_id: a.fund_id,
    name: a.name,
    active: a.active === 1,
    allocation_cents: a.allocation_cents,
    committed_cents: a.committed_cents,
    paid_cents: a.paid_cents,
    available_cents: available,
    pending_requested_cents: a.pending_requested_cents,
    allocation_display: formatCents(a.allocation_cents),
    committed_display: formatCents(a.committed_cents),
    paid_display: formatCents(a.paid_cents),
    available_display: formatCents(available),
    pending_requested_display: formatCents(a.pending_requested_cents),
  };
}
export type FundFigures = ReturnType<typeof toFundFigures>;

function fundFiguresList(db: DB, nonprofitId: string, opts: { fundId?: string; includeInactive?: boolean }): FundFigures[] {
  let sql = FUND_FIGURES_SQL;
  const params: unknown[] = [nonprofitId];
  if (opts.fundId) {
    sql += " AND f.id = ?";
    params.push(opts.fundId);
  }
  if (!opts.includeInactive) sql += " AND f.active = 1";
  sql += " GROUP BY f.id ORDER BY f.id";
  return (db.prepare(sql).all(...params) as FundAgg[]).map(toFundFigures);
}

function fundFigures(db: DB, nonprofitId: string, fundId: string): FundFigures {
  const f = fundFiguresList(db, nonprofitId, { fundId, includeInactive: true })[0];
  if (!f) throw new AppError("NOT_FOUND", `Fund ${fundId} not found.`, { fund_id: fundId });
  return f;
}

// ---------- helpers ----------

const now = () => new Date().toISOString();

function loadRequest(db: DB, caller: Caller, requestId: string): RequestRow {
  const r = db
    .prepare("SELECT * FROM requests WHERE id = ? AND nonprofit_id = ?")
    .get(requestId, caller.nonprofit_id) as RequestRow | undefined;
  if (!r) throw new AppError("NOT_FOUND", `Request ${requestId} not found.`, { request_id: requestId });
  return r;
}

function audit(db: DB, caller: Caller, action: string, requestId: string, from: Status | null, to: Status, amount: number) {
  db.prepare(
    `INSERT INTO audit_events (nonprofit_id, actor_staff_id, action, request_id, from_status, to_status, amount_cents, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(caller.nonprofit_id, caller.staff_id, action, requestId, from, to, amount, now());
}

function invalidTransition(r: RequestRow, attempted: string): AppError {
  return new AppError(
    "INVALID_STATE_TRANSITION",
    `Cannot ${attempted} request ${r.id}: it is ${r.status}.`,
    { request_id: r.id, current_status: r.status, attempted },
  );
}

/** Conditional status update: guarantees we only move from the status we checked. */
function updateStatus(db: DB, sql: string, params: unknown[]): void {
  const res = db.prepare(sql).run(...params);
  if (res.changes !== 1) {
    // Should be impossible inside BEGIN IMMEDIATE; fail closed (rolls back).
    throw new Error("conditional status update affected " + res.changes + " rows");
  }
}

// ---------- idempotency (REQ-IN-03, §4.4) ----------

function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}

type Replayable = { replayed: boolean };

/**
 * Runs `fn` in a BEGIN IMMEDIATE transaction. If an idempotency key is given,
 * a stored result for (caller, key) is replayed (same tool+args) or rejected
 * (different tool/args); a new success is stored in the same transaction.
 */
function mutate<T extends Replayable>(
  db: DB,
  caller: Caller,
  tool: string,
  args: Record<string, unknown> & { idempotency_key?: string | undefined },
  fn: () => T,
): T {
  const { idempotency_key: key, ...rest } = args;
  const argsHash = createHash("sha256").update(tool + "\n" + canonical(rest)).digest("hex");
  const run = db.transaction((): T => {
    if (key !== undefined) {
      const prior = db
        .prepare("SELECT tool, args_hash, result_json FROM idempotency_keys WHERE staff_id = ? AND key = ?")
        .get(caller.staff_id, key) as { tool: string; args_hash: string; result_json: string } | undefined;
      if (prior) {
        if (prior.tool !== tool || prior.args_hash !== argsHash) {
          throw new AppError("IDEMPOTENCY_CONFLICT", "This idempotency_key was already used with a different tool or different arguments.", {
            idempotency_key: key,
            original_tool: prior.tool,
          });
        }
        return { ...(JSON.parse(prior.result_json) as T), replayed: true };
      }
    }
    const result = fn();
    if (key !== undefined) {
      db.prepare(
        "INSERT INTO idempotency_keys (staff_id, key, tool, args_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(caller.staff_id, key, tool, argsHash, JSON.stringify(result), now());
    }
    return result;
  });
  return run.immediate();
}

// ---------- reads ----------

export function whoami(caller: Caller) {
  return { ...caller };
}

export function searchParticipants(db: DB, caller: Caller, a: { query?: string | undefined; include_inactive?: boolean | undefined; limit?: number | undefined }) {
  let sql = "SELECT id, first_name, last_name, active FROM participants WHERE nonprofit_id = ?";
  const params: unknown[] = [caller.nonprofit_id];
  if (!a.include_inactive) sql += " AND active = 1";
  const q = a.query?.trim();
  if (q) {
    const like = "%" + q.toLowerCase().replace(/[\\%_]/g, (c) => "\\" + c) + "%";
    sql += " AND (lower(id) LIKE ? ESCAPE '\\' OR lower(first_name) LIKE ? ESCAPE '\\' OR lower(last_name) LIKE ? ESCAPE '\\' OR lower(first_name || ' ' || last_name) LIKE ? ESCAPE '\\')";
    params.push(like, like, like, like);
  }
  sql += " ORDER BY id LIMIT ?";
  params.push(a.limit ?? 25);
  const rows = db.prepare(sql).all(...params) as { id: string; first_name: string; last_name: string; active: number }[];
  return { participants: rows.map((r) => ({ ...r, active: r.active === 1 })) };
}

export function listFunds(db: DB, caller: Caller, a: { include_inactive?: boolean | undefined }) {
  return { funds: fundFiguresList(db, caller.nonprofit_id, { includeInactive: a.include_inactive ?? false }) };
}

export function getRequest(db: DB, caller: Caller, a: { request_id: string }) {
  return { request: toRequestDto(loadRequest(db, caller, a.request_id)) };
}

export function listRequests(
  db: DB,
  caller: Caller,
  a: { status?: Status | undefined; fund_id?: string | undefined; participant_id?: string | undefined; limit?: number | undefined; offset?: number | undefined },
) {
  let where = "WHERE nonprofit_id = ?";
  const params: unknown[] = [caller.nonprofit_id];
  if (a.status) { where += " AND status = ?"; params.push(a.status); }
  if (a.fund_id) { where += " AND fund_id = ?"; params.push(a.fund_id); }
  if (a.participant_id) { where += " AND participant_id = ?"; params.push(a.participant_id); }
  const total = (db.prepare(`SELECT count(*) AS n FROM requests ${where}`).get(...params) as { n: number }).n;
  const rows = db
    .prepare(`SELECT * FROM requests ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, a.limit ?? 50, a.offset ?? 0) as RequestRow[];
  return { requests: rows.map(toRequestDto), total };
}

export function getFundingSummary(db: DB, caller: Caller, a: { fund_id?: string | undefined }) {
  const funds = a.fund_id
    ? [fundFigures(db, caller.nonprofit_id, a.fund_id)]
    : fundFiguresList(db, caller.nonprofit_id, { includeInactive: true });
  const sum = (k: "allocation_cents" | "committed_cents" | "paid_cents" | "available_cents" | "pending_requested_cents") =>
    funds.reduce((acc, f) => acc + f[k], 0);
  const totals = {
    allocation_cents: sum("allocation_cents"),
    committed_cents: sum("committed_cents"),
    paid_cents: sum("paid_cents"),
    available_cents: sum("available_cents"),
    pending_requested_cents: sum("pending_requested_cents"),
  };
  return {
    nonprofit_id: caller.nonprofit_id,
    funds,
    totals: {
      ...totals,
      allocation_display: formatCents(totals.allocation_cents),
      committed_display: formatCents(totals.committed_cents),
      paid_display: formatCents(totals.paid_cents),
      available_display: formatCents(totals.available_cents),
      pending_requested_display: formatCents(totals.pending_requested_cents),
    },
  };
}

// ---------- mutations ----------

export interface CreateArgs {
  participant_id: string;
  fund_id: string;
  category: Category;
  description: string;
  amount_cents: number;
  idempotency_key?: string | undefined;
}

export function createRequest(db: DB, caller: Caller, a: CreateArgs) {
  return mutate(db, caller, "create_request", { ...a }, () => {
    const p = db
      .prepare("SELECT id, active FROM participants WHERE id = ? AND nonprofit_id = ?")
      .get(a.participant_id, caller.nonprofit_id) as { id: string; active: number } | undefined;
    if (!p) throw new AppError("NOT_FOUND", `Participant ${a.participant_id} not found.`, { participant_id: a.participant_id });
    if (p.active !== 1) throw new AppError("PARTICIPANT_INACTIVE", `Participant ${a.participant_id} is inactive.`, { participant_id: a.participant_id });
    const f = db
      .prepare("SELECT id, active FROM funds WHERE id = ? AND nonprofit_id = ?")
      .get(a.fund_id, caller.nonprofit_id) as { id: string; active: number } | undefined;
    if (!f) throw new AppError("NOT_FOUND", `Fund ${a.fund_id} not found.`, { fund_id: a.fund_id });
    if (f.active !== 1) throw new AppError("FUND_INACTIVE", `Fund ${a.fund_id} is inactive.`, { fund_id: a.fund_id });

    const id = "req_" + randomUUID();
    db.prepare(
      `INSERT INTO requests (id, nonprofit_id, participant_id, fund_id, category, description, amount_cents, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(id, caller.nonprofit_id, a.participant_id, a.fund_id, a.category, a.description, a.amount_cents, caller.staff_id, now());
    audit(db, caller, "create_request", id, null, "pending", a.amount_cents);
    return { request: toRequestDto(loadRequest(db, caller, id)), replayed: false };
  });
}

export function approveRequest(db: DB, caller: Caller, a: { request_id: string; idempotency_key?: string | undefined }) {
  return mutate(db, caller, "approve_request", { ...a }, () => {
    const r = loadRequest(db, caller, a.request_id);
    if (r.status !== "pending") throw invalidTransition(r, "approve");
    const fund = fundFigures(db, caller.nonprofit_id, r.fund_id);
    if (!fund.active) throw new AppError("FUND_INACTIVE", `Fund ${r.fund_id} is inactive.`, { fund_id: r.fund_id });
    if (fund.available_cents < r.amount_cents) {
      throw new AppError("INSUFFICIENT_FUNDS", `Fund ${r.fund_id} has ${fund.available_display} available; request needs ${formatCents(r.amount_cents)}.`, {
        fund_id: r.fund_id,
        available_cents: fund.available_cents,
        requested_cents: r.amount_cents,
      });
    }
    updateStatus(
      db,
      "UPDATE requests SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ? AND nonprofit_id = ? AND status = 'pending'",
      [caller.staff_id, now(), r.id, caller.nonprofit_id],
    );
    audit(db, caller, "approve_request", r.id, "pending", "approved", r.amount_cents);
    return {
      request: toRequestDto(loadRequest(db, caller, r.id)),
      fund: fundFigures(db, caller.nonprofit_id, r.fund_id),
      replayed: false,
    };
  });
}

export function rejectRequest(db: DB, caller: Caller, a: { request_id: string; reason?: string | undefined; idempotency_key?: string | undefined }) {
  return mutate(db, caller, "reject_request", { ...a }, () => {
    const r = loadRequest(db, caller, a.request_id);
    if (r.status !== "pending") throw invalidTransition(r, "reject");
    updateStatus(
      db,
      "UPDATE requests SET status = 'rejected', decided_by = ?, decided_at = ?, rejection_reason = ? WHERE id = ? AND nonprofit_id = ? AND status = 'pending'",
      [caller.staff_id, now(), a.reason ?? null, r.id, caller.nonprofit_id],
    );
    audit(db, caller, "reject_request", r.id, "pending", "rejected", r.amount_cents);
    return { request: toRequestDto(loadRequest(db, caller, r.id)), replayed: false };
  });
}

export function recordPayment(db: DB, caller: Caller, a: { request_id: string; idempotency_key?: string | undefined }) {
  return mutate(db, caller, "record_payment", { ...a }, () => {
    const r = loadRequest(db, caller, a.request_id);
    if (r.status !== "approved") throw invalidTransition(r, "pay");
    // [A-3] fund active status is ignored for payment: the commitment is honoured.
    updateStatus(
      db,
      "UPDATE requests SET status = 'paid', paid_by = ?, paid_at = ?, payment_reference = ? WHERE id = ? AND nonprofit_id = ? AND status = 'approved'",
      [caller.staff_id, now(), "sim_pay_" + randomUUID(), r.id, caller.nonprofit_id],
    );
    audit(db, caller, "record_payment", r.id, "approved", "paid", r.amount_cents);
    return {
      request: toRequestDto(loadRequest(db, caller, r.id)),
      fund: fundFigures(db, caller.nonprofit_id, r.fund_id),
      replayed: false,
    };
  });
}

// ---------- invariants (§4.3), used by tests ----------

export function assertInvariants(db: DB): void {
  const rows = db.prepare(FUND_FIGURES_SQL.replace("WHERE f.nonprofit_id = ?", "WHERE 1=1") + " GROUP BY f.id").all() as FundAgg[];
  for (const a of rows) {
    if (a.committed_cents < 0 || a.paid_cents < 0 || a.committed_cents + a.paid_cents > a.allocation_cents) {
      throw new Error(`REQ-MN-04 invariant violated for fund ${a.fund_id}: ${JSON.stringify(a)}`);
    }
  }
  const cross = db
    .prepare(
      `SELECT count(*) AS n FROM requests r
         JOIN participants p ON p.id = r.participant_id
         JOIN funds f ON f.id = r.fund_id
        WHERE p.nonprofit_id <> r.nonprofit_id OR f.nonprofit_id <> r.nonprofit_id`,
    )
    .get() as { n: number };
  if (cross.n !== 0) throw new Error("cross-nonprofit request rows found");
}
