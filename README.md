# Community Bridge emergency grants MCP server

Headless stdio MCP server implementing [spec/SPEC.md](spec/SPEC.md) (v1.3). See also [TRACEABILITY.md](TRACEABILITY.md) (requirement → code → test) and [AI_USAGE.md](AI_USAGE.md) (AI examples, time spent, limitations, next priorities).

## Setup and commands
Needs Node.js 22.13+ and npm 10+. Dependencies are pinned. `.npmrc` sets `legacy-peer-deps=true` to avoid an npm 10 crash when installing Vitest.

```bash
npm ci                            # install pinned deps
npm run build                     # compile src/ -> dist/
npm run reset                     # wipe, create and seed the DB (never done by startup)
CB_STAFF_ID=cb_cw_ana npm start   # run the server as a fixture identity
npm test                          # build + all tests (add 2>/dev/null to hide logs)
npm run demo                      # reset a demo DB, then create -> approve -> pay -> summary over MCP
```

| Env var | Meaning | Default |
|---|---|---|
| `CB_STAFF_ID` | Identity the server acts as | none (every call fails) |
| `CB_DB_PATH` | SQLite file | `./data/grants.db` |
| `CB_LOG_LEVEL` | `debug` / `info` / `warn` / `error` | `info` |
| `CB_LOG_FILE` | Extra log file; logs always go to stderr | unset |

**Client configuration:** use one server entry per identity, as in [mcp-client-config.example.json](mcp-client-config.example.json).

## Fixture identities
| Nonprofit | Case worker | Program manager | Finance |
|---|---|---|---|
| Community Bridge | `cb_cw_ana` (`cb_cw_inactive` is inactive) | `cb_pm_ben` | `cb_fin_cara` |
| Harbor Help | `hh_cw_dev` | `hh_pm_eli` | `hh_fin_fay` |

Seeded funds and participants are listed in spec §5.3.

## How competing approvals are handled
Approval runs in a `BEGIN IMMEDIATE` transaction, which takes SQLite's write lock before reading. Available funds are computed inside that transaction, and the update applies only if the request is still `pending`. A competing server process waits up to 5 s for the lock, then sees the first approval's commitment.

Verified with 10 server processes each approving $100 on a $500 fund: exactly 5 succeed and 5 return `INSUFFICIENT_FUNDS`. Weakening the lock makes the concurrency tests fail (see TRACEABILITY.md).
