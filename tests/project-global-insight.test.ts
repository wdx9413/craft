import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { stableDigest } from "craft-common-base/digest";
import { ExperienceContribution } from "../../craft-capability/capability/craft-experience/contribution.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { CraftService } from "../core/service.ts";
import { McpServer } from "../core/mcp.ts";
import { mintEvolutionProjectBinding } from "../core/evolution-project-binding.ts";
import { WorkbenchWebApp } from "../core/interfaces/workbench-server.ts";

test("project insight becomes a global advisory candidate with current source lineage", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-project-global-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    store.create("scope_alias", "project-alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    const source = store.create("experience_procedure", "project-insight", { experience_insight_candidate: true,
      scope: scope.id, lifecycle: "candidate", routeable: false, title: "Timeout diagnosis", applies_when: "Project timeout",
      insight: "Compare timing", uncertainty: "Observed once", source_ref: { kind: "verified_host_archive", project_scope_id: scope.id,
        task_id: "task", session_id: "session", turn_id: "turn", source_digest: `sha256:${"b".repeat(64)}` } });
    const binding = mintEvolutionProjectBinding(store, { host: "codex", session_id: "session", turn_id: "turn", project_root: project, scope });
    const server = new McpServer(await CraftService.open(store), "component-experience");
    const call = async (args: JsonObject) => {
      const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_experience_runbook_capture", arguments: args } });
      return reply?.result as JsonObject;
    };
    const args = { decision: "propose_global_insight", scope: "global:global", source_procedure_id: source.id,
      source_version: source.version, project_binding: binding, generalization_basis: "Applicable to service timing checks",
      title: "Timeout diagnosis", applies_when: "Service timeout", insight: "Compare timing", uncertainty: "Single observation" };
    assert.equal((await call({ ...args, project_binding: "invalid" })).isError, true);
    const otherProject = join(root, "other-project"); await mkdir(otherProject);
    const otherScope = { kind: "project" as const, id: `project:${"d".repeat(64)}` };
    const otherBinding = mintEvolutionProjectBinding(store, { host: "codex", session_id: "other", turn_id: "turn", project_root: otherProject, scope: otherScope });
    assert.equal((await call({ ...args, project_binding: otherBinding })).isError, true);
    assert.equal((await call({ ...args, source_version: 9 })).isError, true);
    assert.equal((await call({ ...args, generalization_basis: "/private/project/file" })).isError, true);
    const result = await call(args); assert.notEqual(result.isError, true, JSON.stringify(result));
    const candidate = (result.structuredContent as JsonObject).candidate as JsonObject;
    assert.equal(candidate.scope, "global:global"); assert.equal(candidate.lifecycle, "candidate"); assert.equal(candidate.routeable, false);
    assert.equal((candidate.source_ref as JsonObject).kind, "project_insight_candidate");
    assert.doesNotMatch(JSON.stringify(candidate), /\/private\/project|\/project\//u);
    assert.equal(((await call(args)).structuredContent as JsonObject).idempotent, true);
    const read = async () => (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {
      name: "craft_procedure_get", arguments: { procedure_id: candidate.id } } }))?.result as JsonObject;
    assert.equal((await read()).isError, true);
    for (const name of ["craft_procedure_get", "craft_experience_procedure_projection_get"]) {
      const direct = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: { procedure_id: source.id } } });
      assert.equal((direct?.result as JsonObject).isError, true);
    }
    const publicServer = new McpServer(await CraftService.open(store), "component-context-complete");
    const app = new WorkbenchWebApp(await CraftService.open(store), "test-token", "http://127.0.0.1:4173");
    assert(publicServer.tools.some(tool => tool.name === "craft_experience_asset_inspect"));
    assert(publicServer.tools.some(tool => tool.name === "craft_knowledge_memory_bundle"));
    for (const target of [{ id: source.id, kind: "project", scope: scope.id }, { id: candidate.id, kind: "global", scope: "global" }]) {
      for (const action of ["history", "read", "diff", "reference", "explain"]) {
        const response = await publicServer.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "craft_experience_asset_inspect", arguments: {
          action, asset_id: target.id, scope_kind: target.kind, scope_id: target.scope, version: 1, target_version: 1 } } });
        assert.equal((response?.result as JsonObject).isError, true, JSON.stringify(response));
      }
      const response = app.handle({ method: "POST", path: "/api/workbench/component-assets/inspect", token: "test-token",
        body: JSON.stringify({ member: "experience", action: "read", asset_id: target.id, scope_kind: target.kind, scope_id: target.scope, version: 1 }) });
      assert.notEqual(response.status, 200);
      assert.doesNotMatch(response.body, /Compare timing/u);
    }
    for (const includeCandidates of [true, false]) {
      const response = await publicServer.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "craft_knowledge_memory_bundle", arguments: {
        operation: "export", scope_kind: "project", scope_id: scope.id, include_candidates: includeCandidates } } });
      assert.notEqual((response?.result as JsonObject).isError, true, JSON.stringify(response));
      assert.deepEqual(((response?.result as JsonObject).structuredContent as JsonObject).excluded_asset_types, ["experience_insight_and_conflict_candidates", "memory_interaction_candidates", "knowledge_interaction_candidates"]);
      const bundle = ((response?.result as JsonObject).structuredContent as JsonObject).bundle as JsonObject;
      assert.deepEqual(bundle.excluded_asset_types, ["experience_insight_and_conflict_candidates", "memory_interaction_candidates", "knowledge_interaction_candidates"]);
      const tampered = await publicServer.handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "craft_knowledge_memory_bundle", arguments: {
        operation: "verify", bundle: { ...bundle, excluded_asset_types: [] } } } });
      assert.equal((((tampered?.result as JsonObject).structuredContent) as JsonObject).valid, false);
      const exported = JSON.stringify((response?.result as JsonObject).structuredContent);
      assert.doesNotMatch(exported, /project-insight|Compare timing/u);
      const globalResponse = await publicServer.handle({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "craft_knowledge_memory_bundle", arguments: {
        operation: "export", scope_kind: "global", scope_id: "global", include_candidates: includeCandidates } } });
      assert.notEqual((globalResponse?.result as JsonObject).isError, true, JSON.stringify(globalResponse));
      assert.doesNotMatch(JSON.stringify((globalResponse?.result as JsonObject).structuredContent), /experience_global_insight_|Compare timing/u);
    }
    const contribution = new ExperienceContribution(store, async () => "current");
    const request = { query: "timeout diagnosis", scope_kind: "project", scope_id: scope.id, scope_stack: [scope, { kind: "global", id: "global" }], max_items: 3, max_chars: 10000 } as const;
    assert((await contribution.contribute(request)).items.some(item => item.procedure_id === candidate.id));
    let reads = 0;
    const observing = new ExperienceContribution(store, async () => { reads++; return "current"; });
    const foreign = await observing.contribute({ ...request, scope_id: otherScope.id, scope_stack: [otherScope, { kind: "global", id: "global" }] });
    assert.equal(reads, 0);
    assert(!foreign.items.some(item => item.procedure_id === candidate.id));
    const unavailable = new ExperienceContribution(store, async () => "unavailable");
    assert.equal((await unavailable.contribute(request)).items.length, 0);
    const withoutVerifier = new ExperienceContribution(store);
    assert.equal((await withoutVerifier.contribute(request)).items.length, 0);
    store.save("experience_procedure", String(source.id), { ...source, lifecycle: "rolled_back" });
    assert.equal((await read()).isError, true);
    const stale = await contribution.contribute(request);
    assert.equal(stale.items.length, 0);
    assert.equal(((stale.diagnostics as JsonObject).unavailable_sources as JsonObject[])[0]?.source_status, "changed");
    assert.equal((await call(args)).isError, true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("global proposals cannot widen private source audience or tenant", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-global-private-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const scope = { kind: "project" as const, id: `project:${"c".repeat(64)}` };
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    const source = store.create("experience_procedure", "private-insight", { experience_insight_candidate: true, scope: scope.id,
      lifecycle: "candidate", routeable: false, scope_envelope: { audience: { mode: "private", principal_ids: ["owner"] }, tenant_id: "tenant" },
      source_ref: { kind: "caller_declared" } });
    const binding = mintEvolutionProjectBinding(store, { host: "codex", session_id: "session", turn_id: "turn", project_root: project, scope });
    const server = new McpServer(await CraftService.open(store), "component-experience");
    const call = async (args: JsonObject) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_experience_runbook_capture", arguments: args } }))?.result as JsonObject;
    const args = { decision: "propose_global_insight", scope: "global:global", source_procedure_id: source.id, source_version: source.version,
      project_binding: binding, principal_id: "owner", tenant_id: "tenant", generalization_basis: "timing observations", title: "timing", applies_when: "timeout", insight: "check timing", uncertainty: "observed once" };
    assert.equal((await call(args)).isError, true);
    const narrow = { audience: { mode: "private", principal_ids: ["owner"] }, tenant_id: "tenant" };
    assert.notEqual((await call({ ...args, scope_envelope: narrow })).isError, true);
    assert.equal((await call({ ...args, scope_envelope: { audience: { mode: "public" }, tenant_id: "tenant" } })).isError, true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("Context recalls a current caller-declared global source and hides it after source change", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-global-caller-source-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const service = await CraftService.open(store);
    const identity = service.scopeIdentityResolveProject({ project_root: root }).identity as JsonObject;
    const scope = identity.canonical_scope as { kind: "project"; id: string };
    const source = store.create("experience_procedure", "caller-source", { experience_insight_candidate: true, scope: scope.id,
      lifecycle: "candidate", routeable: false, provenance: "caller_declared", source_ref: { kind: "caller_declared", description: "user observation" },
      title: "globaltiming", applies_when: "globaltiming", insight: "globaltiming project note", uncertainty: "unverified" });
    const binding = mintEvolutionProjectBinding(store, { host: "codex", session_id: "session", turn_id: "turn", project_root: root, scope });
    const server = new McpServer(service, "component-context-complete");
    const report = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_experience_runbook_capture", arguments: {
      decision: "propose_global_insight", scope: "global:global", source_procedure_id: source.id, source_version: source.version,
      project_binding: binding, generalization_basis: "Applies to general timing checks", title: "crossglobalunique",
      applies_when: "crossglobalunique service", insight: "crossglobalunique general guidance", uncertainty: "caller declared" } } });
    assert.notEqual((report?.result as JsonObject).isError, true, JSON.stringify(report));
    const query = async () => (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "craft_context_open", arguments: {
      project_root: root, query: "crossglobalunique", include_codebase: false, include_global: true } } }))?.result as JsonObject;
    const current = await query();
    assert.match(JSON.stringify(current.structuredContent), /crossglobalunique general guidance/u);
    assert.match(JSON.stringify(current.structuredContent), /caller_declared/u);
    const foreignProject = join(root, "foreign"); await mkdir(foreignProject);
    service.scopeIdentityResolveProject({ project_root: foreignProject });
    const foreign = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "craft_context_open", arguments: {
      project_root: foreignProject, query: "crossglobalunique", include_codebase: false, include_global: true } } });
    assert.doesNotMatch(JSON.stringify((foreign?.result as JsonObject).structuredContent), /crossglobalunique general guidance/u);
    store.save("experience_procedure", String(source.id), { ...source, lifecycle: "rolled_back" });
    const changed = await query();
    assert.doesNotMatch(JSON.stringify(changed.structuredContent), /crossglobalunique general guidance/u);
    assert.match(JSON.stringify(changed.structuredContent), /changed/u);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
