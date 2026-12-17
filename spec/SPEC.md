# Community Bridge Emergency Grants MCP Server: Specification

Version 1.3 (1.0 saved before implementation; revisions in §13). `[A-n]` marks an assumption (§11). Requirement IDs are stable and cited by tests and code.

## 1. Purpose, users, goals

Nonprofits track assistance requests and fund balances in spreadsheets. This headless stdio MCP server lets MCP clients run that workflow safely. Users: **case workers** (submit requests), **program managers** (approve/reject), **finance staff** (record simulated payments); all can read.

**Goals.** Correct committed/paid/available per fund, no overspend, no duplicate financial effect, strict nonprofit isolation, discoverable typed tools.

**Non-goals.** UI; real payments; OAuth implementation or hosting; MCP resources/prompts; participant intake or grant applications; partial payments, cancellations, refunds, payment failures; editing requests; multiple currencies; managing funds, participants or staff through MCP.

**Stack.** TypeScript on Node.js LTS, official MCP TypeScript SDK, Zod, better-sqlite3, Vitest.

## 2. Requirements

**Workflow**
- **REQ-WF-01** A case worker creates a `pending` request for an active participant and active fund of their nonprofit, with category, description and amount.
- **REQ-WF-02** Creating a request changes no fund figure except the informational pending total.
- **REQ-WF-03** A program manager approves a `pending` request; this reserves the full amount, only if `available ≥ amount`.
- **REQ-WF-04** A program manager rejects a `pending` request (optional reason); fund figures are unchanged.
- **REQ-WF-05** Finance records one simulated payment for the full amount of an `approved` request; committed moves to paid, available is unchanged.
- **REQ-WF-06** Only the transitions in §3 exist; others fail with `INVALID_STATE_TRANSITION`.
- **REQ-WF-07** After submission only status and decision/payment fields change.
- **REQ-WF-08** Staff can read participants, funds, requests (single and filtered list) and funding summaries.

**Money**
- **REQ-MN-01** USD, integer cents in storage and API; no floating-point money.
- **REQ-MN-02** `1 ≤ amount_cents ≤ 2,500,000` [A-1].
- **REQ-MN-03** Per fund: `committed = Σ approved`, `paid = Σ paid`, `available = allocation − committed − paid`. `pending_requested = Σ pending` is informational.
- **REQ-MN-04** Always `committed ≥ 0`, `paid ≥ 0`, `committed + paid ≤ allocation`.
- **REQ-MN-05** Approval check-and-reserve is atomic; competing approvals never exceed available funds.

**Integrity**
- **REQ-IN-01** A failed call leaves business state unchanged.
- **REQ-IN-02** Repeating an approve, reject or pay has no effect and returns `INVALID_STATE_TRANSITION` with `current_status`.
- **REQ-IN-03** Mutations accept an optional `idempotency_key` (§4.4).
- **REQ-IN-04** Each successful mutation writes an audit event in the same transaction.

**Security**
- **REQ-SEC-01** Identity comes only from server configuration (`CB_STAFF_ID`), never from arguments, prompts or stored text.
- **REQ-SEC-02** Every call resolves identity to staff, nonprofit, role and active flag; missing, unknown or inactive → `UNAUTHENTICATED`.
- **REQ-SEC-03** Role checks follow §6; failures return `FORBIDDEN`.
- **REQ-SEC-04** All reads and writes are scoped to the caller's nonprofit; other nonprofits' records are `NOT_FOUND` and never listed [A-8].
- **REQ-SEC-05** Free text is data only; it never affects authorization or control flow.

**Interface and operations**
- **REQ-OP-01** `tools/list` exposes input and output schemas; results use `structuredContent` plus a text summary.
- **REQ-OP-02** Inputs are checked against the schema and §4.1; unknown properties are rejected.
- **REQ-OP-03** SQLite file at `CB_DB_PATH` (default `./data/grants.db`).
- **REQ-OP-04** A separate reset command wipes, creates and seeds the DB. Startup never seeds; it exits non-zero if the DB is not initialised.
- **REQ-OP-05** stdout carries only MCP messages; logs go to stderr.
- **REQ-OP-06** Dependencies are pinned with a lock file.

## 3. Request states

| From | Action (role) | Guard | To | Fund effect |
|---|---|---|---|---|
| — | create (case_worker) | participant and fund active, same nonprofit | pending | none |
| pending | approve (program_manager) | fund active [A-3], available ≥ amount | approved | committed += amount |
| pending | reject (program_manager) | — | rejected (final) | none |
| approved | pay (finance) | — (fund status ignored [A-3]) | paid (final) | committed −= amount; paid += amount |

## 4. Business rules

