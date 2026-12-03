import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { projectArchivePreflight } from "../core/application/project-archive-preflight.ts";

function tree(root: string): string[] {
  const paths: string[] = [];
  const visit = (directory: string) => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EACCES") return; throw error; }
    for (const entry of entries) {
      const full = join(directory, entry.name);
      paths.push(relative(root, full));
      if (entry.isDirectory()) visit(full);
    }
  };
  visit(root);
  return paths.sort();
}

test("archive preflight observes readable and unavailable locations without creating files", async t => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-preflight-"));
  const project = join(root, "project"), data = join(project, ".craft_data"), denied = join(data, "experience");
  mkdirSync(join(data, "knowledge"), { recursive: true });
  mkdirSync(denied);
  writeFileSync(join(data, "knowledge", "known.md"), "sample");
  symlinkSync(join(data, "knowledge"), join(data, "notes"));
  const store = await new CraftStore(craftPaths(join(root, "central"))).open();
  const partition = createHash("sha256").update("fixture").digest("hex");
  mkdirSync(join(store.paths.root, "project", partition, "trace", "v1"), { recursive: true });
  chmodSync(denied, 0o000);
  try {
    const before = tree(root);
    const sample = join(data, "knowledge", "known.md");
    const modifiedAt = statSync(sample).mtimeMs;
    const info = projectArchivePreflight(store, "project:fixture", [project]);
    assert.deepEqual(info.project_root, { status: "readable" });
    assert.deepEqual(info.local_components.knowledge, { status: "readable" });
    assert.deepEqual(info.local_components.memory, { status: "missing", reason: "path_missing" });
    assert.deepEqual(info.local_components.notes, { status: "unknown", reason: "symbolic_link" });
    assert.deepEqual(info.trace_partition, { status: "readable" });
    assert.equal(info.coverage, "directory_enumeration_only");
    assert.equal(info.inventory_complete, false);
    assert.equal(info.archive_ready, false);
    assert.equal(info.archive_created_by_preflight, false);
    assert.equal(info.active_index_removed_by_preflight, false);
    assert(info.blocked_reasons.includes("legacy_writers_unverified"));
    assert.deepEqual(tree(root), before);
    assert.equal(readFileSync(sample, "utf8"), "sample");
    assert.equal(statSync(sample).mtimeMs, modifiedAt);
    try { readdirSync(denied); t.diagnostic("permission check skipped: current user can read mode 000"); }
    catch { assert.deepEqual(info.local_components.experience, { status: "unknown", reason: "access_denied" }); }
  } finally { chmodSync(denied, 0o700); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("archive preflight reports a removed project as unknown while retaining central Trace evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-removed-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "central"))).open();
  const partition = createHash("sha256").update("fixture").digest("hex");
  const trace = join(store.paths.root, "project", partition, "trace", "v1");
  mkdirSync(trace, { recursive: true });
  writeFileSync(join(trace, "00.db"), "retained");
  rmSync(project, { recursive: true });
  try {
    const info = projectArchivePreflight(store, "project:fixture", [project]);
    assert.deepEqual(info.project_root, { status: "unknown", reason: "path_missing" });
    assert.equal(info.local_components.knowledge.status, "unknown");
    assert.deepEqual(info.trace_partition, { status: "readable" });
    assert.equal(info.trace_partition_scope, "current_store_exact_project_id_only");
    assert.equal(statSync(join(trace, "00.db")).size, 8);
    assert.equal(info.central_owner_catalogs.status, "unknown");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("archive preflight does not follow a redirected central partition", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-link-"));
  const project = join(root, "project"), outside = join(root, "outside"); mkdirSync(project); mkdirSync(outside);
  const store = await new CraftStore(craftPaths(join(root, "central"))).open();
  symlinkSync(outside, join(store.paths.root, "project"));
  try {
    const info = projectArchivePreflight(store, "project:fixture", [project]);
    assert.deepEqual(info.trace_partition, { status: "unknown", reason: "symbolic_link" });
    assert.equal(info.archive_ready, false);
    assert.deepEqual(readdirSync(outside), []);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("a missing Trace partition applies only to the current store", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-owners-"));
  const project = join(root, "project"); mkdirSync(project);
  const context = await new CraftStore(craftPaths(join(root, "context"))).open();
  const runtime = await new CraftStore(craftPaths(join(root, "runtime"))).open();
  const partition = createHash("sha256").update("fixture").digest("hex");
  mkdirSync(join(runtime.paths.root, "project", partition, "trace", "v1"), { recursive: true });
  try {
    const contextInfo = projectArchivePreflight(context, "project:fixture", [project]);
    const runtimeInfo = projectArchivePreflight(runtime, "project:fixture", [project]);
    assert.deepEqual(contextInfo.trace_partition, { status: "missing", reason: "path_missing" });
    assert.deepEqual(runtimeInfo.trace_partition, { status: "readable" });
    assert.equal(contextInfo.trace_partition_scope, "current_store_exact_project_id_only");
    assert.equal(contextInfo.inventory_complete, false);
  } finally { runtime.close(); context.close(); rmSync(root, { recursive: true, force: true }); }
});

test("preflight distinguishes absent project storage, root aliases, conflicts, and invalid arguments", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-roots-"));
  const project = join(root, "project"), other = join(root, "other"), alias = join(root, "alias"), file = join(root, "file");
  mkdirSync(project); mkdirSync(other); symlinkSync(project, alias); writeFileSync(file, "not a directory");
  const store = await new CraftStore(craftPaths(join(root, "central"))).open();
  try {
    const absent = projectArchivePreflight(store, "fixture", [project, alias]);
    assert.deepEqual(absent.project_data, { status: "missing", reason: "path_missing" });
    assert.deepEqual(absent.local_components.knowledge, { status: "missing", reason: "project_data_directory_missing" });
    assert.deepEqual(absent.trace_partition, { status: "missing", reason: "path_missing" });
    assert.deepEqual(projectArchivePreflight(store, "fixture", [project, other]).project_root, { status: "unknown", reason: "ambiguous_project_root" });
    assert.deepEqual(projectArchivePreflight(store, "fixture", [file]).project_root, { status: "unknown", reason: "not_directory" });
    assert.throws(() => projectArchivePreflight(store, "", [project]), /requires a project identity/);
    assert.throws(() => projectArchivePreflight(store, "fixture", []), /requires a project identity/);
    assert.throws(() => projectArchivePreflight(store, "project:", [project]), /nonempty project identity/);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("preflight keeps untrusted project storage and inaccessible central roots unknown", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-unsafe-"));
  const project = join(root, "project"), outside = join(root, "outside"), loop = join(root, "loop");
  mkdirSync(project); mkdirSync(outside); symlinkSync(outside, join(project, ".craft_data")); symlinkSync(loop, loop);
  const store = await new CraftStore(craftPaths(join(root, "central"))).open();
  try {
    const info = projectArchivePreflight(store, "fixture", [project]);
    assert.deepEqual(info.project_data, { status: "unknown", reason: "symbolic_link" });
    assert.deepEqual(info.local_components.knowledge, { status: "unknown", reason: "project_data_directory_unavailable" });
    assert.deepEqual(projectArchivePreflight(store, "fixture", [loop]).project_root, { status: "unknown", reason: "probe_failed" });
    const central = store.paths.root; store.close(); rmSync(central, { recursive: true });
    assert.deepEqual(projectArchivePreflight(store, "fixture", [project]).trace_partition, { status: "unknown", reason: "path_missing" });
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
