import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { COMPONENT_SURFACE_NAMES, McpServer, domainSurfaceOf, surfaceToolNames } from "../core/mcp.ts";
import { componentForSurface, surfaceToolNames as resolveSurfaceToolNames } from "../core/interfaces/mcp/surface-registry.ts";
import { assertExecutionHostMode, defaultExecutionHostMode, executionHostDescriptor } from "../core/host-protocol.ts";
import { CraftService, VERSION } from "../core/service.ts";
import { TOOLS } from "../core/mcp/tool-catalog.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { dataSpaceId } from "../core/data-space.ts";
import { MCP_PRODUCT_NAMES, productSurfaceOf, resolveMcpProductMode } from "../core/interfaces/mcp/product-launch.ts";
import { RELEASE_PRODUCTS, releaseProductVersion } from "../core/release-catalog.ts";

const components = RELEASE_PRODUCTS.map((product) => product.name);
const internalComponentSurfaces = ["component-context", "component-context-evolution", "component-quality", "component-knowledge", "component-memory", "component-capability", "component-skill-quality", "component-experience", "component-codebase"] as const;

test("MCP launch modes resolve the bounded Context Agent product and retained internal component modes", () => {
  assert.deepEqual(MCP_PRODUCT_NAMES, ["full", "context", "knowledge", "memory", "experience", "codebase", "notes", "eval", "runtime"]);
  assert.equal(productSurfaceOf("full"), "syscall");
  assert.equal(productSurfaceOf("knowledge"), "component-knowledge-daily");
  assert.equal(productSurfaceOf("memory"), "component-memory-daily");
  assert.equal(productSurfaceOf("experience"), "component-experience-daily");
  assert.equal(productSurfaceOf("codebase"), "component-codebase");
  assert.equal(productSurfaceOf("context"), "component-context-agent");
  assert.equal(resolveMcpProductMode([], {}), "syscall");
  assert.equal(resolveMcpProductMode(["--surface", "component-memory"], {}), "component-memory");
  assert.equal(resolveMcpProductMode([], { CRAFT_MCP_PRODUCT: "memory" }), "component-memory-daily");
  assert.equal(resolveMcpProductMode(["--product", "memory", "--surface", "component-memory-daily"], {}), "component-memory-daily");
  assert.throws(() => resolveMcpProductMode(["--product", "unknown"], {}), /Unknown Craft MCP product/);
  assert.throws(() => resolveMcpProductMode(["--product"], {}), /requires a value/);
  assert.throws(() => resolveMcpProductMode(["--surface", "--product"], {}), /requires a value/);
  assert.throws(() => resolveMcpProductMode(["--product", "memory", "--product", "memory"], {}), /only once/);
  assert.throws(() => resolveMcpProductMode(["--product", "memory", "--surface", "component-knowledge"], {}), /conflict/);
  assert.throws(() => resolveMcpProductMode([], { CRAFT_MCP_PRODUCT: "memory", CRAFT_MCP_SURFACE: "component-knowledge" }), /conflict/);
});

test("the notes-owned surface exposes the device discovery step required by the Notes workflow", () => {
  assert(surfaceToolNames("component-notes-owned").includes("craft_notes_location_list_devices"));
  assert(surfaceToolNames("component-notes-owned").includes("craft_notes_qualification_run"));
});

test("the Memory-owned surface exposes asynchronous promotion only to its owner", () => {
  const ownedTools = surfaceToolNames("component-memory-owned");
  assert(ownedTools.includes("craft_memory_promotion_run"));
  assert(ownedTools.includes("craft_memory_session_finalize"));
  assert(!surfaceToolNames("component-memory-daily").includes("craft_memory_promotion_run"));
  assert(surfaceToolNames("component-memory-daily").includes("craft_memory_policy_save"));
});

test("the Experience daily surface exposes controlled evaluation finalization", () => {
  assert(surfaceToolNames("component-experience-daily").includes("craft_learning_cycle_evaluation_finalize"));
  assert(surfaceToolNames("component-context-agent").includes("craft_learning_cycle_evaluation_finalize"));
});

