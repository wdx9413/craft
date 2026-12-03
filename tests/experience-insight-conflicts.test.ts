import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExperienceContribution } from "../../craft-capability/capability/craft-experience/contribution.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { CraftService } from "../core/service.ts";
import { McpServer } from "../core/mcp.ts";
import { CodexHookBridge } from "../core/codex-hook-bridge.ts";
import { mintEvolutionProjectBinding } from "../core/evolution-project-binding.ts";
import { LocalSupervisor } from "../core/supervisor.ts";

test("project insight correction and revocation require its audience", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-insight-review-audience-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const service = await CraftService.open(store);
    const scope = (service.scopeIdentityResolveProject({ project_root: root }).identity as JsonObject).canonical_scope as { kind: "project"; id: string };
    const binding = mintEvolutionProjectBinding(store, { host: "codex", session_id: "session", turn_id: "turn", project_root: root, scope });
    const record = { experience_insight_candidate: true, scope: scope.id, lifecycle: "candidate", routeable: false,
      scope_envelope: { applicability: { kind: "project", id: scope.id.slice("project:".length) }, audience: { mode: "private", principal_ids: ["owner"] } }, source_ref: { kind: "caller_declared" },
      title: "private title", applies_when: "private condition", insight: "private insight", uncertainty: "unverified" };
    store.create("experience_procedure", "private-correct", record);
    store.create("experience_procedure", "private-revoke", record);
    store.create("experience_procedure", "private-runbook", { ...record, experience_insight_candidate: false, runbook_candidate: true });
    const server = new McpServer(service, "component-experience");
    const call = async (name: string, args: JsonObject) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))?.result as JsonObject;
    const correction = { procedure_id: "private-correct", expected_version: 1, project_binding: binding, title: "corrected", applies_when: "condition", insight: "method", uncertainty: "unverified" };
    const revoke = { procedure_id: "private-revoke", expected_version: 1, project_binding: binding, reason: "incorrect" };
    const runbook = { ...revoke, procedure_id: "private-runbook" };
    for (const principal of [undefined, "other"]) {
      assert.equal((await call("craft_experience_insight_correct", { ...correction, principal_id: principal })).isError, true);
      assert.equal((await call("craft_experience_runbook_revoke", { ...revoke, principal_id: principal })).isError, true);
      assert.equal((await call("craft_experience_runbook_revoke", { ...runbook, principal_id: principal })).isError, true);
    }
    assert.equal((await call("craft_experience_runbook_revoke", { ...runbook, project_binding: undefined, principal_id: "owner" })).isError, true);
    assert.notEqual((await call("craft_experience_insight_correct", { ...correction, principal_id: "owner" })).isError, true);
    assert.notEqual((await call("craft_experience_runbook_revoke", { ...revoke, principal_id: "owner" })).isError, true);
    assert.notEqual((await call("craft_experience_runbook_revoke", { ...runbook, principal_id: "owner" })).isError, true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("explicit conflicts are visible only when both insights are accessible and change requires review", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-insight-conflict-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const common = { experience_insight_candidate: true, scope: "global:global", lifecycle: "candidate", routeable: false,
      title: "Timeout diagnosis", applies_when: "timeouts", insight: "Check timing", uncertainty: "not verified" };
    const left = store.create("experience_procedure", "conflict-left", common);
    const right = store.create("experience_procedure", "conflict-right", { ...common, insight: "Check network", scope_envelope: { audience: { mode: "private", principal_ids: ["owner"] } } });
    const server = new McpServer(await CraftService.open(store), "component-experience");
    const call = async (args: JsonObject) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_experience_runbook_capture", arguments: args } }))?.result as JsonObject;
    const input = { decision: "report_insight_conflict", scope: "global:global", conflict_left_id: left.id, conflict_right_id: right.id,
      left_version: left.version, right_version: right.version, principal_id: "owner" };
    assert.equal((await call({ ...input, scope: "session:foreign" })).isError, true);
    assert.equal((await call({ ...input, principal_id: "other" })).isError, true);
    assert.equal((await call({ ...input, right_version: 100 })).isError, true);
    const result = await call(input); assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.equal(((await call(input)).structuredContent as JsonObject).idempotent, true);
    const conflictId = String((result.structuredContent as JsonObject).conflict_id);
    const projection = async (name: string, args: JsonObject) => (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }))?.result as JsonObject;
    assert.equal((await projection("craft_procedure_get", { procedure_id: conflictId })).isError, true);
    assert.equal((await projection("craft_procedure_get", { procedure_id: right.id })).isError, true);
    const visibleList = (await projection("craft_procedure_list", { scope: "global:global" })).structuredContent as JsonObject;
    assert.doesNotMatch(JSON.stringify(visibleList), /conflict-right|experience_insight_conflict/u);
    assert.notEqual((await projection("craft_procedure_get", { procedure_id: right.id, principal_id: "owner" })).isError, true);
    const contribution = new ExperienceContribution(store);
    const request = { query: "timeout", scope_kind: "global", scope_id: "global", max_items: 5, max_chars: 10000 } as const;
    const publicItems = (await contribution.contribute(request)).items;
    assert.equal(publicItems.length, 1);
    assert.equal(publicItems[0]?.conflict_status, undefined);
    assert.doesNotMatch(JSON.stringify(publicItems), /conflict-right/u);
    const ownerItems = (await contribution.contribute({ ...request, principal_id: "owner" })).items;
    assert.equal(ownerItems.length, 2);
    assert.ok(ownerItems.every(item => item.conflict_status === "unresolved"));
    store.save("experience_procedure", String(right.id), { ...right, insight: "Check database" });
    const after = (await contribution.contribute({ ...request, principal_id: "owner" })).items;
    assert.ok(after.every(item => item.conflict_status === "needs_revalidation"));
    const resolve = { decision: "resolve_insight_conflict", scope: "global:global", conflict_id: conflictId, conflict_version: 1,
      conflict_left_id: left.id, conflict_right_id: right.id, left_version: 1, right_version: 2, resolution: "different_conditions", principal_id: "owner" };
    assert.equal((await call({ ...resolve, principal_id: "other" })).isError, true);
    assert.equal((await call({ ...resolve, right_version: 1 })).isError, true);
    assert.equal((await call({ ...resolve, resolution: "secret arbitrary text" })).isError, true);
    const resolved = await call(resolve); assert.notEqual(resolved.isError, true, JSON.stringify(resolved));
    assert.equal((resolved.structuredContent as JsonObject).resolved, true);
    const afterResolution = (await contribution.contribute({ ...request, principal_id: "owner" })).items;
    assert.ok(afterResolution.every(item => item.conflict_status === undefined));
    const conflict = store.get("experience_procedure", conflictId);
    assert.equal(conflict.lifecycle, "resolved");
    assert.deepEqual(conflict.refs, [{ id: left.id, version: 1 }, { id: right.id, version: 1 }]);
    const latestLeft = store.get("experience_procedure", String(left.id));
    store.save("experience_procedure", String(left.id), { ...latestLeft, insight: "Check timeout source first" });
    const afterLaterChange = (await contribution.contribute({ ...request, principal_id: "owner" })).items;
    assert.ok(afterLaterChange.every(item => item.conflict_status === "needs_revalidation"));
    assert.notEqual((await call({ ...resolve, conflict_version: 2, left_version: 2 })).isError, true);
    assert.ok((await contribution.contribute({ ...request, principal_id: "owner" })).items.every(item => item.conflict_status === undefined));
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("default Context MCP and prompt Hook expose bounded advisory insight and conflict", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-insight-conflict-context-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  let supervisor: LocalSupervisor | undefined;
  try {
    const service = await CraftService.open(store);
    supervisor = new LocalSupervisor(service, store.paths); await supervisor.start();
    const identity = service.scopeIdentityResolveProject({ project_root: root }).identity as JsonObject;
    const scope = identity.canonical_scope as { kind: "project"; id: string };
    const base = { experience_insight_candidate: true, scope: scope.id, lifecycle: "candidate", routeable: false,
      title: "crosssourceprobe", applies_when: "crosssourceprobe relevant", insight: "crosssourceprobe useful guidance", uncertainty: "one observation" };
    const left = store.create("experience_procedure", "context-conflict-left", base);
    const right = store.create("experience_procedure", "context-conflict-right", { ...base, insight: "crosssourceprobe alternative" });
    const binding = mintEvolutionProjectBinding(store, { host: "codex", session_id: "session", turn_id: "turn", project_root: root, scope });
    const server = new McpServer(service, "component-context-agent");
    const report = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_experience_runbook_capture", arguments: {
      decision: "report_insight_conflict", scope: scope.id, project_binding: binding, conflict_left_id: left.id, conflict_right_id: right.id,
      left_version: left.version, right_version: right.version } } });
    assert.notEqual((report?.result as JsonObject).isError, true, JSON.stringify(report));
    const reply = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "craft_context_open", arguments: {
      project_root: root, query: "crosssourceprobe", include_codebase: false } } });
    const output = JSON.stringify((reply?.result as JsonObject).structuredContent);
    assert.match(output, /crosssourceprobe useful guidance/u);
    assert.match(output, /unresolved/u);
    assert.doesNotMatch(output, /source_ref|scope_envelope/u);
    const hook = new CodexHookBridge(service);
    const hookResult = await hook.handle("context", { cwd: root, session_id: "hook-session", turn_id: "hook-turn", session_host: "codex",
      hook_event_name: "UserPromptSubmit", prompt: "crosssourceprobe" });
    assert.match(JSON.stringify(hookResult), /crosssourceprobe useful guidance/u);
    assert.match(JSON.stringify(hookResult), /unresolved/u);
    assert.doesNotMatch(JSON.stringify(hookResult), /source_ref|scope_envelope/u);
  } finally { if (supervisor) await supervisor.close(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test("bounded conflict scans fail closed instead of returning unannotated insight", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-insight-conflict-limit-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const common = { experience_insight_candidate: true, scope: "global:global", lifecycle: "candidate", routeable: false,
      title: "limitprobe", applies_when: "limitprobe", insight: "limitprobe guidance", uncertainty: "one observation" };
    const left = store.create("experience_procedure", "limit-left", common);
    const right = store.create("experience_procedure", "limit-right", common);
    for (let i = 0; i < 101; i++) store.create("experience_procedure", `limit-conflict-${i}`, { scope: "global:global", insight_conflict: true,
      lifecycle: "unresolved", routeable: false, refs: [{ id: left.id, version: left.version }, { id: right.id, version: right.version }] });
    const contribution = new ExperienceContribution(store);
    const result = await contribution.contribute({ query: "limitprobe", scope_kind: "global", scope_id: "global", max_items: 3, max_chars: 10000 });
    assert.equal(result.items.length, 0);
    assert.equal((result.diagnostics as JsonObject).partial_reason, "insight_conflict_scan_limit");
    const service = await CraftService.open(store);
    service.scopeIdentityResolveProject({ project_root: root });
    const server = new McpServer(service, "component-context-agent");
    const reply = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "craft_context_open", arguments: {
      project_root: root, query: "limitprobe", include_codebase: false, include_global: true } } });
    const resultText = JSON.stringify((reply?.result as JsonObject).structuredContent);
    assert.doesNotMatch(resultText, /limitprobe guidance/u);
    assert.match(resultText, /insight_conflict_scan_limit/u);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
