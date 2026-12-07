import { MemoryCapture } from "@craft/capability-memory/memory-capture";
import { seedLegacySession } from "./helpers/legacy-session-fixture.ts";
import assert from "node:assert/strict";
import { activeProcedure } from '@craft/capability-experience/procedure-release';
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { linkDirectory } from "./symlink-support.ts";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { CodexHookBridge, HookSignalSanitizer, automaticMemoryFact, codexProjectScope, explicitMemoryStatement, extractDurableStatements } from "../core/codex-hook-bridge.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths, sessionStorageDirectory, sessionStorageScopeId } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { defaultSettings } from "../core/settings.ts";
import { stableDigest } from "../core/digest.ts";
import { projectExperienceDirectory } from "../core/project-experience-directory.ts";
import { sanitizedExperienceTaskGoal } from "../core/codex-hook-bridge.ts";
import { codexTaskGoalDigest } from "../core/codex-task-prose.ts";
import { estimateTokens } from "../core/token-budget.ts";
import { contextAssetRef } from 'craft-common-base/context-assets';
import { attachVerifiedPromotionFixture } from "./helpers/knowledge-promotion-proof.ts";
import { LocalSupervisor, SupervisorClient } from "../core/supervisor.ts";
import { storeExperienceTaskGoal } from "../core/experience-task-goals.ts";

async function fixture(models?: ReturnType<typeof defaultSettings>["models"]) {
  const root = await mkdtemp(join(tmpdir(), "craft-codex-hook-"));
  const paths = craftPaths(root);
  if (models) {
    const settings = defaultSettings(paths);
    settings.models = models;
    await writeFile(paths.settingsFile, JSON.stringify(settings));
  }
  const store = await new CraftStore(paths).open();
  const service = await CraftService.open(store);
  const projectScope = codexProjectScope(root)!;
  service.scopeAliasBind({ scope_kind: "project", scope_id: projectScope.id, alias_kind: "path", alias: root });
  const supervisor = new LocalSupervisor(service, store.paths);
  await supervisor.start();
  return { root, store, service, supervisor };
}
async function dispose(f: Awaited<ReturnType<typeof fixture>>) { await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true }); }

async function hookSession(f: Awaited<ReturnType<typeof fixture>>, sessionId: string, host = "codex"): Promise<JsonObject | null> {
  const scope = codexProjectScope(f.root)!;
  const result = await new SupervisorClient(f.store.paths).contextGet({
    session_key: sessionStorageScopeId(host, sessionId),
    key: `hook:session:${stableDigest({ scope }).slice(-24)}`,
  });
  return result.status === "available" ? result.value as JsonObject : null;
}

test("Hook recall shows bounded unverified candidates backed by a current authorized archive", async t => {
  const f = await fixture();
  try {
    const { runCodexSessionCollectionOnce, registerVolatileLearningState, codexExperienceCandidateTaskBatch } = await import("../core/codex-session-archive.ts");
    const { interactionEnrollmentEpoch, mintEvolutionProjectBinding } = await import("../core/evolution-project-binding.ts");
    const { saveInteractionCandidate } = await import("../core/interaction-candidates.ts");
    const { verifyInsightArchiveSource } = await import("../core/insight-source-verification.ts");
    const sessions = join(f.root, "sessions"); await mkdir(sessions, { recursive: true });
    let session = "hook-recall-archive";
    while (Number.parseInt(createHash("sha256").update(session).digest("hex").slice(0, 8), 16) % 5 === 0) session += "x";
    const turn = "archive-turn", scope = codexProjectScope(f.root)!;
    const row = (type: string, payload: JsonObject) => JSON.stringify({ type, payload });
    await writeFile(join(sessions, "session.jsonl"), [row("session_meta", { session_id: session, cwd: f.root }),
      row("event_msg", { type: "task_started", turn_id: turn, started_at: "2026-10-20T00:00:00Z" }),
      row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "检查服务依赖和网络连接情况" }] }),
      row("response_item", { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "检查服务依赖连接并确认结果" }] }),
      row("event_msg", { type: "task_complete", turn_id: turn, completed_at: "2026-10-20T00:01:00Z" }), ""].join("\n"));
    const rules = join(f.root, "synthetic-rules.json");
    await writeFile(rules, JSON.stringify([{ name: "marker", pattern: "RESTRICTED_MARKER" }]));
    const env = { ...process.env, CODEX_HOME: f.root, CRAFT_DATA_DIR: f.root, CRAFT_DATASEC_RULES: rules };
    const state = join(f.store.paths.runtimeDir, "codex-session-collection.json");
    registerVolatileLearningState(state, env);
    await runCodexSessionCollectionOnce({ sessions_root: sessions, state_file: state }, env);
    const tasks = await codexExperienceCandidateTaskBatch(scope.id, { sessions_root: sessions, state_file: state }, env);
    const task = (tasks.tasks as JsonObject[])[0]!;
    mintEvolutionProjectBinding(f.store, { host: "codex", session_id: session, turn_id: turn, project_root: f.root, scope });
    f.store.prepareLearningEnrollmentAuthority(scope.id);
    const epoch = interactionEnrollmentEpoch(f.store, scope.id)!;
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: task.task_id, session_id: task.session_id, turn_id: task.turn_id, source_digest: task.source_ref };
    const verification = await verifyInsightArchiveSource(source, scope.id, env);
    assert.equal(verification, "current", JSON.stringify(await (await import("../core/codex-session-archive.ts")).readCodexExperienceCandidateTask(task.task_id, scope.id, {}, env)));
    const text = "服务依赖" + "检查连接。".repeat(45);
    await saveInteractionCandidate(f.store, "memory", { scope: scope.id, source_ref: source, authorization_epoch: epoch, title: "服务依赖检查", content: text, uncertainty: "待验证" }, s => verifyInsightArchiveSource(s, scope.id, env));
    f.service.serviceEnvironment = env;
    assert(f.service.ownerServices instanceof Map);
    f.service.ownerServices.set("context", f.service);
    const output = await new CodexHookBridge(f.service, undefined, true).handle("context", { cwd: f.root, session_host: "codex", session_id: "recall-live", turn_id: "recall-turn", hook_event_name: "UserPromptSubmit", prompt: "服务依赖检查" });
    const payload = JSON.parse(String(output.additionalContext)) as JsonObject;
    const candidates = payload.interaction_candidates as JsonObject[];
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]!.content, text.slice(0, 180));
    assert.equal(candidates[0]!.status, "待验证");
    assert.equal(candidates[0]!.executable, false);
    assert.equal(candidates[0]!.routeable, false);
    assert.equal(typeof payload.interaction_receipt_id, "string");
    const interactionReceipt = f.store.get("context_interaction_receipt", String(payload.interaction_receipt_id));
    const exactRefs = interactionReceipt.asset_refs as JsonObject[];
    await new CodexHookBridge(f.service, undefined, true).handle("context", { cwd: f.root, session_host: "codex", session_id: "recall-live", turn_id: "recall-turn", hook_event_name: "Stop",
      context_usage: { usage_stage: "used", asset_refs: exactRefs.slice(0, 1) } });
    const shownFeedback = f.store.list("context_feedback", 20, item => item.receipt_id === payload.interaction_receipt_id)[0];
    assert.equal(shownFeedback?.usage_stage, "used");
    const shownRef = (shownFeedback?.asset_refs as JsonObject[])[0]!;
    const sourceRecord = f.store.get("memory_interaction_candidate", String(candidates[0]!.id));
    assert.equal(shownRef.member, "memory"); assert.equal(shownRef.id, candidates[0]!.id);
    assert.equal(shownRef.version, candidates[0]!.version); assert.equal(shownRef.digest, (sourceRecord.content_ref as JsonObject).digest);
    assert.equal((shownRef.scope as JsonObject).id, scope.id);
    await saveInteractionCandidate(f.store, "knowledge", { scope: scope.id, source_ref: source, authorization_epoch: epoch, title: "服务依赖知识", content: text, uncertainty: "待验证" }, s => verifyInsightArchiveSource(s, scope.id, env));
    const { recallInteractionCandidates } = await import("../core/interaction-candidate-recall.ts");
    const available = await recallInteractionCandidates(f.service, scope.id, "服务依赖检查", ["memory", "knowledge"], () => {});
    assert.equal(available.candidates.length, 2);
    const limited = await new CodexHookBridge(f.service, undefined, true).handle("context", { cwd: f.root, session_host: "codex", session_id: "recall-budget", turn_id: "recall-budget-turn", hook_event_name: "UserPromptSubmit", prompt: "服务依赖检查" });
    const limitedPayload = JSON.parse(String(limited.additionalContext)) as JsonObject;
    assert.equal((limitedPayload.interaction_candidates as JsonObject[]).length, 1);
    assert(estimateTokens(String(limited.additionalContext)) <= 400);
    const { selfEvolutionWorldModel, selfEvolutionNotes } = await import("../core/self-evolution/tools.ts");
    const worldArgs = { evolution_binding_verified: true, project_root: f.root, scope };
    const cluster = selfEvolutionWorldModel(f.store.paths, { ...worldArgs, action: "register", kind: "cluster", name: "测试集群",
      identity: { source_platform: "inventory", resource_id: "cluster-lb-17" } });
    const note = selfEvolutionNotes(f.store.paths, { ...worldArgs, action: "create", subject_type: "cluster", subject_ref: cluster.id,
      text: "成员清单待核实", source_refs: [source] });
    const recallNote = () => recallInteractionCandidates(f.service, scope.id, "测试集群", ["notes"], () => {}, 750, f.root);
    const notes = (await recallNote()).candidates;
    assert.equal(notes[0]?.id, note.id);
    assert.equal(notes[0]?.version, note.version);
    assert.equal(notes[0]?.confidence, "unverified");
    selfEvolutionNotes(f.store.paths, { ...worldArgs, action: "revoke", id: note.id, expected_version: note.version, reason: "观察已撤销" });
    assert.deepEqual((await recallNote()).candidates, []);
    const originalMetadata = f.store.findMetadata.bind(f.store);
    let delayed = false;
    t.mock.method(f.store, "findMetadata", (...args: Parameters<typeof f.store.findMetadata>) => {
      if (!delayed && (args[0] === "memory_interaction_candidate" || args[0] === "knowledge_interaction_candidate")) {
        delayed = true;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 850);
      }
      return originalMetadata(...args);
    });
    const timeoutOutput = await new CodexHookBridge(f.service, undefined, true).handle("context", { cwd: f.root, session_host: "codex", session_id: "recall-slow", turn_id: "recall-slow-turn", hook_event_name: "UserPromptSubmit", prompt: "服务依赖检查" });
    const timeoutPayload = JSON.parse(String(timeoutOutput.additionalContext)) as JsonObject;
    assert.equal(delayed, true);
    assert.equal(timeoutPayload.interaction_candidates_status, "partial");
    assert.equal(timeoutPayload.interaction_candidates, undefined);
    assert(!String(timeoutOutput.additionalContext).includes(text.slice(0, 180)));
  } finally { await dispose(f); }
});

test("extractDurableStatements captures conventions, preferences and facts conservatively", () => {
  assert.deepEqual(extractDurableStatements("本项目约定：所有提交前必须运行 pnpm test。我偏好深色模式。本项目使用 pnpm 作为包管理器。"),
    [
      { kind: "rule", statement: "本项目约定：所有提交前必须运行 pnpm test。" },
      { kind: "preference", statement: "我偏好深色模式。" },
      { kind: "fact", statement: "本项目使用 pnpm 作为包管理器。" },
    ]);
  assert.deepEqual(extractDurableStatements("帮我打开网页然后点击登录按钮"), []);
  const braces = String.fromCharCode(123, 123);
  assert.deepEqual(extractDurableStatements(`记住这个密码: ${braces}PASSWORD_abc123${braces}`), []);
  assert.deepEqual(extractDurableStatements(`本项目约定: api_key=${braces}SECRET_abc123${braces} 是默认值`), []);
});

function localExperienceDir(f: Awaited<ReturnType<typeof fixture>>): string {
  const identity = f.service.scopeIdentityResolveProject({ project_root: f.root }).identity as JsonObject;
  return projectExperienceDirectory(f.store, String((identity.canonical_scope as JsonObject).id), f.root, true);
}

test("UserPromptSubmit automatically accumulates conventions into ledger records", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", {
      cwd: f.root, session_id: "auto-accumulate", turn_id: "auto-accumulate-1", task_id: "auto-accumulate-task",
      hook_event_name: "UserPromptSubmit",
      prompt: "本项目约定：提交前必须运行 pnpm test。我偏好深色模式。",
    });
    const claims = f.store.list("knowledge_claim", 100, (item) => Array.isArray(item.tags) && item.tags.includes("auto_extracted_rule"));
    assert.equal(claims.length, 1, "an extracted rule becomes a reviewable Knowledge claim");
    assert.equal(claims[0]!.kind, "rule");
    assert.equal(claims[0]!.concept_kind, "rule");
    assert.ok(String(claims[0]!.content ?? "").includes("提交前必须运行 pnpm test"));
    const knowledgeLineage = (claims[0]!.source_lineage as JsonObject[])[0]!;
    assert.equal(knowledgeLineage.origin, "live_hook");
    assert.equal(knowledgeLineage.session_id, "auto-accumulate");
    assert.equal(knowledgeLineage.turn_id, "auto-accumulate-1");
    assert.deepEqual(knowledgeLineage.evidence_refs, [{ kind: "evidence", id: (claims[0]!.evidence_ids as string[])[0],
      version: f.store.find("evidence", String((claims[0]!.evidence_ids as string[])[0]))!.version }]);
    const candidates = f.store.list("memory_candidate", 100, (item) => String(item.content ?? "").includes("深色模式"));
    assert.ok(candidates.length >= 1, "durable statements become Memory candidates");
    assert.ok(candidates.some((item) => String(item.content ?? "").includes("我偏好深色模式")), "preference is captured");
    const memoryLineage = (candidates[0]!.source_lineage as JsonObject[])[0]!;
    assert.equal(memoryLineage.origin, "live_hook");
    assert.equal(memoryLineage.session_id, "auto-accumulate");
    assert.equal(memoryLineage.turn_id, "auto-accumulate-1");
    assert.equal((memoryLineage.evidence_refs as JsonObject[]).length, 1);
  } finally { await dispose(f); }
});

test("UserPromptSubmit keeps automatic capture scoped when the Host omits its turn identifier", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", {
      cwd: f.root, session_id: "auto-no-turn", task_id: "auto-no-turn-task",
      hook_event_name: "UserPromptSubmit", prompt: "本项目约定：验证结果必须可复现。",
    });
    const candidates = f.store.list("memory_candidate", 100, item => String(item.content ?? "").includes("验证结果必须可复现"));
    assert.equal(candidates.length, 1, "Memory stages a session scoped candidate");
    assert.match(String((candidates[0]!.source_lineage as JsonObject[])[0]?.turn_id), /^hook_turn_/u,
      "the Host bridge supplies its generated turn identifier to both owners");
    assert.equal(f.store.count("knowledge_claim"), 1);

    const accumulate = (bridge as unknown as { accumulateDurableStatements(prompt: string, input: JsonObject,
      scope: { kind: "project"; id: string }, members: readonly string[]): { count: number } }).accumulateDurableStatements;
    const direct = accumulate.call(bridge, "本项目约定：本地辅助入口不伪造 Host turn。",
      { cwd: f.root, session_id: "auto-direct-no-turn", task_id: "direct-no-turn-task" },
      { kind: "project", id: codexProjectScope(f.root)!.id }, ["memory"]);
    assert.equal(direct.count, 1);
    assert.equal(f.store.count("knowledge_claim"), 1, "Knowledge skips a direct capture without a Host turn");

    const withoutTask = accumulate.call(bridge, "本项目约定：缺少任务编号时仍保留会话证据。",
      { cwd: f.root, session_id: "auto-direct-no-task", turn_id: "direct-no-task-turn" },
      { kind: "project", id: codexProjectScope(f.root)!.id }, ["memory"]);
    assert.equal(withoutTask.count, 2, "both owners can capture when a turn exists without a task ID");
    assert.equal(f.store.count("knowledge_claim"), 2);
  } finally { await dispose(f); }
});

test("UserPromptSubmit frozen floor blocks writes outside the runtime-owned root", async () => {
  const f = await fixture();
  try {
    const originalPaths = f.service.store.paths;
    const blockedPaths = { ...originalPaths, memoryContentDir: resolve(f.root, "..", "outside-memory"), knowledgeContentDir: resolve(f.root, "..", "outside-knowledge") };
    Object.defineProperty(f.service.store, "paths", { value: blockedPaths, configurable: true });
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", {
      cwd: f.root, session_id: "frozen-floor-block", turn_id: "frozen-floor-block-1",
      hook_event_name: "UserPromptSubmit", prompt: "本项目约定：验证结果必须可复现。",
    });
    assert.equal(f.store.count("memory_candidate"), 0, "writes outside the frozen floor root are rejected");
    assert.equal(f.store.count("knowledge_claim"), 0);
  } finally {
    const originalPaths = craftPaths(f.root);
    Object.defineProperty(f.service.store, "paths", { value: originalPaths, configurable: true });
    await dispose(f);
  }
});

test("UserPromptSubmit applies value-gate decisions and tolerates non-Error capability failures", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  const originalEvidence = f.service.evidenceRecord;
  const originalCapture = f.service.memoryCaptureObservedFact;
  const originalBind = f.store.bindSessionStorageHost;
  try {
    const bridge = new CodexHookBridge(f.service);
    const ordinary = await bridge.handle("context", {
      cwd: f.root, session_id: "gate-ordinary", turn_id: "gate-ordinary-1",
      hook_event_name: "UserPromptSubmit", prompt: "帮我打开网页然后点击登录按钮",
    });
    assert.deepEqual(ordinary, {});
    assert.equal(f.store.count("knowledge_claim"), 0);
    assert.equal(f.store.count("memory_candidate"), 0);

    let capturedKinds: string[] = [];
    f.service.memoryCaptureObservedFact = ((args: JsonObject) => {
      capturedKinds.push(String(args.kind));
      return originalCapture(args);
    }) as typeof f.service.memoryCaptureObservedFact;
    await bridge.handle("memory", {
      cwd: f.root, session_id: "gate-memory-kind", turn_id: "gate-memory-kind-1",
      hook_event_name: "UserPromptSubmit", prompt: "本项目使用 pnpm 作为包管理器。我偏好深色模式。",
    });
    assert.deepEqual(capturedKinds, ["working"]);
    const preference = f.store.list("memory_candidate", 100).find((item) => String(item.content ?? "").includes("深色模式"));
    assert.equal(preference, undefined);
    const plainFact = f.store.list("memory_candidate", 100).find((item) => String(item.content ?? "").includes("包管理器"));
    assert.equal(plainFact, undefined);

    f.service.memoryCaptureObservedFact = ((args: JsonObject) => {
      capturedKinds.push(String(args.kind));
      return originalCapture(args);
    }) as typeof f.service.memoryCaptureObservedFact;
    capturedKinds = [];
    await bridge.handle("memory", {
      cwd: f.root, session_id: "gate-preference", turn_id: "gate-preference-1",
      hook_event_name: "UserPromptSubmit", prompt: "我偏好深色模式",
    });
    assert.deepEqual(capturedKinds, ["preference"]);
    const preferenceRow = f.store.list("memory_candidate", 100).find((item) => String(item.content ?? "").includes("深色模式"));
    assert.equal(plainFact, undefined);
    assert.deepEqual(preferenceRow?.tags ?? [], []);

    f.service.evidenceRecord = (() => { throw "evidence unavailable"; }) as typeof f.service.evidenceRecord;
    const knowledgeFailure = await bridge.handle("knowledge", {
      cwd: f.root, session_id: "gate-knowledge-failure", turn_id: "gate-knowledge-failure-1",
      hook_event_name: "UserPromptSubmit", prompt: "以后请优先运行 focused tests",
    });
    assert.equal(knowledgeFailure.additionalContext, undefined);
    f.service.evidenceRecord = originalEvidence;

    f.service.memoryCaptureObservedFact = (() => { throw "memory unavailable"; }) as typeof f.service.memoryCaptureObservedFact;
    await bridge.handle("memory", {
      cwd: f.root, session_id: "gate-memory-failure", turn_id: "gate-memory-failure-1",
      hook_event_name: "UserPromptSubmit", prompt: "我偏好深色模式",
    });
    f.service.memoryCaptureObservedFact = originalCapture;

    f.store.bindSessionStorageHost = (() => { throw "storage unavailable"; }) as typeof f.store.bindSessionStorageHost;
    await bridge.handle("memory", {
      cwd: f.root, session_id: "gate-storage-failure", turn_id: "gate-storage-failure-1",
      hook_event_name: "UserPromptSubmit", prompt: "我偏好深色模式",
    });
    f.store.bindSessionStorageHost = originalBind;

    const failures = f.store.events("codex-hook").filter((event) => event.event_type === "codex_hook.failed");
    assert.deepEqual(failures.map((event) => (event.payload as JsonObject).error_type).sort(),
      ["TypeError", "TypeError", "unknown", "unknown", "unknown"]);
    assert.doesNotMatch(JSON.stringify(failures), /unavailable|opaque failure/u);
  } finally {
    f.service.evidenceRecord = originalEvidence;
    f.service.memoryCaptureObservedFact = originalCapture;
    f.store.bindSessionStorageHost = originalBind;
    await dispose(f);
  }
});

test("UserPromptSubmit durable accumulation is fail-open for capability errors", async t => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
    t.mock.method(f.service, "memoryCaptureObservedFact", () => { throw new TypeError("memory private"); });
    t.mock.method(f.service, "evidenceRecord", () => { throw new RangeError("evidence private"); });
    const bridge = new CodexHookBridge(f.service);
    const result = await bridge.handle("context", {
      cwd: f.root, session_id: "auto-accumulate-failure", turn_id: "auto-accumulate-failure-1",
      hook_event_name: "UserPromptSubmit",
      prompt: "本项目约定：提交前必须运行 pnpm test。我偏好深色模式。",
    });
    assert.deepEqual(result, {});
    const failures = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed");
    assert.deepEqual([...new Set(failures.map(event => (event.payload as JsonObject).error_type))].sort(), ["RangeError", "TypeError"]);
    assert.doesNotMatch(JSON.stringify(failures), /private/u);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("UserPromptSubmit captures diagnostic-only Runbook candidates without blocking", async t => {
  const f = await fixture();
  const original = f.service.evolutionRunbookCapture;
  let captureCount = 0;
  f.service.evolutionRunbookCapture = (args: JsonObject) => { captureCount++; return { procedure: { id: "runbook" }, args }; };
  try {
    const bridge = new CodexHookBridge(f.service);
    const result = await bridge.handle("context", {
      cwd: f.root, session_id: "runbook-session", turn_id: "runbook-turn",
      hook_event_name: "UserPromptSubmit",
      prompt: "如何操作 PPT：先打开文件，再选择模板，最后导出。",
    });
    assert.equal(captureCount, 1);
    assert.deepEqual(typeof result, "object");
  } finally { f.service.evolutionRunbookCapture = original; t.mock.restoreAll(); await dispose(f); }
});

test("trusted Mod lifecycle failures stay bounded", async t => {
  const f = await fixture();
  try {
    t.mock.method(f.service, "modRuntimeHasTrustedEvent", (event: string) => event === "craft.session.lifecycle@1");
    t.mock.method(f.service, "modRuntimeDispatch", async () => { throw new Error("mod private"); });
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", { cwd: f.root, session_id: "mod-failure", hook_event_name: "SessionStart" });
    const failures = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.mod_lifecycle_failed");
    assert.equal(failures.length, 1);
    assert.doesNotMatch(JSON.stringify(failures), /private/u);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("SessionStart without a project root dispatches its lifecycle event in global scope", async () => {
  const f = await fixture();
  const calls: JsonObject[] = [];
  const originalHasTrusted = f.service.modRuntimeHasTrustedEvent;
  const originalDispatch = f.service.modRuntimeDispatch;
  try {
    f.service.modRuntimeHasTrustedEvent = ((event: string) => event === "craft.session.lifecycle@1") as typeof f.service.modRuntimeHasTrustedEvent;
    f.service.modRuntimeDispatch = (async (args: JsonObject) => { calls.push(args); return { status: "ok", result: null }; }) as typeof f.service.modRuntimeDispatch;
    const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("knowledge", { session_id: "global-lifecycle", hook_event_name: "SessionStart" }), {});
    const dispatched = calls.find(call => call.event === "craft.session.lifecycle@1");
    assert.ok(dispatched, "the lifecycle Mod receives a dispatch");
    assert.equal(dispatched.scope_kind, "global");
    assert.equal(dispatched.scope_id, "global");
    assert.equal(dispatched.project_id, undefined);
    assert.deepEqual((dispatched.input as JsonObject).status, "started");
  } finally {
    f.service.modRuntimeHasTrustedEvent = originalHasTrusted;
    f.service.modRuntimeDispatch = originalDispatch;
    await dispose(f);
  }
});

test("SessionStart for a component member resolves and reports its own lifecycle scope", async t => {
  const f = await fixture();
  try {
    const calls: JsonObject[] = [];
    const originalHasTrusted = f.service.modRuntimeHasTrustedEvent;
    const originalDispatch = f.service.modRuntimeDispatch;
    f.service.modRuntimeHasTrustedEvent = ((event: string) => {
      calls.push({ probe: event });
      return event === "craft.session.lifecycle@1";
    }) as typeof f.service.modRuntimeHasTrustedEvent;
    f.service.modRuntimeDispatch = (async (args: JsonObject) => {
      calls.push(args);
      return { status: "ok", result: null };
    }) as typeof f.service.modRuntimeDispatch;
    const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("knowledge", { cwd: f.root, session_id: "member-lifecycle", hook_event_name: "SessionStart" }), {});
    const dispatched = calls.find((call) => call.event === "craft.session.lifecycle@1");
    assert.ok(dispatched, "the lifecycle Mod receives a dispatch");
    assert.equal(dispatched.scope_kind, "project");
    assert.equal(dispatched.project_id, codexProjectScope(f.root)!.id);
    assert.deepEqual((dispatched.input as JsonObject).status, "started");
    assert.match(String(dispatched.delivery_id), /^mod_session_[a-f0-9]{32}$/u);
    f.service.modRuntimeHasTrustedEvent = originalHasTrusted;
    f.service.modRuntimeDispatch = originalDispatch;
  } finally { await dispose(f); }
});

test("invalid trusted Mod context additions are rejected", async t => {
  const f = await fixture();
  try {
    t.mock.method(f.service, "modRuntimeHasTrustedEvent", (event: string) => event === "craft.context.assemble@1");
    t.mock.method(f.service, "modRuntimeDispatch", async () => ({ status: "ok", result: { query: "review", context_additions: [1] } }));
    const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("context", { cwd: f.root, session_id: "mod-invalid", hook_event_name: "UserPromptSubmit", prompt: "review" }), {});
    const failures = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed");
    assert.ok(failures.length >= 1);
    assert.doesNotMatch(JSON.stringify(failures), /Mod Context additions/u);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("trusted prompt Mods cover receipt, rejection, task scope and Context addition paths", async t => {
  const f = await fixture();
  try {
    const calls: JsonObject[] = [];
    const originalHasTrusted = f.service.modRuntimeHasTrustedEvent;
    const originalDispatch = f.service.modRuntimeDispatch;
    f.service.modRuntimeHasTrustedEvent = ((event: string) => event !== "craft.context.assemble@1") as typeof f.service.modRuntimeHasTrustedEvent;
    f.service.modRuntimeDispatch = (async (args: JsonObject) => {
      calls.push(args);
      if (args.event === "craft.input.receive@1") throw new Error("receipt unavailable");
      if (args.event === "craft.input.submit@1") {
        assert.equal(args.delivery_id, `mod_hook_${stableDigest({ event: "craft.input.submit@1", scope: { kind: "project", id: codexProjectScope(f.root)!.id }, session_id: "prompt-mod", turn_id: "prompt-turn" }).slice(-32)}`);
        assert.equal((args.input as JsonObject).task_id, "review-task");
        return { status: "rejected", result: { text: "ignored" } };
      }
      return { status: "ok", result: null };
    }) as typeof f.service.modRuntimeDispatch;
    const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("context", {
      hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "prompt-mod", turn_id: "prompt-turn",
      prompt: "review the patch", task_id: "review-task",
    }), {});
    assert.ok(calls.some((call) => call.event === "craft.input.receive@1"));
    assert.ok(calls.some((call) => call.event === "craft.input.submit@1"));

    calls.length = 0;
    f.service.modRuntimeDispatch = (async (args: JsonObject) => {
      calls.push(args);
      if (args.event === "craft.input.receive@1") return { status: "ok", result: { text: "ignored" } };
      if (args.event === "craft.input.submit@1") return { status: "failed", result: { text: "ignored" } };
      return { status: "ok", result: null };
    }) as typeof f.service.modRuntimeDispatch;
    assert.deepEqual(await bridge.handle("context", {
      hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "prompt-mod-failed", turn_id: "prompt-failed-turn",
      prompt: "review the patch",
    }), {});

    f.service.modRuntimeHasTrustedEvent = ((event: string) => event === "craft.context.assemble@1") as typeof f.service.modRuntimeHasTrustedEvent;
    f.service.modRuntimeDispatch = (async () => ({ status: "failed", result: { query: "ignored" } })) as typeof f.service.modRuntimeDispatch;
    assert.deepEqual(await bridge.handle("context", {
      hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "context-mod-failed", turn_id: "context-failed-turn",
      prompt: "review the patch",
    }), {});
    f.service.modRuntimeHasTrustedEvent = originalHasTrusted;
    f.service.modRuntimeDispatch = originalDispatch;
  } finally { await dispose(f); }
});

test("trusted prompt Mods report assembled queries, task scope and empty result shapes", async () => {
  const f = await fixture();
  const originalHasTrusted = f.service.modRuntimeHasTrustedEvent;
  const originalDispatch = f.service.modRuntimeDispatch;
  try {
    const calls: JsonObject[] = [];
    f.service.modRuntimeHasTrustedEvent = ((event: string) => event === "craft.context.assemble@1") as typeof f.service.modRuntimeHasTrustedEvent;
    f.service.modRuntimeDispatch = (async (args: JsonObject) => {
      calls.push(args);
      return { status: "ok", result: { query: "assembled query" } };
    }) as typeof f.service.modRuntimeDispatch;
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", {
      hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "assemble-mod", turn_id: "assemble-turn",
      prompt: "review the patch", task_id: "assemble-task",
    });
    const assembled = calls.find(call => call.event === "craft.context.assemble@1");
    assert.ok(assembled);
    assert.equal((assembled.input as JsonObject).query, "review the patch");
    assert.equal((assembled.input as JsonObject).task_id, "assemble-task");
    assert.equal((assembled.input as JsonObject).session_id, "assemble-mod");
    assert.equal(assembled.task_id, "assemble-task");
    assert.match(String(assembled.delivery_id), /^mod_hook_[a-f0-9]{32}$/u);

    calls.length = 0;
    f.service.modRuntimeDispatch = (async (args: JsonObject) => { calls.push(args); return { status: "ok", result: {} }; }) as typeof f.service.modRuntimeDispatch;
    await bridge.handle("context", {
      hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "assemble-empty", turn_id: "assemble-empty-turn",
      prompt: "review the patch",
    });
    const empty = calls.find(call => call.event === "craft.context.assemble@1");
    assert.ok(empty);
    assert.equal((empty.input as JsonObject).task_id, undefined);
  } finally {
    f.service.modRuntimeHasTrustedEvent = originalHasTrusted;
    f.service.modRuntimeDispatch = originalDispatch;
    await dispose(f);
  }
});

test("session-only Hook events join one generated turn and stop cannot finalize it twice", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "generated-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "verify changes" });
    const session = (await hookSession(f, base.session_id))!;
    const turnId = String((session.pending_turn_ids as string[])[0]);
    assert.equal(f.store.list("context_hook_session", 10).length, 0);
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    const journal = (await bridge.journal.find({ ...base, turn_id: turnId }))!;
    assert.equal(journal.turn_id, turnId);
    assert.equal(journal.verification_outcome, "passed");
    assert.equal(journal.session_host_verified, false);
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert(f.store.list("activation_proof_receipt", 100).some(proof => proof.event === "Stop" && proof.component === "experience" && proof.turn_id === journal.turn_id && proof.observation_written === true));
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    assert.equal(((await bridge.journal.find({ ...base, turn_id: turnId }))!.signals as JsonObject[]).length, 2);
    assert.deepEqual((await hookSession(f, base.session_id))?.pending_turn_ids, []);
  } finally { await dispose(f); }
});

