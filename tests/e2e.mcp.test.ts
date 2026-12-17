// End to end over real stdio processes with the official MCP SDK client.
// AC-22, AC-23, AC-24; REQ-OP-01, OP-03, OP-04, OP-05, SEC-01.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RESET_JS, SERVER_JS, connect, errCode, requireBuild, sc } from "./mcp-helpers.js";

let dir: string;
let dbFile: string;

function reset(file: string) {
  const r = spawnSync(process.execPath, [RESET_JS], { env: { PATH: process.env.PATH ?? "", CB_DB_PATH: file }, encoding: "utf8" });
  if (r.status !== 0) throw new Error("reset failed: " + r.stderr);
  return r;
}

beforeAll(() => {
  requireBuild();
  dir = mkdtempSync(path.join(tmpdir(), "cb-e2e-"));
  dbFile = path.join(dir, "grants.db");
  reset(dbFile);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const EXPECTED_TOOLS = [
  "approve_request", "create_request", "get_funding_summary", "get_request", "list_funds",
  "list_requests", "record_payment", "reject_request", "search_participants", "whoami",
];

describe("MCP end to end (AC-22)", () => {
  it("tools/list exposes all 10 tools with strict input schemas, output schemas and role-bearing descriptions (REQ-OP-01)", async () => {
    const s = await connect("cb_cw_ana", dbFile);
    try {
      const { tools } = await s.client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
      for (const t of tools) {
        expect(t.inputSchema.type).toBe("object");
        expect((t.inputSchema as any).additionalProperties).toBe(false);
        expect(t.outputSchema?.type).toBe("object");
        expect(t.description?.length).toBeGreaterThan(30);
      }
      const create = tools.find((t) => t.name === "create_request")!;
      expect((create.inputSchema as any).required.sort()).toEqual(["amount_cents", "category", "description", "fund_id", "participant_id"]);
      expect((create.inputSchema as any).properties.amount_cents.type).toBe("integer");
      expect(tools.find((t) => t.name === "approve_request")!.description).toMatch(/Program managers only/);
      expect(tools.find((t) => t.name === "record_payment")!.description).toMatch(/Finance/);
    } finally {
      await s.close();
    }
  });

  it("create -> approve -> pay -> summary across three server processes, one identity each", async () => {
    const cw = await connect("cb_cw_ana", dbFile);
    const pm = await connect("cb_pm_ben", dbFile);
    const fin = await connect("cb_fin_cara", dbFile);
    try {
      expect(sc(await cw.call("whoami"))).toMatchObject({ staff_id: "cb_cw_ana", role: "case_worker" });

      const created = await cw.call("create_request", {
        participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "December rent shortfall", amount_cents: 30_000,
      });
      expect(created.isError).toBeFalsy();
      const id = sc(created).request.id;
      expect(sc(created).request.status).toBe("pending");
      expect(created.content[0].type).toBe("text");

      // wrong role over the wire
      expect(errCode(await cw.call("approve_request", { request_id: id }))).toBe("FORBIDDEN");
      // identity can't be smuggled in as an argument
      expect(errCode(await cw.call("approve_request", { request_id: id, staff_id: "cb_pm_ben" }))).toBe("FORBIDDEN");

      const approved = await pm.call("approve_request", { request_id: id });
      expect(sc(approved).fund).toMatchObject({ committed_cents: 30_000, available_cents: 970_000 });

      const paid = await fin.call("record_payment", { request_id: id, idempotency_key: "e2e-pay" });
      expect(sc(paid).request.status).toBe("paid");
      const again = await fin.call("record_payment", { request_id: id, idempotency_key: "e2e-pay" });
      expect(sc(again).replayed).toBe(true);
      expect(errCode(await fin.call("record_payment", { request_id: id }))).toBe("INVALID_STATE_TRANSITION");

      const summary = sc(await fin.call("get_funding_summary", { fund_id: "cb_f_rent" }));
      expect(summary.funds[0]).toMatchObject({ allocation_cents: 1_000_000, committed_cents: 0, paid_cents: 30_000, available_cents: 970_000 });
      expect(summary.funds[0].available_display).toBe("$9,700.00");

      // Harbor Help process sees none of it
      const hh = await connect("hh_pm_eli", dbFile);
      try {
        expect(errCode(await hh.call("get_request", { request_id: id }))).toBe("NOT_FOUND");
        expect(sc(await hh.call("list_requests")).total).toBe(0);
      } finally {
        await hh.close();
      }
    } finally {
      await Promise.all([cw.close(), pm.close(), fin.close()]);
    }
  });

  it("schema violations over the wire come back as VALIDATION_ERROR tool results", async () => {
    const cw = await connect("cb_cw_ana", dbFile);
    try {
      const r = await cw.call("create_request", { participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "x", amount_cents: 10.5 });
      expect(errCode(r)).toBe("VALIDATION_ERROR");
    } finally {
      await cw.close();
    }
  });

  it("AC-15 over the wire: no CB_STAFF_ID means UNAUTHENTICATED, but tools are still discoverable", async () => {
    const anon = await connect(undefined, dbFile);
    try {
      expect((await anon.client.listTools()).tools).toHaveLength(10);
      expect(errCode(await anon.call("whoami"))).toBe("UNAUTHENTICATED");
      expect(errCode(await anon.call("list_requests"))).toBe("UNAUTHENTICATED");
    } finally {
      await anon.close();
    }
  });
});

describe("stdio hygiene and startup (AC-23, AC-24)", () => {
  it("AC-23 stdout carries only JSON-RPC; logs go to stderr (REQ-OP-05)", async () => {
    const child = spawn(process.execPath, [SERVER_JS], {
      env: { PATH: process.env.PATH ?? "", CB_DB_PATH: dbFile, CB_STAFF_ID: "cb_pm_ben", CB_LOG_LEVEL: "debug" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const send = (m: object) => child.stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_funding_summary", arguments: {} } });
    send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "record_payment", arguments: { request_id: "x" } } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout; stdout=" + out)), 10_000);
      const check = setInterval(() => {
        if (out.split("\n").filter(Boolean).length >= 4) { clearInterval(check); clearTimeout(timer); resolve(); }
      }, 20);
    });
    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
    const lines = out.split("\n").filter(Boolean);
    const msgs = lines.map((l) => JSON.parse(l)); // throws if any stdout line is not JSON
    for (const m of msgs) expect(m.jsonrpc).toBe("2.0");
    expect(msgs.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(msgs[3].result.structuredContent.error.code).toBe("FORBIDDEN");
    expect(err).toMatch(/server started/);
    expect(err).toMatch(/tool ok/);
  });

  it("AC-24 startup on a missing or uninitialised DB exits non-zero with a clear message; reset then fixes it (REQ-OP-04)", () => {
    const missing = path.join(dir, "missing.db");
    const r1 = spawnSync(process.execPath, [SERVER_JS], { env: { PATH: process.env.PATH ?? "", CB_DB_PATH: missing, CB_STAFF_ID: "cb_cw_ana" }, encoding: "utf8", input: "" });
    expect(r1.status).not.toBe(0);
    expect(r1.stderr).toMatch(/npm run reset/);
    expect(r1.stdout).toBe("");

    const empty = path.join(dir, "empty.db");
    writeFileSync(empty, "");
    const r2 = spawnSync(process.execPath, [SERVER_JS], { env: { PATH: process.env.PATH ?? "", CB_DB_PATH: empty, CB_STAFF_ID: "cb_cw_ana" }, encoding: "utf8", input: "" });
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toMatch(/not initialised/);

    reset(empty);
    const r3 = spawnSync(process.execPath, [SERVER_JS], { env: { PATH: process.env.PATH ?? "", CB_DB_PATH: empty, CB_STAFF_ID: "cb_cw_ana" }, encoding: "utf8", input: "" });
    expect(r3.status).toBe(0); // starts, then exits cleanly on stdin EOF
    expect(r3.stderr).toMatch(/server started/);
  });

  it("reset is repeatable and wipes existing data (REQ-OP-04)", async () => {
    const file = path.join(dir, "again.db");
    reset(file);
    const cw = await connect("cb_cw_ana", file);
    await cw.call("create_request", { participant_id: "cb_p_001", fund_id: "cb_f_rent", category: "rent", description: "x", amount_cents: 100 });
    expect(sc(await cw.call("list_requests")).total).toBe(1);
    await cw.close();
    reset(file);
    const cw2 = await connect("cb_cw_ana", file);
    expect(sc(await cw2.call("list_requests")).total).toBe(0);
    await cw2.close();
  });
});
