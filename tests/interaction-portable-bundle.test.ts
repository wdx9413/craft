import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { stableDigest } from "../core/digest.ts";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { LocalSupervisor } from "../core/interfaces/supervisor.ts";
import { mintEvolutionProjectBinding, interactionEnrollmentEpoch } from "../core/evolution-project-binding.ts";
import { clearVolatileLearningState, readVolatileLearningState, registerVolatileLearningState, runCodexSessionCollectionOnce, writeVolatileLearningState } from "../core/codex-session-archive.ts";
import { projectIdentityFromRoot } from "../core/scope-identity.ts";
import { saveInteractionCandidate } from "../core/interaction-candidates.ts";
import { McpServer } from "../core/mcp.ts";

const craftRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
type ChildExit = { code: number | null; signal: NodeJS.Signals | null };
async function waitForChildLock(child: ChildProcessWithoutNullStreams, exited: Promise<ChildExit>, errors: () => string): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    once(child.stdout, "data").then(([chunk]) => String(chunk)),
    exited.then(result => { throw new Error(`child exited before lock: ${JSON.stringify(result)} ${errors()}`); }),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`child lock timed out: ${errors()}`)), 30_000); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

test("portable child startup fails promptly with its error if it exits before signaling", async () => {
  const child = spawn(process.execPath, ["-e", "process.stderr.write('startup failure'); process.exit(7)"], { cwd: craftRoot, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = ""; child.stderr.on("data", chunk => { stderr += String(chunk); });
  const exited = new Promise<ChildExit>((resolve, reject) => { child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal })); });
  try { await assert.rejects(waitForChildLock(child, exited, () => stderr), /child exited before lock:.*startup failure/u); }
  finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited.catch(() => undefined); }
});