test("trusted input and Context Mods change the real prompt query and inject bounded Context additions", async () => {
  const f = await fixture();
  try {
    const packageRoot = join(f.root, "uppercase-mod");
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "register.mjs"), `export function register(on) {
      on("craft.input.receive@1", () => ({ kind: "continue" }));
      on("craft.input.submit@1", (event) => ({ kind: "patch", patch: { text: event.text.toUpperCase() } }));
      on("craft.context.assemble@1", () => ({ kind: "patch", patch: { context_additions: ["Use the project migration guide."] } }));
    }\n`);
    f.service.modRuntimeStage({ manifest: { id: "uppercase-prompt", name: "uppercase prompt", version: "1.0.0", entry: "register.mjs",
      hooks: [{ event: "craft.input.receive@1", capability: "event.observe" },
        { event: "craft.input.submit@1", capability: "event.patch" },
        { event: "craft.context.assemble@1", capability: "event.patch" }], capabilities: ["event.observe", "event.patch"] }, package_root: packageRoot });
    const review = f.service.modRuntimeReview({ mod_id: "uppercase-prompt" }) as JsonObject;
    f.service.modRuntimeTrust({ mod_id: "uppercase-prompt", code_digest: review.code_digest,
      permission_digest: review.permission_digest, actor: "user:test" });
    const bridge = new CodexHookBridge(f.service);
    const output = await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "mod-query", turn_id: "mod-query-turn", prompt: "find a matching workflow" });
    const received = f.store.list("mod_runtime_receipt", 10, item => item.event === "craft.input.receive@1")[0];
    assert.equal((received?.result as JsonObject).text, "find a matching workflow");
    const receipt = f.store.list("mod_runtime_receipt", 10, item => item.event === "craft.input.submit@1")[0];
    assert.equal((receipt?.result as JsonObject).text, "FIND A MATCHING WORKFLOW");
    const workingSet = f.store.list("context_working_set_receipt", 10, item => item.session_id === "mod-query")[0];
    assert.equal(workingSet?.query_digest, stableDigest("FIND A MATCHING WORKFLOW"));
    assert.deepEqual(JSON.parse(String(output.additionalContext)).mod_context_additions, ["Use the project migration guide."]);
  } finally { await dispose(f); }
});

test("Codex SessionStart and SessionEnd reach trusted Mod lifecycle observers once per Host session event", async () => {
  const f = await fixture();
  try {
    const packageRoot = join(f.root, "session-mod"); await mkdir(packageRoot);
    await writeFile(join(packageRoot, "register.mjs"), `export function register(on) {
      on("craft.session.lifecycle@1", () => ({ kind: "continue" }));
    }\n`);
    f.service.modRuntimeStage({ manifest: { id: "session-observer", name: "Session observer", version: "1.0.0", entry: "register.mjs",
      hooks: [{ event: "craft.session.lifecycle@1", capability: "event.observe" }], capabilities: ["event.observe"] }, package_root: packageRoot });
    const review = f.service.modRuntimeReview({ mod_id: "session-observer" }) as JsonObject;
    f.service.modRuntimeTrust({ mod_id: "session-observer", code_digest: review.code_digest,
      permission_digest: review.permission_digest, actor: "user:test" });
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "mod-lifecycle-session" };
    await bridge.handle("context", { ...base, hook_event_name: "SessionStart" });
    await bridge.handle("context", { ...base, hook_event_name: "SessionEnd" });
    const receipts = f.store.list("mod_runtime_receipt", 10, item => item.event === "craft.session.lifecycle@1")
      .sort((left, right) => String(left.created_at).localeCompare(String(right.created_at)));
    assert.deepEqual(receipts.map(item => (item.result as JsonObject).status), ["started", "ended"]);
    assert.equal(receipts[0]?.host, "codex");
    assert.equal(f.store.list("mod_runtime_delivery", 10).length, 2);
  } finally { await dispose(f); }
});

test("Hook-mode PostToolUse persists its journal signal without a per-event SQLite Trace", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service), input = { cwd: f.root, session_id: "runtime-ledger", turn_id: "runtime-ledger-turn" };
    await bridge.handle("context", { ...input, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "runtime-ledger-edit" });
    assert.equal(f.store.list("trace_event", 100, event => event.operation_id === "handle.context.PostToolUse").length, 0);
    assert.equal(f.store.list("codex_hook_signal", 10, item => item.session_id === input.session_id && item.turn_id === input.turn_id).length, 0);
    const journal = (await bridge.journal.find({ ...input, hook_event_name: "PostToolUse" }))!;
    assert.equal((journal.signals as JsonObject[]).length, 1);
    assert.equal((journal.signals as JsonObject[])[0]!.kind, "edit");
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("PostToolUse queues a busy Trace without warning and propagates other errors", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    const input = { cwd: f.root, session_host: "codex", session_id: "busy-trace", turn_id: "turn", hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" };
    bridge.traceCapture.captureTool = () => { throw new Error("database is locked"); };
    const output = await bridge.handle("context", input);
    assert.equal(output.systemMessage, undefined);
    assert.equal((output.trace_capture as JsonObject).status, "queued");
    const { hasPendingToolTraceRetry, processToolTraceRetry } = await import("../core/interfaces/codex-tool-trace-retry.ts");
    assert.equal(hasPendingToolTraceRetry(f.store.paths.root, codexProjectScope(f.root)!.id, input.session_id, input.turn_id), true);
    const journal = await bridge.journal.find(input);
    assert.equal((journal!.signals as JsonObject[]).length, 1);
    assert.equal((journal!.signals as JsonObject[])[0]!.kind, "edit");
    bridge.traceCapture.captureTool = () => { throw new Error("unexpected trace error"); };
    await assert.rejects(bridge.handle("context", { ...input, tool_use_id: "second" }), /unexpected trace error/u);
    const originalNow = Date.now;
    try {
      Date.now = () => originalNow() + 3_000;
      const recovered: string[] = [];
      for (let i = 0; i < 2; i++) {
        assert.equal(processToolTraceRetry(f.store.paths.root, codexProjectScope(f.root)!.id, event => {
          recovered.push(String(event.tool_use_id)); return { status: "captured" };
        }).status, "replayed_degraded_unknown");
      }
      assert.deepEqual(new Set(recovered), new Set(["edit", "second"]));
    } finally { Date.now = originalNow; }
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("PostToolUse drains a bounded backlog before enqueueing the current Trace", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const scope = codexProjectScope(f.root)!;
    const { enqueueToolTraceRetry, hasPendingToolTraceRetry } = await import("../core/interfaces/codex-tool-trace-retry.ts");
    for (const tool_use_id of ["old-one", "old-two"]) {
      assert.equal(enqueueToolTraceRetry(f.store.paths.root, scope.id, {
        session_host: "codex", hook_event_name: "PostToolUse", session_id: "old-session", turn_id: "old-turn", tool_use_id, tool_name: "Edit",
      }, 4, 0).status, "queued");
    }
    const bridge = new CodexHookBridge(f.service);
    const input = { cwd: f.root, session_host: "codex", session_id: "current-session", turn_id: "current-turn", hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "current-call" };
    const output = await bridge.handle("context", input);
    assert.equal((output.trace_capture as JsonObject).status, "captured");
    assert.equal(hasPendingToolTraceRetry(f.store.paths.root, scope.id, "old-session", "old-turn"), false);
    const replayed = f.store.list("trace_event", 10, event => event.session_id === undefined && event.event_kind === "host.tool.completed");
    assert.equal(replayed.length, 3);
    assert.equal(replayed.filter(event => event.status === "unknown").length, 3);
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("PostToolUse keeps the durable retry when consumer diagnostics fail", async t => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    const input = { cwd: f.root, session_host: "codex", session_id: "retry-consumer-diagnostic", turn_id: "turn", hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" };
    bridge.traceCapture.captureTool = () => { throw new Error("database is locked"); };
    const original = f.store.list.bind(f.store);
    t.mock.method(f.store, "list", (...args: Parameters<typeof f.store.list>) => {
      if (args[0] === "context_learning_enrollment") throw new Error("diagnostics unavailable");
      return original(...args);
    });
    const output = await bridge.handle("context", input);
    assert.deepEqual(output.trace_capture, { status: "queued", consumer_status: "unverified" });
    assert.equal(output.systemMessage, undefined);
    const { hasPendingToolTraceRetry } = await import("../core/interfaces/codex-tool-trace-retry.ts");
    assert.equal(hasPendingToolTraceRetry(f.store.paths.root, codexProjectScope(f.root)!.id, input.session_id, input.turn_id), true);
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("PostToolUse reports a queued retry when its completion transaction is busy", async t => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    const input = { cwd: f.root, session_host: "codex", session_id: "retry-commit-busy", turn_id: "turn", hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" };
    const original = DatabaseSync.prototype.exec;
    bridge.traceCapture.captureTool = () => {
      let injected = false;
      t.mock.method(DatabaseSync.prototype, "exec", function(this: DatabaseSync, sql: string) {
        if (!injected && sql === "BEGIN IMMEDIATE") { injected = true; throw new Error("database is locked"); }
        return original.call(this, sql);
      });
      return { status: "captured" };
    };
    const output = await bridge.handle("context", input);
    assert.deepEqual(output.trace_capture, { status: "queued", consumer_status: "unverified" });
    assert.equal(output.systemMessage, undefined);
    const { hasPendingToolTraceRetry } = await import("../core/interfaces/codex-tool-trace-retry.ts");
    assert.equal(hasPendingToolTraceRetry(f.store.paths.root, codexProjectScope(f.root)!.id, input.session_id, input.turn_id), true);
  } finally {
    t.mock.restoreAll();
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("PostToolUse warns when busy capture cannot be queued without a turn identity", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    bridge.traceCapture.captureTool = () => { throw new Error("database is locked"); };
    const output = await bridge.handle("context", { cwd: f.root, session_host: "codex", session_id: "no-turn", hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" });
    assert.deepEqual(output.trace_capture, { status: "queue_unavailable" });
    assert.match(String(output.systemMessage), /未能记录或排队/u);
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("Hook signal rows merge with a legacy journal, deduplicate retries and retain scenario ordering", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    const bridge = new CodexHookBridge(f.service), input = { cwd: f.root, session_id: "mixed-hook-journal", turn_id: "mixed-turn" };
    const edit = bridge.signals.signal({ ...input, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "mixed-edit" });
    assert(edit);
    (await bridge.journal.record(input, edit));
    process.env.CRAFT_HOOK_MODE = "1";
    const rawVerification = bridge.signals.signal({ ...input, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "mixed-verify",
      tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    assert(rawVerification);
    const verification = { ...rawVerification, scenario_key: "coding.test", coarse_scenario_key: "coding" } as never;
    (await bridge.journal.record(input, verification));
    (await bridge.journal.record(input, verification));
    const journal = (await bridge.journal.find(input, true))!;
    assert.equal((journal.signals as JsonObject[]).length, 2);
    assert.equal((journal.verification_receipts as JsonObject[]).length, 1);
    assert.equal(journal.verification_outcome, "passed");
    assert.equal(journal.scenario_key, "coding.test");
    assert.equal(journal.coarse_scenario_key, "coding");
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("Hook signal journal safely handles a sessionless verification without a preceding journal", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    const input = { cwd: f.root, turn_id: "sessionless-verify" };
    const raw = bridge.signals.signal({ ...input, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "sessionless-check",
      tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    assert(raw);
    (await bridge.journal.record(input, { ...raw, scenario_key: "coding.test" } as never));
    const journal = (await bridge.journal.find(input, true))!;
    assert.equal(journal.session_id, "unknown");
    assert.equal(journal.has_edit, false);
    assert.equal(journal.verification_outcome, "passed");
    assert.equal(journal.scenario_key, null);
    assert.equal((journal.verification_receipts as JsonObject[])[0]!.edit_revision, null);
    const unknownInput = { cwd: f.root, turn_id: "sessionless-unknown" };
    assert.equal(bridge.signals.signal({ ...unknownInput, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "sessionless-unknown-check",
      tool_input: { command: "npm test" }, tool_response: {} }), null);
    const explicitUnknown = { id: "test-unknown-verification", tool: "Bash", kind: "verification", verifier: "sha256:test", outcome: "unknown", digest: "sha256:test" } as never;
    (await bridge.journal.record(unknownInput, explicitUnknown));
    const unknownJournal = (await bridge.journal.find(unknownInput, true))!;
    assert.equal((unknownJournal.signals as JsonObject[])[0]!.kind, "verification");
    assert.equal((unknownJournal.signals as JsonObject[])[0]!.outcome, "unknown");
    assert.equal((unknownJournal.verification_receipts as JsonObject[]).length, 1);
    assert.equal(unknownJournal.verification_outcome, null);
    const failedInput = { cwd: f.root, turn_id: "sessionless-failed" };
    const failedSignal = bridge.signals.signal({ ...failedInput, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "sessionless-failed-check",
      tool_input: { command: "npm test" }, tool_response: { exit_code: 1 } });
    assert(failedSignal);
    (await bridge.journal.record(failedInput, { ...failedSignal, kind: "verification", verifier: "npm test", outcome: "failed" } as never));
    assert.equal((await bridge.journal.find(failedInput, true))?.verification_outcome, "failed");
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("Hook signal journal rejects late signals after its canonical turn has closed", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service), input = { cwd: f.root, session_id: "closed-signal", turn_id: "closed-signal-turn" };
    const raw = bridge.signals.signal({ ...input, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "closed-signal-edit" });
    assert(raw);
    (await bridge.journal.record(input, raw));
    (await bridge.journal.close(input));
    const late = { ...raw, id: "closed-signal-late" };
    const result = (await bridge.journal.record(input, late));
    assert.equal(result?.closed_at !== undefined, true);
    assert.equal((await bridge.journal.find(input, true))?.signals && ((await bridge.journal.find(input, true))!.signals as JsonObject[]).length, 1);
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("PostToolUse journals a verified edit without waiting for the global SQLite writer", async () => {
  const f = await fixture();
  const writer = new DatabaseSync(f.store.paths.databaseFile);
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "read-only-correlation" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "edit and verify" });
    writer.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE;");
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(f.root, "file.ts") } });
    const events = f.store.list("trace_event", 100).filter(event => event.operation_id === "handle.context.PostToolUse");
    assert(events.some(event => event.status === "completed"));
    assert(!events.some(event => event.error_class === "STORAGE_BUSY"));
    assert.equal(f.store.database.prepare("SELECT count(*) n FROM records WHERE kind='codex_hook_turn'").get()?.n, 0);
    const turnId = String(((await hookSession(f, base.session_id))!.pending_turn_ids as string[])[0]);
    assert.equal(((await bridge.journal.find({ ...base, turn_id: turnId }))!.signals as JsonObject[])[0]!.kind, "edit");
  } finally {
    try { writer.exec("ROLLBACK;"); } catch { /* rollback only when the writer transaction started */ }
    writer.close();
    await dispose(f);
  }
});

test("a pre-existing Hook journal is read without writing its legacy record", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), scope = codexProjectScope(f.root)!;
    const session_id = "legacy-current-session", turn_id = "legacy-current-turn";
    const id = `codex_hook_turn_${createHash("sha256").update(JSON.stringify({ scope, session_id, turn: turn_id })).digest("hex").slice(-20)}`;
    f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("codex_hook_turn", id, 1, JSON.stringify({ scope, session_host: "codex", session_id, turn_id, signals: [], has_edit: false,
        verification_outcome: null, content_stored: false }), new Date().toISOString(), new Date().toISOString());
    await bridge.handle("experience", { cwd: f.root, session_id, turn_id, hook_event_name: "PostToolUse", tool_name: "Edit" });
    const journal = (await bridge.journal.find({ cwd: f.root, session_id, turn_id }))!;
    assert.equal((journal.signals as JsonObject[])[0]!.kind, "edit");
    assert.equal(f.store.database.prepare("SELECT count(*) n FROM records WHERE kind='codex_hook_turn' AND id=?").get(id)?.n, 1);
    assert.equal(f.store.traceShards.count("codex_hook_turn"), 0);
  } finally { await dispose(f); }
});

test("an explicit scenario is persisted when the verified Hook journal has no scenario yet", async () => {
  const f = await fixture();
  const originalFinalize = f.service.learningCycleFinalize;
  const originalSelfEvolution = f.service.selfEvolution;
  try {
    const bridge = new CodexHookBridge(f.service), input = { cwd: f.root, session_id: "explicit-scenario-session", turn_id: "explicit-scenario-turn" };
    const capturedDomains: unknown[] = [];
    Object.defineProperty(f.service, "selfEvolution", { configurable: true, value: { captureProgramMemory: (args: JsonObject) => {
      capturedDomains.push(args.domain);
      return {};
    } } });
    const edit = bridge.signals.signal({ ...input, hook_event_name: "PostToolUse", tool_name: "Edit" });
    const verification = bridge.signals.signal({ ...input, hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    assert(edit); assert(verification);
    (await bridge.journal.record(input, edit));
    (await bridge.journal.record(input, verification));
    (await bridge.journal.bindContextReceipt(input, { id: "scenario-context-receipt" }));
    const legacyJournal = (await bridge.journal.find(input))!;
    assert.equal(legacyJournal.verification_outcome, "passed");
    assert.equal(legacyJournal.context_receipt_id, "scenario-context-receipt");
    const { trace_id: _traceId, ...legacyPayload } = legacyJournal;
    const timestamp = new Date().toISOString();
    f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("codex_hook_turn", String(legacyJournal.id), 1, JSON.stringify(legacyPayload), timestamp, timestamp);
    f.service.learningCycleFinalize = (() => ({ status: "observed", observation: { id: "observation", scenario_key: "coding.explicit-verification" } })) as typeof f.service.learningCycleFinalize;
    const finalizedJournal = await bridge.journal.close({ ...input, scenario_key: "coding.explicit-verification" });
    const result = bridge.learning.finalize({ ...input, scenario_key: "coding.explicit-verification" }, undefined, undefined, finalizedJournal);
    assert.equal(result?.status, "observed");
    assert.equal((await bridge.journal.find(input))?.scenario_key, "coding.explicit-verification");
    assert.deepEqual(capturedDomains, ["coding"]);
  } finally {
    f.service.learningCycleFinalize = originalFinalize;
    Object.defineProperty(f.service, "selfEvolution", { configurable: true, writable: true, value: originalSelfEvolution });
    await dispose(f);
  }
});

test("verified Experience finalization derives evolution domains and bounded workflow fallbacks", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
    await mkdir(join(f.root, "src"), { recursive: true });
    await writeFile(join(f.root, "src", "feature.ts"), "export const feature = true;\n");
    const bridge = new CodexHookBridge(f.service);
    const cases = [
      ["请整理会议纪要和审批文档模板", "office"],
      ["请规划本次出差旅行预算方案", "travel"],
      ["请设计新的品牌封面素材方案", "creation"],
      ["请复现论文中的实验结果假设", "research"],
    ] as const;
    for (const [index, [prompt, expectedDomain]] of cases.entries()) {
      const base = { cwd: f.root, session_id: `domain-${index}`, turn_id: "domain-turn" };
      await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt });
      await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/feature.ts" } });
      await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
      await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
      const candidate = f.store.list("program_memory_candidate", 100, item => String(item.statement).startsWith("Verified workflow: " + prompt))[0];
      assert.ok(candidate, `a program memory candidate is captured for ${expectedDomain}`);
      assert.equal(candidate.domain, expectedDomain);
      const proof = f.store.get("program_memory_verified_observation", String((candidate.evidence_ids as string[])[0]));
      assert.equal(proof.source_session_id, base.session_id);
      assert.equal(proof.turn_id, base.turn_id);
    }

    const pathBase = { cwd: f.root, session_id: "fallback-path", turn_id: "fallback-path-turn" };
    await bridge.handle("experience", { ...pathBase, hook_event_name: "UserPromptSubmit", prompt: "ok" });
    await bridge.handle("experience", { ...pathBase, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/feature.ts" } });
    await bridge.handle("experience", { ...pathBase, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { ...pathBase, hook_event_name: "Stop" });
    assert.equal(f.store.list("program_memory_candidate", 100, item => item.statement === "Verified workflow: src/feature.ts").length, 1);

    const bareBase = { cwd: f.root, session_id: "fallback-bare", turn_id: "fallback-bare-turn" };
    await bridge.handle("experience", { ...bareBase, hook_event_name: "UserPromptSubmit", prompt: "ok" });
    await bridge.handle("experience", { ...bareBase, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...bareBase, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { ...bareBase, hook_event_name: "Stop" });
    assert.equal(f.store.list("program_memory_candidate", 100, item => item.statement === "Verified workflow: verified project workflow").length, 1);
  } finally { await dispose(f); }
});

test("a verified Stop records program memory capture failures without failing the turn", async () => {
  const f = await fixture();
  const evolution = (f.service as unknown as { selfEvolution?: { captureProgramMemory: (args: JsonObject) => JsonObject };
    generalEvolution?: { captureProgramMemory: (args: JsonObject) => JsonObject } }).selfEvolution
    ?? (f.service as unknown as { generalEvolution: { captureProgramMemory: (args: JsonObject) => JsonObject } }).generalEvolution;
  const prototype = Object.getPrototypeOf(evolution) as { captureProgramMemory: (args: JsonObject) => JsonObject };
  const originalCapture = prototype.captureProgramMemory;
  try {
    prototype.captureProgramMemory = ((args: JsonObject) => { void args; throw new TypeError("program memory unavailable"); }) as typeof originalCapture;
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "program-memory-failure", turn_id: "program-memory-turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "请整理会议纪要和审批文档模板" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/feature.ts" } });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    const stop = await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
    assert.equal(typeof stop, "object");
    const failure = f.store.events("codex-hook").find(event => event.event_type === "codex_hook.failed"
      && (event.payload as JsonObject).error_type === "program_memory_capture_failed");
    assert.ok(failure);
    assert.doesNotMatch(JSON.stringify(failure), /unavailable/u);
  } finally {
    prototype.captureProgramMemory = originalCapture;
    await dispose(f);
  }
});

test("Hook traces identify the bounded lifecycle event without recording prompt text", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", prompt: "private diagnostic phrase" });
    await bridge.handle("context", { hook_event_name: "unrecognized-event", prompt: "another private phrase" });
    const events = f.store.list("trace_event", 1_000);
    assert(events.some(event => event.operation_id === "handle.context.UserPromptSubmit"));
    assert(events.some(event => event.operation_id === "handle.context.unknown"));
    assert(!JSON.stringify(events).includes("private diagnostic phrase"));
    assert(!JSON.stringify(events).includes("another private phrase"));
  } finally { await dispose(f); }
});

test("PostToolUse resolves the canonical project scope without rebinding its alias", async () => {
  const f = await fixture();
  const prior = process.env.CRAFT_HOOK_MODE;
  let resolutions = 0;
  const original = f.service.scopeIdentityResolveProject.bind(f.service);
  f.service.scopeIdentityResolveProject = (args) => { resolutions += 1; return original(args); };
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "single-project-resolution", turn_id: "single-resolution-turn", prompt: "review the changed code" });
    assert.equal(resolutions, 1);
    resolutions = 0;
    await bridge.handle("context", { hook_event_name: "PostToolUse", cwd: f.root, session_id: "single-project-resolution", turn_id: "single-resolution-turn", tool_name: "Edit", tool_use_id: "single-resolution-edit" });
    assert.equal(resolutions, 0);
    const journal = await bridge.journal.find({ cwd: f.root, session_id: "single-project-resolution", turn_id: "single-resolution-turn" });
    assert.deepEqual(journal?.scope, codexProjectScope(f.root));
  } finally {
    if (prior === undefined) delete process.env.CRAFT_HOOK_MODE;
    else process.env.CRAFT_HOOK_MODE = prior;
    await dispose(f);
  }
});

test("overlapping Hook turns refuse missing IDs even after one explicitly closes", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "overlap" };
    for (const turn_id of ["one", "two"]) await bridge.handle("context", { ...base, turn_id, hook_event_name: "UserPromptSubmit", prompt: "verify changes" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("context", { ...base, turn_id: "one", hook_event_name: "Stop" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    const first = (await bridge.journal.find({ ...base, turn_id: "one" }))!;
    const second = (await bridge.journal.find({ ...base, turn_id: "two" }))!;
    assert.equal((first.signals as JsonObject[]).length, 0);
    assert.equal((second.signals as JsonObject[]).length, 0);
    assert(first.closed_at);
    await bridge.handle("context", { ...base, turn_id: "two", hook_event_name: "PostToolUse", tool_name: "Edit" });
    assert(!(await bridge.journal.find({ ...base, turn_id: "two" }))!.closed_at);
    await bridge.handle("context", { ...base, turn_id: "two", hook_event_name: "Stop" });
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "new independent turn" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    const pending = (await hookSession(f, base.session_id))!.pending_turn_ids as string[];
    assert.equal(pending.length, 1);
    assert.equal(((await bridge.journal.find({ ...base, turn_id: pending[0] }))!.signals as JsonObject[]).length, 1);
  } finally { await dispose(f); }
});

test("Codex hook scope and explicit memory parser never retain arbitrary prompts", () => {
  assert.deepEqual(codexProjectScope(process.cwd())?.kind, "project");
  assert.match(String(codexProjectScope(process.cwd())?.id), /^project:/u);
  assert.throws(() => codexProjectScope("/missing-craft-project-root"));
  assert.equal(codexProjectScope(" "), null);
  assert.equal(explicitMemoryStatement("ordinary conversation"), null);
  assert.equal(explicitMemoryStatement("记住：我偏好无糖咖啡"), "我偏好无糖咖啡");
  assert.equal(explicitMemoryStatement("/remember: token=abcdefghijklmnopqrstuvwxyz"), null);
  assert.equal(codexProjectScope(7), null);
  assert.equal(explicitMemoryStatement("记住： "), null);
  assert.equal(explicitMemoryStatement(""), null);
  assert.equal(explicitMemoryStatement(`记住：${"x".repeat(1_001)}`), null);
  assert.equal(automaticMemoryFact("本项目默认使用 Node.js"), "本项目默认使用 Node.js");
  assert.equal(automaticMemoryFact("以后请优先运行 focused tests"), "以后请优先运行 focused tests");
  assert.equal(automaticMemoryFact("我偏好无糖咖啡"), "我偏好无糖咖啡");
  assert.equal(automaticMemoryFact("I prefer terminal reviews"), "I prefer terminal reviews");
  assert.equal(automaticMemoryFact("普通的任务对话"), null);
  assert.equal(automaticMemoryFact("本项目使用 token=abcdefghijklmnopqrstuvwxyz"), null);
  assert.equal(automaticMemoryFact("不要记录：本项目使用 Node.js"), null);
});

test("automatic Memory facts preserve negation, avoidance, scope and conditional qualifiers", () => {
  for (const statement of [
    "以后请不要使用 Redis",
    "以后请避免运行全量测试",
    "本项目约定：仅在测试通过后发布，否则不要发布",
    "本项目使用 Redis，但仅限测试环境",
    "以后请不要删除历史数据，除非已经完成备份",
    "本项目约定：如果评测失败，不要晋升候选",
    `本项目约定：${"规".repeat(694)}`,
  ]) assert.equal(automaticMemoryFact(`  ${statement}  `), statement);
  for (const prompt of ["请不要使用 Redis 修复这次故障", "请避免运行全量测试", "如果评测失败就检查日志",
    "", null, 7, "do not remember: I prefer Redis", `本项目约定：${"规".repeat(695)}`, "x".repeat(1_001)]) {
    assert.equal(automaticMemoryFact(prompt), null);
  }
});

test("Memory Hook preserves a conditional prohibition in project scope", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const statement = "以后请不要删除历史数据，除非已经完成备份";
    const scope = codexProjectScope(f.root)!;
    await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "negation-one", prompt: statement });
    const projectMemories = f.service.memoryLedgerList({ scope_kind: "project", scope_id: scope.id }).memories as JsonObject[];
    assert.equal(projectMemories.length, 1);
    assert.equal(projectMemories[0]!.content, statement);
    assert.equal(f.service.memoryLedgerList({ scope_kind: "session", scope_id: "negation-one" }).count, 0);
    const path = f.service.memoryGovernance.ledger.files.pathFor(scope)!;
    assert.match(await readFile(path, "utf8"), /以后请不要删除历史数据，除非已经完成备份/u);
  } finally { await dispose(f); }
});