test("the Context Agent and owned surfaces expose human-readable Markdown tools", () => {
  const markdownTools = ["craft_context_markdown_export", "craft_context_markdown_view", "craft_context_markdown_browse"];
  for (const surface of ["component-context-agent", "component-context-owned", "component-context-complete"] as const) {
    const exposed = surfaceToolNames(surface);
    for (const name of markdownTools) assert(exposed.includes(name), `${surface} must expose ${name}`);
  }
});

test("the internal Context worker retains the complete component surfaces without Codebase", () => {
  const context = new Set(surfaceToolNames("component-context-complete"));
  for (const component of ["component-knowledge", "component-memory", "component-experience"]) {
    const missing = surfaceToolNames(component).filter(name => !context.has(name));
    assert.deepEqual(missing, [], `craft-context must include every ${component} tool`);
  }
  for (const name of ["craft_context_open", "craft_knowledge_source_register", "craft_knowledge_session_evidence_record", "craft_memory_ledger_transition", "craft_memory_promotion_run", "craft_notes_qualification_run", "craft_procedure_host_control"])
    assert(context.has(name), `craft-context must expose ${name}`);
  assert(![...context].some(name => name.startsWith("craft_codebase_")), "craft-context must not compose Codebase tools");
  assert(context.has("craft_knowledge_semantic_review_packet"), "craft-context must expose the exact Knowledge review packet");
  assert(context.has("craft_learning_cycle_task_evidence_list"), "the Context learning worker must reconcile archived session evidence");
  assert(!context.has("craft_verified_work_loop_prepare"), "the component composition must not widen to the entire Craft runtime");
  assert(!surfaceToolNames("component-context-agent").includes("craft_learning_cycle_task_evidence_list"), "the internal evidence query must stay off the user-facing Context Agent surface");
  const codebase = new Set(surfaceToolNames("component-codebase"));
  for (const name of ["craft_codebase_status", "craft_codebase_repository_ensure", "craft_codebase_impact_query"])
    assert(codebase.has(name), `standalone Codebase must expose ${name}`);
});

test("standalone Knowledge daily surface keeps routine source work bounded and reserves adjudication for the managed surface", () => {
  const knowledge = new Set(surfaceToolNames(productSurfaceOf("knowledge")));
  for (const name of ["craft_evidence_record", "craft_knowledge_claim_save", "craft_knowledge_host_review", "craft_evidence_get"])
    assert(knowledge.has(name), `Knowledge daily surface must expose ${name}`);
  for (const name of ["craft_knowledge_claim_review", "craft_knowledge_semantic_review_packet", "craft_knowledge_evaluation_case_save",
    "craft_knowledge_evaluation_case_list", "craft_knowledge_evaluation_case_adjudicate", "craft_knowledge_evaluation_run", "craft_knowledge_evaluation_run_list"])
    assert(!knowledge.has(name), `Knowledge daily surface must not expose advanced adjudication tool ${name}`);
  const advanced = new Set(surfaceToolNames("component-knowledge"));
  for (const name of ["craft_knowledge_claim_review", "craft_knowledge_semantic_review_packet", "craft_knowledge_evaluation_case_save",
    "craft_knowledge_evaluation_case_list", "craft_knowledge_evaluation_case_adjudicate", "craft_knowledge_evaluation_run", "craft_knowledge_evaluation_run_list"])
    assert(advanced.has(name), `Managed Knowledge surface must retain ${name}`);
  for (const name of ["craft_trace_start", "craft_trace_append", "craft_trace_finalize"])
    assert(knowledge.has(name), `Knowledge daily surface must expose ${name} for auditable classification calls`);
  const adjudicate = TOOLS.find(item => item.name === "craft_knowledge_evaluation_case_adjudicate");
  const properties = (adjudicate?.inputSchema as JsonObject | undefined)?.properties as JsonObject | undefined;
  assert.deepEqual(Object.keys(properties ?? {}).sort(), ["case_id", "expected_version"],
    "Knowledge adjudication accepts only a case identity; the server owns Host input and decision");
  const caseList = TOOLS.find(item => item.name === "craft_knowledge_evaluation_case_list");
  const caseListProperties = (caseList?.inputSchema as JsonObject | undefined)?.properties as JsonObject | undefined;
  assert(caseListProperties && Object.hasOwn(caseListProperties, "after_id"), "Knowledge case list must expose stable ID pagination");
});

