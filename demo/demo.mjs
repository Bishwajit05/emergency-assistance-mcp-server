#!/usr/bin/env node
// Demo client for the Community Bridge grants MCP server.
//
//   npm ci && npm run build
//   node demo/demo.mjs            # resets ./data/demo.db, then runs the flow
//   node demo/demo.mjs --no-reset # reuse an existing DB at CB_DB_PATH
//
// It launches one stdio server process per fixture identity (the identity is
// launch configuration, never a tool argument), discovers the tools, then
// creates, approves and pays a request and prints the funding summary.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SERVER = path.join(ROOT, "dist", "server.js");
const DB = path.resolve(process.env.CB_DB_PATH || path.join(ROOT, "data", "demo.db"));

const say = (s = "") => process.stdout.write(s + "\n");
const h = (s) => say(`\n=== ${s} ===`);

if (!process.argv.includes("--no-reset")) {
  const r = spawnSync(process.execPath, [path.join(ROOT, "dist", "reset.js")], { env: { ...process.env, CB_DB_PATH: DB }, encoding: "utf8" });
  if (r.status !== 0) { console.error(r.stderr); process.exit(1); }
  say(`Reset and seeded ${DB}`);
}

async function as(staffId) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: { PATH: process.env.PATH ?? "", CB_DB_PATH: DB, CB_STAFF_ID: staffId, CB_LOG_LEVEL: "warn" },
    stderr: "inherit",
  });
  const client = new Client({ name: "cb-demo", version: "1.0.0" });
  await client.connect(transport);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const out = r.structuredContent;
    if (r.isError) say(`  ${name} -> ERROR ${out.error.code}: ${out.error.message}`);
    else say(`  ${name} -> ${r.content[0].text.split("\n")[0]}`);
    return r;
  };
  return { client, call, close: () => client.close() };
}

const cw = await as("cb_cw_ana");
const pm = await as("cb_pm_ben");
const fin = await as("cb_fin_cara");
try {
  h("1. Discover tools (as case worker)");
  const { tools } = await cw.client.listTools();
  for (const t of tools) say(`  ${t.name.padEnd(20)} ${t.description.split(". ")[0]}.`);

  h("2. Who am I, and what can I use");
  await cw.call("whoami");
  await cw.call("search_participants", { query: "lopez" });
  await cw.call("list_funds");

  h("3. Case worker creates a $300.00 rent request");
  const created = await cw.call("create_request", {
    participant_id: "cb_p_001",
    fund_id: "cb_f_rent",
    category: "rent",
    description: "December rent shortfall after job loss",
    amount_cents: 30000,
    idempotency_key: "demo-create-1",
  });
  const id = created.structuredContent.request.id;

  h("4. Guard rails");
  await cw.call("approve_request", { request_id: id });                       // FORBIDDEN: wrong role
  await pm.call("record_payment", { request_id: id });                        // FORBIDDEN: wrong role
  await fin.call("record_payment", { request_id: id });                       // INVALID_STATE_TRANSITION: not approved yet

  h("5. Program manager approves (reserves funds)");
  await pm.call("approve_request", { request_id: id, idempotency_key: "demo-approve-1" });
  await pm.call("approve_request", { request_id: id });                       // INVALID_STATE_TRANSITION

  h("6. Finance records the simulated payment");
  await fin.call("record_payment", { request_id: id, idempotency_key: "demo-pay-1" });
  await fin.call("record_payment", { request_id: id, idempotency_key: "demo-pay-1" }); // replayed, no new effect
  await fin.call("record_payment", { request_id: id });                        // INVALID_STATE_TRANSITION

  h("7. Funding summary (as finance)");
  const s = (await fin.call("get_funding_summary")).structuredContent;
  say("");
  say("  Fund                                        Allocation    Committed         Paid    Available");
  for (const f of s.funds) {
    say(`  ${(f.name + (f.active ? "" : " [inactive]")).padEnd(42)} ${f.allocation_display.padStart(11)} ${f.committed_display.padStart(12)} ${f.paid_display.padStart(12)} ${f.available_display.padStart(12)}`);
  }
  const t = s.totals;
  say(`  ${"TOTAL".padEnd(42)} ${t.allocation_display.padStart(11)} ${t.committed_display.padStart(12)} ${t.paid_display.padStart(12)} ${t.available_display.padStart(12)}`);

  const rent = s.funds.find((f) => f.fund_id === "cb_f_rent");
  const ok = rent.committed_cents === 0 && rent.paid_cents === 30000 && rent.available_cents === 970000;
  say(`\nRent Relief Fund matches the brief's worked example ($9,700 available, $0 committed, $300 paid): ${ok ? "YES" : "NO"}`);
  process.exitCode = ok ? 0 : 1;
} finally {
  await Promise.all([cw.close(), pm.close(), fin.close()]);
}