test("Memory Hook captures stable facts in project scope", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "automatic-memory-session", prompt: "本项目默认使用 Node.js" });
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "automatic-memory-session", prompt: "请修复这个测试" });
    const scope = codexProjectScope(f.root)!;
    const records = f.service.memoryLedgerList({ scope_kind: "project", scope_id: scope.id, include_history: true }).memories as JsonObject[];
    assert.equal(records.length, 1);
    assert.equal(records[0]!.content, "本项目默认使用 Node.js");
    assert.equal(records[0]!.status, "active");
    const evidence = f.store.get("evidence", String((records[0]!.evidence_ids as string[])[0]));
    assert.equal((evidence.metadata as JsonObject).capture_mode, "host-observed-stable-fact");
    assert.equal(existsSync(f.service.memoryGovernance.ledger.files.pathFor(scope)!), true);
    assert.equal(f.service.memoryLedgerList({ scope_kind: "session", scope_id: "automatic-memory-session" }).count, 0);
  } finally { await dispose(f); }
});

test("Memory Hook refuses automatic capture when its project identity differs from Context", async () => {
  const f = await fixture();
  const originalResolve = f.service.scopeIdentityResolveProject.bind(f.service);
  let resolutions = 0;
  try {
    f.service.scopeIdentityResolveProject = ((args: JsonObject) => {
      const result = originalResolve(args);
      resolutions += 1;
      if (resolutions !== 2) return result;
      const identity = result.identity as JsonObject;
      return { ...result, identity: { ...identity, canonical_scope: { kind: "project", id: "project:other" } } };
    }) as typeof f.service.scopeIdentityResolveProject;
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "mismatched-memory-project",
      prompt: "本项目默认使用 Node.js" });
    assert.equal(f.service.memoryLedgerList({ scope_kind: "session", scope_id: "mismatched-memory-project", include_history: true }).count, 0);
    assert.equal(f.store.list("scope_alias", 100, item => item.alias_kind === "path" && item.alias === f.root).length, 1,
      "Context identity resolution may bind its own path, but the mismatched Memory identity must not be written");
    assert.equal(f.store.events("codex-hook").some(event => event.event_type === "codex_hook.failed"
      && (event.payload as JsonObject).member === "memory"), true);
  } finally {
    f.service.scopeIdentityResolveProject = originalResolve as typeof f.service.scopeIdentityResolveProject;
    await dispose(f);
  }
});

test("Memory Hook projects explicit captures with bounded summary fields", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const output = await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "explicit-short", prompt: "/remember: 深色模式" });
    const shortSummary = JSON.parse(String(output.additionalContext)) as JsonObject;
    assert.equal((shortSummary.memory_capture as JsonObject).captured_fact, "深色模式");
    assert.match(String((shortSummary.memory_capture as JsonObject).candidate_id), /^memory_candidate_statement_/u);
    assert.equal((shortSummary.memory_capture as JsonObject).next_action, "available_for_scoped_context");
    assert.deepEqual((shortSummary.memory_capture as JsonObject).topic_suggestions, []);
    assert.deepEqual((shortSummary.memory_capture as JsonObject).promotions, []);
    const output2 = await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "explicit-long", prompt: `/remember: ${"深".repeat(33)}` });
    const longSummary = JSON.parse(String(output2.additionalContext)) as JsonObject;
    assert.equal((longSummary.memory_capture as JsonObject).captured_fact, undefined);
    assert.equal(String(longSummary.memory_capture).length > 0, true);
    assert.equal((longSummary.memory_capture as JsonObject).capture_mode, "explicit");
  } finally { await dispose(f); }
});

test("Hook Memory output projects promotion summaries and legacy journals default missing sessions safely", async () => {
  const f = await fixture();
  const originalCapture = f.service.memoryCaptureUserStatement;
  try {
    f.service.memoryCaptureUserStatement = (() => ({ auto_committed: false, candidate: { id: "candidate" }, next_action: "review",
      topic_suggestions: [], memory_file: null, promotions: [{ tier: "session", auto_committed: false, memory_file: null }] })) as typeof f.service.memoryCaptureObservedFact;
    const bridge = new CodexHookBridge(f.service);
    const output = await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: f.root,
      session_id: "promotion-session", prompt: "记住：本项目默认使用 Node.js" });
    const emitted = JSON.parse(String(output.additionalContext)) as JsonObject;
    assert.deepEqual((emitted.memory_capture as JsonObject).promotions, [{ tier: "session", auto_committed: false }]);

    const turn = "legacy-unknown-session", scope = codexProjectScope(f.root)!;
    const legacyId = `codex_hook_turn_${createHash("sha256").update(JSON.stringify({ scope, turn })).digest("hex").slice(-20)}`;
    f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("codex_hook_turn", legacyId, 1, JSON.stringify({ turn_id: turn }), new Date().toISOString(), new Date().toISOString());
    assert.equal((await bridge.journal.find({ cwd: f.root, turn_id: turn })), null);
    f.store.database.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=1")
      .run(JSON.stringify({ turn_id: turn, session_host: "codex" }), "codex_hook_turn", legacyId);
    assert.equal((await bridge.journal.find({ cwd: f.root, turn_id: turn }))?.id, legacyId);
    assert.equal((await bridge.journal.find({ cwd: f.root, turn_id: turn, session_id: "different" })), null);
  } finally {
    f.service.memoryCaptureUserStatement = originalCapture;
    await dispose(f);
  }
});

test("Memory SessionEnd leaves historical session data for explicit reconciliation", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    f.service.knowledgeMemoryInstallBuiltins();
    const sessionId = "session-end-memory-cleanup";
    seedLegacySession(new MemoryCapture(f.service.memoryGovernance, () => f.service.knowledgeMemoryInstallBuiltins(), value => f.service.evidenceRecord(value)), { content: "Temporary session fact", kind: "episodic", topic: "temporary-fact", session_id: sessionId, session_host: "codex" });
    const internalSessionScopeId = sessionStorageScopeId("codex", sessionId);
    const sessionFile = f.service.memoryGovernance.ledger.files.pathFor({ kind: "session", id: internalSessionScopeId });
    assert(sessionFile && existsSync(sessionFile));

    await bridge.handle("memory", { hook_event_name: "SessionEnd", cwd: f.root, session_id: sessionId });

    assert.equal(existsSync(sessionFile), true);
    assert.equal(f.store.listScoped("memory_ledger", [{ kind: "session", id: internalSessionScopeId }], 100).length, 1);
    assert.equal(f.store.list("memory_session_archive", 10).length, 0);
  } finally { await dispose(f); }
});

test("Memory SessionEnd runs maintenance without queuing a session archive", async () => {
  const f = await fixture();
  try {
    const sessionId = "queued-hook-session", scope = sessionStorageScopeId("codex", sessionId);
    f.service.knowledgeMemoryInstallBuiltins();
    seedLegacySession(new MemoryCapture(f.service.memoryGovernance, () => f.service.knowledgeMemoryInstallBuiltins(), value => f.service.evidenceRecord(value)), { content: "Temporary session fact", kind: "episodic", topic: "temporary-fact", session_id: sessionId, session_host: "codex" });
    let launches = 0;
    const bridge = new CodexHookBridge(f.service, () => { launches++; });
    await bridge.handle("memory", { hook_event_name: "SessionEnd", source: "codex", cwd: f.root, session_id: sessionId });
    assert.equal(launches, 1);
    assert.equal(f.store.listSessionMemoryPage("memory_ledger", scope).records.length, 1);
    const files = f.service.memoryGovernance.ledger.files;
    assert.equal(files.isSessionArchived(scope), false);
    for (let i = 0; i < 20 && files.runQueuedArchiveSteps().attempted; i++) { /* Advance a bounded page. */ }
    assert.equal(f.store.listSessionMemoryPage("memory_ledger", scope).records.length, 1);
    assert.equal(f.store.list("memory_session_archive", 10).length, 0);
  } finally { await dispose(f); }
});

test("a maintenance enqueue failure does not queue a new session archive", async t => {
  const f = await fixture();
  try {
    const sessionId = "maintenance-enqueue-failed", host = "codex", scope = sessionStorageScopeId(host, sessionId);
    f.store.bindSessionStorageHost(sessionId, host);
    f.store.create("memory_candidate", "pending-before-failure", { scope: { kind: "session", id: scope }, status: "candidate" });
    const originalCreate = f.store.create.bind(f.store);
    t.mock.method(f.store, "create", (kind: string, id: string, payload: JsonObject) => {
      if (kind === "memory_maintenance_request") throw new Error("private failure details");
      return originalCreate(kind, id, payload);
    });
    let launches = 0;
    const bridge = new CodexHookBridge(f.service, () => { launches++; });
    assert.deepEqual(await bridge.handle("memory", { hook_event_name: "SessionEnd", source: host, cwd: f.root, session_id: sessionId }), {});
    assert.equal(launches, 1);
    assert.equal(f.store.list("memory_session_archive", 1).length, 0);
    const failures = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed");
    assert.equal(failures.length, 1);
    assert.doesNotMatch(JSON.stringify(failures), /private failure details/u);
    const files = f.service.memoryGovernance.ledger.files;
    for (let i = 0; i < 20 && files.runQueuedArchiveSteps().attempted; i++) { /* Advance archive checkpoints. */ }
    assert.equal(f.store.listSessionMemoryPage("memory_candidate", scope).records.length, 1);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("a lifecycle telemetry failure does not create a session archive", async t => {
  const f = await fixture();
  try {
    const sessionId = "activation-failed", scope = sessionStorageScopeId("codex", sessionId);
    f.store.bindSessionStorageHost(sessionId, "codex");
    f.store.create("memory_candidate", "pending-activation-failure", { scope: { kind: "session", id: scope }, status: "candidate" });
    t.mock.method(f.service, "activationProofRecord", () => { throw new Error("private telemetry failure"); });
    let launches = 0;
    const bridge = new CodexHookBridge(f.service, () => { launches++; });
    await bridge.handle("memory", { hook_event_name: "SessionEnd", cwd: f.root, session_id: sessionId });
    assert.equal(launches, 1);
    assert.equal(f.store.list("memory_session_archive", 1).length, 0);
    assert.equal(f.store.list("memory_maintenance_request", 1)[0]?.status, "pending");
    const failures = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed");
    assert.equal(failures.length, 1);
    assert.doesNotMatch(JSON.stringify(failures), /private telemetry failure/u);
    const files = f.service.memoryGovernance.ledger.files;
    for (let i = 0; i < 20 && files.runQueuedArchiveSteps().attempted; i++) { /* Advance archive checkpoints. */ }
    assert.equal(f.store.listSessionMemoryPage("memory_candidate", scope).records.length, 1);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("SessionEnd does not queue a session archive when project identity resolution fails", async t => {
  const f = await fixture();
  try {
    const sessionId = "project-unavailable", scope = sessionStorageScopeId("codex", sessionId);
    f.store.bindSessionStorageHost(sessionId, "codex");
    f.store.create("memory_candidate", "project-unavailable-candidate", { scope: { kind: "session", id: scope }, status: "candidate" });
    t.mock.method(f.service, "scopeIdentityResolveProject", () => { throw new Error("private project identity failure"); });
    let launches = 0;
    const bridge = new CodexHookBridge(f.service, () => { launches++; });
    assert.deepEqual(await bridge.handle("context", { hook_event_name: "SessionEnd", cwd: f.root, session_id: sessionId }), {});
    assert.equal(launches, 1);
    assert.equal(f.store.list("memory_session_archive", 1).length, 0);
    assert.equal(f.store.list("memory_maintenance_request", 1).length, 0);
    assert.equal(f.store.list("memory_observation", 10).length, 0);
    const failures = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed");
    assert.equal(failures.length, 1);
    assert.doesNotMatch(JSON.stringify(failures), /private project identity failure/u);
    const files = f.service.memoryGovernance.ledger.files;
    for (let i = 0; i < 20 && files.runQueuedArchiveSteps().attempted; i++) { /* Advance archive checkpoints. */ }
    assert.equal(f.store.listSessionMemoryPage("memory_candidate", scope).records.length, 1);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("archive fallback failures preserve the original project identity diagnostic", async t => {
  const f = await fixture();
  try {
    t.mock.method(f.service, "scopeIdentityResolveProject", () => { throw new TypeError("identity private"); });
    t.mock.method(f.store, "bindSessionStorageHost", () => { throw new Error("archive private"); });
    const bridge = new CodexHookBridge(f.service, () => { throw new Error("launch private"); });
    assert.deepEqual(await bridge.handle("memory", { hook_event_name: "SessionEnd", cwd: f.root, session_id: "failed-fallback" }), {});
    const failure = f.store.events("codex-hook").find(event => event.event_type === "codex_hook.failed");
    assert.equal((failure?.payload as JsonObject).error_type, "TypeError");
    assert.doesNotMatch(JSON.stringify(failure), /private/u);
  } finally { t.mock.restoreAll(); await dispose(f); }
});

test("Host observations share project scope without session Memory partitions", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const sessionId = "same-id-across-hosts";
    await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", source: "codex", cwd: f.root,
      session_id: sessionId, prompt: "本项目默认使用 Node.js" });
    await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", source: "claude", cwd: f.root,
      session_id: sessionId, prompt: "本项目默认使用 Python" });
    const scope = codexProjectScope(f.root)!;
    const project = f.service.memoryLedgerList({ scope_kind: "project", scope_id: scope.id }).memories as JsonObject[];
    assert(project.some(item => String(item.content).includes("Node.js")));
    assert(project.some(item => String(item.content).includes("Python")));
    assert.equal(f.service.memoryLedgerList({ scope_kind: "session", scope_id: sessionId, session_host: "codex" }).count, 0);
    assert.equal(f.service.memoryLedgerList({ scope_kind: "session", scope_id: sessionId, session_host: "claude" }).count, 0);
  } finally { await dispose(f); }
});

test("Hook signal sanitizer accepts only local edit or verification metadata", () => {
  const sanitizer = new HookSignalSanitizer();
  assert.equal(sanitizer.signal({ toolName: "Write", toolInput: { cmd: "ignored" }, toolResponse: { status: "success" } })?.kind, "edit");
  assert.equal(sanitizer.signal({ tool: { name: "Bash" }, input: { script: "go test ./..." }, output: { status: "passed" } })?.kind, "verification");
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "git apply patch.diff" }, tool_response: { exit_code: "error" } })?.outcome, "failed");
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "pnpm test" } }), null);
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "node --experimental-strip-types --test tests/craft-notes.test.ts" }, tool_response: { exit_code: 0 } })?.kind, "verification");
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "node --experimental-strip-types --test --test-concurrency=1 tests/craft-notes.test.ts" }, tool_response: { exit_code: 0 } })?.outcome, "passed");
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "node --test --test-concurrency=1 tests/craft-notes.test.ts" } }), null);
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "pnpm run build:core && node --experimental-strip-types --test tests/craft-notes.test.ts" }, tool_response: { exit_code: 0 } }), null);
  assert.equal(sanitizer.signal({ tool_name: "unknown" }), null);
  assert.equal(sanitizer.signal({}), null);
  assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "echo hello" } }), null);
});

test("Hook signal sanitizer resolves observed edit paths only inside the project", () => {
  const root = mkdtempSync(join(tmpdir(), "hook-signal-sanitizer-"));
  try {
    writeFileSync(join(root, "local.txt"), "ok");
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "secret.txt"), "private");
    symlinkSync(join(root, "local.txt"), join(root, "local-link.txt"));
    const longDirectory = join(root, ...Array.from({ length: 9 }, (_, index) => `directory-${index}-0123456789abcdef`));
    mkdirSync(longDirectory, { recursive: true });
    writeFileSync(join(longDirectory, "file.txt"), "long path");
    const sanitizer = new HookSignalSanitizer();
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: "local.txt" } })?.observed_path, "local.txt");
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: join(root, "local.txt") } })?.observed_path, "local.txt",
      "absolute paths through a filesystem alias are compared by their real in-project target");
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: "../secret.txt" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: "missing.txt" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: "outside/secret.txt" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: "outside" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: "local-link.txt" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ tool_name: "Write", cwd: root, tool_input: { file_path: join(...Array.from({ length: 9 }, (_, index) => `directory-${index}-0123456789abcdef`), "file.txt") } })?.observed_path, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Stop accepts a passing Node TypeScript test run after the last edit", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "node-strip-types-verification", turn_id: "node-strip-types-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "modify and verify" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "test",
      tool_input: { command: "node --experimental-strip-types --test tests/craft-notes.test.ts" }, tool_response: { exit_code: 0 } });
    const journal = (await bridge.journal.find(base))!;
    assert.equal(journal.verification_outcome, "passed");
    const stop = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(stop.systemMessage, undefined);
  } finally { await dispose(f); }
});

test("Knowledge, Memory and Experience hooks resolve only their named Context member", async () => {
  const f = await fixture();
  try {
    const scope = f.root;
    const canonicalScope = codexProjectScope(scope)!;
    f.service.knowledgeMemoryInstallBuiltins();
    const evidence = f.service.evidenceRecord({ evidence_id: "hook-evidence", source_type: "program", confidence: "confirmed", claim: "fixture" });
    const claim = f.service.knowledgeClaimSave({ claim_id: "hook-claim", source_id: "builtin.evidence-wiki", kind: "rule", scope: `project:${canonicalScope.id}`, content: "Use a focused verification command.", evidence_ids: [evidence.id] }).claim as JsonObject;
    attachVerifiedPromotionFixture(f.store, claim);
    f.service.memoryLedgerRemember({ memory_id: "hook-memory", source_id: "builtin.evidence-wiki", kind: "preference", scope_kind: "project", scope_id: canonicalScope.id, content: "Prefer short feedback.", confidence: "bounded" });
    const bridge = new CodexHookBridge(f.service);
    const knowledge = await bridge.handle("knowledge", { hook_event_name: "UserPromptSubmit", cwd: scope, prompt: "Which verification command should I use?" });
    assert.match(String(knowledge.additionalContext), /focused verification/u);
    assert.doesNotMatch(String(knowledge.additionalContext), /short feedback/u);
    const memory = await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: scope, session_id: "memory-session", prompt: "记住：我本周只喝无糖咖啡" });
    assert.match(String(memory.additionalContext), /无糖咖啡/u);
    const stored = f.service.memoryLedgerList({ scope_kind: "project", scope_id: canonicalScope.id, include_history: true }).memories as JsonObject[];
    assert.equal(stored.length, 2);
    assert(stored.some((item) => String(item.content).includes("无糖咖啡")));
    await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd: scope, session_id: "memory-session", prompt: "这句话不能被存成长期记忆" });
    assert.equal((f.service.memoryLedgerList({ scope_kind: "project", scope_id: canonicalScope.id, include_history: true }).memories as JsonObject[]).length, 2);
    const procedureRef = f.store.contentStore.writeSync({ kind: "experience", folder: "prompts", record_id: "hook-procedure", version: 1, scope: `project:${canonicalScope.id}`, status: "routeable", sensitivity: "internal", source_id: "fixture", title: "终态验证", body: "# 终态验证\n\n先运行验证。" });
    f.store.create("experience_procedure", "hook-procedure", { scope: `project:${canonicalScope.id}`, lifecycle: "routeable", routeable: true, procedure_kind: "prompt", trigger: "verification", title: "终态验证", acceptance_ref: "acceptance:fixture", scenario_signature: { project: canonicalScope.id }, content_ref: procedureRef, content_digest: procedureRef.digest });
    const experienceInput = { hook_event_name: "UserPromptSubmit", session_host: "codex", cwd: scope,
      session_id: "procedure-usage-session", turn_id: "procedure-usage-turn", prompt: "Which verification command should I use?" };
    const recordUsage = bridge.procedureUsageCapture.record.bind(bridge.procedureUsageCapture);
    let usageCaptureCalls = 0;
    bridge.procedureUsageCapture.record = args => {
      usageCaptureCalls++;
      return recordUsage(args);
    };
    const experience = await bridge.handle("experience", experienceInput);
    assert.match(String(experience.additionalContext), /content_digest/u);
    assert.doesNotMatch(String(experience.additionalContext), /先运行验证/u);
    assert.doesNotMatch(String(experience.additionalContext), /focused verification|short feedback/u);
    const injectedExperience = JSON.parse(String(experience.additionalContext)) as JsonObject;
    const injectedProcedure = (injectedExperience.selected as JsonObject[]).find(item => item.procedure_id === "hook-procedure")!;
    assert.equal(injectedProcedure.procedure_version, 1);
    const procedureUsageTraceId = `codex_host_trace_${stableDigest({
      host: "codex", project_scope: canonicalScope, session_id: "procedure-usage-session", turn_id: "procedure-usage-turn",
    }).slice(-32)}`;
    const procedureUsageTrace = f.service.traceGet({ trace_id: procedureUsageTraceId });
    const presented = (procedureUsageTrace.events as JsonObject[]).filter(item => item.event_kind === "experience.procedure.usage");
    assert.equal(presented.length, 1);
    assert.deepEqual(presented[0]!.action_contract, {
      kind: "experience_procedure_usage",
      context_receipt_id: injectedExperience.receipt_id,
      procedure_ref: { member: "experience", id: "hook-procedure", version: 1, digest: procedureRef.digest },
      usage_state: "presented",
      usage: false,
      effect_evidence: "not_established",
      source_event_refs: [],
    });
    assert.equal(usageCaptureCalls, 1);
    const duplicatePrompt = await bridge.handle("experience", experienceInput);
    assert.equal(duplicatePrompt.additionalContext, undefined);
    assert.equal(usageCaptureCalls, 1, "a retrieved Procedure already claimed for this turn is not recorded as newly presented");
    assert.equal((f.service.traceGet({ trace_id: procedureUsageTraceId }).events as JsonObject[])
      .filter(item => item.event_kind === "experience.procedure.usage").length, 1);
    const proof = f.service.activationProofDoctor({});
    const components = proof.components as JsonObject[];
    assert.equal(components.find((item) => item.component === "knowledge")!.status, "executed");
    assert.equal(components.find((item) => item.component === "memory")!.explicit_memory_written, true);
    assert.equal(components.find((item) => item.component === "experience")!.context_receipt_id !== null, true);
    const projectMemoryPath = f.service.memoryGovernance.ledger.files.pathFor(canonicalScope)!;
    assert.equal(existsSync(projectMemoryPath), true);
    await bridge.handle("memory", { hook_event_name: "SessionEnd", cwd: scope, session_id: "memory-session" });
    assert.equal(f.service.memoryLedgerList({ scope_kind: "project", scope_id: canonicalScope.id }).count, 2);
  } finally { await dispose(f); }
});

