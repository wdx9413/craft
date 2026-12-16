import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexHookBridge, codexProjectScope } from "../core/codex-hook-bridge.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { LocalSupervisor } from "../core/supervisor.ts";
import { listSelfEvolutionRecords } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import { selfEvolutionLookup } from "../core/self-evolution/tools.ts";

function projectRecords(f: { store: { paths: ReturnType<typeof craftPaths> }; root: string }) {
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(f.store.paths, f.root) });
  return listSelfEvolutionRecords(store);
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-loop-e2e-"));
  const paths = craftPaths(root);
  const store = await new CraftStore(paths).open();
  const service = await CraftService.open(store);
  const projectScope = codexProjectScope(root)!;
  service.scopeAliasBind({ scope_kind: "project", scope_id: projectScope.id, alias_kind: "path", alias: root });
  const supervisor = new LocalSupervisor(service, store.paths);
  await supervisor.start();
  return { root, store, service, supervisor, projectScope };
}

test("a real verified Stop promotes a project asset that the next prompt can recall", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "loop-e2e-session", turn_id: "loop-e2e-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "modify and verify" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test",
      tool_input: { command: "node --experimental-strip-types --test tests/craft-notes.test.ts" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });

    const records = projectRecords(f);
    const promoted = records.filter(record => record.status === "project_current");
    assert.equal(promoted.length >= 1, true, `expected a project_current record, saw ${JSON.stringify(records.map(r => r.status))}`);
    const record = promoted[0]!;
    const history = record.history as unknown as Array<{ evaluation_context?: Record<string, unknown> }>;
    const evaluation = [...history].reverse().find(item => item.evaluation_context)?.evaluation_context;
    assert.equal(evaluation?.attestation_mode, "local_self_attested");
    assert.equal(evaluation?.independent, false);

    const lookup = selfEvolutionLookup(f.store.paths, { project_root: f.root, scope: f.projectScope,
      evolution_binding_verified: true, scenario_key: "general" }) as { entries: Array<{ id: string; status: string }> };
    assert.equal(lookup.entries.some(entry => entry.id === record.id && entry.status === "project_current"), true);
  } finally {
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
});

test("a configured trust root disables local project promotion", async () => {
  const f = await fixture();
  const previous = process.env.CRAFT_TRUSTED_EVALUATORS;
  process.env.CRAFT_TRUSTED_EVALUATORS = "[]";
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "loop-trust-session", turn_id: "loop-trust-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "modify and verify" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test",
      tool_input: { command: "node --experimental-strip-types --test tests/craft-notes.test.ts" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(projectRecords(f).filter(record => record.status === "project_current").length, 0);
  } finally {
    if (previous === undefined) delete process.env.CRAFT_TRUSTED_EVALUATORS; else process.env.CRAFT_TRUSTED_EVALUATORS = previous;
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
});

test("a failing verification does not promote anything", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "loop-fail-session", turn_id: "loop-fail-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "modify and verify" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test",
      tool_input: { command: "node --experimental-strip-types --test tests/craft-notes.test.ts" }, tool_response: { exit_code: 1 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(projectRecords(f).filter(record => record.status === "project_current").length, 0);
  } finally {
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
});
