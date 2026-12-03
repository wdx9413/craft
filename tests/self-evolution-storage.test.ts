import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CraftPaths } from "craft-common-store-local/paths";
import {
  GOVERNANCE_KIND,
  MIGRATION_KIND,
  FileGovernanceStore,
  assertPathWithin,
  discoverLegacyGovernance,
  globalGovernancePath,
  governancePathForScope,
  legacyGovernancePaths,
  migrateLegacyGovernance,
  projectGovernancePath,
} from "../core/self-evolution/storage.ts";

function paths(root: string): CraftPaths {
  return { root } as CraftPaths;
}

test("project and global governance files are isolated and content-free", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-storage-"));
  try {
    const projectRoot = join(root, "project");
    const dataRoot = join(root, "data");
    await mkdir(projectRoot);
    const projectFile = projectGovernancePath(paths(dataRoot), projectRoot);
    const globalFile = globalGovernancePath(paths(dataRoot));
    assert.equal(projectFile.startsWith(projectRoot), true);
    assert.match(projectFile.replaceAll("\\", "/"), /\/self-evolution\/governance\.json$/u);
    assert.equal(projectFile === globalFile, false);

    const project = new FileGovernanceStore({ filePath: projectFile });
    project.create(GOVERNANCE_KIND, "project-entry", {
      asset_kind: "fact",
      content_digest: "sha256:abc",
      status: "project_current",
      version: 3,
    });
    assert.throws(() => project.create(GOVERNANCE_KIND, "project-entry", {}), /already exists/u);
    project.save(GOVERNANCE_KIND, "saved", { status: "candidate" });
    project.save(GOVERNANCE_KIND, "saved-versioned", { status: "candidate" }, 4);
    assert.equal((project.find(GOVERNANCE_KIND, "saved-versioned") as Record<string, unknown>).version, 4);
    assert.equal(project.list(GOVERNANCE_KIND, 10, (row) => row.status === "project_current").length, 1);
    const global = new FileGovernanceStore({ filePath: globalFile });
    assert.equal(global.find(GOVERNANCE_KIND, "project-entry"), null);
    assert.equal(project.find(GOVERNANCE_KIND, "project-entry", 2), null);
    assert.equal((project.find(GOVERNANCE_KIND, "project-entry", 3) as Record<string, unknown>).status, "project_current");
    assert.equal(project.status().content_stored, false);
    assert.equal(project.status().total, 1);

    const raw = await readFile(projectFile, "utf8");
    assert.match(raw, /project-entry/u);
    assert.equal(raw.includes("statement"), false);
    assert.equal(raw.includes(".tmp"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project governance accepts a canonical project scope id", () => {
  const dataRoot = join(tmpdir(), "craft-governance-scope");
  assert.equal(
    projectGovernancePath(paths(dataRoot), "project:alpha").replaceAll("\\", "/"),
    `${dataRoot.replaceAll("\\", "/")}/projects/alpha/self-evolution/governance.json`,
  );
  assert.equal(
    projectGovernancePath(paths(dataRoot), " project:alpha ").replaceAll("\\", "/"),
    `${dataRoot.replaceAll("\\", "/")}/projects/alpha/self-evolution/governance.json`,
  );
});

test("legacy migration is read-only, idempotent, atomic, and maps current to diagnostic", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-migration-"));
  try {
    const legacyFile = join(root, "legacy", "self-evolution-store.json");
    const projectRoot = join(root, "project");
    await mkdir(join(root, "legacy"), { recursive: true });
    await mkdir(projectRoot);
    const legacy = {
      "self_evolution_content:legacy-1": {
        id: "legacy-1",
        statement: "secret body that must not survive",
        statement_digest: "sha256:legacy-digest",
        scenario_key: "dev_standard",
        domain: "knowledge",
        project_scope_id: "project:repo",
        status: "current",
        version: 2,
        source_refs: [{ kind: "turn", id: "t1" }],
        history: [{ type: "accumulation" }, "bad", []],
        feedback: [{ status: "confirmed" }, "bad", []],
      },
      "self_evolution_content:legacy-2": {
        id: "legacy-2",
        statement_digest: "sha256:legacy-two",
        domain: "experience",
        project_scope_id: "project:repo",
        status: "candidate",
      },
      "self_evolution_content:legacy-3": {
        id: "legacy-3",
        asset_kind: "preference",
        domain: "memory",
        status: "not-a-status",
      },
      "self_evolution_content:legacy-4": {
        id: "legacy-4",
        domain: "notes",
        status: "degraded",
        scope_envelope: { visibility: "device", device_ids: ["device-a"] },
      },
      "self_evolution_content:legacy-5": {
        id: "legacy-5",
        domain: "experience",
        status: "project_current",
        asset_ref: { kind: "artifact", id: "legacy-5", version: 1, digest: "sha256:legacy-five" },
      },
      unrelated: { body: "keep out" },
    };
    await writeFile(legacyFile, JSON.stringify(legacy), "utf8");
    const before = await readFile(legacyFile, "utf8");
    const targetFile = globalGovernancePath(paths(join(root, "data")));

    const first = migrateLegacyGovernance({ legacyPath: legacyFile, targetPath: targetFile,
      now: () => "2026-11-28T00:00:00.000Z" });
    assert.equal(first.imported, 5);
    assert.equal(first.skipped, 1);
    assert.equal(first.mapped["legacy-1"], "diagnostic");
    assert.equal(first.mapped["legacy-2"], "candidate");
    assert.equal(first.mapped["legacy-3"], "diagnostic");
    assert.equal(first.mapped["legacy-4"], "degraded");
    assert.equal(first.mapped["legacy-5"], "project_current");
    assert.equal(await readFile(legacyFile, "utf8"), before);
    const target = new FileGovernanceStore({ filePath: targetFile });
    const one = target.find(GOVERNANCE_KIND, "legacy-1") as Record<string, unknown>;
    assert.equal(one.status, "diagnostic");
    assert.equal(JSON.stringify(one).includes("secret body"), false);
    assert.equal((one.history as Array<Record<string, unknown>>).at(-1)?.type, "legacy_migration");
    assert.ok(target.find(MIGRATION_KIND, "migration:") === null);
    assert.equal(target.list(MIGRATION_KIND, 10).length, 1);

    const second = migrateLegacyGovernance({ legacyPath: legacyFile, targetPath: targetFile });
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 6);
    assert.equal(target.list(GOVERNANCE_KIND, 10).length, 5);

    const missing = migrateLegacyGovernance({ legacyPath: join(root, "missing.json"), targetPath: targetFile });
    assert.equal(missing.imported, 0);
    assert.equal(missing.source?.endsWith("missing.json"), true);
    assert.deepEqual(discoverLegacyGovernance({ PLUGIN_DATA: join(root, "legacy") }), [legacyFile]);
    assert.deepEqual(discoverLegacyGovernance({ PLUGIN_DATA: join(root, "none") }), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("malformed legacy and target files fail closed without publishing a target", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-malformed-"));
  try {
    const legacyFile = join(root, "bad-legacy.json");
    const targetFile = join(root, "target", "governance.json");
    await writeFile(legacyFile, "{not json", "utf8");
    assert.throws(() => migrateLegacyGovernance({ legacyPath: legacyFile, targetPath: targetFile }), /malformed/u);
    assert.equal(existsSync(targetFile), false);

    await mkdir(join(root, "target"), { recursive: true });
    await writeFile(targetFile, JSON.stringify({ schema_version: 1, rows: { bad: "not-row" } }), "utf8");
    assert.throws(() => new FileGovernanceStore({ filePath: targetFile }), /row is malformed/u);
    await writeFile(targetFile, JSON.stringify([]), "utf8");
    assert.throws(() => new FileGovernanceStore({ filePath: targetFile }), /malformed/u);
    await writeFile(targetFile, JSON.stringify({ schema_version: 1, rows: [] }), "utf8");
    assert.throws(() => new FileGovernanceStore({ filePath: targetFile }), /malformed/u);
    const directoryTarget = join(root, "directory-target");
    await mkdir(directoryTarget);
    assert.throws(() => new FileGovernanceStore({ filePath: directoryTarget }), /regular file/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("scope resolution, legacy candidates and path containment reject escapes", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-scope-"));
  try {
    const projectRoot = join(root, "project");
    await mkdir(projectRoot);
    const p = paths(join(root, "data"));
    assert.equal(governancePathForScope(p, { visibility: "global" }), globalGovernancePath(p));
    assert.throws(() => governancePathForScope(p, { visibility: "project" }), /project root/u);
    assert.equal(governancePathForScope(p, { visibility: "project" }, projectRoot).startsWith(projectRoot), true);
    assert.equal(governancePathForScope(p, { visibility: "device" }, projectRoot).startsWith(projectRoot), true);
    assert.equal(governancePathForScope(p, { visibility: "user" }, projectRoot).startsWith(projectRoot), true);
    assert.equal(legacyGovernancePaths({ PLUGIN_DATA: root, CRAFT_SELF_EVOLUTION_DATA_DIR: root }).length, 1);
    assert.equal(legacyGovernancePaths({}).length, 0);
    assert.doesNotThrow(() => assertPathWithin(root, join(root, "nested", "file.json")));
    assert.doesNotThrow(() => assertPathWithin(root, root));
    assert.throws(() => assertPathWithin(root, join(root, "..", "escape.json")), /escapes/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("importMany skips existing ids and versioned reads do not expose another version", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-import-"));
  try {
    const file = join(root, "governance.json");
    const store = new FileGovernanceStore({ filePath: file });
    assert.equal(store.importMany(GOVERNANCE_KIND, [
      { id: "a", version: 1, status: "candidate" },
      { id: "a", version: 9, status: "revoked" },
      { id: "b", version: 2, status: "project_current" },
    ]), 2);
    assert.equal(store.importMany(GOVERNANCE_KIND, [{ id: "a", version: 4 }]), 0);
    assert.equal((store.find(GOVERNANCE_KIND, "a") as Record<string, unknown>).version, 1);
    assert.equal(store.find(GOVERNANCE_KIND, "b", 1), null);
    assert.equal(store.list(GOVERNANCE_KIND, 10).length, 2);
    assert.equal(store.importBatch([]), 0);
    assert.throws(() => store.importBatch([{ kind: GOVERNANCE_KIND, id: "", payload: {} }]), /requires id/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("atomic write failures and parent-file conflicts fail closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-atomic-"));
  try {
    const parentFile = join(root, "not-a-directory");
    await writeFile(parentFile, "x", "utf8");
    const conflictStore = new FileGovernanceStore({ filePath: join(parentFile, "governance.json") });
    assert.throws(() => conflictStore.save(GOVERNANCE_KIND, "x", { status: "candidate" }), /regular directories/u);

    const targetFile = join(root, "target.json");
    const store = new FileGovernanceStore({ filePath: targetFile });
    await mkdir(targetFile);
    assert.throws(() => store.save(GOVERNANCE_KIND, "x", { status: "candidate" }), /EISDIR|EPERM|EEXIST|ENOTEMPTY/u);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const circularStore = new FileGovernanceStore({ filePath: join(root, "circular.json") });
    assert.throws(() => circularStore.save(GOVERNANCE_KIND, "x", circular), /circular/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