test("Context Hook resolves one shared receipt and records each component without duplicate recall", async () => {
  const f = await fixture();
  try {
    const cwd = f.root; const scope = codexProjectScope(cwd)!;
    f.service.knowledgeMemoryInstallBuiltins();
    const evidence = f.service.evidenceRecord({ source_type: "program", confidence: "confirmed", claim: "fixture" });
    const claim = f.service.knowledgeClaimSave({ source_id: "builtin.evidence-wiki", kind: "rule", scope: `project:${scope.id}`, content: "Run focused verification.", evidence_ids: [evidence.id] }).claim as JsonObject;
    attachVerifiedPromotionFixture(f.store, claim);
    f.service.memoryLedgerRemember({ source_id: "builtin.evidence-wiki", kind: "preference", scope_kind: "project", scope_id: scope.id, content: "Prefer short feedback.", confidence: "bounded" });
    f.service.memoryLedgerRemember({ source_id: "builtin.evidence-wiki", kind: "preference", scope_kind: "global", scope_id: "global", content: "Global verification feedback rule.", confidence: "bounded" });
    const bridge = new CodexHookBridge(f.service);
    const response = await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "context-session", turn_id: "context-turn", prompt: "verification feedback" });
    const injected = JSON.parse(String(response.additionalContext)) as JsonObject;
    assert.equal(injected.source, "craft-context");
    assert.equal(f.store.count("context_resolution_receipt"), 1);
    const receipt = f.store.get("context_resolution_receipt", String(injected.receipt_id));
    assert.equal(receipt.max_items, 3);
    assert.equal(receipt.max_chars, 1_200);
    assert.deepEqual(receipt.members, ["experience", "knowledge", "memory"]);
    assert.match(JSON.stringify(injected.selected), /Global verification feedback rule/u);
    assert((receipt.attempted_scopes as JsonObject[]).some(item => item.kind === "global" && item.id === "global"));
    const proofs = f.store.list("activation_proof_receipt", 10);
    assert.deepEqual(proofs.map((item) => item.component).sort(), ["experience", "knowledge", "memory"]);
    assert(proofs.every((item) => item.context_receipt_id === receipt.id));
    assert.deepEqual(await bridge.handle("knowledge", { hook_event_name: "UserPromptSubmit", cwd, session_id: "context-session", turn_id: "context-turn", prompt: "verification feedback" }), {});
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "context-session", prompt: "记住：我偏好无糖咖啡" });
    assert.equal((f.service.memoryLedgerList({ scope_kind: "project", scope_id: scope.id, include_history: true }).memories as JsonObject[]).length, 2);
  } finally { await dispose(f); }
});

test("Hook responses fit their declared token caps before recording emitted references", async () => {
  const f = await fixture();
  try {
    const cwd = f.root, scope = codexProjectScope(cwd)!;
    f.service.knowledgeMemoryInstallBuiltins();
    const content = `verification ${"verified detail. ".repeat(100)}`;
    f.service.memoryLedgerRemember({ source_id: "builtin.evidence-wiki", kind: "preference", scope_kind: "project", scope_id: scope.id,
      content, confidence: "bounded" });
    const bridge = new CodexHookBridge(f.service);
    for (const [member, limit, turn] of [["context", 400, "context-budget"], ["memory", 150, "memory-budget"]] as const) {
      const response = await bridge.handle(member, { hook_event_name: "UserPromptSubmit", cwd, session_id: "budget-session", turn_id: turn, prompt: "verification" });
      assert.equal(typeof response.additionalContext, "string", `member=${member}; response=${JSON.stringify(response)}`);
      assert(estimateTokens(String(response.additionalContext)) <= limit);
      const injected = JSON.parse(String(response.additionalContext)) as JsonObject;
      const selected = injected.selected as JsonObject[];
      assert.equal(selected.length, 1);
      const projected = selected[0]!;
      assert(String(projected.content).length < content.length);
      const excerpt = projected.content_excerpt as JsonObject;
      assert.equal(content.slice(Number(excerpt.source_start), Number(excerpt.source_end)), projected.content);
      const receipt = f.store.list("context_emission", 10).find(item => item.session_id === "budget-session" && item.turn_id === turn);
      assert.equal((receipt?.asset_refs as JsonObject[]).length, 1);
    }
  } finally { await dispose(f); }
});

test("Hook excerpt compaction preserves offsets and refuses oversized capture metadata", async () => {
  const f = await fixture();
  try {
    const cwd = f.root, scope = codexProjectScope(cwd)!;
    const short = { memory_id: "short-memory", memory_version: 1, content: `needle ${"detail ".repeat(400)}` };
    const priorExcerpt = { memory_id: "prior-memory", memory_version: 1, content: `needle ${"detail ".repeat(400)}`,
      content_excerpt: { source_start: 20, source_chars: 4_000, reason: "query_match" } };
    const unrelated = { memory_id: "unrelated-memory", memory_version: 1, content: `unrelated ${"background ".repeat(500)}` };
    const experience = { procedure_id: "procedure", procedure_version: 1, procedure_kind: "workflow", routeable: true };
    f.service.contextWorkingSets.resolve = (async () => ({ items: [short, priorExcerpt, unrelated], contributions: [{ member: "experience", items: [experience] }],
      asset_refs: [contextAssetRef("memory", short, scope), contextAssetRef("memory", priorExcerpt, scope), contextAssetRef("memory", unrelated, scope), contextAssetRef("experience", experience, scope)], receipt: null })) as typeof f.service.contextWorkingSets.resolve;
    const bridge = new CodexHookBridge(f.service);
    const response = await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, prompt: "needle" });
    const selected = JSON.parse(String(response.additionalContext)).selected as JsonObject[];
    assert(selected.every(item => String(item.content).length < 2_800));
    const excerpt = selected.find(item => item.id === "prior-memory")!.content_excerpt as JsonObject;
    assert(Number(excerpt.source_start) >= 20);

    f.service.contextWorkingSets.resolve = (async () => ({ items: [], contributions: [{ member: "unknown", items: [{ content: "must not be injected" }] }], receipt: null })) as typeof f.service.contextWorkingSets.resolve;
    assert.deepEqual(await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, prompt: "needle" }), {});

    f.service.memoryCaptureUserStatement = (() => ({ auto_committed: false, candidate: { id: "candidate" }, next_action: "review",
      topic_suggestions: ["a".repeat(800), "b".repeat(800)], promotions: [] })) as typeof f.service.memoryCaptureUserStatement;
    const oversized = await bridge.handle("memory", { hook_event_name: "UserPromptSubmit", cwd, session_id: "oversized-capture",
      prompt: `记住：${"我偏好简洁表达".repeat(5)}` });
    assert.deepEqual(oversized, {});
  } finally { await dispose(f); }
});

test("Hook never assigns a source range to a body whose prior excerpt offsets are unknown", async () => {
  const f = await fixture();
  try {
    const scope = codexProjectScope(f.root)!;
    const item = { memory_id: "unknown-offset-memory", memory_version: 1,
      content: `needle ${"background ".repeat(500)}`,
      content_excerpt: { source_start: null, source_end: null, source_chars: 6_000, reason: "no_lexical_match" } };
    const missingSourceSize = { ...item, memory_id: "unknown-size-memory",
      content_excerpt: { source_start: null, source_end: null, reason: "no_lexical_match" } };
    f.service.contextWorkingSets.resolve = (async () => ({ items: [item, missingSourceSize], contributions: [],
      asset_refs: [contextAssetRef("memory", item, scope), contextAssetRef("memory", missingSourceSize, scope)], receipt: null })) as typeof f.service.contextWorkingSets.resolve;

    const response = await new CodexHookBridge(f.service).handle("memory", {
      hook_event_name: "UserPromptSubmit", cwd: f.root, prompt: "needle",
    });
    assert.equal(typeof response.additionalContext, "string");
    assert(estimateTokens(String(response.additionalContext)) <= 150);
    const selected = (JSON.parse(String(response.additionalContext)) as JsonObject).selected as JsonObject[];
    assert.equal(selected.length, 2);
    for (const projected of selected) {
      assert.equal(projected.content, "");
      const excerpt = projected.content_excerpt as JsonObject;
      assert.equal(excerpt.source_start, null);
      assert.equal(excerpt.source_end, null);
      assert.equal(excerpt.reason, "requires_expansion");
    }
    assert.equal((selected[0]!.content_excerpt as JsonObject).source_chars, 6_000);
    assert.equal((selected[1]!.content_excerpt as JsonObject).source_chars, item.content.length);
  } finally { await dispose(f); }
});

test("parallel Context and component Hooks atomically divide shared material without duplicate injection", async () => {
  const f = await fixture();
  try {
    const cwd = f.root, scope = codexProjectScope(cwd)!;
    f.service.knowledgeMemoryInstallBuiltins();
    const evidence = f.service.evidenceRecord({ source_type: "program", confidence: "confirmed", claim: "fixture" });
    const claim = f.service.knowledgeClaimSave({ source_id: "builtin.evidence-wiki", kind: "rule", scope: `project:${scope.id}`, content: "Run focused verification.", evidence_ids: [evidence.id] }).claim as JsonObject;
    attachVerifiedPromotionFixture(f.store, claim);
    f.service.memoryLedgerRemember({ source_id: "builtin.evidence-wiki", kind: "preference", scope_kind: "project", scope_id: scope.id, content: "Prefer short feedback.", confidence: "bounded" });
    const bridge = new CodexHookBridge(f.service);
    const input = { hook_event_name: "UserPromptSubmit", cwd, session_id: "parallel-hooks", turn_id: "same-turn", prompt: "verification feedback" };
    const outputs = await Promise.all([bridge.handle("context", input), bridge.handle("knowledge", input)]);
    const selected = outputs.flatMap(output => {
      if (typeof output.additionalContext !== "string") return [];
      return (JSON.parse(output.additionalContext) as JsonObject).selected as JsonObject[];
    });
    const identities = selected.map(item => String(item.id ?? item.claim_id ?? item.procedure_id));
    assert.equal(identities.length, 2);
    assert.equal(new Set(identities).size, identities.length);
    const emission = f.store.list("context_emission", 10).find(item => item.session_id === "parallel-hooks" && item.turn_id === "same-turn");
    assert(emission);
    assert.equal((emission.asset_refs as JsonObject[]).length, 2);
    assert.equal(emission.model_use_verified, false);
  } finally { await dispose(f); }
});

test("Context Hook keeps sibling recall available after a rejected memory capture and records Experience once", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
    const bridge = new CodexHookBridge(f.service); const cwd = f.root;
    const original = f.service.memoryCaptureUserStatement;
    f.service.memoryCaptureUserStatement = () => { throw new Error("fixture private content"); };
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "failed-session", prompt: "记住：我偏好无糖咖啡" });
    f.service.memoryCaptureUserStatement = () => { throw "opaque failure"; };
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "failed-session", prompt: "记住：我偏好红茶" });
    f.service.memoryCaptureUserStatement = original;
    assert.equal(f.store.count("context_resolution_receipt"), 2);
    const failures = f.store.events("codex-hook").filter((event) => event.event_type === "codex_hook.failed");
    assert.equal(failures.length, 2);
    assert.equal((failures[1]!.payload as JsonObject).error_type, "unknown");
    assert.doesNotMatch(JSON.stringify(failures), /fixture private content|opaque failure|无糖咖啡|红茶/u);
    f.service.memoryCaptureUserStatement = () => ({ candidate: null, next_action: "none" });
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "session", turn_id: "capture-empty", prompt: "/remember: 这个项目使用 Java 处理桌面端打包" });
    f.service.memoryCaptureUserStatement = original;
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "session", turn_id: "capture-success", prompt: "/remember: 以后默认使用 Node.js" });
    await bridge.handle("context", { hook_event_name: "SessionStart", cwd, session_id: "session" });
    assert.equal(await hookSession(f, "session"), null);
    await bridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd, session_id: "session", turn_id: "turn", prompt: "Fix the failing test" });
    await bridge.handle("context", { hook_event_name: "PostToolUse", cwd, session_id: "session", turn_id: "turn", tool_name: "Edit" });
    await bridge.handle("context", { hook_event_name: "PostToolUse", cwd, session_id: "session", turn_id: "turn", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { hook_event_name: "Stop", cwd, session_id: "session", turn_id: "turn" });
    await bridge.handle("context", { hook_event_name: "SessionEnd", cwd, session_id: "session" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
    const lifecycle = f.store.events("codex-hook").filter((event) => event.event_type === "codex_hook.lifecycle");
    assert.deepEqual(lifecycle.map(event => ({ member: (event.payload as JsonObject).member, event: (event.payload as JsonObject).event })), [
      { member: "experience", event: "Stop" },
      { member: "memory", event: "SessionEnd" },
    ]);
    assert.deepEqual(await bridge.handle("context", { hook_event_name: "UnknownEvent", cwd }), {});
  } finally { await dispose(f); }
});

test("Experience hooks persist only redacted verified signals and propose after two independent turns", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service); const cwd = f.root;
    for (const turn of ["one", "two"]) {
      const session_id = `session-${turn}`;
      await bridge.handle("experience", { hook_event_name: "UserPromptSubmit", cwd, session_id, turn_id: turn, prompt: "Implement a verified change" });
      await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id, turn_id: turn, tool_name: "apply_patch", tool_input: { patch: "secret=abcdefghijklmnop" } });
      await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id, turn_id: turn, tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
      await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id, turn_id: turn, scenario_key: "coding.feature-implementation" });
    }
    for (const scenario_key of ["coding.feature-implementation", "bad scenario", "coding.other-scenario"]) {
      await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id: "session-two", turn_id: "two", scenario_key });
    }
    const journals = await Promise.all(["one", "two"].map(turn_id => bridge.journal.find({ cwd, session_id: `session-${turn_id}`, turn_id })));
    assert.equal(journals.length, 2);
    assert(journals.every(journal => journal && (journal.signals as JsonObject[]).filter(item => item.kind === "verification")
      .every(item => item.scenario_key === "coding.feature-implementation")));
    assert.doesNotMatch(JSON.stringify(journals), /abcdefghijklmnop|pnpm test/u);
    const observations = f.store.list("workflow_evolution_observation", 10);
    assert.equal(observations.length, 2);
    assert.deepEqual(observations.map(item => (item.source as JsonObject).session_id).sort(), ["session-one", "session-two"]);
    assert(observations.every(item => {
      const lineage = (item.source_lineage as JsonObject[])[0];
      return lineage?.origin === "live_hook" && typeof lineage.session_id === "string"
        && (lineage.evidence_refs as JsonObject[]).some(ref => ref.kind === "evidence" && typeof ref.version === "number");
    }), "Experience observations keep exact live source and Evidence versions");
    const requests = f.store.list("workflow_evolution_request", 10);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.procedure_kind, "workflow");
    assert.deepEqual(requests[0]!.design_axes, ["orchestration"]);
    await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id: "session", turn_id: "two" });
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
  } finally { await dispose(f); }
});

test("explicit Experience scenario aligns a legacy journal with no signal array", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, turn_id: "turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "verify a legacy turn" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    const key = `hook:turn:${stableDigest({ scope: codexProjectScope(f.root)!, turn: base.turn_id }).slice(-32)}`;
    await bridge.journal.update(base, key, prior => ({ ...prior, signals: null }));

    await bridge.handle("experience", { ...base, hook_event_name: "Stop", scenario_key: "coding.explicit-legacy" });

    const finalized = (await bridge.journal.find(base))!;
    assert.equal(finalized.scenario_key, "coding.explicit-legacy");
    assert.deepEqual(finalized.signals, []);
    assert.equal(typeof finalized.closed_at, "string");
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
    assert.equal(((f.store.list("workflow_evolution_observation", 10)[0]!.source as JsonObject).session_id), undefined);
  } finally { await dispose(f); }
});

test("project Experience scenario catalog uses exact mappings and leaves unmapped or ambiguous tasks unclassified", async () => {
  const f = await fixture();
  try {
    const projectId = codexProjectScope(f.root)!.id.replace(/^project:/u, "");
    const experienceDir = localExperienceDir(f);
    const catalogPath = join(experienceDir, "experience-scenarios.json");
    await writeFile(catalogPath, JSON.stringify({
      schema: "craft.experience-scenario-catalog.v1",
      scenarios: [{ scenario_key: "coding.test-failure-recovery", verification_commands: ["pnpm test:focused"] }],
    }));
    assert.equal(existsSync(join(f.store.paths.experienceDir, "projects", projectId, "experience-scenarios.json")), false);
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "catalog-session" };
    for (const turn_id of ["one", "two"]) {
      const session_id = `catalog-${turn_id}`;
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "UserPromptSubmit", prompt: "make a verified project change" });
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "PostToolUse", tool_name: "Edit" });
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:focused" }, tool_response: { exit_code: 0 } });
      const journal = (await bridge.journal.find({ ...base, session_id, turn_id }))!;
      assert.deepEqual((journal.signals as JsonObject[]).map(item => ({ kind: item.kind, outcome: item.outcome, scenario_key: item.scenario_key })), [
        { kind: "edit", outcome: "unknown", scenario_key: undefined }, { kind: "verification", outcome: "passed", scenario_key: "coding.test-failure-recovery" },
      ]);
      assert.equal(journal.scenario_key, "coding.test-failure-recovery");
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "Stop" });
    }
    const observations = f.store.list("workflow_evolution_observation", 10);
    assert.equal(observations.length, 2);
    assert.equal(observations[0]!.scenario_key, observations[1]!.scenario_key);
    assert.match(String(observations[0]!.scenario_key), /^scenario:/u);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
    await bridge.handle("experience", { ...base, turn_id: "unmatched", hook_event_name: "UserPromptSubmit", prompt: "make another verified project change" });
    await bridge.handle("experience", { ...base, turn_id: "unmatched", hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, turn_id: "unmatched", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    const unmatched = (await bridge.journal.find({ ...base, turn_id: "unmatched" }))!;
    assert.equal(unmatched.scenario_key, null);
    await bridge.handle("experience", { ...base, turn_id: "unmatched", hook_event_name: "Stop" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 3);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
    await writeFile(catalogPath, JSON.stringify({
      schema: "craft.experience-scenario-catalog.v1",
      scenarios: [
        { scenario_key: "coding.test-failure-recovery", verification_commands: ["pnpm test:focused"] },
        { scenario_key: "coding.other", verification_commands: ["pnpm test:focused"] },
      ],
    }));
    await bridge.handle("experience", { ...base, turn_id: "ambiguous", hook_event_name: "UserPromptSubmit", prompt: "make an ambiguous project change" });
    await bridge.handle("experience", { ...base, turn_id: "ambiguous", hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, turn_id: "ambiguous", hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:focused" }, tool_response: { exit_code: 0 } });
    assert.equal((await bridge.journal.find({ ...base, turn_id: "ambiguous" }))?.scenario_key, null);
    await bridge.handle("experience", { ...base, turn_id: "ambiguous", hook_event_name: "Stop" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 4);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
  } finally { await dispose(f); }
});

test("Experience scenario catalogs keep coarse and fine identities distinct through observations", async () => {
  const f = await fixture();
  try {
    const projectId = codexProjectScope(f.root)!.id.replace(/^project:/u, "");
    const directory = localExperienceDir(f);
    const catalogPath = join(directory, "experience-scenarios.json");
    const catalog = (fineParent: string) => ({ schema: "craft.experience-scenario-catalog.v1", scenarios: [
      { scenario_key: "engineering.change", tier: "coarse", verification_commands: [] },
      { scenario_key: "engineering.change.typescript-tests", tier: "fine", parent_scenario_key: fineParent, verification_commands: ["pnpm test:focused"] },
    ] });
    await writeFile(catalogPath, JSON.stringify(catalog("engineering.change")));
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "hierarchical-scenarios" };
    for (const turn_id of ["one", "two"]) {
      const session_id = `hierarchical-${turn_id}`;
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "UserPromptSubmit", prompt: "repair the type check" });
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "PostToolUse", tool_name: "Edit" });
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:focused" }, tool_response: { exit_code: 0 } });
      const turn = (await bridge.journal.find({ ...base, session_id, turn_id }))!;
      assert.equal(turn.scenario_key, "engineering.change.typescript-tests");
      assert.equal(turn.coarse_scenario_key, "engineering.change");
      await bridge.handle("experience", { ...base, session_id, turn_id, hook_event_name: "Stop" });
    }
    const observations = f.store.list("workflow_evolution_observation", 10);
    assert.equal(observations.length, 2);
    const signature = observations[0]!.scenario_signature as JsonObject;
    assert.equal(signature.scenario_key, "engineering.change.typescript-tests");
    assert.equal(signature.coarse_scenario_key, undefined);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);

    const rejectedCatalogs = [
      catalog("missing.parent"),
      { schema: "craft.experience-scenario-catalog.v1", scenarios: [{ scenario_key: "bad.coarse", tier: "coarse", verification_commands: ["pnpm test:focused"] }] },
      { schema: "craft.experience-scenario-catalog.v1", scenarios: [{ scenario_key: "bad.evaluation", tier: "coarse", verification_commands: [], evaluation: {} }] },
      { schema: "craft.experience-scenario-catalog.v1", scenarios: [{ scenario_key: "bad.self", tier: "fine", parent_scenario_key: "bad.self", verification_commands: ["pnpm test:focused"] }] },
      { schema: "craft.experience-scenario-catalog.v1", scenarios: [
        { scenario_key: "duplicate", verification_commands: [] }, { scenario_key: "duplicate", verification_commands: ["pnpm test:focused"] },
      ] },
      { schema: "craft.experience-scenario-catalog.v1", scenarios: [{ scenario_key: "bad.tier", tier: "middle", verification_commands: ["pnpm test:focused"] }] },
    ];
    for (const [index, invalid] of rejectedCatalogs.entries()) {
      const turn_id = `invalid-${index}`;
      await writeFile(catalogPath, JSON.stringify(invalid));
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "UserPromptSubmit", prompt: "another change" });
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "PostToolUse", tool_name: "Edit" });
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:focused" }, tool_response: { exit_code: 0 } });
      assert.equal((await bridge.journal.find({ ...base, turn_id }))?.scenario_key, null);
    }
  } finally { await dispose(f); }
});

test("Hook scenario catalog rejects malformed, linked and oversized metadata before classification", async () => {
  const f = await fixture();
  try {
    const projectId = codexProjectScope(f.root)!.id.replace(/^project:/u, "");
    const directory = localExperienceDir(f);
    const catalogPath = join(directory, "experience-scenarios.json");
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "invalid-catalogs" };
    const malformed: unknown[] = [
      null, [], { schema: "wrong", scenarios: [] }, { schema: "craft.experience-scenario-catalog.v1", scenarios: "bad" },
      { schema: "craft.experience-scenario-catalog.v1", scenarios: Array.from({ length: 65 }, (_, i) => ({ scenario_key: `scene.${i}`, verification_commands: [] })) },
      ...[null, [], {}, { scenario_key: "bad key", verification_commands: [] },
        { scenario_key: "scene.valid", verification_commands: "bad" },
        { scenario_key: "scene.valid", verification_commands: Array.from({ length: 33 }, () => "pnpm test") },
        { scenario_key: "scene.valid", verification_commands: [1] },
        { scenario_key: "scene.valid", verification_commands: ["x".repeat(501)] },
        { scenario_key: "scene.valid", verification_commands: [], verification_digests: "bad" },
        { scenario_key: "scene.valid", verification_commands: [], verification_digests: Array.from({ length: 33 }, () => "sha256:" + "a".repeat(64)) },
        { scenario_key: "scene.valid", verification_commands: [], verification_digests: ["bad"] },
        { scenario_key: "scene.valid", verification_commands: [], lifecycle: "retired" },
      ].map(scenario => ({ schema: "craft.experience-scenario-catalog.v1", scenarios: [scenario] })),
    ];
    for (const [index, value] of malformed.entries()) {
      await writeFile(catalogPath, JSON.stringify(value));
      await bridge.handle("experience", { ...base, turn_id: `invalid-${index}`, hook_event_name: "PostToolUse", tool_name: "Bash",
        tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
      const turn = (await bridge.journal.find({ ...base, turn_id: `invalid-${index}` }))!;
      assert.equal(turn.scenario_key, null);
    }
    await writeFile(catalogPath, "{");
    await bridge.handle("experience", { ...base, turn_id: "invalid-json", hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { session_id: "no-cwd", turn_id: "no-cwd", hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { ...base, turn_id: "missing-command", hook_event_name: "PostToolUse", tool_name: "Bash", tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit" });
    await unlink(catalogPath);
    await mkdir(join(directory, "outside.json"), { recursive: true });
    await linkDirectory(join(directory, "outside.json"), catalogPath);
    await bridge.handle("experience", { ...base, turn_id: "linked-catalog", hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    await unlink(catalogPath);
    await writeFile(catalogPath, " ".repeat(16_385));
    await bridge.handle("experience", { ...base, turn_id: "oversized-catalog", hook_event_name: "PostToolUse", tool_name: "Bash",
      tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });

    const turn = { cwd: f.root, session_id: "bound", turn_id: "bound-turn" };
    (await bridge.journal.bindContextReceipt(turn, { id: "context-receipt" }));
    (await bridge.journal.bindContextReceipt(turn, { id: "context-receipt" }));
    assert.equal((await bridge.journal.find(turn))?.context_receipt_id, "context-receipt");
    for (const [turn_id, session_id] of [["legacy-match", "legacy-session"], ["legacy-mismatch", "different-session"]] as const) {
      const legacyId = `codex_hook_turn_${createHash("sha256").update(JSON.stringify({ scope: codexProjectScope(f.root), turn: turn_id })).digest("hex").slice(-20)}`;
      f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .run("codex_hook_turn", legacyId, 1, JSON.stringify({ session_host: "codex", session_id, turn_id }), new Date().toISOString(), new Date().toISOString());
    }
    assert.equal((await bridge.journal.find({ cwd: f.root, session_id: "legacy-session", turn_id: "legacy-match" }))?.turn_id, "legacy-match");
    assert.equal((await bridge.journal.find({ cwd: f.root, session_id: "other-session", turn_id: "legacy-mismatch" })), null);

    const dispatch = bridge as unknown as { dispatch: () => Promise<undefined> };
    const originalDispatch = dispatch.dispatch;
    dispatch.dispatch = async () => undefined;
    try { assert.deepEqual(await bridge.handle("context", { hook_event_name: "UnknownEvent" }), {}); }
    finally { dispatch.dispatch = originalDispatch; }

    await writeFile(catalogPath, JSON.stringify({ schema: "craft.experience-scenario-catalog.v1", scenarios: [
      { scenario_key: "scene.verified", verification_commands: ["pnpm test"], lifecycle: "active" },
    ] }));
    for (const [turn_id, input] of [["tool-input-alias", { toolInput: { cmd: "pnpm test" } }], ["input-alias", { input: { script: "pnpm test" } }]] as const) {
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "PostToolUse", tool_name: "Bash", ...input, tool_response: { exit_code: 0 } });
      const aliasTurn = (await bridge.journal.find({ ...base, turn_id }))!;
      assert.equal(((aliasTurn.signals as JsonObject[])[0]!.scenario_key), "scene.verified");
    }
    for (const turn_id of ["invalid-supplied-scene", "conflicting-supplied-scene"]) {
      const input = { cwd: f.root, session_id: "finalize-scenes", turn_id };
      await bridge.handle("experience", { ...input, hook_event_name: "PostToolUse", tool_name: "Edit" });
      await bridge.handle("experience", { ...input, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
      (await bridge.journal.bindContextReceipt(input, { id: `receipt-${turn_id}` }));
    }
    const errorsBefore = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed").length;
    await bridge.handle("experience", { cwd: f.root, session_id: "finalize-scenes", turn_id: "invalid-supplied-scene", hook_event_name: "Stop", scenario_key: "bad scene" });
    await bridge.handle("experience", { cwd: f.root, session_id: "finalize-scenes", turn_id: "conflicting-supplied-scene", hook_event_name: "Stop", scenario_key: "scene.other" });
    const errorsAfter = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed").length;
    assert.equal(errorsAfter, errorsBefore + 2);
  } finally { await dispose(f); }
});

test("Experience cold start does not treat matching verifier commands as semantic scenarios", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const observe = async (session_id: string, turn_id: string, command: string) => {
      const base = { cwd: f.root, session_id, turn_id };
      await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "complete a verified project change" });
      await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
      await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command }, tool_response: { exit_code: 0 } });
      const journal = (await bridge.journal.find({ ...base, session_id, turn_id }))!;
      await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
      return journal.scenario_key;
    };
    const first = await observe("session-one", "turn-one", "pnpm test:feature-a");
    const repeated = await observe("session-two", "turn-two", "pnpm test:feature-a");
    const distinct = await observe("session-three", "turn-three", "pnpm test:feature-b");
    assert.equal(first, null);
    assert.equal(repeated, null);
    assert.equal(distinct, null);
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 3);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 0);
    const persisted = JSON.stringify([...f.store.list("codex_hook_turn", 10), ...f.store.list("workflow_evolution_observation", 10), ...f.store.list("workflow_evolution_request", 10)]);
    assert.doesNotMatch(persisted, /pnpm test:feature-[ab]/u);
  } finally { await dispose(f); }
});

