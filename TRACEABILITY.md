# Requirement → code → test map

Spec: `spec/SPEC.md` v1.3. Requirement IDs omit the `REQ-` prefix.

**Results:** `npm test` ran 70 tests in 7 files: **70 passed, 0 failed**, on 2026-12-16 (Node 22.23.5, Linux) and 2026-12-17 (Node 24.18.0, macOS). The concurrency tests also passed with 20 rounds of the AC-19 race (`CB_CONCURRENCY_ROUNDS=20`).

**Lock check:** replacing `BEGIN IMMEDIATE` with a deferred transaction (service.ts:197) makes all four concurrency tests fail, so they do detect a broken lock.

Test files are in `tests/`: `wf` workflow, `int` integrity, `val` validation, `sec` security, `e2e` e2e.mcp, `conc` concurrency, `money`. In-process tests go through the same authorization wrapper as the MCP server. Tests for every row below pass.

| Req | What | Code | Tests (AC) |
|---|---|---|---|
| WF-01 | Case worker creates pending request | service.ts:285 `createRequest` | wf AC-01; e2e AC-22 |
| WF-02 | Create reserves nothing | service.ts:285; fund SQL derives from status | wf AC-01 |
| WF-03 | Approve reserves full amount if available | service.ts:308 `approveRequest` | wf AC-02; int AC-05, exact-boundary |
| WF-04 | Reject, funds unchanged | service.ts:335 `rejectRequest` | wf AC-04; int "rejected frees nothing" |
| WF-05 | Pay once: committed → paid | service.ts:349 `recordPayment` | wf AC-03; int AC-07 |
| WF-06 | Only 3 transitions | service.ts:132 `invalidTransition` + conditional UPDATEs | int AC-10 (7 illegal moves) |
| WF-07 | Immutable after submission | no edit tools (tools.ts:25); UPDATEs touch status fields only | wf "transitions change only status…" |
| WF-08 | Reads | service.ts:202–247 | wf "reads" |
| MN-01 | Integer cents, no float | money.ts:3; schemas.ts `int()` | money; wf AC-21; val AC-17 (10.5, NaN) |
| MN-02 | 1 ≤ amount ≤ 2,500,000 | schemas.ts create_request | val AC-17 ×10, boundaries 1 / 2,500,000 |
| MN-03 | committed / paid / available / pending formula | service.ts:75–107 | wf AC-02, AC-03, mixed portfolio + totals |
| MN-04 | committed+paid ≤ allocation | service.ts:370 `assertInvariants` | run after every in-process and concurrency test |
| MN-05 | Atomic check-and-reserve | service.ts:165–197 `mutate` (`.immediate()`), db.ts:86 busy_timeout | conc AC-19 (10 processes, 5 win ×3 rounds), AC-19b, AC-20, AC-20b |
| IN-01 | Failed call changes nothing | transaction rollback in `mutate` | `snapshot()` equality in int AC-05/06/07/09/10, sec AC-11/12/14/15/16/18, val AC-17 |
| IN-02 | Repeat approve/pay: no effect, current_status | service.ts:132 | int AC-06, AC-07; conc AC-19b, AC-20 |
| IN-03 | Idempotency keys: replay / conflict | service.ts:151–197 | int AC-08, AC-09, idempotent create, failed-call-not-stored; conc AC-20b; e2e replay |
| IN-04 | Audit event per mutation | service.ts:125 `audit` | wf audit test; conc AC-20 (exactly 1 payment audit row) |
| SEC-01 | Identity only from CB_STAFF_ID | server.ts:21, tools.ts:183 | sec AC-16 (staff_id/role/nonprofit_id args rejected); e2e staff_id arg → FORBIDDEN |
| SEC-02 | Missing/unknown/inactive → UNAUTHENTICATED | identity.ts:16 | sec AC-15 (4 identities × 10 tools), same-message test; e2e no-env process |
| SEC-03 | Role matrix → FORBIDDEN | tools.ts:183 (role check before validation) | sec AC-11 (8 cases), role-before-validation, all reads allowed; e2e |
| SEC-04 | Nonprofit isolation, NOT_FOUND | service.ts:117 `loadRequest` + `nonprofit_id` in every query | sec AC-12, AC-13, AC-14; e2e Harbor Help process |
| SEC-05 | Free text is data only | parameterised SQL throughout | sec AC-16 (prompt-injection description, SQL-looking reason) |
| OP-01 | tools/list with schemas; structuredContent | tools.ts:136, app.ts:10 | e2e tools/list test |
| OP-02 | Strict input validation | schemas.ts `.strict()`; tools.ts:167 | val (all), sec AC-16 |
| OP-03 | SQLite file at CB_DB_PATH | db.ts:11, db.ts:91 | every e2e/conc test uses its own temp file |
| OP-04 | Separate reset; startup never seeds | reset.ts, seed.ts:45, db.ts:91 | e2e AC-24, reset-is-repeatable |
| OP-05 | stdout = JSON-RPC only; logs on stderr | server.ts:9, logger.ts | e2e AC-23 (raw stdio, every stdout line parsed) |
| OP-06 | Pinned dependencies | package.json, package-lock.json | wf "every dependency is pinned" |

Also tested in `sec`: AC-18 inactive fund or participant, A-3 fund closed after submission, and A-8 identical `NOT_FOUND` message for cross-nonprofit and nonexistent ids.

## Gaps
- The `INTERNAL_ERROR` path has no test; it needs fault injection.
- Filtering `list_requests` by another nonprofit's fund id returns an empty list, not `NOT_FOUND`. Nothing leaks.