test("portable interaction candidates require project binding, revalidate source and respect local revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-bundle-"));
  const hostA = join(root, "host-a"), hostB = join(root, "host-b"), projectA = join(root, "project-a"), projectB = join(root, "project-b");
  await Promise.all([mkdir(hostA), mkdir(hostB), mkdir(projectA), mkdir(projectB)]);
  const sessionsA = join(hostA, "sessions"), sessionsB = join(hostB, "sessions");
  await Promise.all([mkdir(sessionsA), mkdir(sessionsB)]);
  execFileSync("git", ["init", "--quiet", projectA]); execFileSync("git", ["init", "--quiet", projectB]);
  let session = "bundle-session"; while (parseInt(createHash("sha256").update(session).digest("hex").slice(0, 8), 16) % 5 === 0) session += "x";
  const sourcePathA = join(sessionsA, "source.jsonl"), sourcePathB = join(sessionsB, "source.jsonl"), turn = "bundle-turn";
  const records = [{ type: "session_meta", payload: { session_id: session, cwd: projectA } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turn, started_at: "2026-10-20T00:00:00Z" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "排查项目服务启动时依赖问题" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "服务启动前检查依赖连接状态" }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: turn, completed_at: "2026-10-20T00:01:00Z" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "related-turn", started_at: "2026-10-20T00:02:00Z" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "确认服务依赖的访问权限" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "检查连接后再核验权限状态" }] } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "related-turn", completed_at: "2026-10-20T00:03:00Z" } }];
  await writeFile(sourcePathA, records.map(record => JSON.stringify(record)).join("\n") + "\n");
  const resources: Array<{ close(): void }> = [], supervisors: LocalSupervisor[] = [];
  try {
    const rulesA = join(root, "rules-a.json"), rulesB = join(root, "rules-b.json");
    await Promise.all([writeFile(rulesA, JSON.stringify([{ name: "marker", pattern: "SENSITIVE_MARKER" }])), writeFile(rulesB, JSON.stringify([{ name: "marker", pattern: "SENSITIVE_MARKER" }]))]);
    const envA = { ...process.env, CRAFT_DATA_DIR: join(root, "data-a"), CODEX_HOME: hostA, CRAFT_DATASEC_RULES: rulesA };
    const envB = { ...process.env, CRAFT_DATA_DIR: join(root, "data-b"), CODEX_HOME: hostB, CRAFT_DATASEC_RULES: rulesB };
    const runtimeA = await openCapabilityService("runtime", envA); resources.push(runtimeA);
    const contextA = await openCapabilityService("context", envA); resources.push(contextA);
    const supervisorA = new LocalSupervisor(contextA.service, craftPaths(envA.CRAFT_DATA_DIR)); supervisors.push(supervisorA); await supervisorA.start();
    const stateA = join(craftPaths(envA.CRAFT_DATA_DIR).runtimeDir, "codex-session-collection.json");
    registerVolatileLearningState(stateA, envA);
    await runCodexSessionCollectionOnce({ sessions_root: sessionsA, state_file: stateA }, envA);
    const snapshot = await readVolatileLearningState(stateA, envA) as any;
    const task = Object.values(snapshot.tasks as Record<string, any>).find((item: any) => item.turn_id === turn) as any;
    const related = Object.values(snapshot.tasks as Record<string, any>).find((item: any) => item.turn_id === "related-turn") as any;
    const scope = { kind: "project" as const, id: String(task.project_scope_id) };
    const setup = async (env: NodeJS.ProcessEnv, project: string, context: typeof contextA, scope: { kind: "project"; id: string }) => {
      const aliases = { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope };
      context.store.create("scope_alias", "alias", aliases);
      const binding = mintEvolutionProjectBinding(context.store, { host: "codex", session_id: session, turn_id: turn, project_root: project, scope });
      context.store.prepareLearningEnrollmentAuthority(scope.id);
      const memory = await openCapabilityService("memory", env), knowledge = await openCapabilityService("knowledge", env); resources.push(memory, knowledge);
      memory.store.setProjectAliasSource(context.store); knowledge.store.setProjectAliasSource(context.store);
      return { binding, memory, knowledge };
    };
    const a = await setup(envA, projectA, contextA, scope);
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: task.task_id, session_id: session, turn_id: turn, source_digest: task.source_ref,
      related_sources: [{ kind: "verified_host_archive", project_scope_id: scope.id, task_id: related.task_id, session_id: session, turn_id: "related-turn", source_digest: related.source_ref }] };
    for (const member of ["memory", "knowledge"] as const) await saveInteractionCandidate(a[member].store, member, { scope: scope.id, source_ref: source,
      authorization_epoch: interactionEnrollmentEpoch(contextA.store, scope.id), title: `服务启动${member}`, content: "检查依赖连接状态", uncertainty: "待验证" }, async () => "current");
    const composedA = await openCapabilityService("context", envA); resources.push(composedA);
    const call = async (server: McpServer, args: Record<string, unknown>) => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_knowledge_memory_bundle", arguments: args } }))!.result as any;
    const serverA = new McpServer(composedA.service, "component-context-complete");
    assert.equal((await call(serverA, { operation: "interaction_export" })).isError, true);
    const found = a.memory.store.list("memory_interaction_candidate", 10, undefined, false, undefined, `project:${scope.id}`)[0]!;
    const stored = a.memory.store.get("memory_interaction_candidate", String(found.id));
    const changed = a.memory.store.updateIfVersion("memory_interaction_candidate", String(stored.id), Number(stored.version), { ...stored, content: "SENSITIVE_MARKER" });
    assert.equal((await call(serverA, { operation: "interaction_export", project_binding: a.binding })).isError, true);
    a.memory.store.updateIfVersion("memory_interaction_candidate", String(stored.id), Number(changed.version), stored);
    const exported = await call(serverA, { operation: "interaction_export", project_binding: a.binding });
    assert.notEqual(exported.isError, true, JSON.stringify(exported));
    const bundle = exported.structuredContent.bundle; assert.equal(bundle.entries.length, 2);
    assert.equal(exported.structuredContent.offline_revocations_propagated, false);
    const runtimeB = await openCapabilityService("runtime", envB); resources.push(runtimeB);
    const contextB = await openCapabilityService("context", envB); resources.push(contextB);
    const supervisorB = new LocalSupervisor(contextB.service, craftPaths(envB.CRAFT_DATA_DIR)); supervisors.push(supervisorB); await supervisorB.start();
    const stateB = join(craftPaths(envB.CRAFT_DATA_DIR).runtimeDir, "codex-session-collection.json"); registerVolatileLearningState(stateB, envB);
    const untouchedState = join(craftPaths(envB.CRAFT_DATA_DIR).runtimeDir, "unmapped-session.json");
    registerVolatileLearningState(untouchedState, envB);
    const rawArchive = records.map(record => JSON.stringify(record)).join("\n") + "\n";
    await writeFile(sourcePathB, rawArchive);
    await runCodexSessionCollectionOnce({ sessions_root: sessionsB, state_file: untouchedState }, envB);
    const untouchedSnapshot = await readVolatileLearningState(untouchedState, envB) as any;
    const untouchedTask = Object.values(untouchedSnapshot.tasks as Record<string, any>).find((item: any) => item.turn_id === turn) as any;
    assert.equal(untouchedTask.project_scope_id, scope.id);
    const scopeB = projectIdentityFromRoot(projectB).canonical_scope as { kind: "project"; id: string };
    const b = await setup(envB, projectB, contextB, scopeB);
    const composedB = await openCapabilityService("context", envB); resources.push(composedB);
    const serverB = new McpServer(composedB.service, "component-context-complete");
    await writeVolatileLearningState(stateB, untouchedSnapshot, envB);
    const unmapped = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert(unmapped.structuredContent.results.every((item: any) => item.status === "unavailable"));
    assert.equal(b.memory.store.count("memory_interaction_candidate"), 0);
    await clearVolatileLearningState(stateB, envB);
    const migratedRecords = records.map((record, index) => index === 0 ? { type: "session_meta", payload: { session_id: session, cwd: projectB } } : record);
    await writeFile(sourcePathB, migratedRecords.map(record => JSON.stringify(record)).join("\n") + "\n");
    await runCodexSessionCollectionOnce({ sessions_root: sessionsB, state_file: stateB }, envB);
    const snapshotB = await readVolatileLearningState(stateB, envB) as any;
    const taskB = Object.values(snapshotB.tasks as Record<string, any>).find((item: any) => item.turn_id === turn) as any;
    assert.equal(taskB.project_scope_id, scopeB.id);
    assert.notEqual(scopeB.id, scope.id); assert.equal(taskB.source_ref, task.source_ref);
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, bundle })).isError, true);
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, bundle })).isError, true);
    for (const invalid of [null, [], "invalid"]) assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: invalid })).isError, true);
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...bundle, scope: `project:${"f".repeat(64)}` } })).isError, true);
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...bundle, digest: "sha256:invalid" } })).isError, true);
    const malformedIdentity = { format: bundle.format, scope: bundle.scope, entries: [{ ...bundle.entries[0], member: "experience" }] };
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...malformedIdentity, digest: stableDigest(malformedIdentity) } })).isError, true);
    const extraIdentity = { format: bundle.format, scope: bundle.scope, entries: [{ ...bundle.entries[0], unexpected: "value" }] };
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...extraIdentity, digest: stableDigest(extraIdentity) } })).isError, true);
    for (const invalid of [null, [], "invalid"]) {
      const badEntry = { format: bundle.format, scope: bundle.scope, entries: [invalid] };
      assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...badEntry, digest: stableDigest(badEntry) } })).isError, true);
    }
    const sensitiveIdentity = { format: bundle.format, scope: bundle.scope, entries: [{ ...bundle.entries[0], content: "SENSITIVE_MARKER" }] };
    assert.equal((await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...sensitiveIdentity, digest: stableDigest(sensitiveIdentity) } })).isError, true);
    assert.equal(b.memory.store.count("memory_interaction_candidate"), 0);
    const wrongRelated = { format: bundle.format, scope: bundle.scope, entries: [{ ...bundle.entries[0], source_ref: { ...bundle.entries[0].source_ref,
      related_sources: [{ ...bundle.entries[0].source_ref.related_sources[0], project_scope_id: scopeB.id }] } }] };
    const rejectedRelated = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, allow_archive_mapping: true, bundle: { ...wrongRelated, digest: stableDigest(wrongRelated) } });
    assert.equal(rejectedRelated.structuredContent.results[0].status, "unavailable");
    assert.equal(b.memory.store.count("memory_interaction_candidate"), 0);
    await rename(sourcePathB, `${sourcePathB}.offline`);
    const offline = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert(offline.structuredContent.results.every((item: any) => item.status === "unavailable"));
    assert.equal(b.memory.store.count("memory_interaction_candidate"), 0);
    await rename(`${sourcePathB}.offline`, sourcePathB);
    const partialIdentity = { format: bundle.format, scope: bundle.scope, entries: [bundle.entries[0], { ...bundle.entries[1], source_ref: { ...bundle.entries[1].source_ref, source_digest: "invalid" } }] };
    const partial = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...partialIdentity, digest: stableDigest(partialIdentity) } });
    assert.deepEqual(partial.structuredContent.results.map((item: any) => item.status), ["imported", "unavailable"]);
    const imported = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert.notEqual(imported.isError, true, JSON.stringify(imported));
    assert.deepEqual(imported.structuredContent.results.map((item: any) => item.status), ["imported", "imported"]);
    assert.equal(imported.structuredContent.results[0].idempotent, true);
    const conflicting = { format: bundle.format, scope: bundle.scope, entries: [{ ...bundle.entries[0], content: "同一来源的不同内容" }] };
    const conflict = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle: { ...conflicting, digest: stableDigest(conflicting) } });
    assert.equal(conflict.structuredContent.results[0].status, "unavailable");
    const again = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert(again.structuredContent.results.every((item: any) => item.idempotent === true));
    const recall = await serverB.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "craft_memory_interaction_candidate_list", arguments: { project_binding: b.binding, query: "服务启动" } } });
    assert.match(JSON.stringify(recall), /检查依赖连接状态/u);
    assert.match(JSON.stringify(recall), /imported_unverified/u);
    const originalB = await readFile(sourcePathB, "utf8");
    await writeFile(sourcePathB, originalB.replace("确认服务依赖的访问权限", "更改后的关联来源内容"));
    const staleRelated = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert(staleRelated.structuredContent.results.every((item: any) => item.status === "unavailable"));
    const staleRecall = await serverB.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "craft_memory_interaction_candidate_list", arguments: { project_binding: b.binding, query: "服务启动" } } });
    assert.doesNotMatch(JSON.stringify(staleRecall), /检查依赖连接状态/u);
    await writeFile(sourcePathB, originalB);
    const id = imported.structuredContent.results[0].id, version = imported.structuredContent.results[0].version;
    await serverB.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "craft_memory_interaction_candidate_revoke", arguments: { project_binding: b.binding, candidate_id: id, expected_version: version, reason: "撤销此候选" } } });
    const revoked = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert.equal(revoked.structuredContent.results[0].reason, "revoked");
    await writeFile(sourcePathA, "changed source\n");
    const stillAvailable = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert.equal(stillAvailable.structuredContent.results[1].status, "imported");
    await writeFile(sourcePathB, "changed source\n");
    const unavailable = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true, allow_project_rebind: true, bundle });
    assert(unavailable.structuredContent.results.every((item: any) => item.status === "unavailable"));
    const staleExport = await call(serverA, { operation: "interaction_export", project_binding: a.binding });
    assert.equal(staleExport.structuredContent.partial, true);
    assert.deepEqual(staleExport.structuredContent.bundle.entries, []);
    for (let i = 0; i < 11; i++) await saveInteractionCandidate(a.memory.store, "memory", { scope: scope.id,
      source_ref: { ...source, task_id: `unavailable-${i}` }, authorization_epoch: interactionEnrollmentEpoch(contextA.store, scope.id),
      title: `其他候选${i}`, content: "未核验的来源不会导出", uncertainty: "待验证" }, async () => "current");
    const limited = await call(serverA, { operation: "interaction_export", project_binding: a.binding });
    assert.equal(limited.structuredContent.partial, true);
    assert.doesNotMatch(JSON.stringify(limited), /未核验的来源不会导出/u);
    await rename(projectA, `${projectA}.offline`);
    await writeFile(sourcePathB, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    await clearVolatileLearningState(stateB, envB);
    await runCodexSessionCollectionOnce({ sessions_root: sessionsB, state_file: stateB }, envB);
    const unboundSnapshot = await readVolatileLearningState(stateB, envB) as any;
    const unboundTask = Object.values(unboundSnapshot.tasks as Record<string, any>).find((item: any) => item.turn_id === turn) as any;
    assert.equal(unboundTask.project_scope_id, null);
    const oneKnowledge = { format: bundle.format, scope: bundle.scope, entries: [bundle.entries[1]] };
    const rawBundle = { ...oneKnowledge, digest: stableDigest(oneKnowledge) };
    const mapped = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true,
      allow_project_rebind: true, allow_archive_mapping: true, bundle: rawBundle });
    assert.notEqual(mapped.isError, true, JSON.stringify(mapped));
    assert.equal(mapped.structuredContent.results[0].status, "imported");
    assert.equal(await readFile(sourcePathB, "utf8"), rawArchive);
    const knowledgeRecall = () => serverB.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "craft_knowledge_interaction_candidate_list", arguments: { project_binding: b.binding, query: "服务启动" } } });
    assert.match(JSON.stringify(await knowledgeRecall()), /检查依赖连接状态/u);
    await writeFile(sourcePathB, rawArchive.replace("确认服务依赖的访问权限", "被修改的关联归档内容"));
    assert.doesNotMatch(JSON.stringify(await knowledgeRecall()), /检查依赖连接状态/u);
    await writeFile(sourcePathB, rawArchive);
    const mappingSource = { ...bundle.entries[1].source_ref, project_scope_id: scopeB.id };
    const projectC = join(root, "project-c"); await mkdir(projectC);
    const scopeC = { kind: "project" as const, id: `project:${"9".repeat(64)}` };
    contextB.store.create("scope_alias", "alias-c", { scope: scopeC, status: "active", alias_kind: "path", alias: projectC, alias_digest: stableDigest(projectC) });
    const bindingC = mintEvolutionProjectBinding(contextB.store, { host: "codex", session_id: "other-session", turn_id: "other-turn", project_root: projectC, scope: scopeC });
    contextB.store.prepareLearningEnrollmentAuthority(scopeC.id);
    assert.equal((await call(serverB, { operation: "interaction_mapping_revoke", project_binding: bindingC, approved: true, source_ref: mappingSource })).isError, true);
    const otherProjectRecall = await serverB.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "craft_knowledge_interaction_candidate_list", arguments: { project_binding: bindingC, query: "服务启动" } } });
    assert.doesNotMatch(JSON.stringify(otherProjectRecall), /检查依赖连接状态/u);
    const enrollment = contextB.store.list("context_learning_enrollment", 100, item => (item.scope as any)?.id === scopeB.id)[0]!;
    const disabled = contextB.store.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "disabled" });
    assert.doesNotMatch(JSON.stringify(await knowledgeRecall()), /检查依赖连接状态/u);
    contextB.store.save("context_learning_enrollment", String(disabled.id), { ...disabled, status: "active" });
    assert.doesNotMatch(JSON.stringify(await knowledgeRecall()), /检查依赖连接状态/u);
    const priorMapping = contextB.store.list("context_interaction_source_mapping", 10, item => (item.source as any)?.task_id === task.task_id)[0]!;
    assert.notEqual(priorMapping.authorization_epoch, interactionEnrollmentEpoch(contextB.store, scopeB.id));
    assert.equal((await call(serverB, { operation: "interaction_mapping_revoke", project_binding: b.binding, source_ref: mappingSource })).isError, true);
    assert.equal((await call(serverB, { operation: "interaction_mapping_revoke", approved: true, source_ref: mappingSource })).isError, true);
    const authorityBeforeRace = interactionEnrollmentEpoch(contextB.store, scopeB.id);
    const race = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { openCapabilityService } from './core/interfaces/mcp/runtime.ts';
      const scope = process.argv[1], context = await openCapabilityService('context', process.env);
      try {
        await context.store.withLearningEnrollmentAuthority(scope, async () => {
          process.stdout.write('locked\\n'); await new Promise(resolve => process.stdin.once('data', resolve));
        });
        const enrollment = context.store.list('context_learning_enrollment', 100, item => item.scope?.id === scope)[0];
        const disabled = context.store.save('context_learning_enrollment', String(enrollment.id), { ...enrollment, status: 'disabled' });
        context.store.save('context_learning_enrollment', String(disabled.id), { ...disabled, status: 'active' });
      } finally { context.close(); }
    `, scopeB.id], { cwd: craftRoot, env: envB, stdio: ["pipe", "pipe", "pipe"] });
    let raceErrors = ""; race.stderr.on("data", chunk => { raceErrors += String(chunk); });
    const raceExited = new Promise<ChildExit>((resolve, reject) => {
      race.once("error", reject); race.once("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      const locked = await waitForChildLock(race, raceExited, () => raceErrors);
      assert.match(locked, /locked/u);
      const blockedRevoke = await call(serverB, { operation: "interaction_mapping_revoke", project_binding: b.binding, approved: true, source_ref: mappingSource });
      assert.equal(blockedRevoke.isError, true);
      assert.equal(contextB.store.get("context_interaction_source_mapping", String(priorMapping.id)).lifecycle, "active");
      race.stdin.end("continue");
      const exited = await raceExited; assert.equal(exited.code, 0, raceErrors);
      assert.notEqual(interactionEnrollmentEpoch(contextB.store, scopeB.id), authorityBeforeRace);
    } finally {
      if (race.exitCode === null && race.signalCode === null) race.kill("SIGKILL");
      await raceExited.catch(() => undefined);
    }
    const revokedMapping = await call(serverB, { operation: "interaction_mapping_revoke", project_binding: b.binding, approved: true, source_ref: mappingSource });
    assert.equal(revokedMapping.structuredContent.status, "revoked");
    assert.doesNotMatch(JSON.stringify(await knowledgeRecall()), /检查依赖连接状态/u);
    const activeAfterRevoke = contextB.store.list("context_learning_enrollment", 100, item => (item.scope as any)?.id === scopeB.id)[0]!;
    const disabledAfterRevoke = contextB.store.save("context_learning_enrollment", String(activeAfterRevoke.id), { ...activeAfterRevoke, status: "disabled" });
    contextB.store.save("context_learning_enrollment", String(disabledAfterRevoke.id), { ...disabledAfterRevoke, status: "active" });
    const retryMapping = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true,
      allow_project_rebind: true, allow_archive_mapping: true, bundle: rawBundle });
    assert.equal(retryMapping.structuredContent.results[0].status, "unavailable");
    const relatedOnly = { format: bundle.format, scope: bundle.scope, entries: [{ ...bundle.entries[1],
      source_ref: bundle.entries[1].source_ref.related_sources[0], title: "独立关联来源候选" }] };
    const reapproved = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true,
      allow_project_rebind: true, allow_archive_mapping: true, bundle: { ...relatedOnly, digest: stableDigest(relatedOnly) } });
    assert.equal(reapproved.structuredContent.results[0].status, "imported");
    await writeFile(sourcePathB, migratedRecords.map(record => JSON.stringify(record)).join("\n") + "\n");
    await clearVolatileLearningState(stateB, envB);
    await runCodexSessionCollectionOnce({ sessions_root: sessionsB, state_file: stateB }, envB);
    const noMappingBypass = await call(serverB, { operation: "interaction_import", project_binding: b.binding, approved: true,
      allow_project_rebind: true, bundle: rawBundle });
    assert.equal(noMappingBypass.structuredContent.results[0].status, "unavailable");
  } finally { for (const supervisor of supervisors.reverse()) await supervisor.close(); for (const resource of resources.reverse()) resource.close(); await rm(root, { recursive: true, force: true }); }
});

test("process death during portable import leaves only committed candidates or a body-free intent", async () => {
  const { spawn } = await import("node:child_process");
  const { importInteractionBundle, exportInteractionBundle } = await import("../core/interaction-portable-bundle.ts");
  for (const killAt of [4, 5]) {
    const root = await mkdtemp(join(tmpdir(), "craft-bundle-kill-"));
    const project = join(root, "project"); await mkdir(project);
    const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data") };
    const context = await openCapabilityService("context", env), memory = await openCapabilityService("memory", env), knowledge = await openCapabilityService("knowledge", env);
    try {
      const scope = { kind: "project" as const, id: `project:${"e".repeat(64)}` };
      context.store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
      mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
      context.store.prepareLearningEnrollmentAuthority(scope.id);
      memory.store.setProjectAliasSource(context.store); knowledge.store.setProjectAliasSource(context.store);
      const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: "task", session_id: "s", turn_id: "t", source_digest: `sha256:${"c".repeat(64)}` };
      const entries = ["memory", "knowledge"].map(member => ({ member, title: "可恢复候选", content: "必须在授权内写入", uncertainty: "待验证", source_ref: source }));
      const identity = { format: "craft.interaction-candidate-bundle.v1", scope: scope.id, entries }, bundle = { ...identity, digest: stableDigest(identity) };
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
        import { openCapabilityService } from './core/interfaces/mcp/runtime.ts';
        import { interactionEnrollmentEpoch } from './core/evolution-project-binding.ts';
        import { importInteractionBundle } from './core/interaction-portable-bundle.ts';
        let text=''; for await (const chunk of process.stdin) text += chunk;
        const { scope, bundle, killAt } = JSON.parse(text);
        const context = await openCapabilityService('context', process.env), memory = await openCapabilityService('memory', process.env), knowledge = await openCapabilityService('knowledge', process.env);
        memory.store.setProjectAliasSource(context.store); knowledge.store.setProjectAliasSource(context.store);
        await context.store.withLearningEnrollmentAuthority(scope, async () => {
          const epoch = interactionEnrollmentEpoch(context.store, scope); let checks = 0;
          const authorize = () => { if (interactionEnrollmentEpoch(context.store, scope) !== epoch) throw new Error('revoked'); if (++checks === killAt) process.kill(process.pid, 'SIGKILL'); };
          await importInteractionBundle(bundle, scope, { memory: memory.store, knowledge: knowledge.store }, async () => 'current', epoch, authorize, () => true);
        });
      `], { cwd: craftRoot, env, stdio: ["pipe", "pipe", "pipe"] });
      let stderr = ""; child.stderr.on("data", chunk => { stderr += String(chunk); });
      const stopped = new Promise<string | null>((resolve, reject) => { child.once("error", reject); child.once("exit", (_code, signal) => resolve(signal)); });
      child.stdin.end(JSON.stringify({ scope: scope.id, bundle, killAt }));
      assert.equal(await stopped, "SIGKILL", stderr);
      const memoryRows = memory.store.list("memory_interaction_candidate", 10, undefined, false, undefined, `project:${scope.id}`);
      const epoch = interactionEnrollmentEpoch(context.store, scope.id)!;
      const knowledgeId = `knowledge_interaction_candidate_${stableDigest({ scope: scope.id, source, authorizationEpoch: epoch }).slice(-32)}`;
      const knowledgePending = knowledge.store.find("knowledge_interaction_candidate", knowledgeId);
      assert.equal(memoryRows.length, 1); assert.equal(memoryRows[0]!.lifecycle, "candidate");
      if (killAt === 4) assert.equal(knowledgePending, null);
      else { assert.equal(knowledgePending?.lifecycle, "pending_authorization"); assert.equal(knowledgePending?.content, undefined); }
      const exported = await context.store.withLearningEnrollmentAuthority(scope.id, () => exportInteractionBundle(scope.id,
        { memory: memory.store, knowledge: knowledge.store }, async () => "current", () => interactionEnrollmentEpoch(context.store, scope.id),
        () => { if (interactionEnrollmentEpoch(context.store, scope.id) !== epoch) throw new Error("revoked"); }));
      assert.deepEqual(((exported.bundle as any).entries as any[]).map(item => item.member), ["memory"]);
      const result = await context.store.withLearningEnrollmentAuthority(scope.id, () => importInteractionBundle(bundle, scope.id,
        { memory: memory.store, knowledge: knowledge.store }, async () => "current", epoch,
        () => { if (interactionEnrollmentEpoch(context.store, scope.id) !== epoch) throw new Error("revoked"); }, () => true));
      assert.deepEqual((result.results as any[]).map(item => item.status), ["imported", "imported"]);
      assert.equal((result.results as any[])[0].idempotent, true);
      assert.equal(knowledge.store.get("knowledge_interaction_candidate", String((result.results as any[])[1].id)).lifecycle, "candidate");
    } finally { knowledge.close(); memory.close(); context.close(); await rm(root, { recursive: true, force: true }); }
  }
});