test("project Experience command mapping fails closed on linked and oversized catalogs", async () => {
  const f = await fixture();
  try {
    const projectId = codexProjectScope(f.root)!.id.replace(/^project:/u, "");
    const directory = localExperienceDir(f);
    const catalogPath = join(directory, "experience-scenarios.json"), target = join(f.root, "outside-scenario-catalog.json");
    const valid = JSON.stringify({ schema: "craft.experience-scenario-catalog.v1", scenarios: [
      { scenario_key: "coding.test", verification_commands: ["pnpm test:focused"] },
    ] });
    await mkdir(target, { recursive: true });
    await linkDirectory(target, catalogPath);
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "scenario-catalog-safety" };
    for (const turn_id of ["linked", "oversized", "non-file", "malformed"]) {
      if (turn_id === "oversized") { await rm(catalogPath); await writeFile(catalogPath, "x".repeat(16_385)); }
      if (turn_id === "non-file") { await rm(catalogPath); await mkdir(catalogPath); }
      if (turn_id === "malformed") { await rm(catalogPath, { recursive: true }); await writeFile(catalogPath, "not-json"); }
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "UserPromptSubmit", prompt: "make a verified change" });
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "PostToolUse", tool_name: "Edit" });
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:focused" }, tool_response: { exit_code: 0 } });
      const journal = (await bridge.journal.find({ ...base, turn_id }))!;
      assert.equal(journal.scenario_key, null);
      assert.equal((journal.signals as JsonObject[])[1]?.scenario_key, undefined);
      await bridge.handle("experience", { ...base, turn_id, hook_event_name: "Stop" });
    }
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 0);
  } finally { await dispose(f); }
});

test("Experience ignores unverified and unrelated local tool events", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd: f.root, turn_id: "unverified", tool_name: "Bash", tool_input: { command: "echo hello" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { hook_event_name: "Stop", cwd: f.root, turn_id: "unverified" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 0);
    const sanitizer = new HookSignalSanitizer();
    assert.equal(sanitizer.signal({ tool_name: "web.run", tool_input: { query: "x" } }), null);
    assert.equal(sanitizer.signal({ tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 7 } })?.outcome, "failed");
  } finally { await dispose(f); }
});

test("MCP Host completion enters the same verified Experience proposal loop idempotently", async () => {
  const f = await fixture();
  try {
    const server = new (await import("../core/mcp.ts")).McpServer(f.service, "full");
    const context = await f.service.contextOpen({ project_root: f.root, query: "task completion", include_codebase: false, task_id: "task-one" });
    const receiptId = String((context.receipt as JsonObject).id);
    const verifierCommand = "pnpm test:feature";
    const verifierDigest = `sha256:${createHash("sha256").update(JSON.stringify(verifierCommand)).digest("hex")}`;
    const call = async (taskId: string) => server.handle({ jsonrpc: "2.0", id: taskId, method: "tools/call", params: { name: "craft_learning_cycle_finalize", arguments: { host: "mcp_host", task_id: taskId, turn_id: "turn", session_id: `session-${taskId}`, context_receipt_id: receiptId, verified: true, verification_outcome: taskId === "task-one" ? "passed" : "failed", verification_ref: `test-run:${taskId}`, scenario_key: "coding.feature-implementation", scenario_definition: { summary: "实现功能并验证改动", applies_when: "项目代码发生变化且需要运行验收", excludes: "只读咨询或纯文档任务" }, coarse_scenario_key: "engineering.code-change", scenario_verifier_digest: verifierDigest } } }) as Promise<any>;
    const first = await call("task-one"); assert.equal(first.result.structuredContent.status, "observed");
    const replay = await call("task-one"); assert.equal(replay.result.structuredContent.idempotent, true);
    const second = await call("task-two"); assert.equal(second.result.structuredContent.status, "candidate_request");
    assert.equal(((second.result.structuredContent.observation as JsonObject).scenario_signature as JsonObject).coarse_scenario_key, undefined);
    assert.equal((second.result.structuredContent.scenario_catalog as JsonObject).coarse_scenario_key, "engineering.code-change");
    assert.equal((second.result.structuredContent.scenario_catalog as JsonObject).status, "active");
    assert.match(String((second.result.structuredContent.request as JsonObject).hypothesis), /实现功能并验证改动/u);
    assert.match(String((second.result.structuredContent.request as JsonObject).hypothesis), /纯文档任务/u);
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 2);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
    const taskEvidence = f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one", "session-task-two"] });
    const verifiedEvidence = taskEvidence.evidence as JsonObject[];
    assert.equal(verifiedEvidence.length, 2);
    assert.deepEqual(verifiedEvidence.map(item => item.verification_outcome).sort(), ["failed", "passed"]);
    assert.equal(verifiedEvidence.every(item => item.verified === true && item.content_stored === false && !Object.hasOwn(item, "verification_ref")), true);
    const verifiedOne = verifiedEvidence.find(item => item.session_id === "session-task-one")!;
    const receipt = f.store.get("context_resolution_receipt", String(verifiedOne.context_receipt_id));
    f.store.save("context_resolution_receipt", String(receipt.id), { ...receipt, scope: { kind: "global", id: "global" } });
    const missingProjectReceipt = f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] });
    assert.equal((missingProjectReceipt.evidence as JsonObject[]).length, 0);
    assert.equal(missingProjectReceipt.excluded_unusable_receipt_count, 1);
    f.store.save("context_resolution_receipt", String(receipt.id), receipt);
    const legacyEvidence = f.store.get("evidence", String(verifiedEvidence.find(item => item.session_id === "session-task-one")!.evidence_id));
    f.store.save("evidence", String(legacyEvidence.id), { ...legacyEvidence, record_origin: "caller_asserted" });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[]).length, 0);
    f.store.save("evidence", String(legacyEvidence.id), { ...legacyEvidence, source_type: "program" });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[]).length, 0);
    f.store.save("evidence", String(legacyEvidence.id), legacyEvidence);
    f.store.save("evidence", String(legacyEvidence.id), { ...legacyEvidence, metadata: { ...(legacyEvidence.metadata as JsonObject), project_scope_id: "project:other" } });
    const mismatched = (f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[])[0]!;
    assert.equal(mismatched.verified, false);
    assert.equal(mismatched.evidence_conflict, true);
    f.store.save("evidence", String(legacyEvidence.id), legacyEvidence);
    const receiptRecord = f.store.get("context_resolution_receipt", receiptId);
    const receiptScope = receiptRecord.scope as JsonObject;
    f.store.save("context_resolution_receipt", receiptId, { ...receiptRecord, scope: { ...receiptScope, id: String(receiptScope.id).replace(/^project:/u, "") } });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[])[0]!.verified, true);
    f.store.save("context_resolution_receipt", receiptId, receiptRecord);
    const legacyMetadata = { ...(legacyEvidence.metadata as JsonObject) };
    delete legacyMetadata.verification_outcome;
    delete legacyMetadata.project_scope_id;
    f.store.save("evidence", String(legacyEvidence.id), { ...legacyEvidence, metadata: legacyMetadata });
    assert.deepEqual((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[])
      .map(item => item.verification_outcome), ["passed"], "legacy result is recovered only from its exact sanitized linked observation");
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[])[0]!.project_scope_id,
      verifiedEvidence.find(item => item.session_id === "session-task-one")!.project_scope_id);
    f.service.evidenceRecord({ evidence_id: "evidence-bad-outcome", source_type: "host_completion_signal", confidence: "bounded",
      claim: "Host reported terminal verification passed.", metadata: { provenance: "host_completion_signal", content_stored: false,
        source_session_id: "session-task-one", host: "codex", turn_id: "bad-outcome-turn", task_id: "bad-outcome-task",
        context_receipt_id: "receipt", verification_ref_digest: "digest", terminal_identity_digest: "terminal", verification_outcome: "failed" } });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[]).length, 1);
    f.service.evidenceRecord({ evidence_id: "evidence-orphan-valid-outcome", source_type: "host_completion_signal", confidence: "bounded",
      claim: "Host reported terminal verification passed.", metadata: { provenance: "host_completion_signal", content_stored: false,
        source_session_id: "session-task-one", host: "codex", turn_id: "orphan-turn", task_id: "task-one",
        context_receipt_id: "receipt", verification_ref_digest: `sha256:${"c".repeat(64)}`, terminal_identity_digest: `sha256:${"d".repeat(64)}`, verification_outcome: "passed" } });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[]).filter(item => item.verified === true).length, 1,
      "a standalone Evidence record cannot verify a task without a linked Experience observation");
    const originalEvidenceId = String(verifiedEvidence.find(item => item.session_id === "session-task-one")!.evidence_id);
    f.store.create("workflow_evolution_observation", "empty-linked-observation", { source: { kind: "host:mcp_host", id: "empty-task", session_id: "session-task-one" },
      outcome: "passed", evidence_ids: [], sanitized: true, content_stored: false });
    f.store.create("workflow_evolution_observation", "malformed-linked-observation", { source: { kind: 1, id: 1, session_id: "session-task-one" },
      outcome: "unknown", evidence_ids: [], sanitized: true, content_stored: false });
    f.store.create("workflow_evolution_observation", "non-host-linked-observation", { source: { kind: "experience", id: "orphan-task", session_id: "session-task-one" },
      outcome: "passed", evidence_ids: ["evidence-non-host"], sanitized: true, content_stored: false });
    f.service.evidenceRecord({ evidence_id: "evidence-conflicting-metadata-outcome", source_type: "host_completion_signal", confidence: "bounded",
      claim: "Host reported terminal verification failed.", metadata: { provenance: "host_completion_signal", content_stored: false,
        source_session_id: "session-task-one", host: "codex", turn_id: "conflicting-metadata-turn", task_id: "conflicting-metadata-task",
        context_receipt_id: "receipt", verification_ref_digest: "digest", terminal_identity_digest: "terminal", verification_outcome: "failed" } });
    f.store.create("workflow_evolution_observation", "conflicting-metadata-observation", { source: { kind: "host:codex", id: "conflicting-metadata-task", session_id: "session-task-one" },
      outcome: "passed", evidence_ids: ["evidence-conflicting-metadata-outcome"], sanitized: true, content_stored: false });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[]).filter(item => item.verified === true).length, 1,
      "Evidence metadata cannot override the linked Host observation outcome");
    f.store.create("workflow_evolution_observation", "conflicting-linked-observation", { source: { kind: "host:mcp_host", id: "task-one", session_id: "session-task-one" },
      outcome: "failed", evidence_ids: [originalEvidenceId], sanitized: true, content_stored: false });
    assert.equal(f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"], limit: 1 }).partial, true);
    assert.equal(f.service.learningCycleTaskEvidenceList({ session_ids: ["unmatched-session"], limit: 1 }).partial, false);
    const conflictingEvidence = f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"] }).evidence as JsonObject[];
    assert.equal(conflictingEvidence.filter(item => item.verified === true).length, 0,
      "conflicting linked outcomes cannot verify the affected task");
    assert(conflictingEvidence.some(item => item.evidence_conflict === true && item.verification_outcome === "conflict"));
    assert(conflictingEvidence.some(item => Array.isArray(item.conflicting_observation_ids) && item.conflicting_observation_ids.includes("conflicting-linked-observation")));
    const evidenceTool = await server.handle({ jsonrpc: "2.0", id: "task-evidence", method: "tools/call", params: { name: "craft_learning_cycle_task_evidence_list", arguments: { session_ids: ["session-task-one"] } } }) as any;
    assert.equal(evidenceTool.result.structuredContent.evidence.filter((item: JsonObject) => item.verified === true).length, 0);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: [] }), /bounded Host session identifiers/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: null }), /bounded Host session identifiers/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: "invalid" }), /bounded Host session identifiers/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: [""] }), /bounded Host session identifiers/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: Array.from({ length: 101 }, (_, index) => `session-${index}`) }), /bounded Host session identifiers/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: ["x".repeat(257)] }), /bounded Host session identifiers/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"], limit: 10_001 }), /limit/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"], limit: 0 }), /limit/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"], limit: 1.5 }), /limit/u);
    assert.throws(() => f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"], limit: "10" }), /limit/u);
    assert.equal(f.service.learningCycleTaskEvidenceList({ session_ids: ["session-task-one"], limit: 10 }).evidence_count, 1);
    f.service.evidenceRecord({ evidence_id: "evidence-unknown-outcome", source_type: "host_completion_signal", confidence: "bounded",
      claim: "Host reported a terminal outcome.", metadata: { provenance: "host_completion_signal", content_stored: false,
        source_session_id: "session-unknown-outcome", host: "codex", turn_id: "unknown-outcome-turn", task_id: "unknown-outcome-task",
        context_receipt_id: "receipt", verification_ref_digest: "digest", terminal_identity_digest: "terminal", verification_outcome: "unknown" } });
    assert.equal(f.service.learningCycleTaskEvidenceList({ session_ids: ["session-unknown-outcome"] }).evidence_count, 0);
    const unscopedEvidence = f.service.evidenceRecord({ evidence_id: "evidence-unscoped-host-task", source_type: "host_completion_signal", confidence: "bounded",
      claim: "Host reported terminal verification passed.", metadata: { provenance: "host_completion_signal", content_stored: false,
        source_session_id: "unscoped-session", host: "codex", turn_id: "unscoped-turn", task_id: "unscoped-task",
        context_receipt_id: "receipt", verification_ref_digest: `sha256:${"a".repeat(64)}`, terminal_identity_digest: `sha256:${"b".repeat(64)}`, verification_outcome: "passed" } });
    f.store.create("workflow_evolution_observation", "unscoped-host-observation", { source: { session_id: "unscoped-session", kind: "host:codex", id: "unscoped-task" },
      outcome: "passed", evidence_ids: [unscopedEvidence.id], sanitized: true, content_stored: false });
    assert.equal((f.service.learningCycleTaskEvidenceList({ session_ids: ["unscoped-session"] }).evidence as JsonObject[]).length, 0);
    const requestId = String((second.result.structuredContent.request as JsonObject).id);
    const trace = f.service.traceGet({ trace_id: second.result.structuredContent.trace_correlation.trace_id });
    assert((trace.events as JsonObject[]).some(event => event.event_kind === "component.call.completed" && (event.output_refs as string[]).includes(requestId)));
    assert.equal(f.store.list("memory_candidate", 100).length, 0);
    const bridge = new CodexHookBridge(f.service), hookBase = { cwd: f.root, session_id: "catalog-hook", turn_id: "catalog-hook-turn" };
    await bridge.handle("experience", { ...hookBase, hook_event_name: "UserPromptSubmit", prompt: "Implement a verified feature" });
    await bridge.handle("experience", { ...hookBase, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...hookBase, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: verifierCommand }, tool_response: { exit_code: 0 } });
    const hookTurn = (await bridge.journal.find(hookBase))!;
    assert.equal(hookTurn.scenario_key, "coding.feature-implementation");
    assert.equal(hookTurn.coarse_scenario_key, "engineering.code-change");
    const ignored = await server.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "craft_learning_cycle_finalize", arguments: { host: "mcp_host", task_id: "task-three", turn_id: "turn", context_receipt_id: receiptId, verified: false, verification_outcome: "passed", verification_ref: "test-run:three" } } }) as any;
    assert.equal(ignored.result.structuredContent.status, "ignored");
  } finally { await dispose(f); }
});

test("Stop Hook does not count an MCP-classified completion twice for the same Host turn", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), session = "shared-finalization-session", turn = "shared-finalization-turn";
    const base = { cwd: f.root, session_id: session, turn_id: turn };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Implement and verify a feature" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:feature" }, tool_response: { exit_code: 0 } });
    const journal = (await bridge.journal.find(base))!;
    const receipt = f.store.find("context_resolution_receipt", String(journal.context_receipt_id))!;
    const classified = f.service.learningCycleFinalize({ host: "codex", task_id: String(receipt.task_id ?? "model-task"), turn_id: turn,
      context_receipt_id: String(journal.context_receipt_id), verified: true, verification_outcome: "passed", verification_ref: "model-verifier-receipt",
      scenario_key: "engineering.feature-verification", scenario_definition: { summary: "实现并验证功能", applies_when: "项目功能代码发生变化并通过目标验证", excludes: "只读咨询或纯文档变更" } });
    assert.equal(classified.status, "observed");
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
    await bridge.handle("experience", { ...base, hook_event_name: "Stop", scenario_key: "engineering.feature-verification" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 0);
    const observation = f.store.list("workflow_evolution_observation", 10)[0]!;
    assert.equal(observation.source && (observation.source as JsonObject).id, String(receipt.task_id ?? "model-task"));
    assert.match(String((observation.scenario_signature as JsonObject).scenario_key), /engineering\.feature-verification/u);
    assert(f.store.list("activation_proof_receipt", 100).some(proof => proof.event === "Stop" && proof.component === "experience" && proof.turn_id === turn && proof.observation_written === true));
  } finally { await dispose(f); }
});

test("Stop Hook rejects a second terminal outcome for a turn already finalized by MCP", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), session = "conflicting-finalization-session", turn = "conflicting-finalization-turn";
    const base = { cwd: f.root, session_id: session, turn_id: turn };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Implement and verify a feature" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:feature" }, tool_response: { exit_code: 0 } });
    const journal = (await bridge.journal.find(base))!;
    const receipt = f.store.find("context_resolution_receipt", String(journal.context_receipt_id))!;
    f.service.learningCycleFinalize({ host: "codex", task_id: String(receipt.task_id ?? "model-task"), turn_id: turn,
      context_receipt_id: String(journal.context_receipt_id), verified: true, verification_outcome: "failed", verification_ref: "mismatched-model-outcome" });
    await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
    assert(f.store.events("codex-hook").some(event => event.event_type === "codex_hook.failed"),
      "the conflicting terminal outcome must leave a failure event instead of a second Observation");
  } finally { await dispose(f); }
});

test("Stop Hook recovers a terminal signal when its matching completion Evidence has no Observation", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), session = "orphan-completion-session", turn = "orphan-completion-turn";
    const base = { cwd: f.root, session_id: session, turn_id: turn };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Implement and verify a feature" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:feature" }, tool_response: { exit_code: 0 } });
    const journal = (await bridge.journal.find(base))!;
    f.service.evidenceRecord({ evidence_id: "orphan-host-completion", source_type: "host_completion_signal", confidence: "bounded",
      claim: "Host reported terminal verification passed.", locator: `context-receipt:${journal.context_receipt_id}`,
      metadata: { provenance: "host_completion_signal", host: "codex", turn_id: turn, context_receipt_id: journal.context_receipt_id, content_stored: false } });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 0);
    await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
  } finally { await dispose(f); }
});

test("MCP learning completion rejects unbound, malformed, or unverified terminal signals", async () => {
  const f = await fixture();
  try {
    const { McpServer } = await import("../core/mcp.ts");
    const server = new McpServer(f.service, "full");
    const context = await f.service.contextOpen({ project_root: f.root, query: "completion", include_codebase: false });
    const receiptId = String((context.receipt as JsonObject).id);
    const base = { host: "mcp_host", task_id: "task", turn_id: "turn", context_receipt_id: receiptId, verified: true, verification_outcome: "passed", verification_ref: "test:verified", scenario_key: "coding.feature-implementation" };
    const call = (args: JsonObject) => server.handle({ jsonrpc: "2.0", id: "invalid", method: "tools/call", params: { name: "craft_learning_cycle_finalize", arguments: args } }) as Promise<any>;
    assert.throws(() => f.service.learningCycleFinalize({ ...base, session_id: `session-${"x".repeat(257)}` }), /bounded Host session identifier/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, session_id: "bad\nsession" }), /bounded Host session identifier/u);
    assert.equal((await call({ ...base, context_receipt_id: String((context.pack_receipt as JsonObject).id), verified: false })).result.structuredContent.status, "ignored");
    for (const args of [{ ...base, host: "MCP" }, { ...base, verification_outcome: "unknown" }, { ...base, context_receipt_id: "missing" }, { ...base, verified: false }]) {
      const result = await call(args); assert.equal(result.result.isError, args.verified === false ? false : true);
    }
    for (const key of ["host", "task_id", "turn_id", "context_receipt_id", "verification_outcome", "verification_ref"]) {
      const result = await call({ ...base, [key]: " " }); assert.equal(result.result.isError, true, key);
    }
    f.store.create("context_resolution_receipt", "missing-scope", { scope: null });
    assert.equal((await call({ ...base, context_receipt_id: "missing-scope" })).result.isError, true);
    f.store.create("context_resolution_receipt", "invalid-scope", { scope: { kind: "project" } });
    assert.equal((await call({ ...base, context_receipt_id: "invalid-scope" })).result.isError, true);
    f.store.create("context_resolution_receipt", "task-bound", { scope: { kind: "project", id: "project" }, task_id: "owner-task" });
    assert.equal((await call({ ...base, context_receipt_id: "task-bound" })).result.isError, true);
    const failed = await call({ ...base, verification_outcome: "failed" }); assert.equal(failed.result.structuredContent.status, "observed");
  } finally { await dispose(f); }
});

test("verified Experience completion records Notes for absolute directories of observed project files", async () => {
  const f = await fixture();
  try {
    const context = await f.service.contextOpen({ project_root: f.root, query: "completion", include_codebase: false });
    const receiptId = String((context.receipt as JsonObject).id);
    const projectScope = `project:${String(((context.receipt as JsonObject).scope as JsonObject).id).replace(/^project:/u, "")}`;
    f.service.craftNotesCreateDevice({ id: "local", note: "Fixture local device authored for Notes lifecycle test" });

    f.service.learningCycleFinalize({ host: "codex", session_id: "notes-session", task_id: "notes-task", turn_id: "notes-turn",
      context_receipt_id: receiptId, verified: true, verification_outcome: "passed", verification_ref: "test:notes",
      project_root: f.root, observed_paths: ["src/validation.ts", "src/lib/helper.ts", "../outside.ts", "/outside.ts", "src\\outside.ts", null] });

    const usage = f.store.list("craft_note_usage", 20, item => item.session_id === "notes-session");
    assert.deepEqual(usage.map(item => item.subject_key).sort(), [
      `local:${join(f.root, "src")}`, `local:${join(f.root, "src", "lib")}`,
    ]);
    assert(usage.every(item => item.subject_type === "directory"));
    assert(usage.every(item => item.project_id === undefined || item.project_id === projectScope.slice("project:".length)));
    assert(usage.every(item => (item.evidence_ref as JsonObject).kind === "evidence"
      && typeof (item.evidence_ref as JsonObject).version === "number"));
    assert(usage.every(item => (item.source_lineage as JsonObject[])[0]?.origin === "live_hook"
      && (item.source_lineage as JsonObject[])[0]?.session_id === "notes-session"));
  } finally { await dispose(f); }
});