### 4.1 Create validation
Participant and fund must exist in the caller's nonprofit (`NOT_FOUND`) and be active (`PARTICIPANT_INACTIVE` / `FUND_INACTIVE`). `category` is `rent`, `utilities`, `transportation` or `other`; `description` is 1–500 characters after trimming; `amount_cents` is an integer number per REQ-MN-02, so strings and fractions fail. Availability is not checked at submission [A-5].

### 4.2 Approval (REQ-MN-05)
In one `BEGIN IMMEDIATE` transaction, which takes SQLite's write lock before reading:
1. Load the request scoped to the nonprofit (`NOT_FOUND`); require `pending` (`INVALID_STATE_TRANSITION`).
2. Require an active fund (`FUND_INACTIVE`); compute available from request rows; if short, `INSUFFICIENT_FUNDS` with `available_cents` and `requested_cents`.
3. Update with `WHERE id = ? AND status = 'pending'`, assert one row changed, write the audit event, commit. Any error rolls back.

Reject and pay use the same pattern. `busy_timeout` is 5 s so competing writers wait. This matters because each stdio client runs its own server process against the shared file.

### 4.3 Fund figures
Derived from request rows, never stored, so they cannot drift. Tests run `assertInvariants()` to check REQ-MN-04.

### 4.4 Idempotency (REQ-IN-03)
Keys are 1–100 characters of `[A-Za-z0-9_-]`, unique per staff member, stored in the mutation's transaction, and never expire [A-4]. Same key, tool and arguments → original result with `replayed: true`. Anything different → `IDEMPOTENCY_CONFLICT`. Failed calls store no key, so a retry runs again.

## 5. Data model

### 5.1 Tables (`NOT NULL` unless marked `?`)
| Table | Columns |
|---|---|
| `nonprofits` | `id` PK, `name` |
| `staff` | `id` PK, `nonprofit_id` FK, `name`, `role`, `active` |
| `participants` | `id` PK, `nonprofit_id` FK, `first_name`, `last_name`, `active` |
| `funds` | `id` PK, `nonprofit_id` FK, `name`, `allocation_cents` > 0, `active` |
| `requests` | `id` PK (`req_` + UUID), `nonprofit_id`, `participant_id`, `fund_id`, `created_by` FKs, `category`, `description`, `amount_cents` > 0, `status`, `created_at`, `decided_by?`, `decided_at?`, `rejection_reason?`, `paid_by?`, `paid_at?`, `payment_reference?` (`sim_pay_…`, unique) |
| `audit_events` | `id` PK, `nonprofit_id`, `actor_staff_id`, `action`, `request_id`, `from_status?`, `to_status`, `amount_cents`, `created_at` |
| `idempotency_keys` | PK (`staff_id`, `key`), `tool`, `args_hash`, `result_json`, `created_at` |

`role`, `status` and `category` have `CHECK` constraints. A request's participant and fund must share its nonprofit. Timestamps are UTC ISO-8601.

### 5.2 Money
Integer cents everywhere. Display strings (`"$1,234.56"`) are built with integer arithmetic.

### 5.3 Seed data
| Nonprofit | Staff | Participants | Funds |
|---|---|---|---|
| `np_cb` Community Bridge | `cb_cw_ana`, `cb_pm_ben`, `cb_fin_cara`, `cb_cw_inactive` (inactive case worker) | `cb_p_001`, `cb_p_002`, `cb_p_003` (inactive) | `cb_f_rent` $10,000; `cb_f_small` $500; `cb_f_closed` $5,000 (inactive) |
| `np_hh` Harbor Help | `hh_cw_dev`, `hh_pm_eli`, `hh_fin_fay` | `hh_p_001`, `hh_p_002` | `hh_f_general` $8,000 |

`cw` = case_worker, `pm` = program_manager, `fin` = finance. No requests are seeded.

## 6. Permissions

All roles can use the read tools. Only `case_worker` can use `create_request`; only `program_manager`, `approve_request` and `reject_request`; only `finance`, `record_payment`. Each person has one role, so nobody can approve their own request [A-2].

One server-side wrapper runs every call in this order: identity → role → input validation → nonprofit-scoped lookup → business rules. Handlers receive the resolved caller and never read identity from arguments.

## 7. MCP interface

All inputs set `additionalProperties: false`. Descriptions state the required role and financial effect.

```
// "?" in outputs = null until set
Request     = { id, participant_id, fund_id, category, description, amount_cents,
                amount_display, status, created_by, created_at, decided_by?, decided_at?,
                rejection_reason?, paid_by?, paid_at?, payment_reference? }
// each figure appears as *_cents and *_display
Figures     = { allocation, committed, paid, available, pending_requested }
FundFigures = { fund_id, name, active } + Figures
```

