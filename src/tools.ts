// Tool registry (spec §6 permissions, §7 interface) and the single
// authorization wrapper every call goes through.
import { z } from "zod";
import type { DB } from "./db.js";
import { AppError } from "./errors.js";
import { resolveCaller, type Caller, type Role } from "./identity.js";
import { log } from "./logger.js";
import { ErrorOut, inputs, outputs, type ToolName } from "./schemas.js";
import * as svc from "./service.js";

const ALL: Role[] = ["case_worker", "program_manager", "finance"];

interface ToolDef<N extends ToolName> {
  name: N;
  title: string;
  description: string;
  roles: Role[];
  readOnly: boolean;
  handler: (db: DB, caller: Caller, args: z.infer<(typeof inputs)[N]>) => z.infer<(typeof outputs)[N]>;
  summary: (out: z.infer<(typeof outputs)[N]>) => string;
}

const def = <N extends ToolName>(d: ToolDef<N>) => d;

export const TOOLS = [
  def({
    name: "whoami",
    title: "Who am I",
    description: "Return the staff identity this server is running as (from server configuration): staff id, name, role and nonprofit. Any role. No side effects.",
    roles: ALL,
    readOnly: true,
    handler: (_db, c) => svc.whoami(c),
    summary: (o) => `${o.name} (${o.role}) at ${o.nonprofit_name}`,
  }),
  def({
    name: "search_participants",
    title: "Search participants",
    description: "Search participants of the caller's nonprofit by id or name. Active only unless include_inactive is true. Any role. No side effects.",
    roles: ALL,
    readOnly: true,
    handler: (db, c, a) => svc.searchParticipants(db, c, a),
    summary: (o) => `${o.participants.length} participant(s) found`,
  }),
  def({
    name: "list_funds",
    title: "List funds",
    description: "List the caller's nonprofit funds with allocation, committed, paid, available and pending-requested amounts (integer cents plus display strings). Any role. No side effects.",
    roles: ALL,
    readOnly: true,
    handler: (db, c, a) => svc.listFunds(db, c, a),
    summary: (o) => o.funds.map((f) => `${f.fund_id}: ${f.available_display} available`).join("; ") || "no funds",
  }),
  def({
    name: "create_request",
    title: "Create assistance request",
    description: "Submit a new emergency assistance request for an active participant against an active fund of the caller's nonprofit. Case workers only. The request starts as pending and reserves NO money (approval does). Amount is integer US cents. Requests cannot be edited after submission.",
    roles: ["case_worker"],
    readOnly: false,
    handler: (db, c, a) => svc.createRequest(db, c, a),
    summary: (o) => `${o.replayed ? "Replayed: " : ""}created ${o.request.id} (${o.request.amount_display}, ${o.request.status})`,
  }),
  def({
    name: "get_request",
    title: "Get request",
    description: "Fetch one assistance request of the caller's nonprofit by id, including status, decision and payment fields. Any role. No side effects.",
    roles: ALL,
    readOnly: true,
    handler: (db, c, a) => svc.getRequest(db, c, a),
    summary: (o) => `${o.request.id}: ${o.request.status}, ${o.request.amount_display}`,
  }),
  def({
    name: "list_requests",
    title: "List requests",
    description: "List assistance requests of the caller's nonprofit, newest first, optionally filtered by status, fund or participant, with paging. Any role. No side effects.",
    roles: ALL,
    readOnly: true,
    handler: (db, c, a) => svc.listRequests(db, c, a),
    summary: (o) => `${o.requests.length} of ${o.total} request(s)`,
  }),
  def({
    name: "approve_request",
    title: "Approve request",
    description: "Approve a pending request. Program managers only. Atomically reserves the full amount against the request's fund (committed += amount, available -= amount); fails with INSUFFICIENT_FUNDS if available is less than the amount, and with INVALID_STATE_TRANSITION if the request is not pending.",
    roles: ["program_manager"],
    readOnly: false,
    handler: (db, c, a) => svc.approveRequest(db, c, a),
    summary: (o) => `${o.replayed ? "Replayed: " : ""}approved ${o.request.id}; ${o.fund.fund_id} now ${o.fund.available_display} available`,
  }),
  def({
    name: "reject_request",
    title: "Reject request",
    description: "Reject a pending request with an optional reason. Program managers only. Fund figures are unchanged. Fails with INVALID_STATE_TRANSITION if the request is not pending.",
    roles: ["program_manager"],
    readOnly: false,
    handler: (db, c, a) => svc.rejectRequest(db, c, a),
    summary: (o) => `${o.replayed ? "Replayed: " : ""}rejected ${o.request.id}`,
  }),
  def({
    name: "record_payment",
    title: "Record simulated payment",
    description: "Record a simulated payment for the full amount of an approved request. Finance staff only. Moves the amount from committed to paid; available is unchanged. Succeeds only once per request (INVALID_STATE_TRANSITION otherwise). No real money moves.",
    roles: ["finance"],
    readOnly: false,
    handler: (db, c, a) => svc.recordPayment(db, c, a),
    summary: (o) => `${o.replayed ? "Replayed: " : ""}paid ${o.request.id} (${o.request.payment_reference})`,
  }),
  def({
    name: "get_funding_summary",
    title: "Funding summary",
    description: "Funding summary for the caller's nonprofit: per-fund allocation, committed, paid, available and pending-requested amounts plus totals, optionally for one fund. Includes inactive funds. Any role. No side effects.",
    roles: ALL,
    readOnly: true,
    handler: (db, c, a) => svc.getFundingSummary(db, c, a),
    summary: (o) => `Totals: ${o.totals.available_display} available, ${o.totals.committed_display} committed, ${o.totals.paid_display} paid`,
  }),
] as const;

