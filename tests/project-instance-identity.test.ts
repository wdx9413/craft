import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { assertProjectInstance, provisionProjectInstance } from "../core/project-instance-identity.ts";
import { ScopeIdentityKernel, projectIdentityFromRoot } from "../core/scope-identity.ts";
import { checkProjectLifecycle } from "../core/application/project-lifecycle.ts";
import { stableDigest } from "../core/digest.ts";

test("new project identities record weak root evidence without writing to the project", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-project-instance-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const kernel = new ScopeIdentityKernel(store);
    const identity = kernel.resolveProject({ project_root: project }).identity as JsonObject;
    assert.equal(identity.instance_evidence_status, "observed");
    assert.equal(identity.instance_evidence_strength, "weak");
    assert.match(String(identity.instance_observation_digest), /^sha256:[a-f0-9]{64}$/u);
    assert.deepEqual(await readdir(project), []);
    assert.equal(kernel.resolveProject({ project_root: project }).idempotent, true);
    await rename(project, `${project}-old`); await mkdir(project);
    assert.throws(() => kernel.resolveProject({ project_root: project }), /PROJECT_INSTANCE_INVALID/u);
    await rm(project, { recursive: true }); await rename(`${project}-old`, project);
    assert.equal(kernel.resolveProject({ project_root: project }).idempotent, true);
    await rename(project, `${project}-old`); await mkdir(project);
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 100);
    assert.equal(store.get("project_lifecycle", String((identity.canonical_scope as JsonObject).id)).status, "identity_review");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("pre-existing data and old identity records are not assigned new instance evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-project-instance-legacy-"));
  const project = join(root, "project"); await mkdir(project); await mkdir(join(project, ".craft_data"));
  const legacy = join(root, "legacy"); await mkdir(legacy);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const kernel = new ScopeIdentityKernel(store);
    const identity = kernel.resolveProject({ project_root: project }).identity as JsonObject;
    assert.equal(identity.instance_evidence_status, "unavailable");
    assert.equal(identity.instance_evidence_reason, "existing_project_data");
    assert.deepEqual(await readdir(join(project, ".craft_data")), []);
    const previous = projectIdentityFromRoot(legacy);
    const canonical = previous.canonical_scope as JsonObject;
    store.create("project_identity", String(canonical.id), { ...previous,
      identity_digest: stableDigest({ canonical, project_kind: previous.project_kind, remote_digest: previous.remote_digest }) });
    const resolved = kernel.resolveProject({ project_root: legacy }).identity as JsonObject;
    assert.equal(resolved.instance_evidence_status, undefined);
    assert.deepEqual(await readdir(legacy), []);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("root observation errors and identity tampering fail without creating project files", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-project-instance-invalid-"));
  const projectPath = join(root, "project"); await mkdir(projectPath); const project = fs.realpathSync(projectPath);
  try {
    const observed = provisionProjectInstance(project, "project:test");
    assert.equal(observed.instance_evidence_status, "observed");
    assert.throws(() => assertProjectInstance(project, "project:test", { ...observed, instance_evidence_status: "unavailable" }), /PROJECT_INSTANCE_INVALID/u);
    assert.throws(() => assertProjectInstance(project, "project:test", { ...observed, instance_observation_digest: "bad" }), /PROJECT_INSTANCE_INVALID/u);
    assert.throws(() => assertProjectInstance(project, "project:test", { ...observed, instance_evidence_strength: "strong" }), /PROJECT_INSTANCE_INVALID/u);
    assert.throws(() => assertProjectInstance(project, "project:other", observed), /PROJECT_INSTANCE_INVALID/u);
    assert.equal(provisionProjectInstance(join(root, "missing"), "project:test").instance_evidence_status, "unavailable");
    const alias = join(root, "alias"); await symlink(project, alias);
    assert.throws(() => assertProjectInstance(alias, "project:test", observed), /PROJECT_INSTANCE_INVALID/u);
    const aliasParent = join(root, "alias-parent"); await symlink(fs.realpathSync(root), aliasParent);
    assert.throws(() => assertProjectInstance(join(aliasParent, "project"), "project:test", observed), /PROJECT_INSTANCE_INVALID/u);
    assert.deepEqual(await readdir(project), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a root replaced between the two filesystem observations is never accepted", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-project-instance-race-"));
  const projectPath = join(root, "project"); await mkdir(projectPath); const project = fs.realpathSync(projectPath);
  const original = fs.realpathSync;
  try {
    fs.realpathSync = ((path, options) => {
      const result = original(path, options as never);
      if (String(path) === project) { fs.renameSync(project, `${project}-old`); fs.mkdirSync(project); }
      return result;
    }) as typeof fs.realpathSync;
    syncBuiltinESMExports();
    const result = provisionProjectInstance(project, "project:test");
    assert.equal(result.instance_evidence_status, "unavailable");
    assert.equal(result.instance_evidence_reason, "observation_failed");
  } finally { fs.realpathSync = original; syncBuiltinESMExports(); await rm(root, { recursive: true, force: true }); }
});

test("temporary root inspection failures are retryable and do not change identity evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-project-instance-retry-"));
  const projectPath = join(root, "project"); await mkdir(projectPath); const project = fs.realpathSync(projectPath);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const original = fs.lstatSync;
  try {
    const kernel = new ScopeIdentityKernel(store);
    const identity = kernel.resolveProject({ project_root: project }).identity as JsonObject;
    fs.lstatSync = ((path, options) => {
      if (String(path) === project && (options as { bigint?: boolean } | undefined)?.bigint === true)
        throw Object.assign(new Error("temporarily inaccessible"), { code: "EACCES" });
      return original(path, options as never);
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    assert.throws(() => kernel.resolveProject({ project_root: project }), (error: unknown) => (error as NodeJS.ErrnoException).code === "PROJECT_INSTANCE_UNAVAILABLE");
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 100);
    const lifecycle = store.get("project_lifecycle", String((identity.canonical_scope as JsonObject).id));
    assert.equal(lifecycle.status, "unavailable");
    assert.equal(lifecycle.reason, "instance_observation_unavailable");
    assert.equal(lifecycle.next_retry_at, "2030-01-01T00:00:01.000Z");
    fs.lstatSync = original; syncBuiltinESMExports();
    checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 100);
    assert.equal(store.get("project_lifecycle", String((identity.canonical_scope as JsonObject).id)).status, "available");
    assert.equal(store.get("project_lifecycle", String((identity.canonical_scope as JsonObject).id)).governance_blocked_reason, null);
    assert.equal(store.get("project_identity", String((identity.canonical_scope as JsonObject).id)).instance_observation_digest, identity.instance_observation_digest);
  } finally { fs.lstatSync = original; syncBuiltinESMExports(); store.close(); await rm(root, { recursive: true, force: true }); }
});
