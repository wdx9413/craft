import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { stableDigest } from "../core/digest.ts";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { LocalSupervisor } from "../core/interfaces/supervisor.ts";
import { mintEvolutionProjectBinding } from "../core/evolution-project-binding.ts";
import { codexExperienceCandidateTaskBatch, readVolatileLearningState, registerVolatileLearningState, runCodexSessionCollectionOnce } from "../core/codex-session-archive.ts";
import { openOwnedLearningClients } from "../deploy/experience-learning/owned-client.ts";
import { runExperienceInsightOnce } from "../deploy/experience-learning/session-experience-insights.ts";
import type { ExperienceLearningClient } from "../deploy/experience-learning/worker.ts";
import type { ChatResult, ModelTransport } from "../core/model-gateway.ts";
import { loadInsightDataSecurityPolicy } from "../deploy/experience-learning/insight-data-security.ts";

test("candidate generated before revocation cannot publish after project reauthorization", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-insight-auth-race-"));
  const project = join(root, "project"), sessions = join(root, "sessions"), data = join(root, "data");
  await mkdir(project); await mkdir(sessions);
  const rules = join(root, "rules.json");
  await writeFile(rules, JSON.stringify([{ name: "marker", pattern: "RESTRICTED_CUSTOMER" }]));
  const env = { ...process.env, CRAFT_DATA_DIR: data, CODEX_HOME: root, CRAFT_DATASEC_RULES: rules };
  const experience = await openCapabilityService("experience", env);
  const runtime = await openCapabilityService("runtime", env);
  const context = await openCapabilityService("context", env);
  const supervisor = new LocalSupervisor(context.service, craftPaths(data));
  let clients: Awaited<ReturnType<typeof openOwnedLearningClients>> | undefined;
  try {
    await supervisor.start();
    const scope = (context.service.scopeIdentityResolveProject({ project_root: project }).identity as JsonObject).canonical_scope as { kind: "project"; id: string };
    experience.store.create("scope_alias", "project-alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    let session = "authorization-race-session";
    while (Number.parseInt(createHash("sha256").update(session).digest("hex").slice(0, 8), 16) % 5 === 0) session += "x";
    const row = (type: string, payload: JsonObject) => JSON.stringify({ type, payload });
    await writeFile(join(sessions, "session.jsonl"), [
      row("session_meta", { session_id: session, cwd: project }),
      row("event_msg", { type: "task_started", turn_id: "turn-1", started_at: "2026-10-20T00:00:00Z" }),
      row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "整理服务依赖排查经验" }] }),
      row("response_item", { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "先检查服务依赖及连接结果" }] }),
      row("event_msg", { type: "task_complete", turn_id: "turn-1", completed_at: "2026-10-20T00:01:00Z" }), "",
    ].join("\n"));
    const statePath = join(craftPaths(data).runtimeDir, "codex-session-collection.json");
    registerVolatileLearningState(statePath, env);
    await runCodexSessionCollectionOnce({ sessions_root: sessions, state_file: statePath }, env);
    assert(await readVolatileLearningState(statePath, env));
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: session, turn_id: "turn-1", project_root: project, scope });
    clients = await openOwnedLearningClients(env);
    const owned = clients;
    const generation = (((await owned.experience.call("craft_experience_insight_projects_internal")).scopes as JsonObject[])[0]!).authorization_generation;
    const task = ((await codexExperienceCandidateTaskBatch(scope.id, { sessions_root: sessions, state_file: statePath }, env)).tasks as JsonObject[])[0]!;
    const client: ExperienceLearningClient = { async call(name, args) {
      if (name === "craft_evaluation_model_profile_ensure_single") return { status: "ready_for_adapter", profile: { id: "p", version: 1, provider: "codex-cli", model: "test" } };
      if (name === "craft_evaluation_model_profile_get") return { readiness: { status: "ready_for_adapter" } };
      return owned.experience.call(name, args);
    } };
    let started!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const transport: ModelTransport = { async complete() {
      started(); await gate;
      return { text: JSON.stringify({ decision: "candidate", title: "依赖检查", applies_when: "服务异常", insight: "先核对依赖连接", uncertainty: "待验证" }), usage: {} } as ChatResult;
    } };
    const work = runExperienceInsightOnce({ client, env, archive_options: { sessions_root: sessions, state_file: statePath }, transport });
    await Promise.race([entered, work.then(value => { throw new Error(`worker exited before model: ${JSON.stringify(value)}`); })]);
    const enrollment = context.store.list("context_learning_enrollment", 1, item => (item.scope as JsonObject)?.id === scope.id)[0]!;
    const revoked = context.store.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" });
    context.store.save("context_learning_enrollment", String(revoked.id), { ...enrollment, status: "active" });
    resume();
    await assert.rejects(work, /LearningAuthorizationChanged|LearningProjectScopeForbidden/u);
    assert.equal(experience.store.list("experience_procedure", 100, item => item.title === "依赖检查").length, 0);
    for (const member of ["memory", "knowledge"]) await assert.rejects(owned.experience.call("craft_interaction_candidate_capture_internal", {
      member, scope: scope.id, generation, policy_digest: loadInsightDataSecurityPolicy(env)!.digest,
      source_ref: { kind: "verified_host_archive", project_scope_id: scope.id, task_id: task.task_id, session_id: task.session_id, turn_id: task.turn_id, source_digest: task.source_ref },
      title: "待验证", content: "不会因重授权写入", uncertainty: "待验证",
    }), /LearningAuthorizationChanged|LearningProjectScopeForbidden/u);
  } finally { clients?.close(); await supervisor.close(); context.close(); experience.close(); runtime.close(); await rm(root, { recursive: true, force: true }); }
});
