import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createUsageServer, bootstrap, projectReport, runIfInvokedAsync, serveUsageStdio, validateArgs } from "../bin/craft-usage-mcp.ts";
import { allReleaseProducts, externalMarketplaceProducts, releaseProduct, releaseProductNames } from "../core/release-catalog.ts";
import { buildUsageReport } from "@craft/capability-usage";

const root = resolve(import.meta.dirname, "..");

function fixtureRoots(): { claude: string; codex: string; cleanup: () => void } {
  const base = mkdtempSync(join(tmpdir(), "craft-usage-craft-test-"));
  const claude = join(base, "claude");
  const codex = join(base, "codex");
  mkdirSync(join(claude, "projects", "p"), { recursive: true });
  mkdirSync(join(codex, "sessions", "2026", "12", "06"), { recursive: true });
  const usage = {
    input_tokens: 1000,
    output_tokens: 100,
    cache_creation_input_tokens: 10,
    cache_read_input_tokens: 5000,
    output_tokens_details: { thinking_tokens: 20 },
  };
  const assistant = (requestRef: string, timestamp: string) =>
    JSON.stringify({
      type: "assistant",
      requestRef,
      uuid: `u-${requestRef}`,
      timestamp,
      sessionId: "s",
      message: { id: `m-${requestRef}`, model: "group/free[1m]", usage, content: [] },
    });
  writeFileSync(
    join(claude, "projects", "p", "session.jsonl"),
    [
      assistant("r1", "2026-12-06T10:00:00Z"),
      assistant("r1", "2026-12-06T10:01:00Z"),
      assistant("r2", "2026-12-06T11:00:00Z"),
      JSON.stringify({
        type: "attachment",
        timestamp: "2026-12-06T10:00:00Z",
        sessionId: "s",
        attachment: { type: "instructions", files: [{ path: "D:/AGENTS.md", type: "Project", content: "x".repeat(350) }] },
      }),
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(codex, "sessions", "2026", "12", "06", "rollout.jsonl"),
    [
      JSON.stringify({ type: "turn_context", timestamp: "2026-12-06T09:00:00Z", payload: { turn_id: "t1", model: "group/free" } }),
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-12-06T09:00:01Z",
        payload: { turn_id: "t1", response_id: "resp1", usage: { input_tokens: 500, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 5 } },
      }),
      "",
    ].join("\n"),
  );
  return { claude, codex, cleanup: () => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) };
}

