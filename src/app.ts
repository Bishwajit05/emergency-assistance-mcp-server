// Builds the MCP server (no transport). Shared by the stdio entry point and tests.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { DB } from "./db.js";
import { callTool, listToolDefinitions } from "./tools.js";

export const SERVER_NAME = "community-bridge-grants";
export const SERVER_VERSION = "1.0.0";

export function createServer(db: DB, staffId: string | undefined): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Community Bridge emergency assistance grants. Amounts are integer US cents. Your identity and role are fixed by server configuration (call whoami); arguments cannot change them.",
    },
  );
  const tools = listToolDefinitions();
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => callTool(db, staffId, req.params.name, req.params.arguments));
  return server;
}

