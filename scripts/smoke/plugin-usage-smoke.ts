import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exchange } from "../../adapters/deepseek-harness/mcp-client.ts";

/**
 * Independent MCP products (`INDEPENDENT_MCP_PRODUCTS`) are not covered by
 * `plugin-component-smoke.ts`, which only walks `RELEASE_PRODUCTS`. This smoke
 * starts the craft-usage bundle against synthetic host logs and asserts the
 * three read-only tools answer without opening any Craft store.
 */
const root = resolve(import.meta.dirname, "..", "..");
const plugin = join(root, "plugins", "craft-usage");
const manifest = JSON.parse(await import("node:fs/promises").then((fs) => fs.readFile(join(plugin, ".mcp.json"), "utf8")));
const server = manifest.mcpServers["craft-usage"];

const data = await mkdtemp(join(tmpdir(), "craft-usage-smoke-"));
const claude = join(data, "claude");
const codex = join(data, "codex");
try {
  await mkdir(join(claude, "projects", "p"), { recursive: true });
  await mkdir(join(codex, "sessions", "2026", "12", "06"), { recursive: true });
  const usage = { input_tokens: 120, output_tokens: 12, cache_creation_input_tokens: 1, cache_read_input_tokens: 600, output_tokens_details: { thinking_tokens: 3 } };
  await writeFile(
    join(claude, "projects", "p", "session.jsonl"),
    `${JSON.stringify({ type: "assistant", requestRef: "r1", uuid: "u1", timestamp: "2026-12-06T10:00:00Z", sessionId: "s", message: { id: "m1", model: "group/free", usage, content: [] } })}\n`,
  );
  await writeFile(
    join(codex, "sessions", "2026", "12", "06", "rollout.jsonl"),
    `${JSON.stringify({ type: "turn_context", timestamp: "2026-12-06T09:00:00Z", payload: { turn_id: "t", model: "group/free" } })}\n${JSON.stringify({ type: "token_usage_record", timestamp: "2026-12-06T09:00:01Z", payload: { turn_id: "t", response_id: "resp", usage: { input_tokens: 50, cached_input_tokens: 40, cache_write_input_tokens: 0, output_tokens: 5, reasoning_output_tokens: 1 } } })}\n`,
  );
  const launch = {
    command: process.execPath,
    args: server.args.map((arg: string) => arg.replaceAll("${PLUGIN_ROOT}", plugin)).map((arg: string) => (arg.startsWith("dist/") ? join(plugin, arg) : arg)),
    env: { ...process.env, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, CRAFT_DATA_DIR: join(data, "craft-data") },
  };
  const list = await exchange(launch, "tools/list");
  assert.deepEqual(list.tools.map((tool: { name: string }) => tool.name), ["craft_usage_host_report", "craft_usage_host_plugin", "craft_usage_host_instructions"]);
  for (const tool of list.tools) assert.equal(tool.annotations?.readOnlyHint, true, "craft-usage tools must be read-only");
  const report = await exchange(launch, "tools/call", { name: "craft_usage_host_report", arguments: { host: "both", tz_offset_minutes: 0 } });
  assert.equal(report.isError, false);
  assert.equal(report.structuredContent.schema, "craft.usage-host.v1");
  assert.equal(report.structuredContent.coverage.claude.requests, 1);
  assert.equal(report.structuredContent.coverage.codex.requests, 1);
  const { existsSync } = await import("node:fs");
  assert.equal(existsSync(join(data, "craft-data")), false, "craft-usage must not create a Craft store directory");
  process.stdout.write("craft-usage plugin smoke passed.\n");
} finally {
  await rm(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