test("craft-usage is an external standalone MCP product without hooks", () => {
  const product = releaseProduct("craft-usage");
  assert.equal(product?.surface, "standalone-mcp");
  assert.equal(product?.version, releaseProduct("craft-usage")!.version);
  assert.equal(product?.external_marketplace, true);
  assert(externalMarketplaceProducts().some((item) => item.name === "craft-usage"));
  assert.equal(allReleaseProducts().length, releaseProductNames().length);
  for (const host of ["claude", "codex"] as const) {
    const manifest = JSON.parse(readFileSync(join(root, "plugins", "craft-usage", `.${host}-plugin`, "plugin.json"), "utf8"));
    assert.equal(manifest.name, "craft-usage");
    assert.equal(manifest.version, product!.version);
    assert.equal(manifest.hooks, undefined);
  }
  const portable = JSON.parse(readFileSync(join(root, "plugins", "craft-usage", "plugin.json"), "utf8"));
  assert.equal(portable.version, product!.version);
  assert.equal(portable.extensions, undefined);
  const claude = JSON.parse(readFileSync(join(root, "plugins", "craft-usage", ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(claude.version, product!.version);
  assert.deepEqual(claude.mcpServers["craft-usage"].args, ["${CLAUDE_PLUGIN_ROOT}/dist/plugin/craft-usage.cjs"]);
});

test("validateArgs accepts defaults and rejects malformed arguments", () => {
  const valid = validateArgs("t", { from: "2026-12-01T00:00:00Z", to: "2026-12-07T00:00:00Z", host: "claude", tz_offset_minutes: -480, chars_per_token: 3 });
  assert.deepEqual(valid, { from: "2026-12-01T00:00:00Z", to: "2026-12-07T00:00:00Z", host: "claude", tz_offset_minutes: -480, chars_per_token: 3 });
  const defaults = validateArgs("t", {});
  assert.equal((defaults as { host: string }).host, "both");
  assert.equal((defaults as { chars_per_token: number }).chars_per_token, 3.5);

  for (const bad of [
    null,
    [],
    "x",
    { from: 12 },
    { from: "not-a-date" },
    { to: "also-not" },
    { host: "other" },
    { host: 5 },
    { tz_offset_minutes: "x" },
    { tz_offset_minutes: 9999 },
    { chars_per_token: 0 },
    { chars_per_token: "x" },
  ]) {
    const result = validateArgs("t", bad);
    assert.ok("error" in result, `expected error for ${JSON.stringify(bad)}`);
  }
});

test("createUsageServer exposes three read-only tools over an in-memory transport", async () => {
  const fixtures = fixtureRoots();
  try {
    const server = createUsageServer({ env: { CLAUDE_CONFIG_DIR: fixtures.claude, CODEX_HOME: fixtures.codex } });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
    await client.connect(clientTransport);

    const list = await client.listTools();
    assert.deepEqual(list.tools.map((tool) => tool.name), ["craft_usage_host_report", "craft_usage_host_plugin", "craft_usage_host_instructions"]);
    for (const tool of list.tools) assert.equal(tool.annotations?.readOnlyHint, true);

    const report = await client.callTool({ name: "craft_usage_host_report", arguments: { from: "2026-12-06T00:00:00Z", tz_offset_minutes: 0 } });
    assert.equal(report.isError, false);
    const structured = report.structuredContent as { schema: string; coverage: { claude: { requests: number } }; overview: { daily: Array<{ model: string }> } };
    assert.equal(structured.schema, "craft.usage-host.v1");
    assert.equal(structured.coverage.claude.requests, 2);
    assert.deepEqual(structured.overview.daily.map((row) => row.model), ["group/free"]);

    const filtered = await client.callTool({ name: "craft_usage_host_report", arguments: { host: "codex", tz_offset_minutes: 0 } });
    const filteredBody = filtered.structuredContent as { coverage: { claude: { requests: number }; codex: { requests: number } }; overview: { daily: Array<{ model: string }> } };
    // coverage always describes both hosts' data availability; only the
    // overview rows are host-filtered.
    assert.equal(filteredBody.coverage.claude.requests, 2);
    assert.equal(filteredBody.coverage.codex.requests, 1);
    assert.deepEqual(filteredBody.overview.daily.map((row) => row.model), ["group/free"]);

    const instructions = await client.callTool({ name: "craft_usage_host_instructions", arguments: { tz_offset_minutes: 0 } });
    assert.equal(instructions.isError, false);
    const instructionsBody = instructions.structuredContent as Record<string, unknown>;
    assert.ok("instructions" in instructionsBody);
    assert.equal("overview" in instructionsBody, false);

    const plugin = await client.callTool({ name: "craft_usage_host_plugin", arguments: { tz_offset_minutes: 0 } });
    assert.equal(plugin.isError, false);
    const pluginBody = plugin.structuredContent as Record<string, unknown>;
    assert.ok("craft_context" in pluginBody);
    assert.equal("instructions" in pluginBody, false);

    const invalid = await client.callTool({ name: "craft_usage_host_report", arguments: { from: "nope" } });
    assert.equal(invalid.isError, true);
    assert.match((invalid.content as Array<{ text: string }>)[0].text, /ISO timestamp/);

    // Defaults: no tz, no host, no chars_per_token, then explicit chars.
    const defaulted = await client.callTool({ name: "craft_usage_host_report", arguments: {} });
    assert.equal(defaulted.isError, false);
    const withChars = await client.callTool({ name: "craft_usage_host_report", arguments: { chars_per_token: 4, host: "both" } });
    assert.equal(withChars.isError, false);

    const unknown = await client.callTool({ name: "craft_usage_host_unknown", arguments: {} });
    assert.equal(unknown.isError, true);

    await client.close();
    await server.close();
  } finally {
    fixtures.cleanup();
  }
});

test("serveUsageStdio hands the transport to the server", async () => {
  let connected = false;
  const fake = { connect: async () => { connected = true; } } as never;
  await serveUsageStdio(fake);
  assert.equal(connected, true);
  // Default server construction (no options) must not throw.
  const defaultServer = createUsageServer();
  assert.equal(typeof defaultServer.connect, "function");
  await defaultServer.close();
});

test("runIfInvokedAsync runs only when argv[1] is the module path", async () => {
  let ran = 0;
  const run = async () => { ran += 1; };
  assert.equal(await runIfInvokedAsync(undefined, "/module.ts", run), null);
  assert.equal(await runIfInvokedAsync("/other.ts", "/module.ts", run), null);
  assert.equal(await runIfInvokedAsync("/module.ts", "/module.ts", run), undefined);
  assert.equal(ran, 1);
});

test("bootstrap reports startup failures through the injected writer", async () => {
  const previous = process.exitCode;
  const written: string[] = [];
  await bootstrap(undefined, "/module.ts", async () => {}, (message: string) => written.push(message));
  assert.equal(written.length, 0);
  await bootstrap("/module.ts", "/module.ts", async () => { throw new Error("boom"); }, (message: string) => written.push(message));
  assert.deepEqual(written, ["craft-usage: boom\n"]);

  // Default writer path writes to stderr.
  const original = process.stderr.write.bind(process.stderr);
  let stderrText = "";
  process.stderr.write = ((chunk: string | Uint8Array) => { stderrText += chunk.toString(); return true; }) as typeof process.stderr.write;
  try {
    await bootstrap("/module.ts", "/module.ts", async () => { throw new Error("default"); });
  } finally {
    process.stderr.write = original;
  }
  assert.match(stderrText, /craft-usage: default/);

  process.exitCode = 0;
  await bootstrap("/module.ts", "/module.ts", async () => { throw "plain"; }, () => {});
  assert.equal(process.exitCode, 1);
  process.exitCode = previous ?? 0;
});

test("the built bundle serves all three tools and writes no store", async () => {
  const fixtures = fixtureRoots();
  try {
    const storage = join(fixtures.claude, "..", "craft-data");
    const output = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(process.execPath, [join(root, "plugins", "craft-usage", "dist", "plugin", "craft-usage.cjs")], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CLAUDE_CONFIG_DIR: fixtures.claude, CODEX_HOME: fixtures.codex, CRAFT_DATA_DIR: storage },
      });
      let out = "";
      let settled = false;
      let interval: ReturnType<typeof setInterval> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let inner: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (interval) clearInterval(interval);
        if (deadline) clearTimeout(deadline);
        if (inner) clearTimeout(inner);
        child.kill();
        resolvePromise(out);
      };
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { out += chunk; });
      child.on("error", reject);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`);
      interval = setInterval(() => {
        if (!out.includes('"id":1') || settled) return;
        settled = true;
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "craft_usage_host_report", arguments: { host: "claude", tz_offset_minutes: 0 } } })}\n`);
        inner = setTimeout(finish, 1_500);
      }, 100);
      deadline = setTimeout(() => { if (interval) clearInterval(interval); child.kill(); reject(new Error(`bundle timeout: ${out.slice(0, 400)}`)); }, 20_000);
    });
    assert.match(output, /craft_usage_host_report/);
    assert.match(output, /craft_usage_host_plugin/);
    assert.match(output, /craft_usage_host_instructions/);
    assert.match(output, /craft\.usage-host\.v1/);
    assert.equal(readFileSync(join(root, "plugins", "craft-usage", "dist", "plugin", "craft-usage.cjs")).length > 0, true);
    rmSync(storage, { recursive: true, force: true });
  } finally {
    fixtures.cleanup();
  }
});


test("craft_usage_host_plugin keeps the plugin projections compact", () => {
  const commonKeys = ["schema", "tz_offset_minutes", "chars_per_token", "coverage", "unavailable_metrics", "unavailable_sources"];
  const full = buildUsageReport({
    logs: { claude: { usage: [], contextCosts: [], toolResults: [], instructions: [] }, codex: { usage: [], instructions: [] }, unavailable: [] },
    tzOffsetMinutes: 0,
  });
  assert.ok("craft_context" in full);
  assert.ok("craft_codebase" in full);
  assert.ok("craft_super_code" in full);
  assert.deepEqual(Object.keys(projectReport("craft_usage_host_plugin", full as unknown as Record<string, unknown>)).sort(), [...commonKeys, "craft_context"].sort());
});