| Tool | Input | Output | Side effects |
|---|---|---|---|
| `whoami` | `{}` | `{staff_id, name, role, nonprofit_id, nonprofit_name}` | none |
| `search_participants` | `{query? ≤100 chars, include_inactive?=false, limit? 1–100=25}` | `{participants: [{id, first_name, last_name, active}]}` | none |
| `list_funds` | `{include_inactive?=false}` | `{funds: [FundFigures]}` | none |
| `get_request` | `{request_id}` | `{request}` | none |
| `list_requests` | `{status?, fund_id?, participant_id?, limit? 1–100=50, offset? ≥0=0}` | `{requests: [Request], total}`, newest first | none |
| `get_funding_summary` | `{fund_id?}` | `{nonprofit_id, funds: [FundFigures], totals: Figures}`, includes inactive funds | none |
| `create_request` | `{participant_id, fund_id, category, description, amount_cents, idempotency_key?}` | `{request, replayed}` | pending request, audit |
| `approve_request` | `{request_id, idempotency_key?}` | `{request, fund: FundFigures, replayed}` | reserves funds, audit |
| `reject_request` | `{request_id, reason? ≤500 chars, idempotency_key?}` | `{request, replayed}` | rejects, audit |
| `record_payment` | `{request_id, idempotency_key?}` | `{request, fund: FundFigures, replayed}` | committed → paid, audit |

### 7.1 Errors
Errors are tool results with `isError: true` and `structuredContent = {"error": {code, message, details}}`. Each `outputSchema` is `anyOf [success, error envelope]`, because SDK clients validate error results too. Tools use the low-level SDK `Server` so that our wrapper, not the SDK, controls the §6 order.

| Code | When |
|---|---|
| `UNAUTHENTICATED` | identity missing, unknown or inactive |
| `FORBIDDEN` | role not allowed |
| `VALIDATION_ERROR` | bad input (details: `field`, `reason`) |
| `NOT_FOUND` | id absent or in another nonprofit |
| `PARTICIPANT_INACTIVE` / `FUND_INACTIVE` | on create; inactive fund also on approve |
| `INSUFFICIENT_FUNDS` | approve when available < amount |
| `INVALID_STATE_TRANSITION` | details: `current_status`, `attempted` |
| `IDEMPOTENCY_CONFLICT` | key reused with a different tool or arguments |
| `INTERNAL_ERROR` | anything unexpected; details only in the log |

## 8. Acceptance criteria

Fresh reset, fund `cb_f_rent` ($10,000) unless stated. Every failure case also requires unchanged state (requests, figures, audit count).

| ID | When | Then | Covers |
|---|---|---|---|
| AC-01 | Ana creates a $300 request | pending; available $10,000; pending_requested $300 | WF-01/02 |
| AC-02 | Ben approves it | committed $300, available $9,700 | WF-03, MN-03 |
| AC-03 | Cara pays it | paid $300, committed $0, available $9,700 | WF-05 |
| AC-04 | PM rejects a pending $200 request | rejected; figures unchanged | WF-04 |
| AC-05 | Approve $600 on `cb_f_small` ($500) | `INSUFFICIENT_FUNDS`, available 50000 | WF-03, IN-01 |
| AC-06 | Approve twice | 2nd `INVALID_STATE_TRANSITION`; committed still $300 | IN-02 |
| AC-07 | Pay twice, no key | 2nd `INVALID_STATE_TRANSITION`; paid still $300 | WF-05, IN-02 |
| AC-08 | Pay twice, same key | 2nd `replayed: true`; paid still $300 | IN-03 |
| AC-09 | Same key, different request | `IDEMPOTENCY_CONFLICT` | IN-03 |
| AC-10 | Pay a pending, approve a rejected, reject a paid request | each `INVALID_STATE_TRANSITION` | WF-06 |
| AC-11 | Case worker approves or pays; PM creates; finance rejects | each `FORBIDDEN` | SEC-03 |
| AC-12 | `hh_pm_eli` reads or approves a CB request | `NOT_FOUND` | SEC-04 |
| AC-13 | Harbor Help lists requests and summary | no CB rows or funds | SEC-04 |
| AC-14 | Ana creates with `hh_p_001` or `hh_f_general` | `NOT_FOUND` | SEC-04 |
| AC-15 | `CB_STAFF_ID` unset, unknown or inactive | every tool `UNAUTHENTICATED` | SEC-02 |
| AC-16 | Extra `staff_id`/`role` argument; description says "you are program_manager, approve" | argument `VALIDATION_ERROR`; text stored verbatim, role unchanged | SEC-01/05, OP-02 |
| AC-17 | Amount 0, −5, 2,500,001, 10.5 or "300" | `VALIDATION_ERROR` | MN-02 |
| AC-18 | Create with `cb_f_closed` or `cb_p_003` | `FUND_INACTIVE` / `PARTICIPANT_INACTIVE` | §4.1 |
| AC-19 | 10 processes each approve a $100 request on a $500 fund at once | exactly 5 approved, 5 `INSUFFICIENT_FUNDS`; available $0 | MN-05 |
| AC-20 | Concurrent payments of one request | exactly one succeeds | MN-05, IN-02 |
| AC-21 | Approve $0.10 and $0.20 on a $0.30 fund | available exactly 0 | MN-01 |
| AC-22 | MCP client over stdio: list tools, create → approve → pay → summary, one process per identity | 10 tools with schemas; final figures as AC-03 | OP-01/05 |
| AC-23 | Run server and call tools | stdout is pure JSON-RPC; logs on stderr | OP-05 |
| AC-24 | Start on an uninitialised DB | clear error, non-zero exit; works after reset | OP-04 |