test("internal component surfaces remain bounded independently from the complete context composition", () => {
  assert.deepEqual(COMPONENT_SURFACE_NAMES, internalComponentSurfaces);
  const expected = {
    "component-context": "craft_memory_ledger_remember",
    "component-quality": "craft_evaluation_run_record",
    "component-knowledge": "craft_knowledge_claim_save",
    "component-memory": "craft_memory_ledger_remember",
    "component-capability": "craft_capability_search",
    "component-skill-quality": "craft_evaluation_run_record",
    "component-experience": "craft_experience_observe",
    "component-codebase": "craft_codebase_status",
  } as const;
  for (const [surface, tool] of Object.entries(expected)) {
    const names = surfaceToolNames(surface);
    assert(names.length > 0, `${surface} must expose tools`);
    assert(names.includes(tool), `${surface} must expose ${tool}`);
    assert(!names.includes("craft_verified_work_loop_prepare"));
  }
  assert(surfaceToolNames("component-context").includes("craft_knowledge_claim_save"));
  assert(surfaceToolNames("component-context").includes("craft_memory_ledger_remember"));
  assert(surfaceToolNames("component-context").includes("craft_context_resolution_resolve"));
  assert(surfaceToolNames("component-context").includes("craft_retrieval_adapter_evaluate"));
  assert(surfaceToolNames("component-quality").includes("craft_harness_configuration_save"));
  assert(surfaceToolNames("component-quality").includes("craft_acceptance_plan_save"));
  assert(surfaceToolNames("component-quality").includes("craft_delivery_evaluation_run"));
  assert.deepEqual(surfaceToolNames("component-quality"), surfaceToolNames("component-skill-quality"));
  for (const surface of ["component-context", "component-knowledge", "component-memory"]) {
    assert(surfaceToolNames(surface).includes("craft_knowledge_bootstrap_install"));
  }
});

test("surface registry keeps generic quality and every bounded projection deterministic", () => {
  assert.equal(componentForSurface("component-knowledge"), "knowledge");
  assert.equal(componentForSurface("component-knowledge-daily"), "knowledge");
  assert.equal(componentForSurface("component-memory"), "memory");
  assert.equal(componentForSurface("component-memory-daily"), "memory");
  assert.equal(componentForSurface("component-experience"), "experience");
  assert.equal(componentForSurface("component-experience-daily"), "experience");
  assert.equal(componentForSurface("component-codebase"), undefined);
  assert.equal(componentForSurface("component-context"), undefined);
  assert.equal(domainSurfaceOf("craft_capability_search"), "governance");
  assert.equal(domainSurfaceOf("craft_evaluation_run_record"), "evaluation");
  assert.equal(domainSurfaceOf("craft_runtime_readiness_get"), "execution");
  assert.equal(domainSurfaceOf("craft_context_resolution_get"), "knowledge");
  assert.equal(domainSurfaceOf("craft_workspace_get"), "workspace");
  assert.equal(domainSurfaceOf("craft_a2a_delegation_get"), "collaboration");
  assert.equal(domainSurfaceOf("craft_unknown_operation"), "workflow");
  assert.equal(domainSurfaceOf("unknown_operation"), "workflow");

  const tools = [
    { name: "craft_info" }, { name: "craft_evaluation_run_record" }, { name: "craft_workspace_get" }, { name: "craft_source_list" },
  ] as never[];
  const core = new Set(["craft_info", "craft_workspace_get"]);
  assert.deepEqual(resolveSurfaceToolNames("full", tools, core), ["craft_info", "craft_evaluation_run_record", "craft_workspace_get", "craft_source_list"]);
  assert.deepEqual(resolveSurfaceToolNames("core", tools, core), ["craft_info", "craft_workspace_get"]);
  assert.deepEqual(resolveSurfaceToolNames("syscall", tools, core), ["craft_describe", "craft_list", "craft_get", "craft_create", "craft_update", "craft_run", "craft_cancel", "craft_search", "craft_info", "craft_default_route", "craft_default_route_resume", "craft_default_route_find", "craft_default_route_execute", "craft_task_checkpoint", "craft_evidence_record", "craft_knowledge_bootstrap_install"]);
  assert.deepEqual(resolveSurfaceToolNames("evaluation", tools, core), ["craft_evaluation_run_record"]);
  // Daily products must not advertise actions that are absent from a stale or
  // deliberately minimal Host catalog. This covers both sides of the bounded
  // projection filter rather than relying on the full catalog only.
  assert.deepEqual(resolveSurfaceToolNames("component-knowledge-daily", tools, core), []);
  assert.deepEqual(resolveSurfaceToolNames("component-memory-daily", [], core), []);
  assert.deepEqual(resolveSurfaceToolNames("component-context-daily", [
    { name: "craft_info" }, { name: "craft_context_open" }, { name: "craft_knowledge_source_list" },
    { name: "craft_codebase_status" }, { name: "craft_unrelated" },
  ] as never[], core), ["craft_info", "craft_context_open", "craft_knowledge_source_list"]);
  const contextAgent = resolveSurfaceToolNames("component-context-agent", [
    { name: "craft_info" }, { name: "craft_context_open" }, { name: "craft_codebase_status" },
    { name: "craft_knowledge_search" }, { name: "craft_unrelated" },
  ] as never[], core);
  assert(contextAgent.includes("craft_run"));
  assert(contextAgent.includes("craft_describe"));
  assert(!contextAgent.includes("craft_codebase_status"));
  assert(!contextAgent.includes("craft_unrelated"));
  assert.throws(() => resolveSurfaceToolNames("not-a-surface", tools, core), /Unknown Craft MCP surface/);
});

