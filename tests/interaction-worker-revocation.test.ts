import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { LocalSupervisor } from "../core/interfaces/supervisor.ts";
import { readCodexExperienceCandidateTask, readVolatileLearningState, runCodexSessionCollectionOnce } from "../core/codex-session-archive.ts";
import { runExperienceInsightOnce } from "../deploy/experience-learning/session-experience-insights.ts";
import type { ExperienceLearningClient } from "../deploy/experience-learning/worker.ts";
import type { ModelTransport } from "../core/model-gateway.ts";

test("a revoked member does not starve other members and partial failures do not mark completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-multi-owner-revoke-"));
  const project = join(root, "project"), sessions = join(root, "sessions"), state = join(root, "index.json"), data = join(root, "data");
  await mkdir(project); await mkdir(sessions); execFileSync("git", ["init", "--quiet", project]);
  const env = { ...process.env, CRAFT_DATA_DIR: data };
  const store = await new CraftStore(craftPaths(data)).open();
  const supervisor = new LocalSupervisor(new CraftService(store), craftPaths(data)); await supervisor.start();
  try {
    let sessionId = "member-session";
    const partition = (value: string) => { const hash = (text: string) => Number.parseInt(createHash("sha256").update(text).digest("hex").slice(0, 8), 16);
      return hash(value) % 5 === 0 ? "held_out" : hash(`development\0${value}`) % 4 === 0 ? "development" : "candidate_generation"; };
    while (partition(sessionId) !== "candidate_generation") sessionId += "x";
    const event = (payload: JsonObject) => JSON.stringify({ type: "event_msg", payload });
    const response = (payload: JsonObject) => JSON.stringify({ type: "response_item", payload });
    await writeFile(join(sessions, "session.jsonl"), [JSON.stringify({ type: "session_meta", payload: { session_id: sessionId, cwd: project } }),
      event({ type: "task_started", turn_id: "turn-1", started_at: "2026-10-20T00:00:00Z" }),
      response({ type: "message", role: "user", content: [{ type: "input_text", text: "整理项目依赖升级的验证流程" }] }),
      response({ type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "本次已验证依赖升级后运行单测并检查锁文件" }] }),
      event({ type: "task_complete", turn_id: "turn-1", completed_at: "2026-10-20T00:01:00Z" })].join("\n") + "\n");
    await runCodexSessionCollectionOnce({ sessions_root: sessions, state_file: state }, env);
    const snapshot = (await readVolatileLearningState(state, env))!;
    const task = Object.values(snapshot.tasks as Record<string, JsonObject>)[0]!;
    const scope = String(task.project_scope_id), generation = `sha256:${"a".repeat(64)}`;
    const processed = new Set<string>(); const calls: string[] = []; let failKnowledge = true;
    const client: ExperienceLearningClient = { async call(name, args = {}) {
      calls.push(`${name}:${String(args.member ?? "")}`);
      if (name === "craft_experience_insight_projects_internal") return { scopes: [{ id: scope, authorization_generation: generation }] };
      if (name === "craft_experience_insight_processed_get_internal") return { keys: (args.keys as string[]).filter(key => processed.has(key)) };
      if (name === "craft_experience_insight_processed_put_internal") { for (const key of args.keys as string[]) processed.add(key); return { keys: args.keys }; }
      if (name === "craft_experience_insight_claim_internal") return { status: "claimed", token: "test" };
      if (name === "craft_experience_insight_release_internal") return { status: "released" };
      if (name === "craft_experience_insight_lookup_internal") return { status: "revoked_anchor", candidate: null };
      if (name === "craft_evaluation_model_profile_ensure_single") return { status: "ready_for_adapter", profile: { id: "p", version: 1, provider: "codex-cli", model: "m" } };
      if (name === "craft_evaluation_model_profile_get") return { readiness: { status: "ready_for_adapter" } };
      if (name === "craft_interaction_candidate_capture_internal") {
        if (args.member === "memory") return { status: "revoked_anchor", candidate: null };
        if (args.member === "knowledge" && failKnowledge) { failKnowledge = false; throw new Error("temporary knowledge failure"); }
        return { candidate: { id: "knowledge-candidate" } };
      }
      throw new Error(`unexpected ${name}`);
    } };
    const transport: ModelTransport = { acquireCall: () => true, async complete() { return { text: JSON.stringify({ decision: "candidate", title: "经验", applies_when: "项目", insight: "验证", uncertainty: "待验证",
      memory_candidate: { title: "记忆", content: "条件", uncertainty: "待验证" }, knowledge_candidate: { title: "知识", content: "边界", uncertainty: "待验证" } }), model: "m", usage: { input_tokens: 0, output_tokens: 0 } }; } };
    const provider = { provider: "codex-cli", label: "test", protocol: "openai-compatible", base_url: "https://example.invalid/v1", api_key_env: "TEST_KEY", chat_path: "/chat/completions", models: { standard: "m" }, cost_hint: 0, supports_tools: false, host_managed_auth: true } as const;
    const deps = { client, env, providers: [provider], transport, archive_options: { sessions_root: sessions, state_file: state } };
    const debugSource = await readCodexExperienceCandidateTask(task.task_id, scope, { sessions_root: sessions, state_file: state }, env);
    assert.equal(debugSource.status, "ready", JSON.stringify(debugSource));
    await assert.rejects(runExperienceInsightOnce(deps), /temporary knowledge failure/u);
    assert.equal(processed.size, 0);
    assert.equal((await runExperienceInsightOnce(deps)).status, "waiting_for_retry");
    assert.equal((await runExperienceInsightOnce(deps)).status, "candidate_saved");
    assert.equal(processed.size, 1);
    assert.equal(calls.filter(call => call === "craft_interaction_candidate_capture_internal:memory").length, 2);
    assert.equal(calls.filter(call => call === "craft_interaction_candidate_capture_internal:knowledge").length, 2);
    assert.equal(calls.some(call => call.startsWith("craft_experience_insight_capture_internal")), false);
    assert.equal((await runExperienceInsightOnce(deps)).status, "idle");
  } finally { await supervisor.close(); store.close(); await rm(root, { recursive: true, force: true }); }
});
