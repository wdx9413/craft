import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore as LocalCraftStore } from "../../craft-common/packages/craft-common-store-local/src/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import type { CraftStore, JsonObject } from "../core/infrastructure/store.ts";
import { TraceKernel } from "../core/trace-kernel.ts";
import { MaintenanceKernel } from "../core/application/maintenance.ts";
import { CraftService } from "../core/service.ts";
import { checkProjectLifecycle } from "../core/application/project-lifecycle.ts";
import { WorkspaceState } from "../core/workspace.ts";
import { projectIdentityFromRoot } from "../core/scope-identity.ts";
import { createHash } from "node:crypto";

test("retention processes available projects and reports excluded projects as degraded", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-partial-retention-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const name of ["active", "removed"]) {
      const project = join(root, name);
      await mkdir(project);
      store.create("scope_alias", name, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: name } });
      store.bindProjectTrace(`${name}-trace`, name, project);
      store.create("trace", `${name}-trace`, { task_id: name, status: "completed", last_event_at: "2020-01-01T00:00:00.000Z" });
    }
    await rm(join(root, "removed"), { recursive: true });
    const kernel = new TraceKernel(store as unknown as CraftStore);
    const outcome = kernel.maintain({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal(outcome.status, "partial");
    const result = outcome.result as JsonObject;
    assert.equal(result.incomplete, true);
    assert.equal(result.omitted_project_count, 1);
    assert.equal(result.archived, 1);
    assert.equal(store.find("trace", "active-trace"), null);
    assert.equal(store.get("maintenance_component", "trace_retention").status, "degraded");
    assert.throws(() => store.find("trace", "removed-trace"), /unavailable or ambiguous/u);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("maintenance processes an available project while reporting the excluded project", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-partial-maintenance-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const name of ["active", "removed"]) {
      const project = join(root, name);
      await mkdir(project);
      store.create("scope_alias", name, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: name } });
      store.bindProjectTrace(`${name}-trace`, name, project);
      store.create("trace", `${name}-trace`, { task_id: name, status: "completed", last_event_at: "2020-01-01T00:00:00.000Z" });
    }
    await rm(join(root, "removed"), { recursive: true });
    const service = new CraftService(store as unknown as CraftStore);
    const result = new MaintenanceKernel(service).tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal((result.status as JsonObject).status, "degraded");
    assert.equal((result.trace_retention as JsonObject).archived, 1);
    assert.equal((result.trace_retention as JsonObject).omitted_project_count, 1);
    const info = service.info({ include_zero_counts: true });
    assert.equal(info.counts_incomplete, true);
    assert.equal(info.omitted_project_count, 1);
    assert.equal(store.find("trace", "active-trace"), null);
    assert.equal(store.get("project_lifecycle", "removed").status, "unavailable");
    assert.equal(store.get("maintenance_component", "trace_retention").status, "degraded");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("owned maintenance records lifecycle in the shared context authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-authority-"));
  const context = await new LocalCraftStore(craftPaths(join(root, "context"))).open();
  const runtime = await new LocalCraftStore(craftPaths(join(root, "runtime"))).open();
  try {
    const project = join(root, "gone");
    await mkdir(project);
    context.create("scope_alias", "gone", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "gone" } });
    runtime.setProjectAliasSource(context);
    await rm(project, { recursive: true });
    const contextService = new CraftService(context as unknown as CraftStore);
    const services = new Map([["context", contextService]]);
    const stores = new Map([["context", context as unknown as CraftStore], ["runtime", runtime as unknown as CraftStore]]);
    const service = await CraftService.open(runtime as unknown as CraftStore, undefined, { owner: "runtime", stores, services, contributors: [] });
    const result = new MaintenanceKernel(service).tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal((result.status as JsonObject).status, "degraded");
    assert.equal(context.get("project_lifecycle", "gone").status, "unavailable");
    assert.equal(runtime.get("project_lifecycle", "gone").status, "unavailable");
    const lifecycle = result.project_lifecycle as JsonObject;
    const preflight = ((lifecycle.observed as JsonObject[])[0].archive_preflight as JsonObject);
    const catalogs = preflight.central_owner_catalogs as JsonObject;
    const owners = catalogs.owners as Record<string, JsonObject>;
    assert.equal(owners.context.status, "observed");
    assert.equal(owners.runtime.status, "observed");
    assert.equal(owners.knowledge.status, "unknown");
    assert.equal(preflight.archive_ready, false);
    assert.equal(preflight.coverage, "directory_enumeration_and_central_catalog_page");
    assert.throws(() => runtime.save("project_lifecycle", "gone", { status: "available" }), /authority store/u);
  } finally { runtime.close(); context.close(); await rm(root, { recursive: true, force: true }); }
});

