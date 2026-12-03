import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, realpathSync, rmSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import { checkProjectLifecycle } from "../core/application/project-lifecycle.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { provisionProjectInstance } from "../core/project-instance-identity.ts";

type LifecycleFenceStore = CraftStore & { withProjectLifecycleFence<T>(id: string, operation: () => T): T };

test("older storage without a lifecycle fence still records an unavailable project", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-legacy-fence-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: join(root, "removed"), scope: { kind: "project", id: "project" } });
    Object.defineProperty(store, "withProjectLifecycleFence", { value: undefined, configurable: true });
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(result.unresolved_count, 1);
    assert.equal(store.get("project_lifecycle", "project").status, "unavailable");
    assert.equal(store.get("project_lifecycle", "project").reason, "path_missing");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("completed manual archives are terminal and do not count as unresolved maintenance work", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-archived-terminal-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("project_lifecycle", `project:${"f".repeat(64)}`, { status: "archived", archive_status: "archived", active_index_removed: true });
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(result.unresolved_count, 0);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle checks bounded pages and preserves missing and reappearing identities for review", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const first = join(root, "first"), second = join(root, "second");
    await mkdir(first); await mkdir(second);
    for (const [id, directory] of [["a", first], ["b", second]]) {
      store.create("scope_alias", `alias-${id}`, { status: "active", alias_kind: "path", alias: directory, scope: { kind: "project", id } });
    }
    await rm(first, { recursive: true });
    const start = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 1);
    assert.equal(start.has_more, true);
    assert.equal(start.registry_complete, false);
    assert.equal(start.remaining_project_count, 1);
    assert.equal(store.get("project_lifecycle_scan", "local").registry_complete, false);
    assert.equal(store.get("project_lifecycle_scan", "local").has_more, true);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "a");
    assert.equal(store.get("project_lifecycle", "a").reason, "path_missing");
    assert.equal(store.get("project_lifecycle", "a").active_index_removed, false);
    assert.equal(store.get("project_lifecycle", "a").governance_blocked_reason, "writer_fence_unverified");
    const next = checkProjectLifecycle(store, "2030-01-01T00:00:00.100Z", 1);
    assert.equal(next.has_more, false);
    assert.equal(store.get("project_lifecycle_scan", "local").has_more, false);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "");
    assert.equal(store.find("project_lifecycle", "b"), null);
    assert.equal(next.registry_complete, true);
    await mkdir(first);
    checkProjectLifecycle(store, "2030-01-01T00:00:00.500Z", 1);
    assert.equal(store.get("project_lifecycle", "a").status, "unavailable");
    checkProjectLifecycle(store, "2030-01-01T00:00:00.600Z", 1);
    checkProjectLifecycle(store, "2030-01-01T00:00:01.100Z", 1);
    assert.equal(store.get("project_lifecycle", "a").status, "identity_review");
    assert.equal(store.get("project_lifecycle", "a").reason, "reappeared_identity_unverified");
    assert.equal(store.get("project_lifecycle", "a").archive_status, "not_started");
    assert.equal(store.get("project_lifecycle", "a").governance_blocked_reason, "writer_fence_unverified");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle automatically restores a temporarily unavailable, identity-verified project", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-recovery-"));
  const projectPath = join(root, "project"), alias = join(root, "project-link"), missing = join(root, "missing");
  await mkdir(projectPath);
  const project = realpathSync(projectPath);
  symlinkSync(missing, alias);
  const id = `project:${createHash("sha256").update(project).digest("hex")}`;
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias, scope: { kind: "project", id } });
    store.create("project_identity", id, { canonical_scope: { kind: "project", id }, local_path_alias: project, ...provisionProjectInstance(project, id) });
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(store.get("project_lifecycle", id).status, "unavailable");
    assert.equal(store.get("project_lifecycle", id).reason, "path_missing");
    unlinkSync(alias);
    symlinkSync(project, alias);
    checkProjectLifecycle(store, "2030-01-01T00:00:02.000Z", 10);
    assert.equal(store.get("project_lifecycle", id).status, "available", String(store.get("project_lifecycle", id).reason));
    assert.equal(store.get("project_lifecycle", id).governance_blocked_reason, null);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle reports conflicting root ownership and scans identity-only registrations", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-conflict-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const project = join(root, "project"); await mkdir(project);
    store.create("scope_alias", "first", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "one" } });
    store.create("project_identity", "two", { local_path_alias: project });
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(result.unresolved_count, 2);
    assert.equal(store.get("project_lifecycle", "one").reason, "root_claimed_by_multiple_projects");
    assert.equal(store.get("project_lifecycle", "two").reason, "root_claimed_by_multiple_projects");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle persists an incomplete registry scan even after the current page ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-limit-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalList = store.list.bind(store);
  try {
    const alias = { id: "alias", status: "active", alias_kind: "path", alias: root, scope: { kind: "project", id: "one" } };
    store.list = ((...args: Parameters<typeof store.list>) => args[0] === "scope_alias"
      ? Array.from({ length: 100_001 }, () => alias) : originalList(...args)) as typeof store.list;
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 1);
    const scan = store.get("project_lifecycle_scan", "local");
    assert.equal(result.registry_complete, false);
    assert.equal(scan.registry_complete, false);
    assert.equal(scan.has_more, true);
    assert.equal(result.has_more, true);
    assert.equal(result.registry_overflow, true);
    assert.equal(result.remaining_project_count_lower_bound, true);
  } finally { store.list = originalList; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle leaves paths beyond the probe budget unchecked and reports the remaining lower bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-probe-budget-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalList = store.list.bind(store);
  try {
    const projects = await Promise.all(Array.from({ length: 65 }, async (_, index) => {
      const directory = join(root, `project-${String(index).padStart(3, "0")}`);
      await mkdir(directory);
      return { id: `project-${String(index).padStart(3, "0")}`, status: "active", alias_kind: "path", alias: directory,
        scope: { kind: "project", id: `project-${String(index).padStart(3, "0")}` } };
    }));
    store.list = ((...args: Parameters<typeof store.list>) => args[0] === "scope_alias" ? projects : originalList(...args)) as typeof store.list;
    Object.defineProperty(store, "withProjectLifecycleFence", { value: undefined, configurable: true });
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 65);
    assert.equal(result.scanned_count, 64);
    assert.equal(result.has_more, true);
    assert.equal(result.registry_complete, false);
    assert.equal(result.remaining_project_count, 1);
    assert.equal(store.find("project_lifecycle", "project-064"), null);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "project-063");
  } finally { store.list = originalList; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle yields at its time budget without advancing past unprobed roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-time-budget-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalNow = Date.now;
  try {
    for (let index = 0; index < 20; index++) {
      const id = `project-${String(index).padStart(2, "0")}`, project = join(root, id);
      await mkdir(project);
      store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id } });
    }
    let calls = 0;
    Date.now = () => calls++ === 0 ? 0 : 2_000;
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 20);
    assert.equal(result.scanned_count, 1);
    assert.equal(result.has_more, true);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "project-00");
    assert.equal(store.find("project_lifecycle", "project-01"), null);
  } finally { Date.now = originalNow; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle sends projects with too many registered roots to identity review without probing them", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-root-overflow-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const originalList = store.list.bind(store);
  try {
    const aliases = Array.from({ length: 65 }, (_, index) => ({
      id: `alias-${index}`, status: "active", alias_kind: "path", alias: join(root, `unreadable-${index}`),
      scope: { kind: "project", id: "legacy-project" },
    }));
    store.list = ((...args: Parameters<typeof store.list>) => args[0] === "scope_alias" ? aliases : originalList(...args)) as typeof store.list;
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 1);
    const lifecycle = store.get("project_lifecycle", "legacy-project");
    assert.equal(result.scanned_count, 1);
    assert.equal(lifecycle.status, "identity_review");
    assert.equal(lifecycle.reason, "too_many_registered_roots");
  } finally { store.list = originalList; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle rechecks roots under the fence and contains a failed archive preflight", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-recheck-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const fencedStore = store as LifecycleFenceStore;
  const originalFence = fencedStore.withProjectLifecycleFence.bind(fencedStore);
  try {
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project" } });
    fencedStore.withProjectLifecycleFence = ((_id, operation) => { rmSync(project, { recursive: true, force: true }); return operation(); }) as typeof fencedStore.withProjectLifecycleFence;
    const throwingOwners = { get: () => { throw new Error("owner inventory unavailable"); } } as unknown as ReadonlyMap<string, CraftStore>;
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 1, throwingOwners);
    assert.equal(store.get("project_lifecycle", "project").reason, "root_changed_during_probe");
    assert.deepEqual((result.observed as JsonObject[])[0]!.archive_preflight, { archive_ready: false, inventory_complete: false, reason: "preflight_failed" });
  } finally { fencedStore.withProjectLifecycleFence = originalFence; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle marks a path identity changed between probe and fenced recheck", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-inode-drift-"));
  const project = join(root, "project"), old = join(root, "old-project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const fencedStore = store as LifecycleFenceStore;
  const originalFence = fencedStore.withProjectLifecycleFence.bind(fencedStore);
  try {
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project" } });
    fencedStore.withProjectLifecycleFence = ((_id: string, operation: () => unknown) => {
      renameSync(project, old); void mkdirSync(project); return operation();
    }) as typeof fencedStore.withProjectLifecycleFence;
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 1);
    assert.equal(store.get("project_lifecycle", "project").status, "identity_review");
    assert.equal(store.get("project_lifecycle", "project").reason, "root_changed_during_probe");
    assert.equal((result.observed as JsonObject[])[0]?.status, "identity_review");
  } finally { fencedStore.withProjectLifecycleFence = originalFence; store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle compares canonical roots while preserving unresolved path errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-links-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const project = join(root, "project"), link = join(root, "link");
    await mkdir(project); symlinkSync(project, link);
    const alias = (id: string, owner: string, path: string) => store.create("scope_alias", id,
      { status: "active", alias_kind: "path", alias: path, scope: { kind: "project", id: owner } });
    alias("canonical", "first", project); alias("link", "first", link);
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(store.find("project_lifecycle", "first"), null);
    alias("other", "second", link);
    checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 10);
    assert.equal(store.get("project_lifecycle", "first").reason, "root_claimed_by_multiple_projects");
    assert.equal(store.get("project_lifecycle", "second").reason, "root_claimed_by_multiple_projects");
    alias("missing", "third", join(root, "missing")); alias("third-link", "third", link);
    checkProjectLifecycle(store, "2030-01-01T00:00:02.000Z", 10);
    assert.equal(store.get("project_lifecycle", "third").status, "unavailable");
    assert.equal(store.get("project_lifecycle", "third").reason, "path_missing");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle restarts the scan when a preceding project is registered", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-revision-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const id of ["b", "c"]) {
      store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: join(root, id), scope: { kind: "project", id } });
    }
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 1);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "b");
    store.create("scope_alias", "a", { status: "active", alias_kind: "path", alias: join(root, "a"), scope: { kind: "project", id: "a" } });
    const changed = checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 1);
    assert.equal(changed.registry_changed, true);
    assert.equal(changed.has_more, true);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "a");
    assert.equal(store.get("project_lifecycle", "a").reason, "path_missing");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle does not overwrite competing governance or scan progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-race-"));
  const paths = craftPaths(join(root, "data"));
  const store = await new CraftStore(paths).open(); const writer = await new CraftStore(paths).open();
  const original = store.updateIfVersion.bind(store);
  const originalTransaction = store.transaction.bind(store);
  try {
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: join(root, "missing"), scope: { kind: "project", id: "project" } });
    store.create("project_lifecycle", "project", { status: "unavailable" });
    store.updateIfVersion = ((...args: Parameters<typeof store.updateIfVersion>) => {
      if (args[0] === "project_lifecycle") writer.save("project_lifecycle", "project", { status: "archived", archive_status: "verified" });
      return original(...args);
    }) as typeof store.updateIfVersion;
    assert.throws(() => checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10), /Concurrent update/);
    assert.equal(store.get("project_lifecycle", "project").status, "archived");
    store.updateIfVersion = original;
    checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 10);
    store.transaction = ((operation: Parameters<typeof store.transaction>[0]) => {
      store.transaction = originalTransaction;
      writer.save("project_lifecycle_scan", "local", { after_id: "competing", registry_complete: false });
      return originalTransaction(operation);
    }) as typeof store.transaction;
    assert.throws(() => checkProjectLifecycle(store, "2030-01-01T00:00:02.000Z", 10), /Concurrent update/);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "competing");
  } finally { store.transaction = originalTransaction; store.updateIfVersion = original; writer.close(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle marks the scan incomplete when registration changes before cursor publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-scan-race-"));
  const paths = craftPaths(join(root, "data"));
  const store = await new CraftStore(paths).open(); const writer = await new CraftStore(paths).open();
  const originalTransaction = store.transaction.bind(store);
  try {
    const project = join(root, "project"); await mkdir(project);
    store.create("scope_alias", "initial", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "initial" } });
    const next = join(root, "next"); await mkdir(next);
    store.create("scope_alias", "next", { status: "active", alias_kind: "path", alias: next, scope: { kind: "project", id: "next" } });
    store.transaction = ((operation: Parameters<typeof store.transaction>[0]) => {
      store.transaction = originalTransaction;
      writer.create("scope_alias", "added", { status: "active", alias_kind: "path", alias: join(root, "missing"), scope: { kind: "project", id: "added" } });
      return originalTransaction(operation);
    }) as typeof store.transaction;
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(result.has_more, true);
    assert.equal(result.registry_changed, true);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "");
  } finally { store.transaction = originalTransaction; writer.close(); store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle keeps existing archive stages and detects malformed roots and identity changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-identity-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const valid = join(root, "valid"), moved = join(root, "moved"), second = join(root, "second"), file = join(root, "file");
    await mkdir(valid); await mkdir(moved); await mkdir(second); writeFileSync(file, "not a directory");
    const canonical = realpathSync(valid);
    const validId = `project:${createHash("sha256").update(canonical).digest("hex")}`;
    const changedId = `project:${"a".repeat(64)}`;
    store.create("project_identity", validId, { local_path_alias: canonical });
    store.create("project_lifecycle", validId, { status: "available", governance_blocked_reason: "stale" });
    store.create("project_identity", changedId, { local_path_alias: moved });
    store.create("scope_alias", "file", { status: "active", alias_kind: "path", alias: file, scope: { kind: "project", id: "file" } });
    store.create("scope_alias", "multi-a", { status: "active", alias_kind: "path", alias: moved, scope: { kind: "project", id: "multi" } });
    store.create("scope_alias", "multi-b", { status: "active", alias_kind: "path", alias: second, scope: { kind: "project", id: "multi" } });
    store.create("project_identity", "archived", { local_path_alias: join(root, "archived") });
    store.create("project_lifecycle", "archived", { status: "archived", archive_status: "verified" });
    const result = checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 20);
    assert.equal(result.registry_complete, true);
    assert.equal(store.get("project_lifecycle", validId).status, "available");
    assert.equal(store.get("project_lifecycle", validId).governance_blocked_reason, null);
    assert.equal(store.get("project_lifecycle", changedId).reason, "root_claimed_by_multiple_projects");
    assert.equal(store.get("project_lifecycle", "multi").reason, "multiple_registered_roots");
    assert.equal(store.get("project_lifecycle", "file").reason, "root_not_directory");
    assert.equal(store.get("project_lifecycle", "archived").archive_status, "verified");
    assert.equal(store.get("project_lifecycle", "archived").governance_blocked_reason, undefined);
    store.save("scope_alias", "multi-a", { status: "inactive", alias_kind: "path", alias: moved, scope: { kind: "project", id: "multi" } });
    checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 20);
    assert.equal(store.get("project_lifecycle", changedId).reason, "identity_mismatch");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project lifecycle distinguishes inaccessible and invalid paths and backs off repeated failures", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-errors-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const denied = join(root, "denied");
  try {
    await mkdir(denied); await chmod(denied, 0);
    const loop = join(root, "loop"); symlinkSync(loop, loop);
    for (const [id, directory] of [["denied", join(denied, "project")], ["loop", loop], ["missing", join(root, "missing")]]) {
      store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: directory, scope: { kind: "project", id } });
    }
    store.create("project_lifecycle", "missing", { status: "unavailable" });
    checkProjectLifecycle(store, "2030-01-01T00:00:00.000Z", 10);
    assert.equal(store.get("project_lifecycle", "denied").reason, "access_denied");
    assert.equal(store.get("project_lifecycle", "loop").reason, "probe_failed");
    assert.equal(store.get("project_lifecycle", "missing").consecutive_failures, 1);
    checkProjectLifecycle(store, "2030-01-01T00:00:01.000Z", 10);
    assert.equal(store.get("project_lifecycle", "missing").consecutive_failures, 2);
    assert.equal(store.get("project_lifecycle", "missing").next_retry_at, "2030-01-01T00:00:03.000Z");
  } finally { await chmod(denied, 0o700); store.close(); await rm(root, { recursive: true, force: true }); }
});
