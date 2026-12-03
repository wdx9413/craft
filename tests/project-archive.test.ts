import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProjectArchive, projectArchiveRestoreRoot, retireProjectArchive, restoreProjectArchive, verifyProjectArchive } from "../core/application/project-archive.ts";
import { STORAGE_OWNERS } from "../core/infrastructure/owned-catalog.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../../craft-common/packages/craft-common-store-local/src/store.ts";
import { CraftService } from "../core/application/craft-service.ts";
import { TOOLS } from "../core/mcp/tool-catalog.ts";

test("project archive includes every owner and verifies manifest and record payload digests", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-"));
  const projectId = `project:${"c".repeat(64)}`;
  const projectDirectory = join(root, "project"); mkdirSync(join(projectDirectory, ".craft_data", "knowledge"), { recursive: true });
  const projectRoot = realpathSync(projectDirectory);
  writeFileSync(join(projectRoot, ".craft_data", "knowledge", "knowledge.db"), "sample-partition-bytes");
  mkdirSync(join(root, "project", "c".repeat(64), "trace", "v1"), { recursive: true });
  writeFileSync(join(root, "project", "c".repeat(64), "trace", "v1", "trace.db"), "sample-trace-bytes");
  const stores = new Map<string, CraftStore>();
  try {
    for (const owner of STORAGE_OWNERS) {
      const store = await new CraftStore(craftPaths(join(root, owner))).open();
      stores.set(owner, store);
      store.create("project_record", owner, { scope: projectId, value: `data-${owner}` });
      if (owner === "context") store.create("project_identity", projectId, { canonical_scope: { kind: "project", id: projectId }, local_path_alias: projectRoot });
    }
    assert.throws(() => createProjectArchive(projectId, projectRoot, root, stores as never, undefined as never), /writer fence/u);
    const archived = createProjectArchive(projectId, projectRoot, root, stores as never, operation => operation());
    assert.equal(archived.status, "verified_catalog_snapshot");
    assert.equal(archived.archive_ready, false);
    assert.equal(archived.recoverable, false);
    assert.equal(archived.record_count, STORAGE_OWNERS.length + 1);
    assert.equal(verifyProjectArchive(projectId, root).status, "verified_catalog_snapshot");
    assert.equal(archived.central_file_count, 1);
    assert.equal(JSON.stringify(archived).includes("project-local"), false);
    assert.equal(existsSync(join(String(archived.archive_path), "project-local")), false);
    assert.equal(readFileSync(join(projectRoot, ".craft_data", "knowledge", "knowledge.db"), "utf8"), "sample-partition-bytes");
    const lines = readFileSync(join(String(archived.archive_path), "records.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, STORAGE_OWNERS.length + 1);
    assert.equal(createProjectArchive(projectId, projectRoot, root, stores as never, operation => operation()).idempotent, true);
    writeFileSync(join(String(archived.archive_path), "records.jsonl"), `${lines.join("\n")}\ncorrupt\n`);
    assert.deepEqual(verifyProjectArchive(projectId, root), { status: "invalid", reason: "records_digest_mismatch" });
  } finally { for (const store of stores.values()) store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("central project archive action requires an explicit user confirmation flag", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-confirm-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    assert.ok(TOOLS.some(tool => tool.name === "craft_project_archive"));
    const service = new CraftService(store as never);
    assert.throws(() => service.projectArchiveManage({ project_id: `project:${"d".repeat(64)}`, action: "archive", confirm: false }), /confirm=true/u);
    assert.throws(() => service.projectArchiveManage({ project_id: `project:${"d".repeat(64)}`, action: "archive" }), /confirm=true/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("manual archive retires only central project indexes and restores them for the same project root", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-archive-lifecycle-"));
  const projectDirectory = join(root, "project"); mkdirSync(join(projectDirectory, ".craft_data", "knowledge"), { recursive: true });
  const projectRoot = realpathSync(projectDirectory);
  writeFileSync(join(projectRoot, ".craft_data", "knowledge", "knowledge.db"), "sample-partition-bytes");
  const projectId = `project:${"e".repeat(64)}`;
  const traceRoot = join(root, "context", "project", "e".repeat(64), "trace", "v1");
  mkdirSync(traceRoot, { recursive: true }); writeFileSync(join(traceRoot, "trace.db"), "central-trace");
  const stores = new Map<string, CraftStore>();
  try {
    for (const owner of STORAGE_OWNERS) stores.set(owner, await new CraftStore(craftPaths(join(root, owner))).open());
    const archiveRoot = stores.get("context")!.paths.root;
    const context = stores.get("context")!;
    for (const ownerStore of stores.values()) if (ownerStore !== context) ownerStore.setProjectLifecycleSource(context);
    for (const [owner, store] of stores) store.create("project_record", `owned-${owner}`, { scope: projectId, value: owner });
    context.create("project_identity", projectId, { canonical_scope: { kind: "project", id: projectId }, local_path_alias: projectRoot });
    context.create("project_lifecycle", projectId, { status: "archiving", archive_status: "archiving" });
    const snapshot = createProjectArchive(projectId, projectRoot, archiveRoot, stores as never, operation => operation());
    assert.equal(snapshot.status, "verified_catalog_snapshot");
    assert.equal(retireProjectArchive(projectId, archiveRoot, stores as never).status, "archived");
    assert.equal(context.find("project_record", "owned-context"), null);
    assert.equal(existsSync(join(archiveRoot, "project", "e".repeat(64))), false);
    assert.equal(readFileSync(join(projectRoot, ".craft_data", "knowledge", "knowledge.db"), "utf8"), "sample-partition-bytes");
    const oldProjectRoot = join(root, "project-original"); renameSync(projectRoot, oldProjectRoot); mkdirSync(projectRoot);
    assert.throws(() => projectArchiveRestoreRoot(projectId, archiveRoot), /instance changed/u);
    rmSync(projectRoot, { recursive: true, force: true }); renameSync(oldProjectRoot, projectRoot);
    context.save("project_lifecycle", projectId, { status: "restoring", archive_status: "restoring" });
    assert.equal(restoreProjectArchive(projectId, archiveRoot, stores as never).status, "restored");
    assert.equal(context.get("project_record", "owned-context").value, "context");
    assert.equal(readFileSync(join(archiveRoot, "project", "e".repeat(64), "trace", "v1", "trace.db"), "utf8"), "central-trace");
    assert.equal(readFileSync(join(projectRoot, ".craft_data", "knowledge", "knowledge.db"), "utf8"), "sample-partition-bytes");
    assert.equal(verifyProjectArchive(projectId, archiveRoot).status, "restored");
  } finally { for (const store of stores.values()) store.close(); rmSync(root, { recursive: true, force: true }); }
});