test("owned maintenance reports missing lifecycle authority instead of writing a separate registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-authority-missing-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "runtime"))).open();
  try {
    const stores = new Map([["runtime", store as unknown as CraftStore]]);
    const service = await CraftService.open(store as unknown as CraftStore, undefined, { owner: "runtime", stores, services: new Map(), contributors: [] });
    const result = new MaintenanceKernel(service).tick({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal((result.status as JsonObject).status, "degraded");
    assert.equal((result.outcomes as JsonObject[]).some(item => item.component === "project_lifecycle" && item.status === "failed"), true);
    assert.equal(store.find("project_lifecycle_scan", "local"), null);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("global information labels an unfinished project registry scan as incomplete", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-info-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    const project = join(root, "project"); await mkdir(project);
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project" } });
    const service = new CraftService(store as unknown as CraftStore);
    assert.equal(service.info().counts_incomplete, true);
    store.create("project_lifecycle_scan", "local", { after_id: "", registry_complete: true, has_more: true });
    assert.equal(service.info().project_scan_incomplete, true);
    store.save("project_lifecycle_scan", "local", { after_id: "", registry_complete: true, has_more: false });
    assert.equal(service.info().counts_incomplete, false);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("global information distinguishes unresolved projects from omitted Trace partitions", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-info-unresolved-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("project_lifecycle", "knowledge-only", { project_id: "knowledge-only", status: "unavailable", reason: "path_missing" });
    const info = new CraftService(store as unknown as CraftStore).info();
    assert.equal(info.counts_incomplete, true);
    assert.equal(info.unresolved_project_count, 1);
    assert.equal(info.omitted_project_count, 0);
    assert.equal(info.omitted_project_count_scope, "trace_partitions");
    assert.equal(info.other_component_counts_may_include_unresolved_projects, true);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("information and Trace retention keep strict behavior with an older store API", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-legacy-store-info-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  try {
    const project = join(root, "project"); await mkdir(project);
    store.create("project_identity", "legacy", { local_path_alias: project });
    Object.defineProperty(store, "countManyPartial", { value: undefined, configurable: true });
    Object.defineProperty(store, "listTraceRetentionCandidatesPartial", { value: undefined, configurable: true });
    const service = new CraftService(store as unknown as CraftStore);
    const info = service.info();
    assert.equal(info.counts_incomplete, true);
    assert.equal(info.project_scan_incomplete, true);
    assert.equal(info.omitted_project_count, 0);
    const retention = new TraceKernel(store as unknown as CraftStore).retentionSweep({ now: "2030-01-01T00:00:00.000Z" });
    assert.equal(retention.incomplete, false);
    assert.equal(retention.omitted_project_count, 0);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("lifecycle state changes wait for an active project writer", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-writer-"));
  const paths = craftPaths(join(root, "data"));
  const writer = await new LocalCraftStore(paths).open();
  const inspector = await new LocalCraftStore(paths).open();
  try {
    const project = join(root, "project"); await mkdir(project);
    writer.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "project" } });
    await rm(project, { recursive: true });
    writer.withProjectLifecycleFence("project", () => {
      assert.throws(() => checkProjectLifecycle(inspector as unknown as CraftStore, "2030-01-01T00:00:00.000Z", 100), /fence is busy/u);
      assert.equal(writer.find("project_lifecycle", "project"), null);
    });
    const result = checkProjectLifecycle(inspector as unknown as CraftStore, "2030-01-01T00:00:00.000Z", 100);
    assert.equal(result.unresolved_count, 1);
    assert.equal(inspector.get("project_lifecycle", "project").status, "unavailable");
    assert.equal((result.observed as JsonObject[])[0]?.archive_preflight !== undefined, true);
  } finally { inspector.close(); writer.close(); await rm(root, { recursive: true, force: true }); }
});

test("Codebase checkpoint writes use the project lifecycle fence", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-workspace-"));
  const paths = craftPaths(join(root, "data"));
  const writer = await new LocalCraftStore(paths).open();
  const workspaceStore = await new LocalCraftStore(paths).open();
  try {
    const project = join(root, "project"); await mkdir(project);
    const source = join(project, "file.txt"); await writeFile(source, "hello");
    const workspace = new WorkspaceState(workspaceStore as unknown as CraftStore, paths);
    workspace.open({ workspace_id: "ws", name: "Workspace", root_path: project, include_paths: ["file.txt"] });
    const id = String((projectIdentityFromRoot(project).canonical_scope as JsonObject).id);
    const info = await stat(source);
    const fileVersion = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");
    const repositoryFiles = [{ path: "file.txt", content: "hello", digest: createHash("sha256").update("hello").digest("hex"), file_version: fileVersion }];
    writer.withProjectLifecycleFence(id, () => {
      assert.throws(() => workspace.checkpoint({ workspace_id: "ws", label: "checkpoint" }), /fence is busy/u);
      assert.throws(() => workspace.checkpointFromRepositoryFiles({ workspace_id: "ws", label: "checkpoint", repository_files: repositoryFiles }), /fence is busy/u);
    });
    assert.ok(workspace.checkpoint({ workspace_id: "ws", label: "checkpoint" }).checkpoint);
    assert.ok(workspace.checkpointFromRepositoryFiles({ workspace_id: "ws", label: "checkpoint", repository_files: repositoryFiles }).checkpoint);
  } finally { workspaceStore.close(); writer.close(); await rm(root, { recursive: true, force: true }); }
});

test("lifecycle processing yields when its time budget expires and resumes at the next project", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-budget-"));
  const store = await new LocalCraftStore(craftPaths(join(root, "data"))).open();
  const originalNow = Date.now;
  try {
    for (const id of ["a", "b", "c"]) {
      const project = join(root, id); await mkdir(project);
      store.create("scope_alias", id, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id } });
    }
    let reads = 0;
    Date.now = () => reads++ === 0 ? 0 : 1_001;
    const first = checkProjectLifecycle(store as unknown as CraftStore, "2030-01-01T00:00:00.000Z", 100);
    assert.equal(first.scanned_count, 1);
    assert.equal(first.has_more, true);
    assert.equal(store.get("project_lifecycle_scan", "local").after_id, "a");
    Date.now = originalNow;
    const next = checkProjectLifecycle(store as unknown as CraftStore, "2030-01-01T00:00:01.000Z", 100);
    assert.equal(next.scanned_count, 2);
    assert.equal(next.has_more, false);
  } finally { Date.now = originalNow; store.close(); await rm(root, { recursive: true, force: true }); }
});
