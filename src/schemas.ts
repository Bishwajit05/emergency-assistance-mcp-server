// Spec §7: input and output schemas. Inputs are strict (unknown properties
// rejected, REQ-OP-02 / AC-16). Money is integer cents (REQ-MN-01/02).
import { z } from "zod";
import { ERROR_CODES } from "./errors.js";
import { MAX_AMOUNT_CENTS } from "./money.js";

const id = (what: string) => z.string().min(1).max(100).describe(`${what} id`);
const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,100}$/, "1-100 chars of A-Z a-z 0-9 _ -")
  .optional()
  .describe("Optional client-chosen key. Retrying with the same key and arguments returns the original result (replayed: true) with no new effect.");

export const STATUSES = ["pending", "approved", "rejected", "paid"] as const;
export const CATEGORIES = ["rent", "utilities", "transportation", "other"] as const;

// ---------- inputs ----------
export const inputs = {
  whoami: z.object({}).strict(),
  search_participants: z
    .object({
      query: z.string().max(100).optional().describe("Case-insensitive match on participant id, first or last name"),
      include_inactive: z.boolean().optional().describe("Include inactive participants (default false)"),
      limit: z.number().int().min(1).max(100).optional().describe("Max results (default 25)"),
    })
    .strict(),
  list_funds: z
    .object({ include_inactive: z.boolean().optional().describe("Include inactive funds (default false)") })
    .strict(),
  create_request: z
    .object({
      participant_id: id("Participant"),
      fund_id: id("Fund"),
      category: z.enum(CATEGORIES),
      description: z.string().trim().min(1).max(500).describe("Purpose of the assistance, 1-500 characters"),
      amount_cents: z
        .number()
        .int()
        .min(1)
        .max(MAX_AMOUNT_CENTS)
        .describe("Amount in integer US cents, 1 to 2500000 (e.g. 30000 = $300.00)"),
      idempotency_key: idempotencyKey,
    })
    .strict(),
  get_request: z.object({ request_id: id("Request") }).strict(),
  list_requests: z
    .object({
      status: z.enum(STATUSES).optional(),
      fund_id: id("Fund").optional(),
      participant_id: id("Participant").optional(),
      limit: z.number().int().min(1).max(100).optional().describe("Page size (default 50)"),
      offset: z.number().int().min(0).optional().describe("Rows to skip (default 0)"),
    })
    .strict(),
  approve_request: z.object({ request_id: id("Request"), idempotency_key: idempotencyKey }).strict(),
  reject_request: z
    .object({
      request_id: id("Request"),
      reason: z.string().max(500).optional().describe("Optional rejection reason, stored as plain text"),
      idempotency_key: idempotencyKey,
    })
    .strict(),
  record_payment: z.object({ request_id: id("Request"), idempotency_key: idempotencyKey }).strict(),
  get_funding_summary: z.object({ fund_id: id("Fund").optional() }).strict(),
} as const;

// ---------- outputs ----------
const nullableStr = z.string().nullable();

export const RequestOut = z.object({
  id: z.string(),
  participant_id: z.string(),
  fund_id: z.string(),
  category: z.enum(CATEGORIES),
  description: z.string(),
  amount_cents: z.number().int(),
  amount_display: z.string(),
  status: z.enum(STATUSES),
  created_by: z.string(),
  created_at: z.string(),
  decided_by: nullableStr,
  decided_at: nullableStr,
  rejection_reason: nullableStr,
  paid_by: nullableStr,
  paid_at: nullableStr,
  payment_reference: nullableStr,
});

export const FundFiguresOut = z.object({
  fund_id: z.string(),
  name: z.string(),
  active: z.boolean(),
  allocation_cents: z.number().int(),
  committed_cents: z.number().int(),
  paid_cents: z.number().int(),
  available_cents: z.number().int(),
  pending_requested_cents: z.number().int(),
  allocation_display: z.string(),
  committed_display: z.string(),
  paid_display: z.string(),
  available_display: z.string(),
  pending_requested_display: z.string(),
});

const TotalsOut = z.object({
  allocation_cents: z.number().int(),
  committed_cents: z.number().int(),
  paid_cents: z.number().int(),
  available_cents: z.number().int(),
  pending_requested_cents: z.number().int(),
  allocation_display: z.string(),
  committed_display: z.string(),
  paid_display: z.string(),
  available_display: z.string(),
  pending_requested_display: z.string(),
});

export const outputs = {
  whoami: z.object({
    staff_id: z.string(),
    name: z.string(),
    role: z.enum(["case_worker", "program_manager", "finance"]),
    nonprofit_id: z.string(),
    nonprofit_name: z.string(),
  }),
  search_participants: z.object({
    participants: z.array(z.object({ id: z.string(), first_name: z.string(), last_name: z.string(), active: z.boolean() })),
  }),
  list_funds: z.object({ funds: z.array(FundFiguresOut) }),
  create_request: z.object({ request: RequestOut, replayed: z.boolean() }),
  get_request: z.object({ request: RequestOut }),
  list_requests: z.object({ requests: z.array(RequestOut), total: z.number().int() }),
  approve_request: z.object({ request: RequestOut, fund: FundFiguresOut, replayed: z.boolean() }),
  reject_request: z.object({ request: RequestOut, replayed: z.boolean() }),
  record_payment: z.object({ request: RequestOut, fund: FundFiguresOut, replayed: z.boolean() }),
  get_funding_summary: z.object({ nonprofit_id: z.string(), funds: z.array(FundFiguresOut), totals: TotalsOut }),
} as const;

/** §7.1 error envelope, returned as structuredContent when isError is true. */
export const ErrorOut = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    details: z.record(z.string(), z.unknown()),
  }),
});

export type ToolName = keyof typeof inputs;