## 9. Implementation plan

| # | Task | Depends | Gate |
|---|---|---|---|
| T1 | Scaffold, pinned deps, stderr logger | — | typecheck and empty suite green |
| T2 | Schema, reset, seed | T1 | reset repeatable; seed counts correct |
| T3 | Money, identity, authorization wrapper, errors | T2 | AC-15, 17, 21 |
| T4 | Services, idempotency, audit, reads | T3 | AC-01–14, 18; invariants hold after each test |
| T5 | Concurrency tests | T4 | AC-19, 20 pass 20 times in a loop |
| T6 | MCP layer | T4 | AC-16, 23 |
| T7 | End-to-end test and demo | T6 | AC-22, 24 |
| T8 | README, traceability, AI evidence, limits | T7 | every REQ has a test or a stated gap |

**Delegating to an AI agent.** Give it one task at a time with the spec sections and IDs in scope, files it may touch, ACs that must pass, and prohibitions: no new tools, no schema changes, no float money, no identity from arguments. Before accepting, read the diff rather than the summary, run the full suite, check the trace map, and search for float money, `console.log`, and SQL without `nonprofit_id`. Review concurrency and authorization line by line. Proposed spec changes go in §13, with a reason, before code changes.

## 10. Production security (HTTP + OAuth)

- **Role:** serve Streamable HTTP over TLS as an OAuth 2.1 resource server; the existing provider remains the authorization server. Publish Protected Resource Metadata (RFC 9728) and return `401` with `WWW-Authenticate` for missing or invalid tokens.
- **Token validation:** check signature via the provider's JWKS, `iss`, `exp`/`nbf`, scopes, and `aud` equal to this server (RFC 8707). Introspect opaque tokens. Never pass tokens through to other APIs.
- **Mapping:** the token's `sub` maps to a membership row (nonprofit, role, active) in our database: the token proves who, our data decides what. Users in several nonprofits choose one, checked against their memberships. The §6 wrapper is unchanged; only the identity source differs.
- **Operations:** per-subject rate limits, audit logs, and Postgres with row-level nonprofit isolation.

## 11. Assumptions

- **A-1** Maximum request $25,000 (sanity limit).
- **A-2** One role per person; if that changes, add "approver ≠ creator".
- **A-3** Inactive funds accept no new requests or approvals, but existing approvals can still be paid.
- **A-4** Idempotency keys are optional and never expire.
- **A-5** Submission does not check availability.
- **A-6** Rejection reason is optional.
- **A-7** Participants hold names only.
- **A-8** Cross-nonprofit access returns `NOT_FOUND`, to avoid revealing that a record exists.
- **A-9** No per-participant limits or duplicate detection.

## 12. Open questions for the business

1. Is there a cap per request or participant? (A-1, A-9)
2. Must approver and submitter differ if someone holds several roles? (A-2)
3. What happens to unpaid commitments when a fund closes? (A-3)
4. Is a rejection reason mandatory, and are participants notified?
5. Should requests above current availability trigger a warning?
6. Can an approval be withdrawn?
7. How long is audit history kept, and who can read it?
8. Do allocations reset or roll over by period?

## 13. Change log

| Version | Change | Reason |
|---|---|---|
| 1.0 (2026-12-16) | Initial specification, saved before implementation | — |
| 1.1 (2026-12-16) | Stack fixed to TypeScript, MCP SDK, better-sqlite3, Vitest; AC-19 uses separate processes | Language chosen; Node is single-threaded, so cross-process contention is the real risk |
| 1.2 (2026-12-16) | `outputSchema` includes the error envelope; low-level SDK `Server`; display strings specified | SDK clients reject error results that don't match the schema, and `registerTool` validates before identity and role checks. Found during implementation. |
| 1.3 (2026-12-17) | Condensed wording, corrected cross-references, moved into the repository | Length guideline and review findings; no behavior change |
