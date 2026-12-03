import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { stableDigest } from "../core/digest.ts";
import { mintEvolutionProjectBinding, interactionEnrollmentEpoch } from "../core/evolution-project-binding.ts";
import { saveInteractionCandidate, readInteractionCandidate, listInteractionCandidates } from "../core/interaction-candidates.ts";

test("restoring only the Context backup cannot resurrect an invalidated candidate", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-anchor-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const contextPaths = craftPaths(join(root, "context"));
  let context = await new CraftStore(contextPaths).open({ ownerRecords: true, fileRecords: true });
  const owner = await new CraftStore(craftPaths(join(root, "owner"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    context.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(context, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.prepareLearningEnrollmentAuthority(scope.id);
    owner.setProjectAliasSource(context);
    const epoch = interactionEnrollmentEpoch(context, scope.id)!;
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: "task", session_id: "s", turn_id: "t", source_digest: `sha256:${"b".repeat(64)}` };
    const saved = await saveInteractionCandidate(owner, "memory", { scope: scope.id, source_ref: source, authorization_epoch: epoch, title: "title", content: "body", uncertainty: "unknown" }, async () => "current");
    context.close(); const backup = join(root, "backup.sqlite"); copyFileSync(contextPaths.databaseFile, backup);
    context = await new CraftStore(contextPaths).open({ ownerRecords: true, fileRecords: true }); owner.setProjectAliasSource(context);
    const enrollment = context.list("context_learning_enrollment", 1)[0]!;
    context.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" });
    context.close(); copyFileSync(backup, contextPaths.databaseFile);
    context = await new CraftStore(contextPaths).open({ ownerRecords: true, fileRecords: true }); owner.setProjectAliasSource(context);
    await assert.rejects(readInteractionCandidate(owner, "memory", scope.id, String(saved.id), async () => "current", () => interactionEnrollmentEpoch(context, scope.id)), /authorization|unavailable/u);
  } finally { owner.close(); context.close(); rmSync(root, { recursive: true, force: true }); }
});

test("failed authorization leaves only a content-free intent", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-intent-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project", id: `project:${"a".repeat(64)}` };
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, scope });
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: "task", session_id: "s", turn_id: "t", source_digest: `sha256:${"b".repeat(64)}` };
    let calls = 0;
    await assert.rejects(saveInteractionCandidate(store, "memory", { scope: scope.id, source_ref: source, authorization_epoch: "epoch", title: "private-title", content: "private-body", uncertainty: "private-uncertainty" }, async () => "current", () => { if (++calls === 2) throw new Error("revoked"); }), /revoked/u);
    const records = store.list("memory_interaction_candidate", 10);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.lifecycle, "pending_authorization");
    assert(!JSON.stringify(records).includes("private-body"));
    assert(!JSON.stringify(records).includes("private-title"));
    assert(!JSON.stringify(records).includes("private-uncertainty"));
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});


