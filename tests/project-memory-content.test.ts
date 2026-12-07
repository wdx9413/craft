import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CraftStore } from "../core/infrastructure/store.ts";
import { MarkdownContentStore } from "../core/infrastructure/content-store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftService } from "../core/service.ts";
import { projectIdentityFromRoot } from "../core/scope-identity.ts";
import { stableDigest } from "../core/digest.ts";
import { readMarkdownContent, writeMarkdownContent } from "../core/markdown-index.ts";

test("project Memory Markdown lives under the project's own .craft_data/memory/md", async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), "craft-memory-content-data-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "craft-memory-content-project-"));
  const store = await new CraftStore(craftPaths(dataRoot)).open();
  try {
    const identity = projectIdentityFromRoot(projectRoot);
    const scope = identity.canonical_scope as { kind: "project"; id: string };
    const identityDigest = stableDigest({ canonical: identity.canonical_scope, project_kind: identity.project_kind, remote_digest: identity.remote_digest });
    store.create("project_identity", scope.id, { canonical_scope: identity.canonical_scope, project_kind: identity.project_kind,
      remote_digest: identity.remote_digest, local_path_alias: identity.local_path_alias, identity_digest: identityDigest });
    const alias = { scope, alias_kind: "path", alias: projectRoot, alias_digest: stableDigest(projectRoot) };
    store.create("scope_alias", `scope_alias_${stableDigest(alias)}`, { ...alias, identity_digest: stableDigest(alias), status: "active" });
    // Binding happens when the service is constructed, matching a real host.
    const service = new CraftService(store);
    void service;
    const body = "# Project release rule\n\nUse the checklist.";
    const ref = writeMarkdownContent(store.paths, {
      kind: "memory", recordId: "project-memory-1", version: 1, scope: scope.id, body,
      title: "Project release rule", status: "project_current", projectRoot,
      contentStore: store.contentStore,
    });
    assert.equal(ref.path.startsWith(join(projectRoot, ".craft_data", "memory", "md")), true, ref.path);
    assert.equal(readMarkdownContent(store.paths, ref, store.contentStore), body);

    // A ref written before the project resolver was bound still reads back.
    const legacy = writeMarkdownContent(store.paths, {
      kind: "memory", recordId: "project-memory-legacy", version: 1, scope: scope.id, body,
      title: "Legacy project rule", status: "project_current", projectRoot,
      contentStore: new MarkdownContentStore(store.paths),
    });
    assert.equal(legacy.path.startsWith(join(dataRoot, "memory", "md")), true, legacy.path);
    assert.equal(readMarkdownContent(store.paths, legacy, store.contentStore), body);
  } finally {
    store.close();
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
