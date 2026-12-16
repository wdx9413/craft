import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodexHookBridge, codexProjectScope } from "../core/codex-hook-bridge.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { LocalSupervisor } from "../core/supervisor.ts";
import { contextFeedbackWeights } from "../core/context-feedback-weight.ts";

/** Local weak trust must complete capture -> promotion -> recall by itself. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "craft-local-loops-"));
  const paths = craftPaths(root);
  const store = await new CraftStore(paths).open();
  const service = await CraftService.open(store);
  const projectScope = codexProjectScope(root)!;
  service.scopeAliasBind({ scope_kind: "project", scope_id: projectScope.id, alias_kind: "path", alias: root });
  const supervisor = new LocalSupervisor(service, store.paths);
  await supervisor.start();
  return { root, store, service, supervisor, projectScope };
}

function withLocalTrust<T>(run: () => Promise<T>): Promise<T> {
  const previousAttested = process.env.CRAFT_LOCAL_SELF_ATTESTED;
  const previousTrusted = process.env.CRAFT_TRUSTED_EVALUATORS;
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  delete process.env.CRAFT_TRUSTED_EVALUATORS;
  return run().finally(() => {
    if (previousAttested === undefined) delete process.env.CRAFT_LOCAL_SELF_ATTESTED;
    else process.env.CRAFT_LOCAL_SELF_ATTESTED = previousAttested;
    if (previousTrusted === undefined) delete process.env.CRAFT_TRUSTED_EVALUATORS;
    else process.env.CRAFT_TRUSTED_EVALUATORS = previousTrusted;
  });
}

test("a stated project rule is promoted locally and recalled by the next query", () => withLocalTrust(async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "knowledge-local-session", turn_id: "knowledge-local-turn" };
    const prompt = "本项目规范是：提交前必须运行 lint。";
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt });

    const candidate = f.service.knowledgeClaimList({ scope_kind: "project", scope_id: f.projectScope.id.replace(/^project:/u, "") }).claims as Record<string, unknown>[];
    assert.equal(candidate.length, 1, "the stated rule becomes one candidate Claim");
    assert.equal(candidate[0]!.status, "candidate");

    await bridge.handle("context", { ...base, hook_event_name: "Stop" });

    const reviewed = f.service.knowledgeClaimGet({ claim_id: String(candidate[0]!.id) }).claim as Record<string, unknown>;
    assert.equal(reviewed.status, "reviewed", "Stop completes the local promotion");
    const review = reviewed.review as Record<string, unknown>;
    assert.equal(review.attestation_mode, "local_self_attested");
    assert.equal(review.independent, false);
    assert.equal(review.effect_scope, "retrieval_only");

    const policy = f.service.knowledgePromotionPolicyGet().policy as Record<string, unknown>;
    assert.equal(policy.minimum_independent_support, 1);

    const search = await f.service.knowledgeSearchScoped({ query: "提交前必须运行 lint",
      scope_kind: "project", scope_id: f.projectScope.id.replace(/^project:/u, "") }) as { hits: Record<string, unknown>[] };
    assert.equal(search.hits.length, 1, "the promoted rule is recallable");
    assert.equal(JSON.stringify(search.hits[0]).includes("lint"), true);
    // The production Hook passes the canonical `project:<hash>` id; the bare
    // form must not be the only one that works.
    const canonical = await f.service.knowledgeSearchScoped({ query: "提交前必须运行 lint",
      scope_kind: "project", scope_id: f.projectScope.id }) as { hits: Record<string, unknown>[] };
    assert.equal(canonical.hits.length, 1, "canonical project scope is recallable too");

    const events = f.store.events("codex-hook", 1_000).filter(event => event.event_type === "codex_hook.knowledge_local_review");
    assert.equal(events.length, 1);
    assert.equal((events[0]!.payload as Record<string, unknown>).promoted, 1);
  } finally {
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
}));

test("a configured trust root disables the local knowledge path", async () => {
  const f = await fixture();
  const previousTrusted = process.env.CRAFT_TRUSTED_EVALUATORS;
  process.env.CRAFT_TRUSTED_EVALUATORS = "independent-evaluator";
  process.env.CRAFT_LOCAL_SELF_ATTESTED = "1";
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "knowledge-strict-session", turn_id: "knowledge-strict-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "本项目规范是：提交前必须运行 lint。" });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    const claims = f.service.knowledgeClaimList({ scope_kind: "project",
      scope_id: f.projectScope.id.replace(/^project:/u, "") }).claims as Record<string, unknown>[];
    assert.equal(claims.length, 1);
    assert.equal(claims[0]!.status, "candidate", "no local promotion without the local trust mode");
  } finally {
    if (previousTrusted === undefined) delete process.env.CRAFT_TRUSTED_EVALUATORS;
    else process.env.CRAFT_TRUSTED_EVALUATORS = previousTrusted;
    delete process.env.CRAFT_LOCAL_SELF_ATTESTED;
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
});

test("a stated preference is captured and promoted on Stop for later recall", () => withLocalTrust(async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "memory-local-session", turn_id: "memory-local-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "我偏好：测试报告使用简洁摘要。" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "verify",
      tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });

    const ledger = f.store.list("memory_ledger", 100, (row) => row.scope_kind === "project"
      || (row.scope as Record<string, unknown> | undefined)?.kind === "project") as Record<string, unknown>[];
    assert.ok(ledger.length >= 1, "observed preference is promoted into the project ledger");
    assert.equal(JSON.stringify(ledger).includes("简洁摘要"), true);

    const recall = await f.service.memoryRecall({ query: "简洁摘要", scope_kind: "project",
      scope_id: f.projectScope.id }) as { items: Record<string, unknown>[] };
    assert.ok(recall.items.some(item => JSON.stringify(item).includes("简洁摘要")), "the promoted preference is recallable");
  } finally {
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
}));

test("a verified turn lets helpful Context feedback raise the ranking weight", () => withLocalTrust(async () => {
  const f = await fixture();
  try {
    const bridge = new CodexHookBridge(f.service);
    const prompt = "我偏好：测试报告使用简洁摘要。";
    for (const turn of ["feedback-turn-1", "feedback-turn-2"]) {
      const base = { cwd: f.root, session_id: "feedback-local-session", turn_id: turn };
      await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt });
      await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: `verify-${turn}`,
        tool_input: { command: "npm test" }, tool_response: { exit_code: 0 } });
      await bridge.handle("context", { ...base, hook_event_name: "Stop" });
    }
    const scopeId = f.projectScope.id.replace(/^project:/u, "");
    const receipt = f.store.list("context_resolution_receipt", 100,
      (item) => String((item.scope as Record<string, unknown> | undefined)?.id ?? "").replace(/^project:/u, "") === scopeId).at(-1)!;
    const refs: Array<Record<string, unknown>> = [
      ...(((receipt.memory_refs as Record<string, unknown>[] | undefined) ?? []).map(ref =>
        ({ member: "memory", id: ref.memory_id, version: ref.memory_version, digest: ref.content_digest }))),
      ...(((receipt.contributions as Record<string, unknown>[] | undefined) ?? []).flatMap(part =>
        ((part.references as Record<string, unknown>[] | undefined) ?? []).map(ref => ({ member: String(part.member), ...ref })))),
    ];
    assert.ok(refs.length > 0, "the second turn selected at least one asset");
    const saved = f.service.contextResolutionFeedback({ receipt_id: String(receipt.id), outcome: "helpful",
      usage_stage: "used", asset_refs: refs });
    assert.equal((saved.feedback as Record<string, unknown>).evidence_verified, true, "the verified Host turn is the Evidence");
    for (const ref of refs) {
      const weight = contextFeedbackWeights(f.store, String(ref.member), [String(ref.id)]).get(String(ref.id))!;
      assert.ok(weight.weight > 1, `${String(ref.member)}:${String(ref.id)} weight ${weight.weight}`);
    }
  } finally {
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
}));

test("an edited project file becomes a recalleable confirmed Note", () => withLocalTrust(async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, "src"), { recursive: true });
    await writeFile(join(f.root, "src", "app.ts"), "export const value = 1;\n");
    const bridge = new CodexHookBridge(f.service);
    const base = { cwd: f.root, session_id: "notes-local-session", turn_id: "notes-local-turn" };
    await bridge.handle("context", { ...base, hook_event_name: "UserPromptSubmit", prompt: "modify the app entry" });
    await bridge.handle("context", { ...base, hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: "notes-edit",
      // The Host reports edited paths relative to the project root, POSIX style.
      tool_input: { file_path: "src/app.ts" } });
    await bridge.handle("context", { ...base, hook_event_name: "Stop" });

    const notes = f.store.list("craft_note", 100, (note) => note.subject_type === "file") as Record<string, unknown>[];
    assert.equal(notes.length, 1, "the edited path becomes one file Note");
    assert.equal(notes[0]!.status, "confirmed");
    assert.equal((notes[0]!.confirmation as Record<string, unknown> | undefined)?.mode, "local_self_attested");
    assert.equal((notes[0]!.confirmation as Record<string, unknown> | undefined)?.independent, false);

    const resolved = f.service.craftNotesResolve({ device_id: "local", path: join(f.root, "src", "app.ts") }) as { items: Record<string, unknown>[] };
    const recalled = resolved.items.find(item => item.subject_type === "file");
    assert.ok(recalled, "resolve returns the file Note for its own path");
    assert.equal(recalled!.status, "confirmed");

    const events = f.store.events("codex-hook", 1_000).filter(event => event.event_type === "codex_hook.notes_local_capture");
    assert.equal(events.length, 1);
    assert.equal((events[0]!.payload as Record<string, unknown>).confirmed, 1);
  } finally {
    await f.supervisor.close(); f.store.close(); await rm(f.root, { recursive: true, force: true });
  }
}));