test("project authority serializes an in-flight candidate write against another process revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-lock-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const contextPaths = craftPaths(join(root, "context"));
  const context = await new CraftStore(contextPaths).open({ ownerRecords: true, fileRecords: true });
  const owner = await new CraftStore(craftPaths(join(root, "owner"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    context.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(context, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.prepareLearningEnrollmentAuthority(scope.id); owner.setProjectAliasSource(context);
    const original = context.list("context_learning_enrollment", 1)[0]!;
    assert.throws(() => context.transaction(() => context.save("context_learning_enrollment", String(original.id), { ...original, status: "revoked" })), /cannot run inside a transaction/u);
    assert.equal(context.list("context_learning_enrollment", 1)[0]!.status, "active");
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: "task", session_id: "s", turn_id: "t", source_digest: `sha256:${"b".repeat(64)}` };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let ready!: () => void;
    const locked = new Promise<void>(resolve => { ready = resolve; });
    const write = context.withLearningEnrollmentAuthority(scope.id, async () => {
      const epoch = interactionEnrollmentEpoch(context, scope.id)!;
      ready(); await gate;
      return saveInteractionCandidate(owner, "memory", { scope: scope.id, source_ref: source, authorization_epoch: epoch, title: "title", content: "body", uncertainty: "unknown" }, async () => "current", () => {
        if (interactionEnrollmentEpoch(context, scope.id) !== epoch) throw new Error("revoked");
      });
    });
    await locked;
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { CraftStore } from "./core/infrastructure/store.ts";
      import { craftPaths } from "./core/infrastructure/paths.ts";
      const s = await new CraftStore(craftPaths(process.argv[1])).open({ ownerRecords: true, fileRecords: true });
      const enrollment = s.list("context_learning_enrollment", 1)[0];
      process.stdout.write("ready");
      for (;;) {
        try { s.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" }); break; }
        catch (error) { if (!/locked|busy/iu.test(String(error))) throw error; await new Promise(resolve => setTimeout(resolve, 20)); }
      }
      s.close();
    `, contextPaths.root], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let childError = ""; child.stderr.on("data", chunk => { childError += String(chunk); });
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", code => reject(new Error(`child exited ${code}: ${childError}`))); child.stdout.once("data", () => resolve()); });
    assert.equal(child.exitCode, null);
    release(); const saved = await write;
    const result = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code)); });
    assert.equal(result, 0);
    await assert.rejects(readInteractionCandidate(owner, "memory", scope.id, String(saved.id), async () => "current", () => interactionEnrollmentEpoch(context, scope.id)), /authorization|unavailable/u);
  } finally { owner.close(); context.close(); rmSync(root, { recursive: true, force: true }); }
});

test("process killed between anchor update and Context commit leaves authority unavailable", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-kill-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "context"));
  const context = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    context.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(context, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.prepareLearningEnrollmentAuthority(scope.id);
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { CraftStore } from "./core/infrastructure/store.ts";
      import { craftPaths } from "./core/infrastructure/paths.ts";
      const s = await new CraftStore(craftPaths(process.argv[1])).open({ ownerRecords: true, fileRecords: true });
      const enrollment = s.list("context_learning_enrollment", 1)[0];
      process.stdout.write("ready");
      await new Promise(resolve => process.stdin.once("data", resolve));
      s.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" });
      s.close();
    `, paths.root], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let errors = ""; child.stderr.on("data", data => { errors += String(data); });
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", code => reject(new Error(`child exited ${code}: ${errors}`))); child.stdout.once("data", () => resolve()); });
    context.database.exec("BEGIN IMMEDIATE"); child.stdin.write("start");
    try {
      let observed: ReturnType<typeof context.inspectPendingLearningAuthority> = { status: "unavailable" };
      for (let attempt = 0; attempt < 500; attempt++) {
        observed = context.inspectPendingLearningAuthority(scope.id);
        if (observed.status === "pending") break;
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`child exited before pending: ${errors}`);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(observed.status, "pending");
      assert.throws(() => context.resolvePendingLearningAuthority(scope.id, String(observed.revision), "accept_current_project_authorization"), /locked|busy/iu);
      await assert.rejects(context.withLearningEnrollmentAuthority(scope.id, async () => "should not execute"), /locked|busy/iu);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise<void>(resolve => child.once("exit", () => resolve()));
        child.kill("SIGKILL"); await stopped;
      }
      context.database.exec("ROLLBACK");
    }
    assert.equal(context.learningEnrollmentAuthority(scope.id), null);
    assert.throws(() => context.save("context_learning_enrollment", String(context.list("context_learning_enrollment", 1)[0]!.id), { scope, status: "active" }), /pending/u);
    const pending = context.inspectPendingLearningAuthority(scope.id);
    assert.equal(pending.status, "pending"); assert.equal(pending.committed_receipt, false);
    assert.throws(() => context.resolvePendingLearningAuthority(scope.id, String(pending.revision), "automatic"), /Explicit/u);
    assert.throws(() => context.resolvePendingLearningAuthority(scope.id, "00000000-0000-0000-0000-000000000000", "accept_current_project_authorization"), /changed/u);
    assert.equal(context.resolvePendingLearningAuthority(scope.id, String(pending.revision), "accept_current_project_authorization").authorization, "caller_declared_current_state");
    assert.notEqual(context.learningEnrollmentAuthority(scope.id), null);

  } finally { context.close(); rmSync(root, { recursive: true, force: true }); }
});

