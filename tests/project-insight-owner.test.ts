import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { stableDigest } from "craft-common-base/digest";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { mintEvolutionProjectBinding } from "../core/evolution-project-binding.ts";
import { requestProjectInsightOwner } from "../core/interfaces/project-insight-owner-worker.ts";
import { McpServer } from "../core/mcp.ts";
import { verifyProjectInsightOwner } from "../core/project-insight-owner.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { DatabaseSync } from "node:sqlite";
import { realpathSync } from "node:fs";

test("owner read-only catalog neither initializes nor migrates and rejects symlinks", async () => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), "craft-readonly-owner-"));
  try {
    const missing = craftPaths(join(root, "missing"));
    await assert.rejects(new CraftStore(missing).open({ ownerReadView: true }));
    const catalog = join(root, "catalog"); await mkdir(catalog);
    const dormantFile = join(catalog, "dormant.db");
    const dormant = new DatabaseSync(dormantFile); dormant.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(x)"); dormant.close();
    const before = await readdir(catalog);
    await assert.rejects(new CraftStore({ ...craftPaths(root), databaseDir: catalog, databaseFile: dormantFile }).open({ ownerReadView: true }));
    assert.deepEqual(await readdir(catalog), before);
    await writeFile(`${dormantFile}-wal`, ""); await symlink(dormantFile, `${dormantFile}-shm`);
    await assert.rejects(new CraftStore({ ...craftPaths(root), databaseDir: catalog, databaseFile: dormantFile }).open({ ownerReadView: true }), /regular WAL files/u);
    const databaseFile = join(catalog, "old.db");
    const database = new DatabaseSync(databaseFile);
    database.exec("PRAGMA journal_mode=WAL; CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO meta VALUES('schema_version','0')");
    const old = { ...craftPaths(root), databaseDir: catalog, databaseFile };
    await assert.rejects(new CraftStore(old).open({ ownerReadView: true }), /outdated/u);
    const check = new DatabaseSync(databaseFile, { readOnly: true });
    assert.equal((check.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as any).value, "0"); check.close();
    const link = join(catalog, "link.db"); await symlink(databaseFile, link);
    await assert.rejects(new CraftStore({ ...old, databaseFile: link }).open({ ownerReadView: true }), /regular database/u);
    const directoryLink = join(root, "catalog-link"); await symlink(catalog, directoryLink);
    await assert.rejects(new CraftStore({ ...old, databaseDir: directoryLink, databaseFile: join(directoryLink, "old.db") }).open({ ownerReadView: true }), /regular directories/u);
    const ancestorLink = join(root, "ancestor-link"); await symlink(root, ancestorLink);
    await assert.rejects(new CraftStore({ ...old, root: join(ancestorLink, "catalog"), databaseDir: join(ancestorLink, "catalog"), databaseFile: join(ancestorLink, "catalog", "old.db") }).open({ ownerReadView: true }), /regular directories/u);
    database.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("project owner returns challenge-bound state and fails closed after source changes or enrollment revocation", async () => {
  const root = await mkdtemp(join(realpathSync(tmpdir()), "craft-owner-status-"));
  const project = join(root, "a"); await mkdir(project);
  const originalEntrypoint = process.argv[1];
  process.argv[1] = process.env.CRAFT_TEST_OWNER_ENTRYPOINT ?? resolve("bin/craft-mcp.ts");
  const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data") };
  const context = await openCapabilityService("context", { ...env, CRAFT_CONTEXT_MEMBERS: "experience" });
  try {
    const scope = (context.service.scopeIdentityResolveProject({ project_root: project }).identity as any).canonical_scope;
    mintEvolutionProjectBinding(context.store, { host: "codex", session_id: "test", turn_id: "one", project_root: project, scope });
    const readOnly = await new CraftStore(context.store.paths).open({ ownerReadView: true });
    try {
      assert(readOnly.list("context_learning_enrollment", 1).length);
    } finally { readOnly.close(); }
    const experience = context.service.ownerServices.get("experience")!;
    const origin = experience.store.create("experience_procedure", "source", { scope: scope.id, lifecycle: "candidate", provenance: "caller_declared",
      source_ref: { kind: "caller_declared", description: "private source content" } });
    const global = experience.store.create("experience_procedure", "global-source", { scope: "global:global", lifecycle: "candidate", routeable: false,
      experience_insight_candidate: true, title: "crossprojecttiming", applies_when: "crossprojecttiming", insight: "crossprojecttiming guidance", uncertainty: "unverified",
      source_ref: { kind: "project_insight_candidate", project_scope_id: scope.id, procedure_id: origin.id, version: origin.version, digest: stableDigest(origin) } });
    for (let i = 0; i < 2; i++) experience.store.create("experience_procedure", `global-extra-${i}`, {
      scope: "global:global", lifecycle: "candidate", routeable: false, experience_insight_candidate: true,
      title: "crossprojecttiming", applies_when: "crossprojecttiming", insight: `crossprojecttiming extra ${i}`, uncertainty: "unverified",
      source_ref: { kind: "project_insight_candidate", project_scope_id: scope.id, procedure_id: origin.id, version: origin.version, digest: stableDigest(origin) } });
    const projectB = join(root, "b"); await mkdir(projectB);
    const scopeB = (context.service.scopeIdentityResolveProject({ project_root: projectB }).identity as any).canonical_scope;
    const challenge = { nonce: "test-nonce", project_scope_id: scope.id, procedure_id: origin.id, version: origin.version, digest: stableDigest(origin),
      requesting_scope_id: scopeB.id, global_id: global.id, global_version: global.version, global_digest: stableDigest(global), source_ref_digest: stableDigest(global.source_ref) };
    const server = new McpServer(context.service, "component-context-complete");
    if (process.env.CRAFT_TEST_OWNER_BENCHMARK === "1") {
      experience.store.create("experience_procedure", "latency-global", { ...global, id: "latency-global", title: "latencyunique", applies_when: "latencyunique", insight: "latencyunique guidance" });
      const samples: number[] = [];
      for (let i = 0; i < 20; i++) {
        const started = performance.now();
        const result = await server.handle({ jsonrpc: "2.0", id: i + 10, method: "tools/call", params: { name: "craft_context_open", arguments: {
          project_root: projectB, query: "latencyunique", include_codebase: false, include_global: true } } });
        samples.push(performance.now() - started);
        assert.match(JSON.stringify(result), /latencyunique guidance/u);
      }
      samples.sort((a, b) => a - b);
      process.stdout.write(`owner_context_samples=20 p95_ms=${samples[18]!.toFixed(1)} p99_ms=${samples[19]!.toFixed(1)} max_ms=${samples[19]!.toFixed(1)}\n`);
    }
    const query = async () => (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_context_open", arguments: {
      project_root: projectB, query: "crossprojecttiming", include_codebase: false, include_global: true, response_detail: "full", max_tokens: 100000 } } }))?.result;
    const started = Date.now();
    const initial = JSON.stringify(await query());
    assert.match(initial, /crossprojecttiming (?:guidance|extra)/u);
    assert.doesNotMatch(initial, new RegExp(scope.id, "u"));
    assert.doesNotMatch(initial, /"procedure_id":"source"/u);
    assert.doesNotMatch(initial, new RegExp(stableDigest(origin), "u"));
    assert(Date.now() - started < 7_000, "three candidates share a bounded verification budget");
    const first = await requestProjectInsightOwner(challenge, env);
    assert.equal(first.status, "caller_declared");
    assert.equal(first.nonce, challenge.nonce);
    assert.equal(first.challenge_digest, stableDigest(challenge));
    assert.doesNotMatch(JSON.stringify(first), /private source content/u);
    const deferredOrigin = experience.store.create("experience_procedure", "deferred-source", { scope: scope.id, lifecycle: "candidate",
      source_ref: { kind: "verified_host_archive" } });
    const deferredGlobal = experience.store.create("experience_procedure", "deferred-global", { ...global, id: "deferred-global",
      source_ref: { kind: "project_insight_candidate", project_scope_id: scope.id, procedure_id: deferredOrigin.id, version: deferredOrigin.version, digest: stableDigest(deferredOrigin) } });
    const deferredChallenge = { ...challenge, procedure_id: deferredOrigin.id, version: deferredOrigin.version, digest: stableDigest(deferredOrigin),
      global_id: deferredGlobal.id, global_version: deferredGlobal.version, global_digest: stableDigest(deferredGlobal), source_ref_digest: stableDigest(deferredGlobal.source_ref) };
    let resume!: (status: "current") => void, entered!: () => void;
    const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
    const pending = verifyProjectInsightOwner(deferredChallenge, context.store, experience.store, env, async () => {
      entered(); return await new Promise<"current">(resolve => { resume = resolve; });
    });
    await enteredPromise;
    const aliasB = context.store.list("scope_alias", 1, item => (item.scope as any)?.id === scopeB.id)[0]!;
    context.store.save("scope_alias", String(aliasB.id), { ...aliasB, status: "revoked" });
    resume("current");
    assert.equal((await pending).status, "unavailable");
    context.store.save("scope_alias", String(aliasB.id), { ...aliasB, status: "active" });
    const enteredAgain = new Promise<void>(resolve => { entered = resolve; });
    const pendingGlobal = verifyProjectInsightOwner(deferredChallenge, context.store, experience.store, env, async () => {
      entered(); return await new Promise<"current">(resolve => { resume = resolve; });
    });
    await enteredAgain;
    experience.store.save("experience_procedure", String(deferredGlobal.id), { ...deferredGlobal, lifecycle: "rolled_back" });
    resume("current");
    assert.equal((await pendingGlobal).status, "unavailable");
    const changingSource = experience.store.create("experience_procedure", "changing-source", { scope: scope.id, lifecycle: "candidate", source_ref: { kind: "verified_host_archive" } });
    const changingGlobal = experience.store.create("experience_procedure", "changing-global", { ...global, id: "changing-global",
      source_ref: { kind: "project_insight_candidate", project_scope_id: scope.id, procedure_id: changingSource.id, version: changingSource.version, digest: stableDigest(changingSource) } });
    const changingChallenge = { ...challenge, procedure_id: changingSource.id, version: changingSource.version, digest: stableDigest(changingSource),
      global_id: changingGlobal.id, global_version: changingGlobal.version, global_digest: stableDigest(changingGlobal), source_ref_digest: stableDigest(changingGlobal.source_ref) };
    assert.equal((await verifyProjectInsightOwner(changingChallenge, context.store, experience.store, env, async () => "changed")).status, "changed");
    assert.equal((await verifyProjectInsightOwner(changingChallenge, context.store, experience.store, env, async () => { throw new Error("private read error"); })).status, "unavailable");
    const sourceChanged = await verifyProjectInsightOwner(changingChallenge, context.store, experience.store, env, async () => {
      experience.store.save("experience_procedure", String(changingSource.id), { ...changingSource, lifecycle: "rolled_back" });
      return "current";
    });
    assert.equal(sourceChanged.status, "changed");
    assert(!JSON.stringify(sourceChanged).includes("private read error"));
    assert.equal((await requestProjectInsightOwner(challenge, { ...env, CRAFT_PROJECT_INSIGHT_OWNER_ENTRYPOINT: "/attacker/craft-mcp.ts" })).status, "caller_declared");
    for (const invalid of [{ ...challenge, procedure_id: "guessed" }, { ...challenge, global_id: "guessed" },
      { ...challenge, project_scope_id: `project:${"f".repeat(64)}` }, { ...challenge, requesting_scope_id: `project:${"e".repeat(64)}` }])
      assert.equal((await requestProjectInsightOwner(invalid, env)).status, "unavailable");
    const privateGlobal = experience.store.create("experience_procedure", "private-global", { ...global, id: "private-global", title: "privateuniqueword",
      scope_envelope: { audience: { mode: "private", principal_ids: ["owner"] } } });
    const privateChallenge = { ...challenge, global_id: privateGlobal.id, global_version: privateGlobal.version, global_digest: stableDigest(privateGlobal), principal_id: "owner" };
    assert.equal((await requestProjectInsightOwner(privateChallenge, env)).status, "unavailable");
    const privateResult = await server.handle({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "craft_context_open", arguments: {
      project_root: projectB, query: "privateuniqueword", principal_id: "owner", include_codebase: false, include_global: true } } });
    assert.doesNotMatch(JSON.stringify(privateResult), /privateuniqueword/u);
    const concurrent = await Promise.all([requestProjectInsightOwner(challenge, env), requestProjectInsightOwner(challenge, env), requestProjectInsightOwner(challenge, env)]);
    assert.equal(concurrent[0]!.status, "caller_declared");
    assert.equal(concurrent[1]!.status, "caller_declared");
    assert.deepEqual(concurrent[2], {});
    experience.store.save("experience_procedure", String(origin.id), { ...origin, lifecycle: "rolled_back" });
    assert.equal((await requestProjectInsightOwner(challenge, env)).status, "changed");
    assert.doesNotMatch(JSON.stringify(await query()), /crossprojecttiming (?:guidance|extra)/u);
    const enrollment = context.store.list("context_learning_enrollment", 1)[0]!;
    context.store.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" });
    assert.equal((await requestProjectInsightOwner(challenge, env)).status, "unavailable");
    process.argv[1] = "/no/craft-mcp.ts";
    assert.deepEqual(await requestProjectInsightOwner(challenge, env), {});
  } finally { process.argv[1] = originalEntrypoint; context.close(); await rm(root, { recursive: true, force: true }); }
});
