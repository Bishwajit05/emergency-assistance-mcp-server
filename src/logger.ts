// REQ-OP-05: stdout is reserved for MCP JSON-RPC. All logs go to stderr
// (and, if CB_LOG_FILE is set, are appended to that file too).
import { appendFileSync } from "node:fs";

type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const minLevel = (process.env.CB_LOG_LEVEL as Level | undefined) ?? "info";

function write(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (order[level] < (order[minLevel] ?? 20)) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  process.stderr.write(line + "\n");
  const file = process.env.CB_LOG_FILE;
  if (file) {
    try {
      appendFileSync(file, line + "\n");
    } catch {
      /* never let logging break the protocol */
    }
  }
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => write("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => write("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => write("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => write("error", m, f),
};
