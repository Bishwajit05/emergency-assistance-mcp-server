# AI usage, time spent, limitations

## Time spent
About **3 hours** of active work in total (spec, implementation, tests, demo and docs).

## AI usage examples
An AI coding agent (Claude) did most of the drafting and coding, under the review rules in spec §9. Prompts are short paraphrases; the exact wording was not recorded. Evidence was re-run against this repo, not taken from the agent's report.

### 1. Requirements / spec: error results and validation order
- **Prompt (paraphrase):** "Implement the 10 tools from SPEC.md §7 with the MCP TypeScript SDK. Business errors must be structured tool results, and enforcement order must be identity → role → validation. If the SDK forces a spec change, propose it in the change log before changing code."
- **Result:** The agent found two SDK behaviours that spec v1.1 did not allow for. Clients that have called `tools/list` validate even error results against `outputSchema`, so a success-only schema broke business errors. `registerTool` also validates arguments before our identity and role checks. Spec v1.2 added the error envelope to `outputSchema` and moved to the low-level `Server` (`src/tools.ts`, `src/app.ts`).
- **Evidence:** Reverting to a success-only schema makes the e2e test `AC-15 over the wire` fail with `McpError -32602: Structured content does not match the tool's output schema`. Restored, the suite passes.

### 2. Planning / coding: atomic approvals
- **Prompt (paraphrase):** "Do task T4 (services). Approval must reserve the full amount atomically and must never over-commit a fund when separate server processes approve at the same time (REQ-MN-05, AC-19/AC-20). Integer cents only; every query scoped by `nonprofit_id`. Do not add tools or change the schema."
- **Result:** Mutations take SQLite's write lock before reading (`BEGIN IMMEDIATE`), compute availability inside the transaction, and update only if the status is unchanged (`src/service.ts`).
- **Evidence:** Switching `.immediate()` to `.deferred()` makes all 4 concurrency tests fail; in AC-19 fewer than the expected 5 approvals succeed, varying by run. Restored, exactly 5 of 10 $100 approvals succeed on the $500 fund.

### 3. Debugging / verification: npm crash installing Vitest
- **Prompt (paraphrase):** "`npm install` crashes while adding Vitest. Find the cause and fix it without changing pinned versions or the test runner."
- **Result:** The agent traced it to an npm 10 peer-dependency bug and added `.npmrc` with `legacy-peer-deps=true`.
- **Evidence:** On npm 10.9.9, a fresh `npm install` without `.npmrc` fails with `Cannot read properties of null (reading 'edgesOut')`. With `.npmrc` and the lockfile, `npm ci` installs cleanly and all 70 tests pass.

## Known limitations
- Identity comes from local configuration over stdio; there is no HTTP or OAuth (design in spec §10).
- SQLite is safe across processes on one machine, not across hosts.
- Idempotency keys never expire, so that table grows without bound.
- Several business rules are assumptions awaiting answers (spec §11 and §12).
- Deferred: withdrawing approvals, fund periods, and reading the audit log through MCP.

## Next priorities
1. Resolve the spec §12 questions, then adjust rules and tests.
2. Add Streamable HTTP with OAuth token validation (spec §10).
3. Move to Postgres with row-level nonprofit isolation and rerun the concurrency tests.
4. Add key expiry, approval withdrawal and an audit-log read tool.
5. Add CI that runs the tests and checks every requirement still has one.
