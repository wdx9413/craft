import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CraftPaths } from "craft-common-store-local/paths";
import {
  FileGovernanceStore,
  GOVERNANCE_KIND,
  globalGovernancePath,
  governancePathForScope,
  migrateLegacyGovernance,
} from "../core/self-evolution/storage.ts";

function paths(root: string): CraftPaths {
  return { root } as CraftPaths;
}

test("storage status, scope aliases and legacy fallback branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-storage-extra-"));
  try {
    const projectRoot = join(root, "project");
    const dataRoot = join(root, "data");
    await mkdir(projectRoot);
    const p = paths(dataRoot);
    assert.equal(governancePathForScope(p, { kind: "global" }), globalGovernancePath(p));
    assert.equal(governancePathForScope(p, { scope_kind: "device" }, projectRoot), governancePathForScope(p, { visibility: "device" }, projectRoot));

    const storeFile = join(root, "status", "governance.json");
    const store = new FileGovernanceStore({ filePath: storeFile });
    store.create(GOVERNANCE_KIND, "unknown-status", { asset_kind: "fact" });
    assert.equal((store.status().by_status as Record<string, number>).unknown, 1);
    assert.equal(migrateLegacyGovernance({ targetPath: join(root, "no-source.json") }).source, null);

    const legacyFile = join(root, "legacy.json");
    await writeFile(legacyFile, JSON.stringify({
      "self_evolution_content:pref": { id: "pref", domain: "memory", status: "candidate" },
      "self_evolution_content:exp": { id: "exp", domain: "experience", status: "candidate" },
      "self_evolution_content:note": { id: "note", domain: "notes", status: "candidate" },
      "self_evolution_content:pref-fallback": { id: "pref-fallback", asset_kind: "preference", status: "candidate" },
      "self_evolution_content:exp-fallback": { id: "exp-fallback", asset_kind: "procedure", status: "candidate" },
      "self_evolution_content:note-fallback": { id: "note-fallback", asset_kind: "note", status: "candidate" },
      "self_evolution_content:fallback": { status: "candidate" },
      "self_evolution_content:": { status: "candidate" },
      "self_evolution_content:dup-a": { id: "dup", status: "candidate" },
      "self_evolution_content:dup-b": { id: "dup", status: "candidate" },
      "unrelated:key": { id: "ignored" },
    }), "utf8");
    const target = join(root, "migrated", "governance.json");
    const report = migrateLegacyGovernance({ legacyPath: legacyFile, targetPath: target });
    assert.equal(report.imported, 8);
    assert.equal(report.skipped, 3);
    const migrated = new FileGovernanceStore({ filePath: target });
    assert.equal(migrated.find(GOVERNANCE_KIND, "pref")?.asset_kind, "preference");
    assert.equal(migrated.find(GOVERNANCE_KIND, "exp")?.domain, "experience");
    assert.equal(migrated.find(GOVERNANCE_KIND, "note")?.domain, "notes");
    assert.equal(migrated.find(GOVERNANCE_KIND, "pref-fallback")?.domain, "memory");
    assert.equal(migrated.find(GOVERNANCE_KIND, "exp-fallback")?.domain, "experience");
    assert.equal(migrated.find(GOVERNANCE_KIND, "note-fallback")?.domain, "notes");
    assert.equal(migrated.find(GOVERNANCE_KIND, "fallback")?.id, "fallback");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