test("MCP completion keeps unclassified task observations out of cross-task Experience candidates", async () => {
  const f = await fixture();
  try {
    const context = await f.service.contextOpen({ project_root: f.root, query: "completion", include_codebase: false });
    const base = { host: "mcp_host", turn_id: "turn", context_receipt_id: String((context.receipt as JsonObject).id), verified: true, verification_outcome: "passed", verification_ref: "test:verified" };
    const completionScope = (context.receipt as JsonObject).scope as JsonObject;
    const completionProjectScope = `project:${String(completionScope.id).replace(/^project:/u, "")}`;
    assert.deepEqual(f.service.experienceScenarioList({ scope: completionProjectScope, project_root: f.root }), { scope: completionProjectScope, catalog_version: 0, scenarios: [] });
    assert.equal(f.service.experienceScenarioList({ scope_kind: "project", scope_id: String(completionScope.id).replace(/^project:/u, ""), project_root: f.root }).catalog_version, 0);
    assert.throws(() => f.service.experienceScenarioList({ scope: "global" }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioList({ scope_kind: "project" }), /explicit project scope/u);
    const first = f.service.learningCycleFinalize({ ...base, task_id: "one" });
    const second = f.service.learningCycleFinalize({ ...base, task_id: "two" });
    assert.equal(first.status, "observed"); assert.equal(first.next_action, "stable_scenario_key_required_for_cross_task_learning");
    assert.equal(second.status, "observed"); assert.equal(second.request, null);
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 2);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 0);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "bad", scenario_key: "feature implementation" }), /bounded stable identifier/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "orphan-coarse", coarse_scenario_key: "engineering" }), /requires scenario_key/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "bad-coarse", scenario_key: "engineering.tests", coarse_scenario_key: "bad scene" }), /bounded stable identifier/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "bad-verifier-digest", scenario_verifier_digest: "bad" }), /SHA-256 digest/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "bad-definition", scenario_key: "engineering.tests", scenario_definition: null }), /definition is invalid/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "orphan-definition", scenario_key: "engineering.tests",
      coarse_scenario_definition: { summary: "x", applies_when: "x", excludes: "x" } }), /requires coarse_scenario_key/u);
    const classified = f.service.learningCycleFinalize({ ...base, task_id: "classified", scenario_key: "engineering.tests", coarse_scenario_key: "engineering",
      scenario_definition: { summary: "项目测试", applies_when: "项目变更通过测试验证", excludes: "仅写文档" },
      coarse_scenario_definition: { summary: "项目工程交付", applies_when: "项目工程变更经过验收", excludes: "只读咨询" } });
    assert.equal((classified.observation as JsonObject).scenario_signature && ((classified.observation as JsonObject).scenario_signature as JsonObject).coarse_scenario_key, undefined);
    const experienceMcp = new (await import("../core/mcp.ts")).McpServer(f.service, "component-experience");
    const experienceTools = await experienceMcp.handle({ jsonrpc: "2.0", id: "experience-tools", method: "tools/list" });
    assert(((experienceTools?.result as JsonObject).tools as JsonObject[]).some(tool => tool.name === "craft_experience_scenario_retire"),
      "Experience advanced surface must expose scenario retirement");
    assert(((experienceTools?.result as JsonObject).tools as JsonObject[]).some(tool => tool.name === "craft_experience_scenario_migration_propose"),
      "Experience advanced surface must expose taxonomy migrations");
    const experienceDaily = new (await import("../core/mcp.ts")).McpServer(f.service, "component-experience-daily");
    const experienceDailyTools = await experienceDaily.handle({ jsonrpc: "2.0", id: "experience-daily-tools", method: "tools/list" });
    const dailyNames = ((experienceDailyTools?.result as JsonObject).tools as JsonObject[]).map(tool => tool.name);
    assert(dailyNames.includes("craft_experience_scenario_migration_propose"));
    assert(!dailyNames.includes("craft_experience_scenario_retire"));
    const migrationBefore = f.service.experienceScenarioList({ scope: completionProjectScope });
    assert.throws(() => f.service.experienceScenarioMigrationPropose({ scope: completionProjectScope, project_root: f.root,
      mode: "merge", source_keys: ["missing.one", "missing.two"], targets: [{ scenario_key: "merged" }],
      expected_catalog_version: migrationBefore.catalog_version, request_id: "merge-missing-v1", reason: "exercise registered root" }), /source|scenario|migration/iu);
    const migration = await experienceMcp.handle({ jsonrpc: "2.0", id: "experience-split-propose", method: "tools/call", params: {
      name: "craft_experience_scenario_migration_propose", arguments: { scope: completionProjectScope, mode: "split",
        source_keys: ["engineering.tests"], targets: [
          { scenario_key: "engineering.tests.unit", definition: { summary: "单元测试", applies_when: "改动由目标单元测试验证", excludes: "集成验收" } },
          { scenario_key: "engineering.tests.integration", definition: { summary: "集成测试", applies_when: "改动由跨模块集成验证", excludes: "单元级验证" } },
        ], expected_catalog_version: migrationBefore.catalog_version, request_id: "split-tests-v1", reason: "distinct acceptance paths" } } });
    assert.equal((migration?.result as JsonObject).isError, false, JSON.stringify(migration?.result));
    const migrationResult = (migration?.result as JsonObject).structuredContent as JsonObject;
    assert.equal(migrationResult.status, "candidate");
    assert.equal(f.service.experienceScenarioList({ scope: completionProjectScope }).catalog_version, Number(migrationBefore.catalog_version) + 1);
    assert(f.store.list("trace_event", 10_000, event => event.operation_id === "craft_experience_scenario_migration_propose"
      && event.event_kind === "component.call.completed").length > 0, "taxonomy proposal must have a component Trace");
    const experienceCatalog = f.service.experienceScenarioList({ scope: completionProjectScope });
    assert.throws(() => f.service.experienceScenarioRetire({ scope: "global", scenario_key: "x", expected_catalog_version: 0, request_id: "bad-scope", reason: "x" }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioRetire({ scope_kind: "project", expected_catalog_version: 0, request_id: "incomplete-scope", reason: "x" }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioRetire({ scope_kind: "project", scope_id: "project", expected_catalog_version: 0, request_id: "missing-key", reason: "x" }), /request is invalid/u);
    assert.throws(() => f.service.experienceScenarioRetire({ scope: completionProjectScope, scenario_key: "x", expected_catalog_version: -1, request_id: "bad-version", reason: "x" }), /non-negative integer/u);
    assert.throws(() => f.service.experienceScenarioRetire({ scope: completionProjectScope, scenario_key: "x", expected_catalog_version: 0, request_id: " ", reason: "x" }), /must not be empty/u);
    assert.throws(() => f.service.experienceScenarioMigrationPropose({ scope: "global", source_keys: [], targets: [] }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioMigrationPropose({ scope_kind: "project", source_keys: [], targets: [] }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioMigrationPropose({ scope: completionProjectScope, source_keys: "x", targets: [] }), /must be arrays/u);
    assert.throws(() => f.service.experienceScenarioMigrationPropose({ scope_kind: "project", scope_id: "project", mode: "split", source_keys: [], targets: [] }), /proposal is invalid/u);
    const retiredSignature = { schema: "craft.scenario-signature.v1", project: completionScope, scenario_key: "engineering.tests" };
    const routeableProcedure = f.store.create("experience_procedure", "routeable-retired-scene", { scope: completionProjectScope,
      lifecycle: "routeable", routeable: true, scenario_signature: retiredSignature, definition_digest: "sha256:procedure" });
    f.store.create("experience_release", String(routeableProcedure.id), { record_version: routeableProcedure.version,
      status: "active", definition_digest: "sha256:procedure" });
    const pendingProcedure = f.store.create("experience_procedure", "candidate-retired-scene", { scope: completionProjectScope,
      lifecycle: "candidate", routeable: false, scenario_signature: retiredSignature, definition_digest: "sha256:candidate" });
    const pendingDispatch = f.service.experienceLearningEvaluationDispatch({ procedure_id: pendingProcedure.id }).dispatch as JsonObject;
    assert.equal(activeProcedure(f.store, String(routeableProcedure.id))?.id, routeableProcedure.id);
    const retired = await experienceMcp.handle({ jsonrpc: "2.0", id: "experience-retire", method: "tools/call", params: { name: "craft_experience_scenario_retire",
      arguments: { scope: completionProjectScope, scenario_key: "engineering.tests", expected_catalog_version: experienceCatalog.catalog_version,
        request_id: "retire-tests-v1", reason: "scenario definition is obsolete" } } });
    assert.equal((retired?.result as JsonObject).isError, false, JSON.stringify(retired?.result));
    const retirementResult = (retired?.result as JsonObject).structuredContent as JsonObject;
    assert.equal(retirementResult.status, "retired");
    assert.equal(retirementResult.revoked_procedure_count, 2);
    assert.equal(retirementResult.cancelled_dispatch_count, 1);
    const retirementEvents = f.store.list("trace_event", 10_000, event => event.operation_id === "craft_experience_scenario_retire");
    assert(retirementEvents.some(event => event.event_kind === "component.call.completed"),
      "scenario retirement must remain visible in the component Trace");
    assert.equal(activeProcedure(f.store, String(routeableProcedure.id)), null, "retired scenarios must leave the current Experience release path");
    assert.equal(f.store.find("experience_release", String(routeableProcedure.id))?.status, "revoked");
    assert.equal(f.store.get("experience_procedure", String(pendingProcedure.id)).lifecycle, "rolled_back");
    assert.equal(f.store.get("experience_evaluation_dispatch", String(pendingDispatch.id)).status, "cancelled");
    const retirementReplay = f.service.experienceScenarioRetire({ scope: completionProjectScope, project_root: f.root, scenario_key: "engineering.tests",
      expected_catalog_version: experienceCatalog.catalog_version, request_id: "retire-tests-v1", reason: "scenario definition is obsolete" });
    assert.equal(retirementReplay.idempotent, true);
    assert.equal(retirementReplay.revoked_procedure_count, 0);
    assert.equal(retirementReplay.cancelled_dispatch_count, 0);
    assert.throws(() => f.service.experienceLearningEvaluationDispatch({ procedure_id: pendingProcedure.id }), /scenario is retired/u);
    assert.throws(() => f.service.experienceLearningEvaluationResult({ dispatch_id: pendingDispatch.id, evidence_ids: ["unused"] }), /already resolved/u);
    f.store.create("workflow_evolution_request", "retired-scene-request", { scenario_key: "scenario:retired",
      scenario_signature: retiredSignature, procedure_kind: "workflow", observation_refs: [], output_contract_ref: "acceptance:retired" });
    assert.throws(() => f.service.workflowEvolutionProposalSubmit({ request_id: "retired-scene-request" }), /scenario is retired/u);
    const afterRetirement = f.service.learningCycleFinalize({ ...base, task_id: "retired-scene-task", scenario_key: "engineering.tests" });
    assert.equal(afterRetirement.status, "observed");
    assert.equal(afterRetirement.next_action, "stable_scenario_key_required_for_cross_task_learning");
    assert.equal(((afterRetirement.observation as JsonObject).scenario_signature as JsonObject).source, "legacy_scenario_key",
      "retired Experience scenes must retain only the unclassified legacy digest");
    const fineOnly = f.service.learningCycleFinalize({ ...base, session_id: "parent-late-session-one", task_id: "parent-late-one", scenario_key: "engineering.parent-late" });
    const sameTaskParentAdded = f.service.learningCycleFinalize({ ...base, session_id: "parent-late-session-one", task_id: "parent-late-one", scenario_key: "engineering.parent-late", coarse_scenario_key: "engineering" });
    assert.equal(sameTaskParentAdded.idempotent, true);
    assert.equal((sameTaskParentAdded.observation as JsonObject).id, (fineOnly.observation as JsonObject).id);
    assert.equal((sameTaskParentAdded.scenario_catalog as JsonObject).coarse_scenario_key, "engineering");
    const parentAdded = f.service.learningCycleFinalize({ ...base, session_id: "parent-late-session-two", task_id: "parent-late-two", scenario_key: "engineering.parent-late", coarse_scenario_key: "engineering" });
    assert.equal(parentAdded.status, "candidate_request");
    assert.equal((fineOnly.observation as JsonObject).scenario_key, (parentAdded.observation as JsonObject).scenario_key);
    assert.equal((fineOnly.observation as JsonObject).scenario_signature && ((fineOnly.observation as JsonObject).scenario_signature as JsonObject).coarse_scenario_key, undefined);
    assert.equal((parentAdded.scenario_catalog as JsonObject).coarse_scenario_key, "engineering");
    f.store.create("context_resolution_receipt", "user-bound", { scope: { kind: "user", id: "user-a" }, task_id: "user-task" });
    const userScope = f.service.learningCycleFinalize({ ...base, context_receipt_id: "user-bound", task_id: "user-task", scenario_key: "personal.workflow" });
    assert.equal(userScope.scenario_catalog, null);
  } finally { await dispose(f); }
});

test("Host scene classification refines the same terminal observation before independent tasks accumulate", async () => {
  const f = await fixture();
  try {
    const context = await f.service.contextOpen({ project_root: f.root, query: "verified feature work", include_codebase: false });
    const base = { host: "mcp_host", session_id: "refine-session-one", turn_id: "refine-turn-1", context_receipt_id: String((context.receipt as JsonObject).id), verified: true,
      verification_outcome: "passed", verification_ref: "test:verified" };
    const unclassified = f.service.learningCycleFinalize({ ...base, task_id: "refine-task-1" });
    const original = unclassified.observation as JsonObject;
    assert.equal((original.scenario_signature as JsonObject).source, "unclassified");
    const originalSource = original.source as JsonObject;
    const completionEvidenceId = String((original.evidence_ids as string[])[0]);
    const completionEvidence = f.store.get("evidence", completionEvidenceId);
    const legacyEvidenceMetadata = { ...(completionEvidence.metadata as JsonObject) };
    delete legacyEvidenceMetadata.terminal_identity_digest;
    f.store.save("evidence", completionEvidenceId, { ...completionEvidence, metadata: legacyEvidenceMetadata });
    const legacyEvidence = f.service.evidenceRecord({ evidence_id: "legacy-refinement-evidence", source_type: "program", confidence: "confirmed", claim: "legacy observation evidence" });
    f.store.create("workflow_evolution_observation", "legacy-refinement", { scenario_key: "unclassified:legacy-refinement",
      scenario_signature: { schema: "craft.scenario-signature.v1", source: "unclassified" },
      source: { kind: "host:mcp_host", id: "legacy-refinement-task", digest: "legacy-refinement-digest", session_id: "legacy-refinement-session", scope: originalSource.scope },
      outcome: "passed", evidence_ids: [legacyEvidence.id], sanitized: true, content_stored: false, lifecycle: "accepted", identity_digest: "legacy" });
    const legacyRefinement = f.service.workflowEvolutionObserve({ observation_id: "legacy-refinement", scenario_key: "scenario:legacy-refinement",
      source_kind: "host:mcp_host", source_id: "legacy-refinement-task", source_session_id: "legacy-refinement-session", source_digest: "legacy-refinement-digest", outcome: "passed", scope: originalSource.scope,
      scenario_signature: { schema: "craft.scenario-signature.v1", scenario_key: "engineering.tests" }, evidence_ids: [legacyEvidence.id],
      sanitized: true, content_stored: false });
    assert.equal(legacyRefinement.refined, true);
    assert.throws(() => f.service.workflowEvolutionObserve({ observation_id: original.id, scenario_key: "scenario:missing-classification",
      source_kind: originalSource.kind, source_id: originalSource.id, source_digest: originalSource.digest, outcome: "passed", scope: originalSource.scope,
      evidence_ids: original.evidence_ids, sanitized: true, content_stored: false }), /idempotency conflict/u);
    assert.throws(() => f.service.workflowEvolutionObserve({ observation_id: original.id, scenario_key: "scenario:still-unclassified",
      source_kind: originalSource.kind, source_id: originalSource.id, source_digest: originalSource.digest, outcome: "passed", scope: originalSource.scope,
      scenario_signature: { schema: "craft.scenario-signature.v1", source: "unclassified" }, evidence_ids: original.evidence_ids,
      sanitized: true, content_stored: false }), /idempotency conflict/u);
    assert.throws(() => f.service.workflowEvolutionObserve({ observation_id: original.id, scenario_key: "scenario:rejected-refinement",
      source_kind: originalSource.kind, source_id: originalSource.id, source_digest: originalSource.digest, outcome: "failed", scope: originalSource.scope,
      scenario_signature: { schema: "craft.scenario-signature.v1", scenario_key: "engineering.tests" }, evidence_ids: original.evidence_ids,
      sanitized: true, content_stored: false }), /idempotency conflict/u);
    const verifiedInput = { observation_id: "verification-refinement", scenario_key: "unclassified:verification-refinement",
      source_kind: "host:mcp_host", source_id: "verification-refinement-task", source_session_id: "verification-refinement-session", source_digest: "verification-refinement-digest", outcome: "passed",
      scope: `project:${String(((context.receipt as JsonObject).scope as JsonObject).id)}`, scenario_signature: { schema: "craft.scenario-signature.v1", source: "unclassified" },
      evidence_ids: [String(f.service.evidenceRecord({ evidence_id: "verification-refinement-evidence", source_type: "program", confidence: "confirmed", claim: "verification refinement evidence" }).id)],
      failure_type: "verified-run", verification: { contract_ref: "acceptance:test", workspace_revision: "revision:test",
        evidence_digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", producer: "test", started_at: "2026-10-17T00:00:00.000Z",
        completed_at: "2026-10-17T00:00:01.000Z", exit_code: 0 }, sanitized: true, content_stored: false };
    f.service.workflowEvolutionObserve(verifiedInput);
    const verifiedRefinement = f.service.workflowEvolutionObserve({ ...verifiedInput, scenario_key: "scenario:verification-refinement",
      scenario_signature: { schema: "craft.scenario-signature.v1", scenario_key: "engineering.tests" } });
    assert.equal(verifiedRefinement.refined, true);
    const classified = f.service.learningCycleFinalize({ ...base, task_id: "host-skill-generated-task-id", scenario_key: "engineering.tests",
      scenario_definition: { summary: "工程测试", applies_when: "工程改动通过自动化测试验证", excludes: "仅写文档" } });
    const upgraded = classified.observation as JsonObject;
    assert.equal(upgraded.id, original.id);
    assert.equal(upgraded.version, Number(original.version) + 1);
    assert.equal((upgraded.scenario_signature as JsonObject).scenario_key, "engineering.tests");
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 3);
    assert.equal(f.store.list("evidence", 10, item => (item.metadata as JsonObject | undefined)?.provenance === "host_completion_signal").length, 1);
    const replay = f.service.learningCycleFinalize({ ...base, task_id: "refine-task-1", scenario_key: "engineering.tests" });
    assert.equal((replay.observation as JsonObject).id, original.id);
    assert.equal(replay.idempotent, true);
    assert.throws(() => f.service.learningCycleFinalize({ ...base, task_id: "refine-task-1", scenario_key: "engineering.build" }), /idempotency conflict/u);
    const independent = f.service.learningCycleFinalize({ ...base, session_id: "refine-session-two", turn_id: "refine-turn-2", task_id: "refine-task-2", scenario_key: "engineering.tests" });
    assert.equal(independent.status, "candidate_request");
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 4);
  } finally { await dispose(f); }
});

test("verified repeated tasks create a pinned distillation ticket readable through the Experience request tool", async () => {
  const f = await fixture();
  try {
    f.store.create("evaluation_model_profile", "experience-distiller", { provider: "qwen", model: "qwen-plus", lifecycle: "active",
      purposes: ["workflow_evolution"], network_execution_enabled: false, identity_digest: "profile-digest" });
    const context = await f.service.contextOpen({ project_root: f.root, query: "verified work", include_codebase: false });
    const base = { host: "mcp_host", session_id: "distill-session-one", turn_id: "turn", context_receipt_id: String((context.receipt as JsonObject).id), verified: true,
      verification_outcome: "passed", verification_ref: "test:verification", scenario_key: "coding.distillation" };
    f.service.learningCycleFinalize({ ...base, task_id: "first" });
    const finalized = f.service.learningCycleFinalize({ ...base, session_id: "distill-session-two", task_id: "second" });
    assert.equal(finalized.status, "candidate_request");
    const ticket = finalized.model_ticket as JsonObject;
    assert.equal(ticket.status, "needs_enablement");
    f.store.save("evaluation_model_ticket", String(ticket.id), { ...ticket, next_action: null });
    const replay = f.service.learningCycleFinalize({ ...base, session_id: "distill-session-two", task_id: "second" });
    assert.equal(replay.status, "candidate_request"); assert.equal(replay.idempotent, true);
    assert.equal(replay.distillation_mode, "current_host_model");
    assert.equal(replay.next_action, "current_host_model_reads_pinned_request_submits_candidate_then_runs_ordered_evaluation_gates");
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
    const materials = f.service.learningCycleRequestGet({ request_id: String((finalized.request as JsonObject).id) });
    assert.equal((materials.observations as JsonObject[]).length, 2);
    assert.equal(materials.content_stored, false);
    assert.equal(materials.execution_authority, false);
    assert.equal((materials.observations as JsonObject[]).some(item => "verification_ref" in item), false);
    assert.throws(() => f.service.learningCycleRequestGet({ request_id: " " }), /request_id must not be empty/u);
    f.store.create("workflow_evolution_request", "empty-learning-request", { observation_refs: null });
    assert.deepEqual(f.service.learningCycleRequestGet({ request_id: "empty-learning-request" }).observations, []);
    const submitted = f.service.workflowEvolutionProposalSubmit({ request_id: String((finalized.request as JsonObject).id), workflow_id: "distilled-workflow",
      name: "Verified completion", description: "Check the terminal verifier.", inputs: [], steps: [{ id: "verify", type: "assertion" }] });
    assert.equal((submitted.procedure as JsonObject).lifecycle, "candidate");
    const afterSubmission = f.service.learningCycleFinalize({ ...base, session_id: "distill-session-two", task_id: "second" });
    assert.equal(afterSubmission.status, "candidate_submitted"); assert.equal(afterSubmission.idempotent, true);
  } finally { await dispose(f); }
});

test("a Workflow is automatically verified after two independent task completions pass its exact Workflow Trial", async () => {
  const f = await fixture();
  try {
    const scene = "coding.workflow-promotion";
    const definition = { summary: "Run and verify a Workflow", applies_when: "A repeatable project task has a terminal verifier", excludes: "Advice without an executed Workflow" };
    const finalize = async (taskId: string, sessionId: string, turnId: string, workflowId?: string) => {
      const context = await f.service.contextOpen({ project_root: f.root, query: "run workflow", include_codebase: false, task_id: taskId });
      if (workflowId) f.service.workflowTrialRun({ task_id: taskId, workflow_id: workflowId, inputs: {}, project_root: f.root });
      return f.service.learningCycleFinalize({ host: "mcp_host", task_id: taskId, session_id: sessionId, turn_id: turnId,
        context_receipt_id: String((context.receipt as JsonObject).id), verified: true, verification_outcome: "passed",
        verification_ref: `test:${turnId}`, scenario_key: scene, scenario_definition: definition });
    };
    await finalize("workflow-source-one", "workflow-source-session-one", "workflow-source-turn-one");
    const distilled = await finalize("workflow-source-two", "workflow-source-session-two", "workflow-source-turn-two");
    assert.equal(distilled.status, "candidate_request");
    const submitted = f.service.workflowEvolutionProposalSubmit({ request_id: String((distilled.request as JsonObject).id), workflow_id: "auto-promoted-workflow",
      name: "Auto-promoted Workflow", description: "A repeatable verified workflow", inputs: [], steps: [{ id: "verify", type: "assertion", evaluator: "file_exists", path: "missing-workflow-fixture", expected: false }] });
    let candidate = f.service.workflowTransition({ workflow_id: String((submitted.workflow as JsonObject).id), target: "candidate", reason: "ready for real task trials" });
    assert.equal(candidate.lifecycle, "candidate");

    const ambiguousTask = f.service.taskOpen({ title: "Run workflow twice", goal: "Verify ambiguous trials" }).task as JsonObject;
    const ambiguousId = String(ambiguousTask.id);
    const trialArgs = { task_id: ambiguousId, workflow_id: String(candidate.id), inputs: {}, project_root: f.root };
    assert.equal((f.service.workflowTrialRun(trialArgs).outcome as JsonObject).verdict, "passed");
    await writeFile(join(f.root, "missing-workflow-fixture"), "present");
    assert.equal((f.service.workflowTrialRun(trialArgs).outcome as JsonObject).verdict, "failed");
    await unlink(join(f.root, "missing-workflow-fixture"));
    await finalize(ambiguousId, "workflow-ambiguous-session", "workflow-ambiguous-turn");
    assert.equal(f.store.list("workflow_task_promotion_sample", 10).length, 0);
    assert.equal(f.store.get("workflow", String(candidate.id)).lifecycle, "candidate");

    for (const [index] of [0, 1].entries()) {
      const task = f.service.taskOpen({ title: "Run workflow", goal: "Complete the repeatable verified workflow" }).task as JsonObject;
      const taskId = String(task.id);
      if (index === 1) {
        const transition = f.service.workflowTransition;
        f.service.workflowTransition = () => { throw new Error("injected transition failure"); };
        try {
          await assert.rejects(finalize(taskId, "workflow-host-session-2", "workflow-host-turn-2", String(candidate.id)), /injected transition failure/);
        } finally { f.service.workflowTransition = transition; }
        assert.equal(f.store.list("workflow_task_promotion_sample", 10).length, 2);
        assert.equal(f.store.list("workflow_task_promotion_receipt", 10).length, 0);
        assert.equal(f.store.get("workflow", String(candidate.id)).lifecycle, "candidate");
      }
      const completed = await finalize(taskId, `workflow-host-session-${index + 1}`, `workflow-host-turn-${index + 1}`, index === 1 ? undefined : String(candidate.id));
      if (index === 0) {
        assert.equal(f.store.get("workflow", String(candidate.id)).lifecycle, "candidate");
        const repeat = f.service.taskOpen({ title: "Repeat workflow", goal: "Verify session deduplication" }).task as JsonObject;
        await finalize(String(repeat.id), "workflow-host-session-1", "workflow-host-repeat", String(candidate.id));
        assert.equal(f.store.get("workflow", String(candidate.id)).lifecycle, "candidate");
      }
      else assert.equal(completed.status, "workflow_promoted");
    }
    candidate = f.store.get("workflow", String(candidate.id));
    assert.equal(candidate.lifecycle, "verified");
    assert.equal(f.store.list("workflow_task_promotion_sample", 10).length, 3);
    assert.equal(f.store.list("workflow_task_promotion_receipt", 10).length, 1);
    assert.equal((f.store.list("workflow_task_promotion_receipt", 10)[0]!.sample_ids as string[]).length, 2);
    assert.equal((f.store.list("workflow_task_promotion_sample", 10) as JsonObject[]).some(sample =>
      ["workflow-source-one", "workflow-source-two"].includes(String(sample.task_id))), false);
    assert.equal(f.store.list("workflow_controlled_evaluation_receipt", 10).length, 0);
  } finally { await dispose(f); }
});

test("the current Host model can distill and submit a verified request without a configured Provider Profile", async () => {
  const f = await fixture();
  try {
    const context = await f.service.contextOpen({ project_root: f.root, query: "verified repeated work", include_codebase: false });
    const base = { host: "mcp_host", session_id: "host-distill-session-one", turn_id: "turn", context_receipt_id: String((context.receipt as JsonObject).id), verified: true,
      verification_outcome: "passed", verification_ref: "test:host-distillation", scenario_key: "coding.host-distillation",
      scenario_definition: { summary: "Deliver and verify a code change", applies_when: "The project changed and its verifier completed", excludes: "Read-only advice without a verified change" } };
    assert.equal(f.service.learningCycleFinalize({ ...base, task_id: "host-first" }).status, "observed");
    const finalized = f.service.learningCycleFinalize({ ...base, session_id: "host-distill-session-two", task_id: "host-second" });
    assert.equal(finalized.status, "candidate_request");
    assert.equal(finalized.model_ticket, null);
    assert.equal(finalized.distillation_mode, "current_host_model");
    assert.equal(finalized.next_action, "current_host_model_reads_pinned_request_submits_candidate_then_runs_ordered_evaluation_gates");
    const requestId = String((finalized.request as JsonObject).id);
    const pinned = f.service.learningCycleRequestGet({ request_id: requestId });
    assert.equal((pinned.observations as JsonObject[]).length, 2);
    assert.equal(pinned.content_stored, false);
    const submitted = f.service.workflowEvolutionProposalSubmit({ request_id: requestId, workflow_id: "host-distilled-workflow",
      name: "Verified completion", description: "Run the selected terminal verifier.", inputs: [],
      steps: [{ id: "verify", type: "assertion", evaluator: "file_exists", path: "result.txt", side_effect: "read_only" }] });
    const procedure = submitted.procedure as JsonObject;
    assert.equal(procedure.lifecycle, "candidate");
    assert.equal((submitted.proposal as JsonObject).model_ticket_id, null);
    const dispatch = f.service.experienceLearningEvaluationDispatch({ procedure_id: String(procedure.id) }).dispatch as JsonObject;
    assert.equal(dispatch.stage, "shadow");
    assert.equal(f.store.count("evaluation_model_ticket"), 0);
  } finally { await dispose(f); }
});

