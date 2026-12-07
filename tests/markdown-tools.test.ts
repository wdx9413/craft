import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { accumulateCandidate } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import { contextMarkdownBrowse, contextMarkdownExport, contextMarkdownView } from "../core/self-evolution/markdown-tools.ts";
import { describeHumanReadableLayout } from "../core/markdown-index.ts";
import type { CraftStore, JsonObject } from "../core/infrastructure/store.ts";

// Markdown tool handlers require a project binding. Trusted internal callers use
// `evolution_binding_verified` with an explicit canonical scope; fetch a real
// project_binding token with mintEvolutionProjectBinding in host-facing tests.
const noopStore = {} as CraftStore;

function withTempPaths(fn: (paths: ReturnType<typeof craftPaths>, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "craft-md-tools-"));
  try { fn(craftPaths(root), root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

function boundArgs(root: string): JsonObject {
  return { evolution_binding_verified: true, project_root: root, scope: { kind: "project", id: "project:repo-1" } };
}

function seedRecord(paths: ReturnType<typeof craftPaths>, root: string): void {
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
  accumulateCandidate(store, {
    asset_kind: "fact",
    asset_ref: { kind: "artifact", id: "artifact:md-record-1", version: 1, digest: "sha256:abc" },
    content_digest: "sha256:abc",
    scenario_key: "dev_standard",
    scope_envelope: { visibility: "project", project_ids: ["project:repo-1"] },
  });
}

test("markdown tools require a project binding", () => {
  withTempPaths((paths, root) => {
    assert.throws(() => contextMarkdownBrowse(paths, noopStore, { project_root: root }), /project_binding/u);
    assert.throws(() => contextMarkdownView(paths, noopStore, { project_root: root, id: "x" }), /project_binding/u);
    assert.throws(() => contextMarkdownExport(paths, noopStore, { project_root: root, id: "x", body: "x" }), /project_binding/u);
  });
});

test("contextMarkdownBrowse lists records with a content-free receipt and human_readable flags", () => {
  withTempPaths((paths, root) => {
    seedRecord(paths, root);
    const result = contextMarkdownBrowse(paths, noopStore, boundArgs(root) as JsonObject);
    assert.equal(result.ok, true);
    assert.equal(result.content_free, true);
    assert.equal((result.entries as JsonObject[]).length, 1);
    const entry = (result.entries as JsonObject[])[0]!;
    assert.equal(entry.human_readable, false);
    assert.equal(entry.content_ref, null);
  });
});

test("governance records get a human-readable metadata sidecar without a body", () => {
  withTempPaths((paths, root) => {
    seedRecord(paths, root);
    const records = join(dirname(projectGovernancePath(paths, root)), "records");
    const files = readdirSync(records).filter(name => name.endsWith(".md"));
    assert.equal(files.length > 0, true);
    const text = readFileSync(join(records, files[0]!), "utf8");
    assert.match(text, /asset_kind:/u);
    assert.match(text, /human_readable: false/u);
    assert.match(text, /本文件是治理元数据镜像/u);
    const layout = describeHumanReadableLayout(paths, { projectRoot: root });
    assert.equal(layout.entries.some(entry => entry.kind === "metadata"), true);
  });
});

test("contextMarkdownExport writes a .md file and attaches content_ref with version bump and history", () => {
  withTempPaths((paths, root) => {
    seedRecord(paths, root);
    const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
    const record = store.list("self_evolution_governance", 10)[0]!;
    const recordId = String(record.id);
    const recordVersion = Number(record.version);
    const body = "# Readable body\n\nThis is stored as a Markdown file.";
    const result = contextMarkdownExport(paths, noopStore, { ...boundArgs(root), id: recordId, body });
    assert.equal(result.ok, true);
    assert.ok(String(result.path).endsWith(".md"));
    assert.equal(result.format, "markdown");
    assert.equal(result.version, recordVersion + 1);
    const freshStore = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
    const updated = freshStore.find("self_evolution_governance", recordId);
    assert.ok(updated?.content_ref);
    assert.equal((updated!.content_ref as JsonObject).format, "markdown");
    assert.ok((updated!.history as JsonObject[]).some(item => item.type === "content_ref.attached"));
  });
});

test("contextMarkdownExport is denied by a frozen floor outside its allowed roots", () => {
  withTempPaths((paths, root) => {
    seedRecord(paths, root);
    writeFileSync(paths.settingsFile, JSON.stringify({ frozenFloor: { writeRoots: [resolve(root, "..", "not-this-root")] } }));
    const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
    const record = store.list("self_evolution_governance", 10)[0]!;
    const result = contextMarkdownExport(paths, noopStore, { ...boundArgs(root), id: String(record.id), body: "# denied" });
    assert.equal(result.ok, false);
    assert.equal(result.denied, true);
    assert.match(String(result.reason), /frozen floor/u);
    const fresh = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
    assert.equal(fresh.find("self_evolution_governance", String(record.id))?.content_ref, undefined);
  });
});

test("contextMarkdownView reads the Markdown body back with a content-free receipt", () => {
  withTempPaths((paths, root) => {
    seedRecord(paths, root);
    const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
    const record = store.list("self_evolution_governance", 10)[0]!;
    const body = "# Readable body\n\nOpen me in any editor.";
    contextMarkdownExport(paths, noopStore, { ...boundArgs(root), id: record.id, body });
    const result = contextMarkdownView(paths, noopStore, { ...boundArgs(root), id: record.id });
    assert.equal(result.ok, true);
    assert.equal(result.content, body);
    assert.equal(result.format, "markdown");
    assert.ok(result.receipt);
  });
});

test("contextMarkdownBrowse after export marks records human_readable", () => {
  withTempPaths((paths, root) => {
    seedRecord(paths, root);
    const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, root) });
    const record = store.list("self_evolution_governance", 10)[0]!;
    contextMarkdownExport(paths, noopStore, { ...boundArgs(root), id: record.id, body: "# body" });
    const result = contextMarkdownBrowse(paths, noopStore, boundArgs(root) as JsonObject);
    const entry = (result.entries as JsonObject[])[0]!;
    assert.equal(entry.human_readable, true);
    assert.ok(entry.content_ref);
  });
});
