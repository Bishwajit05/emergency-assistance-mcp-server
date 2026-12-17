// Spawns the real stdio server (dist/server.js) and connects the official
// MCP SDK client to it. Requires `npm run build` first (npm test does this).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SERVER_JS = path.join(ROOT, "dist", "server.js");
export const RESET_JS = path.join(ROOT, "dist", "reset.js");

export function requireBuild() {
  if (!existsSync(SERVER_JS)) throw new Error("dist/server.js missing: run `npm run build` (npm test does this)");
}

export interface Session {
  client: Client;
  stderr: () => string;
  call: (name: string, args?: Record<string, unknown>) => Promise<any>;
  close: () => Promise<void>;
}

/** One server process per identity, exactly like an MCP client config entry. */
export async function connect(staffId: string | undefined, dbFile: string): Promise<Session> {
  requireBuild();
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", CB_DB_PATH: dbFile, CB_LOG_LEVEL: "info" };
  if (staffId !== undefined) env.CB_STAFF_ID = staffId;
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER_JS], env, stderr: "pipe" });
  let err = "";
  transport.stderr?.on("data", (d) => { err += d.toString(); });
  const client = new Client({ name: "cb-tests", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    stderr: () => err,
    async call(name, args = {}) {
      const r: any = await client.callTool({ name, arguments: args });
      return r;
    },
    close: () => client.close(),
  };
}

export const sc = (r: any) => r.structuredContent;
export const errCode = (r: any): string | undefined => (r.isError ? r.structuredContent?.error?.code : undefined);
