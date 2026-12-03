import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexExperienceCandidateTaskBatch, codexExperienceRelatedTasks, readVolatileLearningState, runCodexSessionCollectionOnce } from "../core/codex-session-archive.ts";
import type { CraftStore } from "../core/infrastructure/store.ts";
import type { LocalSupervisor } from "../core/interfaces/supervisor.ts";

let fixtureRoot: string;
let priorDataRoot: string | undefined;
let fixtureStore: CraftStore;
let fixtureSupervisor: LocalSupervisor;
test.before(async () => {
  const { CraftStore } = await import("../core/infrastructure/store.ts");
  const { CraftService } = await import("../core/service.ts");
  const { craftPaths } = await import("../core/infrastructure/paths.ts");
  const { LocalSupervisor } = await import("../core/interfaces/supervisor.ts");
  fixtureRoot = await mkdtemp(join(realpathSync(tmpdir()), "craft-cross-state-"));
  priorDataRoot = process.env.CRAFT_DATA_DIR;
  process.env.CRAFT_DATA_DIR = fixtureRoot;
  fixtureStore = await new CraftStore(craftPaths(fixtureRoot)).open();
  fixtureSupervisor = new LocalSupervisor(new CraftService(fixtureStore), craftPaths(fixtureRoot));
  await fixtureSupervisor.start();
});
test.after(async () => {
  await fixtureSupervisor?.close(); fixtureStore?.close();
  if (priorDataRoot === undefined) delete process.env.CRAFT_DATA_DIR;
  else process.env.CRAFT_DATA_DIR = priorDataRoot;
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

test("跨会话仅关联唯一明确主题，并拒绝歧义与其他项目", async () => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), "craft-cross-session-"));
  try {
    const project = join(root, "project"), foreign = join(root, "foreign"), sessions = join(root, "sessions"), state = join(root, "runtime", "state.json");
    await Promise.all([mkdir(project), mkdir(foreign), mkdir(sessions)]);
    execFileSync("git", ["init", "--quiet", project]); execFileSync("git", ["init", "--quiet", foreign]);
    const ids = ["old-topic", "new-topic", "ambiguous-topic", "foreign-topic"].map(seed => {
      let id = seed;
      while (parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) % 5 === 0) id += "x";
      return id;
    });
    const write = async (id: string, cwd: string, goal: string, day: number) => {
      const stamp = `2026-10-${day}T00:00:00Z`;
      const rows = [{ type: "session_meta", payload: { session_id: id, cwd } },
        { type: "event_msg", payload: { type: "task_started", turn_id: id, started_at: stamp } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: goal }] } },
        { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "本次分析了服务启动异常并记录结果" }] } },
        { type: "event_msg", payload: { type: "task_complete", turn_id: id, completed_at: stamp } }];
      await writeFile(join(sessions, `${id}.jsonl`), rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    };
    await write(ids[0]!, project, "排查服务启动故障并分析日志", 20);
    await write(ids[1]!, project, "继续处理上次的服务启动故障", 21);
    await write(ids[3]!, foreign, "排查服务启动故障并分析日志", 20);
    const options = { sessions_root: sessions, state_file: state };
    await runCodexSessionCollectionOnce(options);
    const index = await readVolatileLearningState(state) as any;
    const current = Object.values(index.tasks as Record<string, any>).find((task: any) => task.session_id === ids[1]) as any;
    let batch = await codexExperienceCandidateTaskBatch(current.project_scope_id, options);
    let anchor = (batch.tasks as any[]).find(task => task.session_id === ids[1]);
    assert.deepEqual((await codexExperienceRelatedTasks(current.project_scope_id, anchor, options)).map(item => item.session_id), [ids[0]]);
    const { readFile } = await import("node:fs/promises");
    const original = await readFile(join(sessions, `${ids[0]}.jsonl`), "utf8");
    await writeFile(join(sessions, `${ids[0]}.jsonl`), original.replace("排查服务启动故障并分析日志", "修改后的不同来源内容"));
    assert.deepEqual(await codexExperienceRelatedTasks(current.project_scope_id, anchor, options), []);
    await writeFile(join(sessions, `${ids[0]}.jsonl`), original);
    await write(ids[2]!, project, "重新检查服务启动故障的配置", 20);
    await runCodexSessionCollectionOnce(options);
    batch = await codexExperienceCandidateTaskBatch(current.project_scope_id, options);
    anchor = (batch.tasks as any[]).find(task => task.session_id === ids[1]);
    assert.deepEqual(await codexExperienceRelatedTasks(current.project_scope_id, anchor, options), []);
    let heldout = "cross-heldout";
    while (parseInt(createHash("sha256").update(heldout).digest("hex").slice(0, 8), 16) % 5 !== 0) heldout += "x";
    await write(heldout, project, "排查服务启动故障并比较配置", 20);
    await runCodexSessionCollectionOnce(options);
    batch = await codexExperienceCandidateTaskBatch(current.project_scope_id, options);
    anchor = (batch.tasks as any[]).find(task => task.session_id === ids[1]);
    assert.deepEqual(await codexExperienceRelatedTasks(current.project_scope_id, anchor, options), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("跨会话来源经 Worker 提取并由 MCP 召回，来源变化后失效", async () => {
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { craftPaths } = await import("../core/infrastructure/paths.ts");
  const { stableDigest } = await import("../core/digest.ts");
  const { LocalSupervisor } = await import("../core/interfaces/supervisor.ts");
  const { openCapabilityService } = await import("../core/interfaces/mcp/runtime.ts");
  const { openOwnedLearningClients } = await import("../deploy/experience-learning/owned-client.ts");
  const { mintEvolutionProjectBinding } = await import("../core/evolution-project-binding.ts");
  const { runExperienceInsightOnce } = await import("../deploy/experience-learning/session-experience-insights.ts");
  const { McpServer } = await import("../core/mcp.ts");
  const { registerVolatileLearningState, writeVolatileLearningState } = await import("../core/codex-session-archive.ts");
  const root = await mkdtemp(join(realpathSync(tmpdir()), "craft-cross-worker-"));
  const originalEntrypoint = process.argv[1]; process.argv[1] = resolve("bin/craft-mcp.ts");
  const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data"), CODEX_HOME: root };
  let experience: any, runtime: any, context: any, supervisor: any, clients: any;
  try {
    const project = join(root, "project"), sessions = join(root, "sessions"), state = join(root, "state.json");
    await mkdir(project); await mkdir(sessions); execFileSync("git", ["init", "--quiet", project]);
    const select = (seed: string) => { let id = seed; while (parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) % 5 === 0) id += "x"; return id; };
    const old = select("old-cross"), current = select("new-cross");
    const source = (id: string, goal: string, reply: string, date: string) => [
      { type: "session_meta", payload: { session_id: id, cwd: project } },
      { type: "event_msg", payload: { type: "task_started", turn_id: id, started_at: date } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: goal }] } },
      { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: reply }] } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: id, completed_at: date } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    const oldPath = join(sessions, "old.jsonl");
    await writeFile(oldPath, source(old, "排查服务启动故障并检查网络", "发现依赖连接可能影响启动", "2026-10-20T00:00:00Z"));
    await writeFile(join(sessions, "new.jsonl"), source(current, "继续处理上次的服务启动故障", "先检查依赖连接和权限", "2026-10-21T00:00:00Z"));
    experience = await openCapabilityService("experience", env); runtime = await openCapabilityService("runtime", env); context = await openCapabilityService("context", env);
    supervisor = new LocalSupervisor(context.service, craftPaths(env.CRAFT_DATA_DIR)); await supervisor.start();
    const options = { sessions_root: sessions, state_file: state };
    await runCodexSessionCollectionOnce(options, env);
    const snapshot = await readVolatileLearningState(state, env) as any;
    const task = Object.values(snapshot.tasks as Record<string, any>).find((item: any) => item.session_id === current) as any;
    const scope = { kind: "project" as const, id: String(task.project_scope_id) };
    const alias = { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope };
    context.store.create("scope_alias", "cross-context", alias); experience.store.create("scope_alias", "cross-experience", alias);
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: current, turn_id: current, project_root: project, scope });
    const archivePath = join(craftPaths(env.CRAFT_DATA_DIR).runtimeDir, "codex-session-collection.json");
    registerVolatileLearningState(archivePath, env); await writeVolatileLearningState(archivePath, snapshot, env);
    clients = await openOwnedLearningClients(env);
    const client = { async call(name: string, args: any) {
      if (name === "craft_evaluation_model_profile_ensure_single") return { status: "ready_for_adapter", profile: { id: "p", version: 1, provider: "codex-cli", model: "test-model" } };
      if (name === "craft_evaluation_model_profile_get") return { readiness: { status: "ready_for_adapter" } };
      return clients.experience.call(name, args);
    } };
    const requests: string[] = [];
    const provider = { provider: "codex-cli", label: "test", protocol: "openai-compatible", base_url: "https://example.invalid/v1", api_key_env: "TEST_KEY", chat_path: "/chat/completions", models: { standard: "test-model" }, cost_hint: 0, supports_tools: false, host_managed_auth: true } as any;
    const transport = { acquireCall: () => true, async complete(_provider: any, request: any) {
      requests.push(JSON.stringify(request.body));
      return { text: requests.length !== 2 ? '{"decision":"skip"}' : JSON.stringify({ decision: "candidate", title: "跨会话启动判断", applies_when: "服务启动", insight: "检查依赖连接和权限", uncertainty: "待验证", source_task_ids: ["t0", "t1"] }), model: "test-model", usage: null };
    } };
    const deps = { client, env, providers: [provider], transport, archive_options: options };
    assert.equal((await runExperienceInsightOnce(deps)).status, "skipped");
    assert.equal((await runExperienceInsightOnce(deps)).status, "candidate_saved");
    assert.match(requests[1]!, /排查服务启动故障并检查网络/u);
    const server = new McpServer(context.service, "component-context-agent");
    const recall = () => server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_context_open", arguments: { project_root: project, query: "跨会话启动判断", members: ["experience"], include_codebase: false } } });
    assert.match(JSON.stringify(await recall()), /跨会话启动判断/u);
    const alternate = select("alternate-cross");
    await writeFile(join(sessions, "alternate.jsonl"), source(alternate, "再次排查服务启动故障的配置", "检查服务配置", "2026-10-20T01:00:00Z"));
    await runCodexSessionCollectionOnce(options, env);
    await writeVolatileLearningState(archivePath, (await readVolatileLearningState(state, env))!, env);
    const priorCount = requests.length;
    for (let i = 0; i < 4; i++) await runExperienceInsightOnce(deps);
    const ambiguousRequest = requests.slice(priorCount).find(request => request.includes("继续处理上次的服务启动故障"));
    assert(ambiguousRequest, "歧义来源变化后应重新评估当前任务");
    assert.doesNotMatch(ambiguousRequest, /related_tasks|排查服务启动故障并检查网络|再次排查服务启动故障的配置/u);
    await writeFile(oldPath, (await readFile(oldPath, "utf8")).replace("排查服务启动故障并检查网络", "排查服务关闭故障并检查网络"));
    assert.doesNotMatch(JSON.stringify(await recall()), /跨会话启动判断/u);
  } finally {
    process.argv[1] = originalEntrypoint; clients?.close(); await supervisor?.close(); context?.close(); runtime?.close(); experience?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("跨会话关联拒绝普通续写、超时来源及非首轮", async () => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), "craft-cross-boundaries-"));
  try {
    const project = join(root, "project"), sessions = join(root, "sessions"), state = join(root, "state.json");
    await mkdir(project); await mkdir(sessions); execFileSync("git", ["init", "--quiet", project]);
    const select = (seed: string) => { let id = seed; while (parseInt(createHash("sha256").update(id).digest("hex").slice(0, 8), 16) % 5 === 0) id += "x"; return id; };
    const prior = select("boundary-prior"), ordinary = select("boundary-ordinary"), late = select("boundary-late"), second = select("boundary-second"), short = select("boundary-short");
    const event = (payload: object) => JSON.stringify({ type: "event_msg", payload });
    const message = (role: string, text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", role, ...(role === "assistant" ? { phase: "final_answer" } : {}), content: [{ type: role === "user" ? "input_text" : "output_text", text }] } });
    const turn = (id: string, date: string, goal: string) => [event({ type: "task_started", turn_id: id, started_at: date }), message("user", goal),
      message("assistant", "完成当前检查并记录观察"), event({ type: "task_complete", turn_id: id, completed_at: date })].join("\n") + "\n";
    const header = (id: string) => JSON.stringify({ type: "session_meta", payload: { session_id: id, cwd: project } }) + "\n";
    await writeFile(join(sessions, "prior.jsonl"), header(prior) + turn("prior", "2026-10-01T00:00:00Z", "排查服务启动故障并检查网络"));
    await writeFile(join(sessions, "ordinary.jsonl"), header(ordinary) + turn("ordinary", "2026-10-02T00:00:00Z", "继续吧"));
    await writeFile(join(sessions, "short.jsonl"), header(short) + turn("short", "2026-10-20T00:30:00Z", "嗯"));
    await writeFile(join(sessions, "late.jsonl"), header(late) + turn("late", "2026-10-15T00:00:00Z", "继续处理上次的服务启动故障"));
    await writeFile(join(sessions, "second.jsonl"), header(second) + turn("first", "2026-10-02T01:00:00Z", "检查完全无关的缓存配置")
      + turn("second", "2026-10-02T02:00:00Z", "继续处理上次的服务启动故障"));
    const options = { sessions_root: sessions, state_file: state };
    await runCodexSessionCollectionOnce(options);
    const snapshot = await readVolatileLearningState(state) as any;
    const scope = Object.values(snapshot.tasks as Record<string, any>)[0].project_scope_id;
    const tasks = (await codexExperienceCandidateTaskBatch(scope, options)).tasks as any[];
    for (const turnId of ["ordinary", "short", "late", "second"]) {
      const anchor = tasks.find(task => task.turn_id === turnId);
      assert(anchor, `应索引 ${turnId}`);
      assert.deepEqual(await codexExperienceRelatedTasks(scope, anchor, options), [], turnId);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