test("policy changes during source verification prevent portable export and import writes", async () => {
  const { importInteractionBundle, exportInteractionBundle } = await import("../core/interaction-portable-bundle.ts");
  const { loadInsightDataSecurityPolicy } = await import("../core/insight-data-security.ts");
  const root = await mkdtemp(join(tmpdir(), "craft-bundle-policy-")), project = join(root, "project"), rules = join(root, "rules.json");
  await mkdir(project); const oldRules = JSON.stringify([{ name: "first", pattern: "BLOCK_FIRST" }]), newRules = JSON.stringify([{ name: "second", pattern: "BLOCK_SECOND" }]);
  await writeFile(rules, oldRules);
  const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data"), CRAFT_DATASEC_RULES: rules };
  const context = await openCapabilityService("context", env), memory = await openCapabilityService("memory", env), knowledge = await openCapabilityService("knowledge", env);
  try {
    const scope = { kind: "project" as const, id: `project:${"f".repeat(64)}` };
    context.store.create("scope_alias", "alias", { scope, status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project) });
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.store.prepareLearningEnrollmentAuthority(scope.id); memory.store.setProjectAliasSource(context.store); knowledge.store.setProjectAliasSource(context.store);
    const epoch = interactionEnrollmentEpoch(context.store, scope.id)!;
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: "t", session_id: "s", turn_id: "t", source_digest: `sha256:${"a".repeat(64)}` };
    const entries = [{ member: "memory", title: "项目候选", content: "验证策略变更", uncertainty: "待验证", source_ref: source }];
    const identity = { format: "craft.interaction-candidate-bundle.v1", scope: scope.id, entries }, bundle = { ...identity, digest: stableDigest(identity) };
    const owners = { memory: memory.store, knowledge: knowledge.store };
    const digest = loadInsightDataSecurityPolicy(env)!.digest;
    const authorize = () => { if (interactionEnrollmentEpoch(context.store, scope.id) !== epoch || loadInsightDataSecurityPolicy(env)?.digest !== digest) throw new Error("policy changed"); };
    await assert.rejects(context.store.withLearningEnrollmentAuthority(scope.id, () => importInteractionBundle(bundle, scope.id, owners, async () => { await writeFile(rules, newRules); return "current"; }, epoch, authorize, () => true)), /policy changed/u);
    assert.equal(memory.store.count("memory_interaction_candidate"), 0);
    await writeFile(rules, oldRules);
    await saveInteractionCandidate(memory.store, "memory", { scope: scope.id, source_ref: source, authorization_epoch: epoch, title: "项目候选", content: "验证策略变更", uncertainty: "待验证" }, async () => "current");
    await assert.rejects(context.store.withLearningEnrollmentAuthority(scope.id, () => exportInteractionBundle(scope.id, owners, async () => { await writeFile(rules, newRules); return "current"; }, () => interactionEnrollmentEpoch(context.store, scope.id), authorize)), /policy changed/u);
    assert.equal(memory.store.count("memory_interaction_candidate"), 1);
  } finally { knowledge.close(); memory.close(); context.close(); await rm(root, { recursive: true, force: true }); }
});