test("project alias revoke and restore cannot revive prior interaction authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-alias-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const context = await new CraftStore(craftPaths(join(root, "context"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    const alias = { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope };
    context.create("scope_alias", "alias", alias);
    mintEvolutionProjectBinding(context, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.prepareLearningEnrollmentAuthority(scope.id);
    const before = interactionEnrollmentEpoch(context, scope.id);
    assert.throws(() => context.withLearningScopeMutation(scope.id, () => context.save("scope_alias", "alias", { ...alias, status: "revoked" }), true), /path repair cannot change authorization/u);
    assert.equal(interactionEnrollmentEpoch(context, scope.id), null);
    assert.equal(context.get("scope_alias", "alias").status, "active");
    const pending = context.inspectPendingLearningAuthority(scope.id);
    context.resolvePendingLearningAuthority(scope.id, String(pending.revision), "accept_current_project_authorization");
    const recovered = interactionEnrollmentEpoch(context, scope.id);
    assert.ok(recovered);
    context.create("scope_alias", "equivalent-alias", alias);
    assert.equal(interactionEnrollmentEpoch(context, scope.id), recovered);
    context.save("scope_alias", "equivalent-alias", alias);
    assert.equal(interactionEnrollmentEpoch(context, scope.id), recovered);
    context.save("scope_alias", "equivalent-alias", { ...alias, status: "revoked" });
    const afterRevoke = interactionEnrollmentEpoch(context, scope.id);
    assert.notEqual(afterRevoke, recovered);
    context.save("scope_alias", "alias", { ...alias, status: "revoked" });
    assert.equal(interactionEnrollmentEpoch(context, scope.id), null);
    context.save("scope_alias", "alias", alias);
    assert.notEqual(interactionEnrollmentEpoch(context, scope.id), before);
  } finally { context.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a committed revoke interrupted before finalization recovers only with its transaction receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-receipt-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "context"));
  const context = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    context.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(context, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.prepareLearningEnrollmentAuthority(scope.id);
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { CraftStore } from "./core/infrastructure/store.ts";
      import { craftPaths } from "./core/infrastructure/paths.ts";
      const s = await new CraftStore(craftPaths(process.argv[1])).open({ ownerRecords: true, fileRecords: true });
      const enrollment = s.list("context_learning_enrollment", 1)[0];
      const original = s.transaction.bind(s);
      s.transaction = operation => { const value = original(operation); if (!s.transactionActive && s.list("interaction_authority_receipt", 1).length) process.kill(process.pid, "SIGKILL"); return value; };
      s.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" });
    `, paths.root], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const stopped = await new Promise<string | null>((resolve, reject) => { child.once("error", reject); child.once("exit", (_code, signal) => resolve(signal)); });
    assert.equal(stopped, "SIGKILL");
    assert.equal(context.learningEnrollmentAuthority(scope.id), null);
    assert.equal(context.list("context_learning_enrollment", 1)[0]!.status, "revoked");
    assert.equal(context.recoverCommittedLearningAuthority(scope.id), true);
    assert.notEqual(context.learningEnrollmentAuthority(scope.id), null);
    assert.equal(interactionEnrollmentEpoch(context, scope.id), null);
  } finally { context.close(); rmSync(root, { recursive: true, force: true }); }
});

test("same-project enrollment batches commit atomically and invalidate the authority once", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-batch-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "context"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    const alias = { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope };
    store.create("scope_alias", "alias", alias);
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    store.prepareLearningEnrollmentAuthority(scope.id);
    const before = store.learningEnrollmentAuthority(scope.id);
    const result = store.createBatch([{ kind: "context_learning_enrollment", id: "disable-1", payload: { scope, status: "disabled" } },
      { kind: "context_learning_enrollment", id: "disable-2", payload: { scope, status: "disabled" } }]);
    assert.equal(result.length, 2);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), before);
    assert.equal(interactionEnrollmentEpoch(store, scope.id), null);
    const other = { kind: "project", id: `project:${"b".repeat(64)}` };
    const otherProject = join(root, "other"); mkdirSync(otherProject);
    store.create("scope_alias", "other-alias", { status: "active", alias_kind: "path", alias: otherProject, alias_digest: stableDigest(otherProject), scope: other });
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "other", turn_id: "t", project_root: otherProject, scope: other as { kind: "project"; id: string } });
    store.prepareLearningEnrollmentAuthority(other.id);
    assert.throws(() => store.createBatch([{ kind: "context_learning_enrollment", id: "batch-a", payload: { scope, status: "disabled" } },
      { kind: "context_learning_enrollment", id: "batch-b", payload: { scope: other, status: "disabled" } }]), /one scope/u);
    assert.equal(store.find("context_learning_enrollment", "batch-a"), null);
    assert.equal(store.find("context_learning_enrollment", "batch-b"), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("expected duplicate and version conflicts do not poison a project authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-conflict-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "context"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    store.prepareLearningEnrollmentAuthority(scope.id);
    const enrollment = store.list("context_learning_enrollment", 1)[0]!;
    assert.throws(() => store.create("context_learning_enrollment", String(enrollment.id), enrollment), /exists/u);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
    assert.throws(() => store.updateIfVersion("context_learning_enrollment", String(enrollment.id), 99, enrollment), /Concurrent/u);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
    assert.throws(() => store.save("context_learning_enrollment", String(enrollment.id), enrollment, Number(enrollment.version)), /exists/u);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
    assert.throws(() => store.createBatch([{ kind: "context_learning_enrollment", id: "duplicate", payload: { scope, status: "disabled" } },
      { kind: "context_learning_enrollment", id: "duplicate", payload: { scope, status: "disabled" } }]), /exists/u);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("bootstrap killed after Context registration can complete safely", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-bootstrap-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "context"));
  const store = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { CraftStore } from "./core/infrastructure/store.ts";
      import { craftPaths } from "./core/infrastructure/paths.ts";
      const s = await new CraftStore(craftPaths(process.argv[1])).open({ ownerRecords: true, fileRecords: true });
      const original = s.create.bind(s);
      s.create = (kind, ...args) => { const value = original(kind, ...args); if (kind === "interaction_authority_registration") process.kill(process.pid, "SIGKILL"); return value; };
      s.prepareLearningEnrollmentAuthority(process.argv[2]);
    `, paths.root, scope.id], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const stopped = await new Promise<string | null>((resolve, reject) => { child.once("error", reject); child.once("exit", (_code, signal) => resolve(signal)); });
    assert.equal(stopped, "SIGKILL");
    store.prepareLearningEnrollmentAuthority(scope.id);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("same-process competing mutation fails promptly while asynchronous publication holds authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-busy-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "context"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    store.prepareLearningEnrollmentAuthority(scope.id);
    const enrollment = store.list("context_learning_enrollment", 1)[0]!;
    let release!: () => void; let ready!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const locked = new Promise<void>(resolve => { ready = resolve; });
    const publication = store.withLearningEnrollmentAuthority(scope.id, async () => { ready(); await gate; });
    await locked; const start = Date.now();
    assert.throws(() => store.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "revoked" }), /busy|locked/iu);
    assert(Date.now() - start < 500);
    release(); await publication;
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("concurrent bootstrap never replaces an in-flight registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-bootstrap-lock-case-"));
  const project = join(root, "project"); mkdirSync(project);
  const paths = craftPaths(join(root, "context"));
  const store = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
      import { readSync } from "node:fs";
      import { CraftStore } from "./core/infrastructure/store.ts";
      import { craftPaths } from "./core/infrastructure/paths.ts";
      const s = await new CraftStore(craftPaths(process.argv[1])).open({ ownerRecords: true, fileRecords: true });
      const original = s.create.bind(s);
      s.create = (kind, ...args) => { if (kind === "interaction_authority_registration") { process.stdout.write("ready"); readSync(0, Buffer.alloc(1)); } return original(kind, ...args); };
      s.prepareLearningEnrollmentAuthority(process.argv[2]); s.close();
    `, paths.root, scope.id], { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"], env: process.env });
    let errors = ""; child.stderr.on("data", data => { errors += String(data); });
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", code => reject(new Error(`child exited ${code}: ${errors}`))); child.stdout.once("data", () => resolve()); });
    assert.throws(() => store.prepareLearningEnrollmentAuthority(scope.id), /locked|busy/iu);
    const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    child.stdin.write("x"); assert.equal(await exited, 0);
    store.prepareLearningEnrollmentAuthority(scope.id);
    assert.notEqual(store.learningEnrollmentAuthority(scope.id), null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});


test("a timed-out verification releases the project lifecycle lock without publishing its late result", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-timeout-lock-"));
  const project = join(root, "project"); mkdirSync(project);
  const context = await new CraftStore(craftPaths(join(root, "context"))).open({ ownerRecords: true, fileRecords: true });
  const owner = await new CraftStore(craftPaths(join(root, "owner"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = { kind: "project" as const, id: `project:${"a".repeat(64)}` };
    const alias = { scope, status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project) };
    context.create("scope_alias", "alias", alias);
    mintEvolutionProjectBinding(context, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope });
    context.prepareLearningEnrollmentAuthority(scope.id); owner.setProjectAliasSource(context);
    const epoch = interactionEnrollmentEpoch(context, scope.id)!;
    const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: "task", session_id: "s", turn_id: "t", source_digest: `sha256:${"b".repeat(64)}` };
    await context.withLearningEnrollmentAuthority(scope.id, () => saveInteractionCandidate(owner, "memory", { scope: scope.id, source_ref: source, authorization_epoch: epoch, title: "查询命中", content: "私有正文", uncertainty: "待验证" }, async () => "current"));
    let finish!: (value: string) => void;
    const blocked = new Promise<string>(resolve => { finish = resolve; });
    const budget = { deadline: Date.now() + 30, maxChecks: 1, checks: 0, partial: false };
    const items = await context.withLearningEnrollmentAuthority(scope.id, () => listInteractionCandidates(owner, "memory", scope.id, "查询命中", async () => blocked, () => interactionEnrollmentEpoch(context, scope.id), 1, budget));
    assert.deepEqual(items, []); assert.equal(budget.partial, true);
    context.save("scope_alias", "alias", { ...alias, status: "revoked" });
    finish("current"); await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(items, []); assert.equal(interactionEnrollmentEpoch(context, scope.id), null);
  } finally { owner.close(); context.close(); rmSync(root, { recursive: true, force: true }); }
});
