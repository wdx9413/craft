import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { externalMarketplaceProducts } from "../core/release-catalog.ts";
import { exchange } from "../adapters/deepseek-harness/mcp-client.ts";
const root = resolve(import.meta.dirname, "..");
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("the compact Context Agent product negotiates through Codex, Claude and portable manifests", async () => {
  const externals = externalMarketplaceProducts();
  assert(externals.some(product => product.name === "craft-context"));
  assert(externals.some(product => product.name === "craft-datasec" && product.surface === "standalone-hooks"));
  assert(externals.some(product => product.name === "craft-usage" && product.surface === "standalone-mcp"));
  const data = mkdtempSync(join(tmpdir(), "craft-products-wire-"));
  try {
    for (const product of externals.filter(product => !product.surface.startsWith("standalone-") && !product.source_only)) {
      const directory = join(root, "plugins", product.name); const selected = product.name.slice(6);
      const native = json(join(directory, ".mcp.json")).mcpServers[product.name];
      const claude = json(join(directory, ".claude-plugin/plugin.json")).mcpServers[product.name];
      const portable = json(join(directory, "mcp.json")).mcpServers[product.name];
      for (const [host, config] of [["codex", native], ["claude", claude], ["portable", portable]] as const) {
        const args = config.args.map((arg: string, i: number) => i ? arg : arg.replace('${PLUGIN_ROOT}', directory).replace('${CLAUDE_PLUGIN_ROOT}', directory));
        if (host === "codex") args[0] = join(directory, args[0]);
        const launch = { command: config.command, args, env: { ...process.env, CRAFT_DATA_DIR: data, CRAFT_CONTINUOUS_LEARNING: "0" } };
        const list = await exchange(launch, "tools/list");
        assert.equal(new Set(list.tools.map((t: { name: string }) => t.name)).size, list.tools.length);
        assert(list.tools.length <= 90, `Context Agent exposes ${list.tools.length} tools; Host limit is 90`);
        const info = ["context", "codebase"].includes(selected);
        const name = info ? "craft_info" : "craft_component_readiness_get";
        assert(list.tools.some((tool: { name: string }) => tool.name === name));
        assert.equal((await exchange(launch, "tools/call", { name, arguments: info ? {} : { component: selected } })).isError, false);
        if (selected === "context") {
          for (const name of ["craft_context_open", "craft_context_tools_discover", "craft_knowledge_search", "craft_memory_capture_observed_fact", "craft_run"])
            assert(list.tools.some((tool: { name: string }) => tool.name === name), `Context Agent must expose ${name}`);
          assert(!list.tools.some((tool: { name: string }) => tool.name.startsWith("craft_codebase_")), "Context Agent must not expose Codebase tools");
          for (const name of ["craft_knowledge_claim_save", "craft_memory_ledger_transition", "craft_procedure_host_control"])
            assert(!list.tools.some((tool: { name: string }) => tool.name === name), `Context Agent must route ${name} on demand`);
          for (const member of ["knowledge", "memory", "experience"]) assert(readFileSync(join(directory, "skills/craft-context/references", `craft-${member}`, "SKILL.md"), "utf8").length);
        }
      }
    }
  } finally { rmSync(data, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("marketplace publishes one context plugin and source Codebase keeps indexing deterministic", async () => {
  const externals = externalMarketplaceProducts();
  assert(externals.some(product => product.name === "craft-context"));
  assert(!externals.some(product => product.name === "craft-codebase"), "Codebase is source-only and not published in the external marketplace");
  assert.equal(existsSync(join(root, "plugins", "craft-context", "dsh")), false, "DSH payloads are not part of the marketplace package");
  const temporary = mkdtempSync(join(tmpdir(), "craft-context-package-"));
  const repository = join(temporary, "repo"); mkdirSync(repository); execFileSync("git", ["-C", repository, "init", "-q"]); writeFileSync(join(repository, "a.ts"), "export function alpha() {}\n");
  try {
    const contextLaunch = { command: process.execPath, args: [join(root, "plugins/craft-context/dist/plugin/craft-mcp.cjs"), "--product", "context"], env: { ...process.env, CRAFT_DATA_DIR: join(temporary, "data"), CRAFT_CONTINUOUS_LEARNING: "0" } };
    const contextList = await exchange(contextLaunch, "tools/list");
    assert(!contextList.tools.some((tool: { name: string }) => tool.name.startsWith("craft_codebase_")), "Context Agent must not expose Codebase tools");
    const launch = { command: process.execPath, args: [join(root, "plugins/craft-codebase/dist/plugin/craft-mcp.cjs"), "--product", "codebase"], env: { ...process.env, CRAFT_DATA_DIR: join(temporary, "data"), CRAFT_CONTINUOUS_LEARNING: "0" } };
    const ensure = async (target: typeof launch) => {
      const list = await exchange(target, "tools/list");
      assert(list.tools.some((tool: { name: string }) => tool.name === "craft_codebase_repository_ensure"), "standalone Codebase must expose repository_ensure");
      return (await exchange(target, "tools/call", { name: "craft_codebase_repository_ensure", arguments: { project_root: repository } })).structuredContent;
    };
    const first = await ensure(launch);
    const second = await ensure(launch);
    assert.equal(first.index_id, second.index_id);
    const cold = { ...launch, env: { ...launch.env, CRAFT_DATA_DIR: join(temporary, "fresh-data") } };
    const coldFirst = await ensure(cold);
    const coldSecond = await ensure(cold);
    assert.equal(coldFirst.index_id, coldSecond.index_id);
  } finally { rmSync(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});

test("packaged Context resolves the same directory records written by the packaged CLI", async () => {
  const temporary = mkdtempSync(join(tmpdir(), "craft-directory-wire-"));
  const directory = join(temporary, "billing");
  const env = { ...process.env, CRAFT_DATA_DIR: join(temporary, ".craft_data"), CRAFT_CONTINUOUS_LEARNING: "0", CRAFT_EXPERIENCE_ASSET_MIGRATION: "0" };
  const cli = (args: string[]) => JSON.parse(execFileSync(process.execPath, [join(root, "dist/core/cli.js"), ...args], { env, encoding: "utf8" }));
  try {
    const observed = cli(["notes", "locations", "record", directory, "结算服务：不要修改生产配置", "--promote"]);
    const launch = { command: process.execPath, args: [join(root, "plugins/craft-context/dist/plugin/craft-mcp.cjs"), "--product", "context"], env };
    const before = cli(["notes", "locations", "list"]);
    const list = await exchange(launch, "tools/list");
    const name = "craft_notes_context_resolve";
    assert(list.tools.some((tool: { name: string }) => tool.name === name));
    const result = await exchange(launch, "tools/call", { name, arguments: { description: "结算" } });
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.results[0].id, observed.id);
    assert.equal(result.structuredContent.results[0].path, directory);
    assert.equal(result.structuredContent.results[0].description, "结算服务：不要修改生产配置");
    assert.equal(result.structuredContent.access_granted, false);
    assert.deepEqual(cli(["notes", "locations", "list"]), before);
    const routed = await exchange(launch, "tools/call", { name: "craft_run", arguments: { resource: "notes_context", operation: "resolve", args: { path: directory } } });
    assert.equal(routed.isError, false);
    assert.equal(routed.structuredContent.results[0].id, observed.id);
    await assert.rejects(exchange(launch, "tools/call", { name, arguments: { path: directory, description: "结算" } }), /tool call failed/u);
    const info = await exchange(launch, "tools/call", { name: "craft_info", arguments: {} });
    assert.equal(info.structuredContent.version, json(join(root, "package.json")).version);
  } finally { rmSync(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
});