// ---------- JSON schemas for tools/list ----------

function jsonSchema(s: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const j = z.toJSONSchema(s, { target: "draft-7", io }) as Record<string, unknown>;
  delete j.$schema;
  return j;
}

/**
 * MCP requires outputSchema to be an object schema. Business errors are
 * returned as structuredContent too, so the output schema is
 * "success shape OR §7.1 error envelope" (otherwise SDK clients reject
 * error results as not matching the schema).
 */
function outputJsonSchema(s: z.ZodType): Record<string, unknown> {
  return { type: "object", anyOf: [jsonSchema(s, "output"), jsonSchema(ErrorOut, "output")] };
}

export function listToolDefinitions() {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: jsonSchema(inputs[t.name], "input") as { type: "object"; [k: string]: unknown },
    outputSchema: outputJsonSchema(outputs[t.name]) as { type: "object"; [k: string]: unknown },
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: false,
      idempotentHint: t.readOnly,
      openWorldHint: false,
    },
  }));
}

// ---------- the call path ----------

export interface ToolResult {
  [k: string]: unknown;
  content: { type: "text"; text: string }[];
  structuredContent: Record<string, unknown>;
  isError?: boolean;
}

function errorResult(e: AppError): ToolResult {
  const body = { error: e.toJSON() };
  return { content: [{ type: "text", text: `${e.code}: ${e.message}` }], structuredContent: body, isError: true };
}

function zodToValidationError(err: z.ZodError): AppError {
  const first = err.issues[0];
  let field = first?.path.join(".") ?? "";
  if (first?.code === "unrecognized_keys") field = (first.keys ?? []).join(",");
  return new AppError("VALIDATION_ERROR", `Invalid arguments: ${field ? field + ": " : ""}${first?.message ?? "invalid input"}`, {
    field,
    reason: first?.message ?? "invalid input",
    issues: err.issues.map((i) => ({ path: i.path.join("."), code: i.code, message: i.message })),
  });
}

/**
 * Enforcement order (spec §6): identity -> role -> validation -> scoped
 * lookups -> business rules. Identity is read from trusted server config
 * only; tool arguments can never change it (REQ-SEC-01).
 */
export function callTool(db: DB, staffId: string | undefined, name: string, rawArgs: unknown): ToolResult {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return errorResult(new AppError("VALIDATION_ERROR", `Unknown tool: ${name}`, { field: "name", reason: "unknown tool" }));
  }
  const started = Date.now();
  try {
    const caller = resolveCaller(db, staffId);
    if (!tool.roles.includes(caller.role)) {
      throw new AppError("FORBIDDEN", `${tool.name} is not permitted for role ${caller.role}.`, { tool: tool.name, role: caller.role, allowed_roles: tool.roles });
    }
    const parsed = inputs[tool.name].safeParse(rawArgs ?? {});
    if (!parsed.success) throw zodToValidationError(parsed.error);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (tool.handler as any)(db, caller, parsed.data);
    const checked = outputs[tool.name].safeParse(out);
    if (!checked.success) {
      log.error("output failed its own schema", { tool: tool.name, issues: checked.error.issues });
      throw new Error("output schema mismatch");
    }
    log.info("tool ok", { tool: tool.name, staff_id: caller.staff_id, ms: Date.now() - started });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const summary = (tool.summary as any)(out) as string;
    return { content: [{ type: "text", text: summary + "\n" + JSON.stringify(out) }], structuredContent: out as Record<string, unknown> };
  } catch (e) {
    if (e instanceof AppError) {
      log.info("tool error", { tool: name, staff_id: staffId ?? null, code: e.code, ms: Date.now() - started });
      return errorResult(e);
    }
    log.error("unexpected error", { tool: name, err: e instanceof Error ? e.stack : String(e) });
    return errorResult(new AppError("INTERNAL_ERROR", "An unexpected error occurred."));
  }
}