test("Codex learning Host gets a queued gpt-6-luna Experience ticket without Craft API model configuration", async () => {
  const previousHost = process.env.CRAFT_LEARNING_MODEL_HOST;
  process.env.CRAFT_LEARNING_MODEL_HOST = "codex-cli";
  const f = await fixture();
  try {
    const context = await f.service.contextOpen({ project_root: f.root, query: "verified repeated work", include_codebase: false });
    const base = { host: "mcp_host", session_id: "codex-learning-session-one", turn_id: "codex-learning-turn", context_receipt_id: String((context.receipt as JsonObject).id),
      verified: true, verification_outcome: "passed", verification_ref: "test:codex-learning", scenario_key: "coding.codex-learning" };
    assert.equal(f.service.learningCycleFinalize({ ...base, task_id: "codex-first" }).status, "observed");
    const finalized = f.service.learningCycleFinalize({ ...base, session_id: "codex-learning-session-two", task_id: "codex-second" });
    assert.equal(finalized.status, "candidate_request");
    const ticket = finalized.model_ticket as JsonObject;
    assert.equal(ticket.status, "ready_for_adapter");
    assert.equal(ticket.purpose, "workflow_evolution");
    const profile = f.service.evaluationModelProfileGet({ profile_id: String(ticket.profile_id) }).profile as JsonObject;
    assert.equal(profile.provider, "codex-cli");
    assert.equal(profile.model, "gpt-6-luna");
    assert.equal(profile.api_key_env, "host-managed-auth-store");
    assert.equal((f.service.evaluationModelTicketList({ purpose: "workflow_evolution" }).tickets as JsonObject[]).some(item => item.id === ticket.id), true);
  } finally {
    if (previousHost === undefined) delete process.env.CRAFT_LEARNING_MODEL_HOST;
    else process.env.CRAFT_LEARNING_MODEL_HOST = previousHost;
    await dispose(f);
  }
});

test("a single configured Craft model bootstraps a bounded workflow evolution profile", async () => {
  const envName = "CRAFT_HOOK_AUTO_PROFILE_TEST_KEY";
  const previousKey = process.env[envName];
  process.env[envName] = "test-credential";
  const f = await fixture([{ id: "local-test", name: "Local test", protocol: "openai-compatible", baseUrl: "http://localhost/v1",
    model: "small-test", apiKeyEnv: envName, supportsTools: false }]);
  try {
    const context = await f.service.contextOpen({ project_root: f.root, query: "verified work", include_codebase: false });
    const base = { host: "mcp_host", session_id: "auto-profile-session-one", turn_id: "turn", context_receipt_id: String((context.receipt as JsonObject).id), verified: true,
      verification_outcome: "passed", verification_ref: "test:verification", scenario_key: "coding.auto-profile" };
    assert.equal(f.service.learningCycleFinalize({ ...base, task_id: "first" }).status, "observed");
    const finalized = f.service.learningCycleFinalize({ ...base, session_id: "auto-profile-session-two", task_id: "second" });
    assert.equal(finalized.status, "candidate_request");
    const ticket = finalized.model_ticket as JsonObject;
    assert.match(String(ticket.profile_id), /^evaluation_model_profile_auto_/u);
    assert.equal(ticket.status, "ready_for_adapter");
    const saved = f.service.evaluationModelProfileGet({ profile_id: String(ticket.profile_id) });
    const profile = saved.profile as JsonObject;
    assert.equal(profile.provider, "local-test");
    assert.equal(profile.model, "small-test");
    assert.equal(profile.network_execution_enabled, true);
    assert.equal(profile.max_attempts, 1);
    assert.equal(profile.max_output_tokens, 2_048);
  } finally {
    if (previousKey === undefined) delete process.env[envName];
    else process.env[envName] = previousKey;
    await dispose(f);
  }
});

test("Hook journal covers missing identity, updates signals, and learning records failed verification", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service); const cwd = f.root;
    await mkdir(join(cwd, "src"), { recursive: true }); await writeFile(join(cwd, "src/feature.ts"), "export const feature = true;\n");
    const sanitizer = new HookSignalSanitizer();
    const signal = sanitizer.signal({ tool_name: "Edit", tool_input: {} });
    assert(signal);
    assert.equal((await bridge.journal.record({ cwd }, signal)), null);
    assert.equal((await bridge.journal.find({ cwd })), null);
    (await bridge.journal.bindContextReceipt({ cwd }, { id: "orphan" }));
    assert.equal((await bridge.journal.find({ cwd, session_id: "missing-session" })), null);
    const first = (await bridge.journal.record({ cwd, turn_id: "duplicate" }, signal));
    assert(first);
    assert.equal((await bridge.journal.record({ cwd, turn_id: "duplicate" }, signal))?.id, first.id);
    (await bridge.journal.record({ cwd, turn_id: "no-receipt" }, signal));
    const passed = sanitizer.signal({ tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    assert(passed); (await bridge.journal.record({ cwd, turn_id: "no-receipt" }, passed));
    assert.equal(bridge.learning.finalize({ cwd, turn_id: "no-receipt" }), null);
    (await bridge.journal.bindContextReceipt({ cwd, turn_id: "orphan-without-session" }, { id: "orphan-receipt" }));
    for (const turn of ["failed-one", "failed-two"]) {
      await bridge.handle("experience", { hook_event_name: "UserPromptSubmit", cwd, session_id: turn, turn_id: turn, prompt: "Fix and verify" });
      assert.equal(typeof (await bridge.journal.find({ cwd, session_id: turn, turn_id: turn }))?.context_receipt_id, "string");
      await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id: turn, turn_id: turn, tool_name: "Edit",
        tool_input: { file_path: "src/feature.ts" } });
      await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id: turn, turn_id: turn, tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { status: "failed" } });
      await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id: turn, turn_id: turn, scenario_key: "coding.feature-implementation" });
    }
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
    const evidence = f.store.list("evidence", 10);
    assert.equal(evidence.length, 2);
    await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id: "failed-two", turn_id: "failed-two" });
    assert.equal(f.store.list("evidence", 10).length, 2);
  } finally { await dispose(f); }
});

test("Hook bridge is fail-open for unsupported events and component failures", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("knowledge", { hook_event_name: "UnknownEvent", cwd: f.root }), {});
    assert.deepEqual(await bridge.handle("knowledge", { hook_event_name: "Stop", cwd: f.root }), {});
    assert.deepEqual(await bridge.handle("experience", { hook_event_name: "UserPromptSubmit", cwd: f.root, user_prompt: "no stored context" }), {});
    const original = f.service.contextWorkingSets.resolve;
    f.service.contextWorkingSets.resolve = async () => { throw new Error("fixture failure"); };
    assert.deepEqual(await bridge.handle("knowledge", { hook_event_name: "UserPromptSubmit", cwd: f.root, prompt: "context" }), {});
    f.service.contextWorkingSets.resolve = original;
    f.service.contextWorkingSets.resolve = async () => ({ items: [{ memory_id: "stub", memory_version: 1, content: "stub" }], contributions: [{ items: "not-an-array" }], receipt: null }) as never;
    const projected = await bridge.handle("knowledge", { hook_event_name: "UserPromptSubmit", cwd: f.root, prompt: "context" });
    assert.match(String(projected.additionalContext), /"receipt_id":null/u);
    const bindingBridge = new CodexHookBridge(f.service, undefined, true);
    const withoutReceipt = await bindingBridge.handle("context", { hook_event_name: "UserPromptSubmit", cwd: f.root, session_id: "missing-receipt", turn_id: "turn", prompt: "context" });
    assert.equal(JSON.parse(String(withoutReceipt.additionalContext)).receipt_id, null);
    f.service.contextWorkingSets.resolve = async () => { throw "fixture failure"; };
    assert.deepEqual(await bridge.handle("knowledge", { hook_event_name: "UserPromptSubmit", cwd: f.root, prompt: "context" }), {});
    f.service.contextWorkingSets.resolve = original;
    assert.equal(f.store.events("codex-hook").filter((event) => event.event_type === "codex_hook.failed").length, 2);
    assert.deepEqual(await bridge.handle("knowledge", { hook_event_name: "UserPromptSubmit", prompt: "context" }), {});
  } finally { await dispose(f); }
});

test("Hook mints a fresh turn when the Host omits its native turn identifier", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service); const cwd = f.root;
    await bridge.handle("experience", { hook_event_name: "UserPromptSubmit", cwd, session_id: "native-less", prompt: "Review this change" });
    const firstTurn = String(((await hookSession(f, "native-less"))!.pending_turn_ids as string[])[0]);
    await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id: "native-less", tool_name: "Edit" });
    await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id: "native-less", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id: "native-less" });
    await bridge.handle("experience", { hook_event_name: "UserPromptSubmit", cwd, session_id: "native-less", prompt: "Review the next change" });
    const secondTurn = String(((await hookSession(f, "native-less"))!.pending_turn_ids as string[])[0]);
    assert.match(firstTurn, /^hook_turn_/u); assert.match(secondTurn, /^hook_turn_/u); assert.notEqual(firstTurn, secondTurn);
    assert.equal((await hookSession(f, "native-less"))!.sequence, 2);
    await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id: "native-less", tool_name: "Edit" });
    await bridge.handle("experience", { hook_event_name: "PostToolUse", cwd, session_id: "native-less", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { hook_event_name: "Stop", cwd, session_id: "native-less" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 2);
  } finally { await dispose(f); }
});

test("Lifecycle hooks record boundaries without counting readiness as component usage", async () => {
  const f = await fixture();
  try {
    f.service.componentReadinessGet = () => { throw new Error("lifecycle must not scan readiness"); };
    const bridge = new CodexHookBridge(f.service);
    await bridge.handle("knowledge", { hook_event_name: "SessionStart", cwd: f.root, session_id: "session", source: "claude" });
    await bridge.handle("knowledge", { hook_event_name: "Stop", cwd: f.root, session_id: "session", turn_id: "turn" });
    await bridge.handle("knowledge", { hook_event_name: "SessionEnd", cwd: f.root, session_id: "session", reason: "other" });
    await bridge.handle("knowledge", { hook_event_name: "SessionEnd", cwd: f.root, reason: "missing-session" });
    const events = f.store.events("codex-hook").filter((event) => event.event_type === "codex_hook.lifecycle");
    assert.equal(events.length, 4);
    assert.deepEqual(events.map((event) => (event.payload as JsonObject).event), ["SessionStart", "Stop", "SessionEnd", "SessionEnd"]);
    assert(events.every((event) => ((event.payload as JsonObject).usage as JsonObject).component_used === false));
    assert(events.every((event) => (event.payload as JsonObject).readiness_state === "not_evaluated"));
    assert.match(String(((events[0]!.payload as JsonObject).scope as JsonObject).id), /^project:/u);
    assert.equal((events[3]!.payload as JsonObject).session_id, "unknown");
  } finally { await dispose(f); }
});

test("lifecycle maintenance separates Hosts and never invents a missing session", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service, () => {});
    for (const source of ["codex", "claude", "codex"]) {
      await bridge.handle("knowledge", { hook_event_name: "SessionEnd", cwd: f.root, session_id: "shared-session", source });
    }
    await bridge.handle("knowledge", { hook_event_name: "SessionEnd", cwd: f.root, source: "codex" });
    const requests = f.store.list("memory_maintenance_request", 10);
    assert.equal(requests.length, 2);
    assert.equal(new Set(requests.map(request => request.lease_id)).size, 2);
    assert(requests.every(request => !String(request.lease_id).includes("shared-session")));
  } finally { await dispose(f); }
});

test("identical session and turn IDs remain separate across Hosts", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "shared", turn_id: "same-turn" };
    for (const host of ["codex", "claude"]) {
      await bridge.handle("context", { ...base, session_host: host, hook_event_name: "UserPromptSubmit", prompt: "Verify the change" });
      await bridge.handle("context", { ...base, session_host: host, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "same-tool" });
    }
    assert(await hookSession(f, "shared", "codex"));
    assert(await hookSession(f, "shared", "claude"));
    const codex = (await bridge.journal.find({ ...base, session_host: "codex" }));
    const claude = (await bridge.journal.find({ ...base, session_host: "claude" }));
    assert(codex && claude);
    assert.notEqual(codex.id, claude.id);
    assert.notEqual((codex.signals as JsonObject[])[0]?.id, (claude.signals as JsonObject[])[0]?.id);
    await bridge.handle("context", { ...base, session_host: "codex", hook_event_name: "SessionEnd" });
    const activeClaude = await hookSession(f, "shared", "claude");
    assert.deepEqual(activeClaude?.pending_turn_ids, ["same-turn"]);
  } finally { await dispose(f); }
});


test("explicit stopped turns reject late signals and repeated learning, including turns without edits", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "closed", turn_id: "explicit" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Fix and verify this change" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    const closed = (await bridge.journal.find(base))!;
    assert(closed.closed_at);
    const observed = f.store.list("context_feedback", 10).find(item => item.receipt_id === closed.context_receipt_id);
    assert(observed, "Stop should record an automatic observation for the exact Context receipt");
    assert.equal(observed.outcome, "unrated"); assert.equal(observed.usage_stage, "shown"); assert.equal(observed.turn_outcome, "passed");
    assert.equal(observed.evidence_verified, false, "a successful Host turn must not be presented as causal Memory evidence");
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.deepEqual((await bridge.journal.find(base)), closed);
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
    const empty = { ...base, turn_id: "empty" };
    await bridge.handle("context", { ...empty, hook_event_name: "Stop" });
    await bridge.handle("context", { ...empty, hook_event_name: "PostToolUse", tool_name: "Edit" });
    assert.deepEqual((await bridge.journal.find(empty))!.signals, []);
  } finally { await dispose(f); }
});

test("Context feedback failures remain fail-open and record only a safe diagnostic", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    for (const [session_id, thrown, expectedType] of [["feedback-error", new TypeError("private feedback detail"), "TypeError"], ["feedback-value", "private feedback detail", "Error"]] as const) {
      const base = { cwd: f.root, session_id, turn_id: "turn" };
      await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Review this project change" });
      f.service.contextResolutionFeedback = (() => { throw thrown; }) as typeof f.service.contextResolutionFeedback;
      const response = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
      assert.equal(response.systemMessage, undefined);
      assert.doesNotMatch(String(response.systemMessage), /private feedback detail/u);
      const failure = f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed" && (event.payload as JsonObject).event === "Stop").at(-1);
      assert(failure);
      assert.deepEqual(failure.payload, { member: "context", event: "Stop", error_type: expectedType });
    }
  } finally { await dispose(f); }
});


test("reused native turn IDs remain distinct across sessions and legacy journals stay readable", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, turn_id: "turn-1" };
    for (const session_id of ["session-a", "session-b"]) {
      const input = { ...base, session_id };
      await bridge.handle("experience", { ...input, hook_event_name: "UserPromptSubmit", prompt: "Fix and verify this change" });
      await bridge.handle("experience", { ...input, hook_event_name: "PostToolUse", tool_use_id: "same-edit-id", tool_name: "Edit" });
      await bridge.handle("experience", { ...input, hook_event_name: "PostToolUse", tool_use_id: "same-check-id", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
      await bridge.handle("experience", { ...input, hook_event_name: "Stop", scenario_key: "coding.feature-implementation" });
    }
    const journals = await Promise.all(["session-a", "session-b"].map(session_id => bridge.journal.find({ ...base, session_id })));
    assert.equal(journals.length, 2);
    assert(journals.every(journal => journal && journal.closed_at && (journal.signals as JsonObject[]).length === 2));
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 2);
    assert.equal(f.store.list("workflow_evolution_request", 10).length, 1);
    const scope = codexProjectScope(f.root)!;
    const turn = "legacy-turn";
    const legacyId = `codex_hook_turn_${createHash("sha256").update(JSON.stringify({ scope, turn })).digest("hex").slice(-20)}`;
    f.store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run("codex_hook_turn", legacyId, 1, JSON.stringify({ scope, session_host: "codex", turn_id: turn, session_id: "legacy-session", signals: [], content_stored: false }),
        new Date().toISOString(), new Date().toISOString());
    assert.equal((await bridge.journal.find({ ...base, turn_id: turn, session_id: "legacy-session" }))?.id, legacyId);
    assert.equal((await bridge.journal.find({ ...base, turn_id: turn, session_id: "foreign-session" })), null);
    await bridge.handle("experience", { ...base, turn_id: turn, session_id: "legacy-session", hook_event_name: "Stop" });
    assert((await bridge.journal.find({ ...base, turn_id: turn, session_id: "legacy-session" }))?.closed_at);
    assert.equal(f.store.get("codex_hook_turn", legacyId).closed_at, undefined);
  } finally { await dispose(f); }
});

test("verified Hook tasks create a scoped classification ticket from a redacted goal and remove staging data", async () => {
  const previousHost = process.env.CRAFT_LEARNING_MODEL_HOST;
  process.env.CRAFT_LEARNING_MODEL_HOST = "codex-cli";
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
    await mkdir(join(f.root, "src"), { recursive: true });
    await writeFile(join(f.root, "src", "index.ts"), "export const ready = true;\n");
    const sanitizer = new HookSignalSanitizer();
    assert.equal(sanitizer.signal({ cwd: f.root, tool_name: "Edit", tool_input: { file_path: "src/index.ts" } })?.observed_path, "src/index.ts");
    assert.equal(sanitizer.signal({ cwd: f.root, tool_name: "Edit", tool_input: { file_path: "../outside.ts" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ cwd: f.root, tool_name: "Edit", tool_input: { file_path: ".craft_data/private.md" } })?.observed_path, undefined);
    await linkDirectory(join(f.root, "src", "index.ts"), join(f.root, "src", "linked.ts"));
    assert.equal(sanitizer.signal({ cwd: f.root, tool_name: "Edit", tool_input: { file_path: "src/linked.ts" } })?.observed_path, undefined);
    assert.equal(sanitizer.signal({ cwd: join(f.root, "missing"), tool_name: "Edit", tool_input: { file_path: "src/index.ts" } })?.observed_path, undefined);

    const directContext = await f.service.contextOpen({ project_root: f.root, query: "verified change", include_codebase: false });
    const directBase = { host: "codex", task_id: "unsafe-context", turn_id: "unsafe-context-turn",
      context_receipt_id: String((directContext.receipt as JsonObject).id), verified: true, verification_outcome: "passed",
      verification_ref: "test:verification" };
    const directReceipt = f.store.get("context_resolution_receipt", String(directContext.receipt && (directContext.receipt as JsonObject).id));
    const originalScope = directReceipt.scope as JsonObject;
    f.store.save("context_resolution_receipt", String(directReceipt.id), { ...directReceipt,
      scope: { ...originalScope, id: String(originalScope.id).replace(/^project:/u, "") } });
    f.service.learningCycleFinalize({ ...directBase, task_id: "unprefixed-project-scope" });
    f.store.save("context_resolution_receipt", String(directReceipt.id), { ...directReceipt, scope: originalScope });
    const safeScenarioContext = { sanitized: true, content_stored: false, task_goal: "完善项目验证流程", effect_summary: "定点验证通过" };
    for (const scenario_context of [null, { sanitized: true, content_stored: false, task_goal: "token=abcdefghijk", effect_summary: "verified" }]) {
      assert.throws(() => f.service.learningCycleFinalize({ ...directBase, scenario_context }), /scenario_context/u);
    }
    assert.throws(() => f.service.learningCycleFinalize({ ...directBase, task_id: "unsanitized-context",
      scenario_context: { ...safeScenarioContext, sanitized: false } }), /scenario_context/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...directBase, task_id: "stored-content-context",
      scenario_context: { ...safeScenarioContext, content_stored: true } }), /scenario_context/u);
    assert.throws(() => f.service.learningCycleFinalize({ ...directBase, task_id: "unsafe-verifier-ref",
      verification_ref: "token=abcdefghijk", scenario_context: safeScenarioContext }), /verification_ref is not safe/u);
    const directScope = (directContext.receipt as JsonObject).scope as JsonObject;
    const directProjectId = String(directScope.id).replace(/^project:/u, "");
    const directExperienceDir = localExperienceDir(f);
    const { recordExperienceScenario, retireExperienceScenario } = await import("@craft/capability-experience/scenario-catalog");
    recordExperienceScenario({ experience_dir: directExperienceDir, project_id: directProjectId, scenario_key: "unknown.fine",
      observation_id: "seed-unknown-fine", verified_task_id: "seed-unknown-fine" });
    retireExperienceScenario({ experience_dir: directExperienceDir, project_id: directProjectId, scenario_key: "unknown.fine",
      expected_catalog_version: 1, request_id: "retire-unknown-fine", reason: "no longer classified" });
    assert.throws(() => f.service.learningCycleFinalize({ ...directBase, task_id: "coarse-without-known-fine",
      scenario_key: "unknown.fine", coarse_scenario_key: "engineering", scenario_context: safeScenarioContext }), /requires scenario_key/u);
    assert.equal(f.service.learningCycleFinalize({ ...directBase, task_id: "registered-root-inferred",
      scenario_context: safeScenarioContext }).scenario_classification_request !== null, true);
    assert.throws(() => f.service.learningCycleFinalize({ ...directBase, scenario_key: "coding.safe", expected_scenario_catalog_version: -1 }), /expected_scenario_catalog_version/u);
    assert.equal(f.service.learningCycleFinalize({ ...directBase, task_id: "catalog-version-ok", scenario_key: "coding.safe",
      expected_scenario_catalog_version: 2 }).status, "observed");
    assert.throws(() => f.service.learningCycleFinalize({ ...directBase, task_id: "catalog-version-stale", scenario_key: "coding.safe",
      expected_scenario_catalog_version: 2 }), /catalog changed/u);

    const rawPrompt = "修复 Experience 场景分类触发链路\n```ts\nconst rawCodeMarker = 'must-not-persist';\n```";
    assert.equal(sanitizedExperienceTaskGoal(rawPrompt), "修复 Experience 场景分类触发链路");
    assert.equal(sanitizedExperienceTaskGoal("token=abcdefghijk"), null);
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "auto-classification-session", turn_id: "auto-classification-turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: rawPrompt });
    const experienceDir = localExperienceDir(f), pendingDir = join(experienceDir, "scenario-classification", "pending");
    await assert.rejects(readdir(pendingDir), { code: "ENOENT" });
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: rawPrompt });
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "Use a different goal for this same turn" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test:focused" }, tool_response: { exit_code: 0 } });
    await bridge.handle("experience", { ...base, hook_event_name: "Stop" });

    const completionEvidence = f.store.list("evidence", 10, item => {
      const metadata = item.metadata as JsonObject | undefined;
      return metadata?.provenance === "host_completion_signal" && metadata.source_session_id === base.session_id && metadata.turn_id === base.turn_id;
    })[0]!;
    assert.equal((completionEvidence.metadata as JsonObject).task_goal_digest, codexTaskGoalDigest("修复 Experience 场景分类触发链路"));
    assert.equal(JSON.stringify(completionEvidence.metadata).includes("修复 Experience"), false);
    const evidenceBatch = f.service.learningCycleTaskEvidenceList({ session_ids: [String(base.session_id)] }).evidence as JsonObject[];
    assert.equal(evidenceBatch[0]?.task_goal_digest, codexTaskGoalDigest("修复 Experience 场景分类触发链路"));
    assert.equal(evidenceBatch[0]?.project_scope_id, codexProjectScope(f.root)?.id);

    const references = f.store.list("experience_scenario_classification_request_ref", 10);
    assert.equal(references.length, 2);
    const hookReference = references.find(reference => {
      const candidate = f.service.experienceScenarioClassificationRequestGet({ request_id: reference.id, scope: reference.scope, project_root: f.root }).request as JsonObject;
      return (candidate.context as JsonObject).turn_id === base.turn_id;
    })!;
    const requestId = String(hookReference.id);
    const scope = String(hookReference.scope);
    assert.throws(() => f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, project_root: f.root }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, scope: "global", project_root: f.root }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestGet({ request_id: " ", scope, project_root: f.root }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, scope: "project:other", project_root: f.root }), /reference scope/u);
    const originalHookReference = f.store.find("experience_scenario_classification_request_ref", requestId)!;
    const saveReference = (changes: JsonObject = {}) => f.store.save("experience_scenario_classification_request_ref", requestId, {
      ...originalHookReference, ...changes, version: f.store.get("experience_scenario_classification_request_ref", requestId).version,
    });
    saveReference({ project_path_alias_digest: "invalid" });
    assert.throws(() => f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, scope, project_root: f.root }), /alias digest is invalid/u);
    saveReference();
    const request = f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, scope, project_root: f.root }).request as JsonObject;
    assert.equal((f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, scope }).request as JsonObject).scope, scope);
    const unaliasedReference = references.find(reference => reference.id !== requestId)!;
    const unaliasedRequest = f.service.experienceScenarioClassificationRequestGet({ request_id: unaliasedReference.id, scope: unaliasedReference.scope }).request as JsonObject;
    assert.equal(f.service.experienceScenarioClassificationRequestComplete({ request_id: unaliasedReference.id, scope: unaliasedReference.scope,
      expected_version: unaliasedRequest.version, status: "unclassified", result_digest: `sha256:${"2".repeat(64)}` }).idempotent, false);
    const requestPath = join(localExperienceDir(f), "scenario-classification", `${requestId}.json`);
    const requestSource = await readFile(requestPath, "utf8"), alteredRequest = JSON.parse(requestSource) as JsonObject;
    alteredRequest.scope = "project:other";
    await writeFile(requestPath, JSON.stringify(alteredRequest));
    assert.throws(() => f.service.experienceScenarioClassificationRequestGet({ request_id: requestId, scope }), /request scope does not match/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope,
      expected_version: request.version, status: "unclassified", result_digest: `sha256:${"1".repeat(64)}` }), /request scope does not match/u);
    await writeFile(requestPath, requestSource);
    for (const status of ["classified", "unclassified"] as const) {
      saveReference({ status: "unclassified", result_digest: `sha256:${"2".repeat(64)}` });
      assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope,
        project_root: f.root, expected_version: request.version, status, result_digest: `sha256:${"3".repeat(64)}` }), /reference conflicts/u);
      await writeFile(requestPath, requestSource);
    }
    saveReference();
    const context = request.context as JsonObject;
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope,
      project_root: f.root, expected_version: request.version, status: "pending", result_digest: `sha256:${"d".repeat(64)}` }), /status is invalid/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope: "global",
      project_root: f.root, expected_version: request.version, status: "unclassified", result_digest: `sha256:${"e".repeat(64)}` }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId,
      expected_version: request.version, status: "unclassified", result_digest: `sha256:${"e".repeat(64)}` }), /explicit project scope/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope,
      expected_version: request.version, status: "unclassified", result_digest: null }), /completion is invalid/u);
    saveReference({ project_path_alias_digest: "invalid" });
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope,
      project_root: f.root, expected_version: request.version, status: "unclassified", result_digest: `sha256:${"f".repeat(64)}` }), /alias digest is invalid/u);
    saveReference();
    assert.throws(() => saveReference({ scope: "project:other" }), /cannot change storage scope|storage root is not registered/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope: "project:other",
      project_root: f.root, expected_version: request.version, status: "unclassified", result_digest: `sha256:${"f".repeat(64)}` }), /reference scope/u);
    saveReference();
    assert.equal(context.task_goal, "修复 Experience 场景分类触发链路");
    assert.equal(context.sanitized, true);
    assert.equal(context.content_stored, false);
    const replay = f.service.learningCycleFinalize({ host: context.host, task_id: context.task_id, session_id: context.source_session_id, turn_id: context.turn_id,
      context_receipt_id: context.context_receipt_id, verified: true, verification_outcome: context.outcome,
      verification_ref: context.verification_ref, project_root: f.root, scenario_context: { task_goal: context.task_goal,
        effect_summary: context.effect_summary, sanitized: true, content_stored: false }, observed_paths: context.observed_paths,
      ...(typeof context.scenario_verifier_digest === "string" ? { scenario_verifier_digest: context.scenario_verifier_digest } : {}) });
    assert.equal(replay.idempotent, true);
    const tamperedReference = f.store.find("experience_scenario_classification_request_ref", requestId)!;
    f.store.save("experience_scenario_classification_request_ref", requestId, { ...tamperedReference, identity_digest: "sha256:tampered" });
    assert.throws(() => f.service.learningCycleFinalize({ host: context.host, task_id: context.task_id, session_id: context.source_session_id, turn_id: context.turn_id,
      context_receipt_id: context.context_receipt_id, verified: true, verification_outcome: context.outcome,
      verification_ref: context.verification_ref, project_root: f.root, scenario_context: { task_goal: context.task_goal,
        effect_summary: context.effect_summary, sanitized: true, content_stored: false }, observed_paths: context.observed_paths,
      ...(typeof context.scenario_verifier_digest === "string" ? { scenario_verifier_digest: context.scenario_verifier_digest } : {}) }),
    /Experience classification request reference idempotency conflict/u);
    const tickets = f.service.evaluationModelTicketList({ purpose: "workflow_evolution", limit: 10 }).tickets as JsonObject[];
    const ticket = tickets.find(item => (item.target as JsonObject).id === requestId)!;
    assert.equal((ticket.target as JsonObject).kind, "experience_scenario_classification_request");
    const resultDigest = `sha256:${"a".repeat(64)}`;
    assert.throws(() => f.service.evaluationModelTicketComplete({ ticket_id: ticket.id, result_digest: resultDigest }), /exact model and result Trace/u);
    const requestContext = request.context as JsonObject;
    saveReference({ identity_digest: "sha256:tampered" });
    assert.throws(() => f.service.learningCycleFinalize({ host: requestContext.host, task_id: requestContext.task_id, session_id: requestContext.source_session_id, turn_id: requestContext.turn_id,
      context_receipt_id: requestContext.context_receipt_id, verified: true, verification_outcome: requestContext.outcome,
      verification_ref: requestContext.verification_ref, project_root: f.root, scenario_context: {
        task_goal: requestContext.task_goal, effect_summary: requestContext.effect_summary, sanitized: true, content_stored: false },
      observed_paths: requestContext.observed_paths }), /idempotency conflict/u);
    const completed = f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope, project_root: f.root,
      expected_version: request.version, status: "unclassified", result_digest: resultDigest });
    assert.equal((completed.request as JsonObject).status, "unclassified");
    assert.equal(f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope, project_root: f.root,
      expected_version: request.version, status: "unclassified", result_digest: resultDigest }).idempotent, true);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope, project_root: f.root,
      expected_version: request.version, status: "classified", result_digest: `sha256:${"b".repeat(64)}` }), /conflicts/u);
    assert.throws(() => f.service.experienceScenarioClassificationRequestComplete({ request_id: requestId, scope, project_root: f.root,
      expected_version: request.version, status: "unclassified", result_digest: `sha256:${"c".repeat(64)}` }), /conflicts/u);
    assert.throws(() => f.service.evaluationModelTicketComplete({ ticket_id: ticket.id, result_digest: resultDigest }), /exact model and result Trace/u);
    assert.notEqual(f.store.get("evaluation_model_ticket", String(ticket.id)).status, "completed");
    await assert.rejects(readdir(pendingDir), { code: "ENOENT" });
    const requestFile = await readFile(join(experienceDir, "scenario-classification", `${requestId}.json`), "utf8");
    assert.doesNotMatch(requestFile, /must-not-persist/u);
    const journal = (await bridge.journal.find(base))!;
    assert.doesNotMatch(JSON.stringify(journal), /must-not-persist/u);
  } finally {
    if (previousHost === undefined) delete process.env.CRAFT_LEARNING_MODEL_HOST;
    else process.env.CRAFT_LEARNING_MODEL_HOST = previousHost;
    await dispose(f);
  }
});