test("DataSec ignores only validated structural hashes and still rejects sensitive prose and identifiers", async () => {
  const { interactionBundleScanText } = await import("../core/interaction-portable-bundle.ts");
  const { loadInsightDataSecurityPolicy } = await import("../core/insight-data-security.ts");
  const root = await mkdtemp(join(tmpdir(), "craft-bundle-digest-policy-")), rules = join(root, "rules.json");
  try {
    await writeFile(rules, JSON.stringify([{ name: "phone", pattern: "12345678901" }]));
    const policy = loadInsightDataSecurityPolicy({ ...process.env, CRAFT_DATASEC_RULES: rules })!;
    const hash = `sha256:${"a".repeat(20)}12345678901${"b".repeat(33)}`;
    const scope = `project:${"c".repeat(20)}12345678901${"d".repeat(33)}`;
    const payload = { digest: hash, scope, entries: [{ title: "普通标题", source_ref: { source_digest: hash, project_scope_id: scope, task_id: "safe-task" } }] };
    assert.equal(policy.allows(interactionBundleScanText(payload)), true);
    assert.equal(policy.allows(interactionBundleScanText({ ...payload, entries: [{ title: "真实敏感号码12345678901" }] })), false);
    assert.equal(policy.allows(interactionBundleScanText({ ...payload, entries: [{ source_ref: { task_id: "task-12345678901" } }] })), false);
    assert.equal(policy.allows(interactionBundleScanText({ ...payload, path: "/tmp/12345678901" })), false);
    assert.equal(policy.allows(interactionBundleScanText({ ...payload, digest: "sha256:12345678901" })), false);
    assert.equal(policy.allows(interactionBundleScanText({ ...payload, arbitrary: { digest: hash, project_scope_id: scope } })), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