test("Context Agent fits the Host budget and routes scoped Knowledge, Memory, Experience and Codebase calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-context-agent-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const server = new McpServer(new CraftService(store), productSurfaceOf("context"));
    const listed = ((await server.handle({ id: 1, method: "tools/list" }))?.result as JsonObject).tools as JsonObject[];
    const names = listed.map(tool => String(tool.name));
    assert(names.length <= 90, `Context Agent registers ${names.length} tools; Host limit is 90`);
    for (const name of ["craft_context_open", "craft_context_tools_discover", "craft_knowledge_search", "craft_run", "craft_describe"])
      assert(names.includes(name), `Context Agent must expose ${name}`);
    assert(!names.some(name => name.startsWith("craft_codebase_")), "Context Agent must not expose Codebase tools");
    for (const name of ["craft_memory_capture_observed_fact", "craft_learning_cycle_finalize", "craft_knowledge_session_evidence_record",
      "craft_evidence_record", "craft_knowledge_claim_save", "craft_knowledge_semantic_review_packet", "craft_knowledge_host_review",
      "craft_notes_location_list_devices", "craft_notes_create_device", "craft_notes_observe_directory", "craft_notes_observe_file",
      "craft_notes_candidate_list", "craft_notes_confirm", "craft_notes_resolve", "craft_notes_revoke"])
      assert(names.includes(name), `Context Agent must expose the governed ${name} accumulation path`);
    assert(!names.includes("craft_knowledge_claim_list"), "component operations should be discoverable, not all registered at startup");
    for (const component of ["knowledge", "memory", "experience"]) {
      const diagnosis = await server.handlers.craft_component_diagnose({ component, observed_tool_names: names });
      assert.equal(diagnosis.host_attachment, "surface_matches", `${component} must be reachable through the compact route surface`);
      assert.equal(diagnosis.tool_access_mode, "syscall_discovery");
    }

    const catalog = await server.handle({ id: 5, method: "tools/call", params: { name: "craft_describe", arguments: {} } });
    assert(!JSON.stringify((catalog?.result as JsonObject).structuredContent).includes("runtime_readiness"), "Context descriptions must stay within the mounted component routes");
    const description = await server.handle({ id: 6, method: "tools/call", params: { name: "craft_describe", arguments: {
      resource: "knowledge", operation: "search",
    } } });
    assert.equal(((description?.result as JsonObject).structuredContent as JsonObject).tool, "craft_knowledge_search");

    const ownedServer = new McpServer(new CraftService(store), "component-context-owned");
    const ownedCatalog = await ownedServer.handle({ id: 8, method: "tools/call", params: { name: "craft_describe", arguments: {} } });
    assert(!JSON.stringify((ownedCatalog?.result as JsonObject).structuredContent).includes("runtime_readiness"));
    const ownedDescription = await ownedServer.handle({ id: 9, method: "tools/call", params: { name: "craft_describe", arguments: {
      resource: "knowledge", operation: "search",
    } } });
    assert.equal(((ownedDescription?.result as JsonObject).structuredContent as JsonObject).tool, "craft_knowledge_search");
    const ownedRouted = await ownedServer.handle({ id: 10, method: "tools/call", params: { name: "craft_run", arguments: {
      resource: "knowledge", operation: "search", args: { query: "sample" },
    } } });
    assert.equal((ownedRouted?.result as JsonObject).isError, false);

    const discovered = await server.handlers.craft_context_tools_discover({ intent: "knowledge" });
    const claimList = (discovered.tools as JsonObject[]).find(tool => tool.name === "craft_knowledge_claim_list");
    assert.deepEqual(claimList?.syscall_route, { tool: "craft_run", arguments: { resource: "knowledge_claim", operation: "list", args: {} } });

    const routed = await server.handle({ id: 2, method: "tools/call", params: { name: "craft_run", arguments: {
      resource: "knowledge", operation: "search", args: { query: "sample" },
    } } });
    assert.equal(((routed?.result as JsonObject).structuredContent as JsonObject).reason, "scope_unavailable");
    const invalidArguments = await server.handle({ id: 3, method: "tools/call", params: { name: "craft_run", arguments: {
      resource: "knowledge", operation: "search", args: {},
    } } });
    assert.equal((invalidArguments?.result as JsonObject).isError, true);
    assert.match(String((((invalidArguments?.result as JsonObject).content as JsonObject[])[0]?.text)), /query/u);

    const invalidDirectArguments = await server.handle({ id: 7, method: "tools/call", params: { name: "craft_knowledge_search", arguments: {} } });
    assert.equal((invalidDirectArguments?.result as JsonObject).isError, true);
    assert.match(String((((invalidDirectArguments?.result as JsonObject).content as JsonObject[])[0]?.text)), /query/u);

    const unrelated = await server.handle({ id: 4, method: "tools/call", params: { name: "craft_run", arguments: {
      resource: "runtime_readiness", operation: "get", args: {},
    } } });
    assert.equal((unrelated?.result as JsonObject).isError, true);
    assert.match(String((((unrelated?.result as JsonObject).content as JsonObject[])[0]?.text)), /not available on the Context Agent surface/u);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("component plugin manifests use public MCP products rather than internal surface names", async () => {
  for (const name of components) {
    const releaseProduct = RELEASE_PRODUCTS.find(product => product.name === name)!;
    const manifest = JSON.parse(await readFile(`plugins/${name}/.codex-plugin/plugin.json`, "utf8"));
    const mcp = JSON.parse(await readFile(`plugins/${name}/.mcp.json`, "utf8"));
    const server = mcp.mcpServers[name];
    assert.equal(manifest.name, name);
    assert.equal(manifest.version, releaseProductVersion(releaseProduct));
    assert.equal(manifest.hooks, releaseProduct.hookMember ? "./hooks/codex-hooks.json" : undefined);
    const product = name === "craft" ? "full" : name.slice("craft-".length);
    assert.deepEqual(server.args, ["dist/plugin/craft-mcp.cjs", "--product", product]);
  }
});

test("standalone Knowledge, Memory and Experience plugins declare their own member lifecycle Hooks", async () => {
  for (const name of ["craft-knowledge", "craft-memory", "craft-experience"]) {
    const codex = JSON.parse(await readFile(`plugins/${name}/.codex-plugin/plugin.json`, "utf8")) as { hooks?: string; mcpServers?: unknown };
    const claude = JSON.parse(await readFile(`plugins/${name}/.claude-plugin/plugin.json`, "utf8")) as { hooks?: string; mcpServers?: unknown };
    assert.equal(codex.hooks, "./hooks/codex-hooks.json");
    assert.equal(claude.hooks, "./hooks/hooks.json");
    assert(codex.mcpServers, `${name} must retain its standalone Codex MCP`);
    assert(claude.mcpServers, `${name} must retain its standalone Claude MCP`);
  }
});

test("the complete context plugin declares one command-only lifecycle Hook for Codex and Claude", async () => {
  const expected = {
    "craft-context": { member: "context", events: ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd", "PreCompact"] },
  } as const;
  for (const [name, contract] of Object.entries(expected)) {
    const codex = JSON.parse(await readFile(`plugins/${name}/.codex-plugin/plugin.json`, "utf8")) as { hooks?: string };
    const claude = JSON.parse(await readFile(`plugins/${name}/.claude-plugin/plugin.json`, "utf8")) as { hooks?: string };
    assert.equal(codex.hooks, "./hooks/codex-hooks.json");
    assert.equal(claude.hooks, "./hooks/hooks.json");
    const codexConfig = JSON.parse(await readFile(`plugins/${name}/hooks/codex-hooks.json`, "utf8")) as {
      hooks: Record<string, Array<{ hooks: Array<{ type?: string; command?: string; additionalContextLimit?: unknown }> }>>;
    };
    const claudeConfig = JSON.parse(await readFile(`plugins/${name}/hooks/hooks.json`, "utf8")) as typeof codexConfig;
    assert.equal(codexConfig.hooks.UserPromptSubmit?.[0]?.hooks[0]?.additionalContextLimit, 400);
    assert.equal(claudeConfig.hooks.UserPromptSubmit?.[0]?.hooks[0]?.additionalContextLimit, undefined);
    for (const [config, root] of [[codexConfig, "PLUGIN_ROOT"], [claudeConfig, "CLAUDE_PLUGIN_ROOT"]] as const) {
      assert.deepEqual(Object.keys(config.hooks), root === "CLAUDE_PLUGIN_ROOT" ? [...contract.events.slice(0, 3), "PostToolUseFailure", ...contract.events.slice(3)] : contract.events);
      assert.doesNotMatch(JSON.stringify(config), /mcp_tool/u);
      for (const group of Object.values(config.hooks).flat()) {
        for (const handler of group.hooks) {
        assert.equal(handler.type, "command");
          // Launch through the Node-discovery shim, not bare `node`: a GUI-launched
          // Host can carry empty version-manager shim dirs on PATH, and the shim
          // probes candidates against the bundles' Node >= 23 requirement.
          assert.equal(handler.command, `bash "\${${root}}/hooks/craft-node.sh" "\${${root}}/dist/plugin/craft-codex-hook.cjs" --member ${contract.member}${root === "CLAUDE_PLUGIN_ROOT" ? " --host claude" : ""}`);
        }
      }
    }
  }
});

test("Datasec keeps session mappings available for resumed sessions", async () => {
  // The Claude manifest is the fail-closed policy surface: if the redaction hook cannot
  // run, a tool result must not pass through unredacted, so the policy events declare
  // `onFailure: "block"`. SessionEnd is teardown, not policy — a sweep failure must
  // never block session exit, and the mapping sweep itself must stay registered.
  // The Codex manifest stays declarative-only: `onFailure` is not part of the
  // documented Codex hook schema, and the hook already fails closed in-process.
  for (const path of ["plugins/craft-datasec/hooks/codex-hooks.json", "plugins/craft-datasec/hooks/hooks.json"]) {
    const config = JSON.parse(await readFile(path, "utf8")) as { hooks: Record<string, unknown> };
    assert(config.hooks.SessionEnd, `${path} must keep its SessionEnd mapping sweep`);
    assert(config.hooks.PostToolUse, `${path} must keep its synchronous redaction hook`);
    const expectBlock = path.endsWith("hooks/hooks.json");
    for (const event of ["PreToolUse", "PostToolUse"]) {
      const handlers = (config.hooks[event] as Array<{ hooks: Array<{ onFailure?: string }> }> ?? []).flatMap((entry) => entry.hooks);
      assert(handlers.length, `${path} ${event} must have at least one handler`);
      for (const handler of handlers) {
        assert.equal(handler.onFailure, expectBlock ? "block" : undefined,
          `${path} ${event} onFailure must ${expectBlock ? 'be "block" (fail closed)' : "be absent"}`);
      }
    }
    for (const handler of (config.hooks.SessionEnd as Array<{ hooks: Array<{ onFailure?: string }> }>).flatMap((entry) => entry.hooks)) {
      assert.equal(handler.onFailure, undefined, `${path} SessionEnd teardown must never block`);
    }
  }
});

test("Codex automatic Context and component Hook budgets stay within a shared 850-token envelope", async () => {
  const limits = new Map([["craft-context", 400], ["craft-knowledge", 150], ["craft-memory", 150], ["craft-experience", 150]]);
  let total = 0;
  for (const [name, expected] of limits) {
    const config = JSON.parse(await readFile(`plugins/${name}/hooks/codex-hooks.json`, "utf8")) as {
      hooks: { UserPromptSubmit?: Array<{ hooks: Array<{ additionalContextLimit?: number }> }> };
    };
    const actual = config.hooks.UserPromptSubmit?.[0]?.hooks[0]?.additionalContextLimit;
    assert.equal(actual, expected, `${name} UserPromptSubmit Hook budget`);
    total += actual ?? 0;
  }
  assert.equal(total, 850);
});

test("the knowledge and memory products can bootstrap provenance, persist bounded memory, and resolve one scoped receipt", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-knowledge-memory-component-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const service = new CraftService(store); const knowledge = new McpServer(service, "component-knowledge"); const memory = new McpServer(service, "component-memory");
    assert.equal(service.info().data_space_id, dataSpaceId(root));
    assert.notEqual(dataSpaceId(root), dataSpaceId(`${root}-other`));
    const projectIdentity = service.scopeIdentityResolveProject({ project_root: root }).identity as JsonObject;
    const project = projectIdentity.canonical_scope as JsonObject;
    await knowledge.handlers.craft_knowledge_bootstrap_install({});
    const remembered = await memory.handlers.craft_memory_ledger_remember({
      memory_id: "context-memory", source_id: "builtin.evidence-wiki", kind: "working", scope_kind: "project", scope_id: String(project.id), content: "Keep changes incremental.", confidence: "bounded",
    });
    assert.equal((remembered.memory as { id: string }).id, "context-memory");
    const resolved = await memory.handlers.craft_context_resolution_resolve({
      receipt_id: "context-receipt", query: "incremental change", scope_kind: "project", scope_id: String(project.id), memory_ids: ["context-memory"], max_items: 3, max_chars: 200,
    });
    assert.equal((resolved.receipt as { id: string }).id, "context-receipt");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("built-in evidence source keeps the known pre-content-store locator without weakening unknown drift checks", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-legacy-builtin-source-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const service = new CraftService(store);
    service.knowledgeSourceRegister({ source_id: "builtin.evidence-wiki", kind: "evidence_wiki", label: "Craft Evidence Wiki", scope_kind: "user", scope_id: "local", locator: "~/.craft_data/wiki", content_digest: "builtin:evidence-wiki:v1", trust: "verified", access: "proposal_only" });
    assert.equal((service.knowledgeMemoryInstallBuiltins().sources as JsonObject[])[0]!.locator, "~/.craft_data/wiki");
    assert.throws(() => service.knowledgeSourceRegister({ source_id: "builtin.evidence-wiki", kind: "evidence_wiki", label: "Craft Evidence Wiki", scope_kind: "user", scope_id: "local", locator: "unexpected://locator", content_digest: "builtin:evidence-wiki:v1", trust: "verified", access: "proposal_only" }), /idempotency conflict/);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("Execution Host protocol distinguishes embedded, managed, and remote execution", () => {
  const embedded = executionHostDescriptor("codex-app", "embedded");
  assert.deepEqual(embedded, { id: "codex-app", mode: "embedded", executesOutsideCraft: true, startsChildProcess: false, receiptRequired: true });
  assert.equal(executionHostDescriptor("codex-cli", "managed").startsChildProcess, true);
  assert.equal(executionHostDescriptor("a2a-agent", "remote").startsChildProcess, false);
  assert.equal(assertExecutionHostMode("embedded"), "embedded");
  assert.equal(defaultExecutionHostMode("codex-cli"), "managed");
  assert.equal(defaultExecutionHostMode("local-worker"), "managed");
  assert.equal(defaultExecutionHostMode("A2A:research"), "remote");
  assert.equal(defaultExecutionHostMode("remote:worker"), "remote");
  assert.equal(defaultExecutionHostMode("codex-app"), "embedded");
  assert.throws(() => assertExecutionHostMode("other"), /Unsupported Execution Host mode/);
  assert.throws(() => executionHostDescriptor(" ", "embedded"), /must not be empty/);
});

test("component McpServer cannot call tools outside its mounted boundary", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-components-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const server = new McpServer(new CraftService(store), "component-capability");
    assert(server.tools.some((tool) => tool.name === "craft_capability_search"));
    assert(!server.tools.some((tool) => tool.name === "craft_verified_work_loop_prepare"));
    const response = await server.handle({ id: 1, method: "tools/call", params: { name: "craft_verified_work_loop_prepare", arguments: {} } });
    assert.equal((response?.error as { code: number }).code, -32602);
    const contextWorker = new McpServer(new CraftService(store), "component-context-complete");
    assert(contextWorker.tools.some((tool) => tool.name === "craft_learning_cycle_task_evidence_list"));
    const evidence = await contextWorker.handle({ id: 2, method: "tools/call", params: { name: "craft_learning_cycle_task_evidence_list", arguments: { session_ids: ["isolated-session"] } } });
    assert.equal((evidence?.result as JsonObject).isError, false);
    assert.equal(((evidence?.result as JsonObject).structuredContent as JsonObject).evidence_count, 0);
    const contextAgent = new McpServer(new CraftService(store), "component-context-agent");
    assert(!contextAgent.tools.some((tool) => tool.name === "craft_learning_cycle_task_evidence_list"));
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("portable Agent Plugins manifests contain only standard Skill and MCP contracts", async () => {
  for (const product of RELEASE_PRODUCTS.filter(item => item.name !== "craft" && item.name !== "craft-context")) {
    const root = join(import.meta.dirname, "..", "plugins", product.name);
    const manifest = JSON.parse(await readFile(join(root, "plugin.json"), "utf8"));
    assert.equal(manifest.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    assert.equal(manifest.name, product.name); assert.equal(manifest.version, releaseProductVersion(product));
    assert.deepEqual(Object.keys(manifest).sort(), ["$schema", "description", ...(product.hookMember ? ["extensions"] : []), "license", "name", "version"]);
    const mcp = JSON.parse(await readFile(join(root, "mcp.json"), "utf8"));
    assert.equal(mcp.$schema, "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    // Short server key: Antigravity prefixes tool names with the plugin and
    // server names and caps them at 64 chars, so the full component name
    // pushed four craft-codebase tools past the limit.
    const serverKey = product.name.replace("craft-", "");
    assert.deepEqual(mcp.mcpServers[serverKey], { type: "stdio", command: "node", args: ["${PLUGIN_ROOT}/dist/plugin/craft-mcp.cjs", "--product", serverKey] });
    assert.equal(await readFile(join(root, "skills", product.name, "SKILL.md"), "utf8"), await readFile(join(import.meta.dirname, "..", "skills", product.name, "SKILL.md"), "utf8"));
  }
  assert.equal(existsSync(join(import.meta.dirname, "..", "plugins", "craft-context", "plugin.json")), false,
    "Craft Context must use the Codex compatibility manifest until portable Agent Plugin hosts load hook extensions");
});