test("Experience Hook finalization validates project receipt identity and finds non-project observations", async () => {
  const f = await fixture();
  const otherRoot = await mkdtemp(join(tmpdir(), "craft-codex-hook-other-project-"));
  try {
    const bridge = new CodexHookBridge(f.service), signalEdit = new HookSignalSanitizer().signal({ tool_name: "Edit" })!;
    const signalVerify = new HookSignalSanitizer().signal({ tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } })!;
    const foreign = await f.service.contextOpen({ project_root: otherRoot, query: "foreign receipt", include_codebase: false });
    const base = { cwd: f.root, session_id: "foreign-context-session", turn_id: "foreign-context-turn" };
    (await bridge.journal.record(base, signalEdit));
    (await bridge.journal.record(base, signalVerify));
    (await bridge.journal.bindContextReceipt(base, foreign.receipt as JsonObject));
    const foreignJournal = await bridge.journal.find(base);
    assert.throws(() => bridge.learning.finalize(base, undefined, undefined, foreignJournal), /does not match the Context receipt/u);

    const evidence = f.service.evidenceRecord({ source_type: "host_completion_signal", confidence: "bounded", claim: "user scope outcome",
      metadata: { provenance: "host_completion_signal", host: "codex", turn_id: "user-turn", context_receipt_id: "user-receipt", content_stored: false } });
    f.service.workflowEvolutionObserve({ scenario_key: "user-flow", source_kind: "host:codex", source_id: "user-task",
      source_digest: "sha256:user-observation", outcome: "passed", scope: "user:user-1", evidence_ids: [evidence.id], sanitized: true, content_stored: false });
    const journal = { scope: { kind: "user", id: "user-1" }, turn_id: "user-turn", context_receipt_id: "user-receipt" } as JsonObject;
    const internal = bridge.learning as unknown as { finalizedTurn(input: JsonObject, value: JsonObject): JsonObject | null };
    assert.equal((internal.finalizedTurn({}, journal)!.source as JsonObject).scope, "user:user-1");
  } finally { await f.store.close(); await Promise.all([rm(f.root, { recursive: true, force: true }), rm(otherRoot, { recursive: true, force: true })]); }
});

test("Hook-mode project identity errors retain Trace and do not retry a busy central write", async () => {
  const f = await fixture();
  const previous = process.env.CRAFT_HOOK_MODE;
  try {
    process.env.CRAFT_HOOK_MODE = "1";
    const bridge = new CodexHookBridge(f.service);
    const busy = new Error("database is locked");
    Object.defineProperty(f.service, "scopeIdentityResolveProject", { configurable: true, value: () => { throw busy; } });
    await assert.rejects(bridge.handle("context", { cwd: f.root, hook_event_name: "UserPromptSubmit" }), error => error === busy);
    assert(f.store.list("trace_event", 100).some(event => event.operation_id === "handle.context.UserPromptSubmit" && event.error_class === "STORAGE_BUSY"));
    assert.equal(f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed").length, 0);
    Object.defineProperty(f.service, "scopeIdentityResolveProject", { configurable: true, value: () => { throw new Error("invalid project"); } });
    assert.deepEqual(await bridge.handle("context", { cwd: f.root, hook_event_name: "UserPromptSubmit" }), {});
    assert.equal(f.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed").length, 1);
  } finally {
    if (previous === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = previous;
    await dispose(f);
  }
});

test("PreCompact captures a bounded resume snapshot without blocking compaction", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
      const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("context", { cwd: f.root, hook_event_name: "PreCompact" }), {});
    assert.equal(f.store.list("context_resume_snapshot", 10).length, 0);
    assert.deepEqual(await bridge.handle("context", { cwd: f.root, session_id: "compact-session", hook_event_name: "PreCompact",
      files_touched: ["a.ts"], tasks: ["finish"], errors: [], decisions: ["use X"], open_questions: ["next?"] }), {});
    const snapshots = f.store.list("context_resume_snapshot", 10);
    assert.equal(snapshots.length, 0);
    const projected = await f.service.contextExtensionsResolveResume({ session_host: "codex", session_id: "compact-session" });
    assert.equal(projected.resume_available, true);
    assert.match(String(projected.content), /a\.ts/u);
  } finally { await dispose(f); }
});

test("Hook stores task goals in supervisor memory and removes them at session end", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
      const bridge = new CodexHookBridge(f.service);
    const session = "goal-memory", turn = "goal-memory-turn";
    await bridge.handle("context", { cwd: f.root, session_id: session, turn_id: turn,
      hook_event_name: "UserPromptSubmit", prompt: "分析这个项目的存储迁移问题并给出方案" });
    const identity = f.service.scopeIdentityResolveProject({ project_root: f.root }).identity as JsonObject;
    const scope = String((identity.canonical_scope as JsonObject).id);
    const key = `goal:${stableDigest({ scope, session_host: "codex", session_id: session, turn_id: turn }).slice(-32)}`;
    const client = new SupervisorClient(f.store.paths);
    const sessionKey = sessionStorageScopeId("codex", session);
    assert.equal((await client.contextGet({ session_key: sessionKey, key })).status, "available");
    await bridge.handle("context", { cwd: f.root, session_id: session, hook_event_name: "SessionEnd" });
    assert.equal((await client.contextGet({ session_key: sessionKey, key })).status, "unavailable");
  } finally { await dispose(f); }
});

test("non-code work does not expose an unverified learning prompt", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
    const bridge = new CodexHookBridge(f.service, undefined, true), base = { cwd: f.root, session_id: "non-code", turn_id: "non-code-turn" };
    const prompt = await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "整理排障操作步骤" });
    const projectBinding = (JSON.parse(String(prompt.additionalContext)) as JsonObject).project_binding;
    const result = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(result.systemMessage, undefined);
    assert.equal(f.store.list("workflow_evolution_observation", 100).length, 0);
    const receipt = f.store.list("context_resolution_receipt", 10)[0]!;
    const identity = f.service.scopeIdentityResolveProject({ project_root: f.root }).identity as JsonObject;
    const scope = String((identity.canonical_scope as JsonObject).id);
    const capture = { decision: "capture_unverified", scope, host: "codex", project_binding: projectBinding,
      session_id: base.session_id, turn_id: base.turn_id, context_receipt_id: receipt.id,
      title: "排障步骤", applies_when: "排查服务启动问题", exclude_when: "服务尚未部署", pitfall: "配置目标错误",
      cause: "环境配置混淆", correct_method: "核对进程参数和目标环境", synthetic_example: "查看进程启动参数",
      done_criteria: "需要在目标环境复核", failure_handling: "保留证据并继续排查" };
    assert.throws(() => f.service.experienceRunbookCapture({ ...capture, project_binding: "invalid" }), /trusted Host project authorization/u);
    assert.throws(() => f.service.experienceRunbookCapture({ ...capture, decision: "no_new_learning_unverified", reason: "no_reusable_learning", project_binding: "invalid" }), /trusted Host project authorization/u);
    assert.throws(() => f.service.experienceRunbookCapture({ ...capture, turn_id: "other" }), /receipt Host turn/u);
    f.store.create("context_resolution_receipt", "other-project-receipt", { canonical_scope: { kind: "project", id: "project:other" }, execution_context: true, host_turn: { host: "codex", session_id: base.session_id, turn_id: base.turn_id } });
    assert.throws(() => f.service.experienceRunbookCapture({ ...capture, scope: "project:other", context_receipt_id: "other-project-receipt" }), /trusted Host project authorization/u);
    for (const [id, turn, status, expires] of [
      ["wrong-host", { host: "claude", session_id: base.session_id, turn_id: base.turn_id }, "active", undefined],
      ["wrong-session", { host: "codex", session_id: "other", turn_id: base.turn_id }, "active", undefined],
      ["revoked-receipt", { host: "codex", session_id: base.session_id, turn_id: base.turn_id }, "revoked", undefined],
      ["expired-receipt", { host: "codex", session_id: base.session_id, turn_id: base.turn_id }, "active", 1],
    ] as const) {
      f.store.create("context_resolution_receipt", id, { canonical_scope: { kind: "project", id: scope }, execution_context: true, host_turn: turn, status, ...(expires ? { expires_at_ms: expires } : {}) });
      assert.throws(() => f.service.experienceRunbookCapture({ ...capture, context_receipt_id: id }), /receipt Host turn/u);
    }
    f.store.create("context_resolution_receipt", "legacy-unbound", { canonical_scope: { kind: "project", id: scope }, execution_context: true });
    assert.throws(() => f.service.experienceRunbookCapture({ ...capture, context_receipt_id: "legacy-unbound" }), /receipt Host turn/u);
    f.store.create("context_resolution_receipt", "same-turn-other-receipt", { canonical_scope: { kind: "project", id: scope }, execution_context: true, host_turn: { host: "codex", session_id: base.session_id, turn_id: base.turn_id } });
    assert.throws(() => f.service.experienceRunbookCapture({ ...capture, context_receipt_id: "same-turn-other-receipt" }), /trusted Host project authorization/u);
    const candidate = f.service.experienceRunbookCapture(capture).procedure as JsonObject;
    assert.equal(candidate.routeable, false);
    const read = f.service.experienceProcedureGet({ procedure_id: candidate.id });
    assert.equal((read.runbook as JsonObject).executable, false);
    assert.match(String((read.runbook as JsonObject).body), /核对进程参数/u);
    const binding = f.store.list("context_evolution_project_binding", 10)[0]!;
    f.store.updateIfVersion("context_evolution_project_binding", String(binding.id), Number(binding.version), { ...binding, expires_at_ms: 1 });
    assert.throws(() => f.service.experienceRunbookCapture(capture), /trusted Host project authorization/u);
  } finally { await dispose(f); }
});

test("legacy Hook finalization reads a pending goal for an existing verified turn", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), session = "legacy-goal", turn = "legacy-goal-turn";
    const base = { cwd: f.root, session_id: session, turn_id: turn };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "检查历史目标迁移" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    const identity = f.service.scopeIdentityResolveProject({ project_root: f.root }).identity as JsonObject;
    const scope = (identity.canonical_scope as { kind: "project"; id: string });
    storeExperienceTaskGoal({ experience_dir: localExperienceDir(f), scope: scope.id, session_host: "codex", session_id: session, turn_id: turn, task_goal: "检查历史目标迁移" });
    const journal = await bridge.journal.find(base);
    assert.ok(bridge.learning.finalize(base, scope, undefined, journal)?.observation);
    assert.ok(bridge.learning.finalize({ session_id: session, turn_id: turn }, scope, undefined, journal)?.observation);
    assert(f.store.list("program_memory_candidate", 100).some(item => String(item.statement).includes("检查历史目标迁移")));
    assert.deepEqual(await bridge.handle("context", { hook_event_name: "SessionStart" }), {});
  } finally { await dispose(f); }
});

test("a lost Context supervisor leaves the verified turn retryable without dropping its goal", async () => {
  const f = await fixture();
  const supervisor = f.supervisor;
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "goal-retry", turn_id: "goal-retry-turn" };
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "修复并验证这个问题" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    const original = SupervisorClient.prototype.contextGet;
    try {
      SupervisorClient.prototype.contextGet = async () => { throw new Error("temporarily unavailable"); };
      const result = await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
      assert.match(String(result.systemMessage), /尚未完成.*重试/u);
      assert.equal(f.store.list("workflow_evolution_observation", 10).length, 0);
    } finally { SupervisorClient.prototype.contextGet = original; }
    await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
  } finally { await dispose(f); }
});

test("Context lifecycle reports a failed supervisor and preserves observed work when cleanup fails", async () => {
  const f = await fixture();
  const start = SupervisorClient.prototype.contextStart, end = SupervisorClient.prototype.contextEnd, purge = SupervisorClient.prototype.contextPurge;
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "lifecycle-unavailable", turn_id: "turn" };
    SupervisorClient.prototype.contextStart = async () => { throw new Error("offline"); };
    SupervisorClient.prototype.contextEnd = async () => { throw new Error("offline"); };
    assert.match(String((await bridge.handle("context", { ...base, hook_event_name: "SessionStart" })).systemMessage), /不可用/u);
    assert.match(String((await bridge.handle("context", { ...base, hook_event_name: "SessionEnd" })).systemMessage), /不可用/u);
    SupervisorClient.prototype.contextStart = start; SupervisorClient.prototype.contextEnd = end;
    await bridge.handle("experience", { ...base, hook_event_name: "UserPromptSubmit", prompt: "修复并验证测试" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
    await bridge.handle("experience", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
    SupervisorClient.prototype.contextPurge = async () => { throw new Error("offline"); };
    await bridge.handle("experience", { ...base, hook_event_name: "Stop" });
    assert.equal(f.store.list("workflow_evolution_observation", 10).length, 1);
  } finally {
    SupervisorClient.prototype.contextStart = start; SupervisorClient.prototype.contextEnd = end; SupervisorClient.prototype.contextPurge = purge;
    await dispose(f);
  }
});

test("Stop surfaces a bounded hint when edits have no verification", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "gap-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "change something" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "gap-edit" });
    const stop = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.match(String(stop.systemMessage), /本轮修改的验证结果尚未确认/u);
    assert(!String(stop.systemMessage).includes("未验证观察"));
    assert(f.store.events("codex-hook").some(event => event.event_type === "codex_hook.unverified_edit"));
    const diagnostic = f.store.events("codex-hook").find(event => event.event_type === "codex_hook.learning_stage_diagnostic")?.payload as JsonObject | undefined;
    assert.equal(diagnostic?.verification_status, "missing");
    assert.equal(diagnostic?.observation_status, "not_written");
    assert.equal(diagnostic?.promotion_status, "not_reached");
    assert.equal(diagnostic?.content_free, true);
    const reentered = await bridge.handle("context", { ...base, hook_event_name: "Stop", stop_hook_active: true });
    assert.equal(reentered.systemMessage, undefined);
  } finally { await dispose(f); }
});

test("Stop is silent after a verified task without edits", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "verified-no-edit" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "diagnose the service" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    const stop = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(stop.systemMessage, undefined);
  } finally { await dispose(f); }
});

test("Stop records diagnostics without a Runbook prompt after a verified project edit", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "verified-gap-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "verify changes" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "verified-gap-edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    f.store.create("program_memory_candidate", "unrelated-with-evidence", { status: "diagnostic", evidence_ids: ["another-observation"] });
    f.store.create("program_memory_candidate", "unrelated-without-evidence", { status: "diagnostic" });
    const stop = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(stop.systemMessage, undefined);
    const diagnostic = f.store.events("codex-hook").find(event => event.event_type === "codex_hook.learning_stage_diagnostic")?.payload as JsonObject | undefined;
    assert.equal(diagnostic?.verification_status, "passed");
    assert.equal(diagnostic?.observation_status, "stored");
    assert.equal(diagnostic?.program_memory_candidate_status, "diagnostic");
    assert.equal(diagnostic?.promotion_status, "not_promoted");
    const reentered = await bridge.handle("context", { ...base, hook_event_name: "Stop", stop_hook_active: true });
    assert.equal(reentered.systemMessage, undefined);
  } finally { await dispose(f); }
});

test("learning diagnostics report promotion separately from verified storage", async () => {
  const f = await fixture();
  const evolution = f.service.selfEvolution;
  const prototype = Object.getPrototypeOf(evolution) as { captureProgramMemory: (args: JsonObject) => JsonObject };
  const originalCapture = prototype.captureProgramMemory;
  try {
    prototype.captureProgramMemory = function (this: typeof evolution, args: JsonObject): JsonObject {
      const candidate = originalCapture.call(this, args);
      return this.store.save("program_memory_candidate", String(candidate.id), { ...candidate, status: "promoted" });
    };
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "promoted-diagnostic", turn_id: "promoted-diagnostic" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "verify and store" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "promoted-edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "node --test --test-concurrency=1 tests/x.test.ts" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    const diagnostic = f.store.events("codex-hook").find(event => event.event_type === "codex_hook.learning_stage_diagnostic")?.payload as JsonObject | undefined;
    assert.equal(diagnostic?.observation_status, "stored");
    assert.equal(diagnostic?.program_memory_candidate_status, "promoted");
    assert.equal(diagnostic?.promotion_status, "promoted");
  } finally {
    prototype.captureProgramMemory = originalCapture;
    await dispose(f);
  }
});

test("Stop is silent without a journal and still guides when event recording fails", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const bare = await bridge.handle("context", { cwd: f.root, session_id: "no-journal", hook_event_name: "Stop" });
    assert.equal(bare.systemMessage, undefined);
    const base = { cwd: f.root, session_id: "gap-append-failure" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "change something" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "gap-append-edit" });
    const original = f.store.appendEvent.bind(f.store);
    Object.defineProperty(f.store, "appendEvent", { configurable: true, value: (stream: string, type: string, event: JsonObject) =>
      type === "codex_hook.unverified_edit" || type === "codex_hook.learning_stage_diagnostic"
        ? (() => { throw new Error("storage busy"); })() : original(stream, type, event) });
    const stop = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.match(String(stop.systemMessage), /本轮修改的验证结果尚未确认/u);
  } finally { await dispose(f); }
});

test("PreCompact tolerates missing arrays, no project scope and a failing snapshot", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    assert.deepEqual(await bridge.handle("context", { session_id: "compact-bare", hook_event_name: "PreCompact" }), {});
    assert.equal(f.store.list("context_resume_snapshot", 10).length, 0);
    Object.defineProperty(f.service, "contextExtensionsCheckpointResume", { configurable: true, value: () => { throw new Error("boom"); } });
    assert.match(String((await bridge.handle("context", { cwd: f.root, session_id: "compact-fail", hook_event_name: "PreCompact" })).systemMessage), /不可用/u);
  } finally { await dispose(f); }
});

test("Stop remains silent when the turn made no edits", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "no-edit-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "just answer" });
    const stop = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(stop.systemMessage, undefined);
  } finally { await dispose(f); }
});

test("Claude native background completion finalizes its original receipt after a later notification turn", async () => {
  const { nativeAsyncVerificationResults } = await import("../core/interfaces/codex-hook-command-result.ts");
  for (const hookMode of [undefined, "1"]) {
    const f = await fixture(), previous = process.env.CRAFT_HOOK_MODE;
    if (hookMode) process.env.CRAFT_HOOK_MODE = hookMode; else delete process.env.CRAFT_HOOK_MODE;
    try {
      const bridge = new CodexHookBridge(f.service);
      const origin = { session_host: "claude", session_id: "background-session", prompt_id: "origin-prompt", cwd: f.root };
      await bridge.handle("context", { ...origin, hook_event_name: "UserPromptSubmit", prompt: "Fix the synthetic project check and verify it." });
      await bridge.handle("context", { ...origin, hook_event_name: "PostToolUse", tool_name: "Write", tool_use_id: "edit",
        tool_input: { file_path: join(f.root, "source.ts") }, tool_response: { success: true } });
      await bridge.handle("context", { ...origin, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "sync-check", tool_input: { command: "node --test sync.test.mjs" }, tool_response: { exit_code: 0 } });
      await bridge.handle("context", { ...origin, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "background-call", tool_input: { command: "node --test fixture.test.mjs" }, tool_response: { backgroundTaskId: "background-task" } });
      const waiting = await bridge.handle("context", { ...origin, hook_event_name: "Stop" });
      assert.match(String(waiting.systemMessage), /后台验证/);
      assert.equal(f.store.list("workflow_evolution_observation", 10).length, 0, "one passed verifier must not finalize while another remains pending");
      const old = (await bridge.journal.find({ ...origin, turn_id: origin.prompt_id }))!;
      assert.ok(old.closed_at); assert.equal(old.verification_outcome, null);
      const notification = { ...origin, prompt_id: "notification-prompt" };
      await bridge.handle("context", { ...notification, hook_event_name: "UserPromptSubmit", prompt: "Background task completed." });
      const home = join(f.root, "native-host"), projects = join(home, "projects"); mkdirSync(projects, { recursive: true });
      const transcript = join(projects, origin.session_id + ".jsonl");
      const identity = { sessionId: origin.session_id, cwd: realpathSync(f.root) };
      const records = [
        { ...identity, type: "user", promptId: origin.prompt_id },
        { ...identity, type: "assistant", uuid: "start", message: { content: [{ type: "tool_use", id: "background-call", name: "Bash", input: { command: "node --test fixture.test.mjs" } }] } },
        { ...identity, type: "user", promptId: origin.prompt_id, sourceToolAssistantUUID: "start", toolUseResult: { interrupted: false, backgroundTaskId: "background-task" }, message: { content: [{ type: "tool_result", tool_use_id: "background-call" }] } },
        { ...identity, type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", origin: { kind: "task-notification", producer: "session-task" }, prompt: "<task-notification><task-id>background-task</task-id><tool-use-id>background-call</tool-use-id><status>completed</status></task-notification>" } },
      ];
      writeFileSync(transcript, records.map(value => JSON.stringify(value)).join("\n"));
      const completions = nativeAsyncVerificationResults({ ...notification, hook_event_name: "Stop", transcript_path: transcript }, home);
      assert.equal(completions.length, 1); assert.equal(completions[0]!.turn_id, origin.prompt_id);
      for (let retry = 0; retry < 2; retry++) {
        await bridge.handle("context", completions[0]!);
        await bridge.handle("context", { ...completions[0], hook_event_name: "Stop" });
      }
      const observations = f.store.list("workflow_evolution_observation", 10);
      assert.equal(observations.length, 1); assert.equal(observations[0]!.outcome, "passed");
      assert.equal((await bridge.journal.find({ ...origin, turn_id: origin.prompt_id }))!.context_receipt_id, old.context_receipt_id);
      assert.equal((await bridge.journal.find({ ...notification, turn_id: notification.prompt_id }))!.verification_outcome, null);
    } finally { if (previous === undefined) delete process.env.CRAFT_HOOK_MODE; else process.env.CRAFT_HOOK_MODE = previous; await dispose(f); }
  }
});


test("Stop exposes an unsupported native terminal envelope without claiming Host authentication failure", async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "unsupported-terminal", turn_id: "unsupported-terminal" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "update and verify" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "unsupported-edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "unsupported-verify", tool_input: { command: "node --test fixture.test.mjs" }, tool_response: "completed without a native exit status" });
    const stopped = await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.match(String(stopped.systemMessage), /暂时无法确认本轮验证结果/);
    assert.equal((await bridge.journal.find(base))!.verification_outcome, null);
  } finally { await dispose(f); }
});


test("an observation missing its scene identity never creates a differently classified Program Memory candidate", async () => {
  const f = await fixture();
  try {
    const original = f.service.learningCycleFinalize.bind(f.service);
    f.service.learningCycleFinalize = args => {
      const result = original(args);
      return { ...result, observation: { ...(result.observation as JsonObject), scenario_key: null } };
    };
    const bridge = new CodexHookBridge(f.service), base = { cwd: f.root, session_id: "missing-observation-scene", turn_id: "missing-observation-scene" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "change this output" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "missing-scene-edit" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "missing-scene-verify", tool_input: { command: "node --test fixture.test.mjs" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    assert.equal(f.store.count("workflow_evolution_observation"), 1);
    assert.equal(f.store.count("program_memory_candidate"), 0);
    assert.ok(f.store.events("codex-hook").some(event => event.event_type === "codex_hook.failed" && (event.payload as JsonObject).error_type === "program_memory_capture_failed"));
  } finally { await dispose(f); }
});

test("Supervisor failure never persists a new session Hook journal", async () => {
  const f = await fixture();
  const original = SupervisorClient.prototype.contextGet;
  try {
    const bridge = new CodexHookBridge(f.service);
    SupervisorClient.prototype.contextGet = async () => { throw new Error("supervisor unavailable"); };
    await assert.rejects(() => bridge.journal.record({ cwd: f.root, session_id: "no-durable-session", turn_id: "turn" },
      { id: "signal", kind: "edit", outcome: "unknown", digest: "sha256:fixture" } as never), /supervisor unavailable/u);
    assert.equal(f.store.list("codex_hook_turn", 100).length, 0);
  } finally { SupervisorClient.prototype.contextGet = original; await dispose(f); }
});
