import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { craftPaths } from "craft-common-store-local/paths";
import { contentBodyDigest, describeHumanReadableLayout, readMarkdownContent, writeMarkdownContent } from "../core/markdown-index.ts";
import { selfEvolutionAccumulate } from "../core/context-self-evolution-loop.ts";
import { accumulateCandidate } from "../core/self-evolution/governance.ts";
import type { ContentRef } from "craft-common-store-local/content-store";
import type { JsonObject } from "../core/infrastructure/store.ts";

class MemoryStore {
  private readonly rows = new Map<string, JsonObject>();
  find(kind: string, id: string): JsonObject | null { return this.rows.get(`${kind}:${id}`) ?? null; }
  create(kind: string, id: string, value: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error("already exists");
    const row = { ...value, id, version: 1 };
    this.rows.set(key, row);
    return row;
  }
  save(kind: string, id: string, value: JsonObject): JsonObject {
    this.rows.set(`${kind}:${id}`, { ...value, id });
    return this.rows.get(`${kind}:${id}`)!;
  }
  list(kind: string, limit: number, predicate?: (entry: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .filter((value) => !predicate || predicate(value))
      .slice(0, limit);
  }
}

function withTempPaths(fn: (paths: ReturnType<typeof craftPaths>) => void): void {
  const root = mkdtempSync(join(tmpdir(), "craft-markdown-"));
  try { fn(craftPaths(root)); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

test("writeMarkdownContent creates a .md file and content_ref; readMarkdownContent reads it back", () => {
  withTempPaths((paths) => {
    const body = "# Test knowledge\n\nUse pnpm in this project.";
    const ref = writeMarkdownContent(paths, {
      kind: "knowledge",
      recordId: "test-record-1",
      version: 1,
      scope: "project:repo-1",
      body,
      title: "Test knowledge",
    });
    assert.equal(ref.format, "markdown");
    assert.ok(ref.path.endsWith(".md"));
    assert.equal(ref.digest, contentBodyDigest(body));
    const raw = readFileSync(ref.path, "utf8");
    assert.ok(raw.includes("# Test knowledge"));
    assert.ok(raw.startsWith("---\n")); // frontmatter present
    assert.equal(readMarkdownContent(paths, ref), body);
    const readme = join(paths.root, "content", "README.md");
    assert.equal(existsSync(readme), true);
    assert.match(readFileSync(readme, "utf8"), /SQLite 只做索引与状态/u);
    assert.match(readFileSync(join(paths.root, "README.md"), "utf8"), /content\/README\.md/u);
    const layout = describeHumanReadableLayout(paths);
    assert.equal(layout.content_free, true);
    assert.equal(layout.entries.some(entry => entry.relative_path === "content/README.md" && entry.kind === "readme"), true);
    assert.equal(layout.entries.some(entry => entry.relative_path === "content/INDEX.md" && entry.kind === "index"), true);
    assert.match(readFileSync(join(paths.root, "content", "INDEX.md"), "utf8"), /Test knowledge/u);
    const mirrorEntry = layout.entries.find(entry => entry.kind === "mirror" && entry.relative_path.includes("test-record-1"));
    assert.ok(mirrorEntry);
    const mirror = join(paths.root, ...mirrorEntry.relative_path.split("/"));
    assert.equal(existsSync(mirror), true);
    assert.match(readFileSync(mirror, "utf8"), /human-readable mirror of/u);
    assert.match(readFileSync(mirror, "utf8"), /^---\n/u);
    const index = JSON.parse(readFileSync(join(paths.root, "content", "index.json"), "utf8")) as { files: Array<Record<string, unknown>> };
    assert.equal(index.files[0]?.record_id, "test-record-1");
    assert.equal(index.files[0]?.mirror_path, mirror.replaceAll("\\", "/"));
    // Session archives are private working state, not part of the content tree.
    mkdirSync(join(paths.sessionsDir, "session-a", "memory", "md"), { recursive: true });
    writeFileSync(join(paths.sessionsDir, "session-a", "memory", "md", "private.v1.md"), "# private\n");
    const after = describeHumanReadableLayout(paths);
    assert.equal(after.entries.some(entry => entry.relative_path.includes("sessions/")), false);
  });
});

test("selfEvolutionAccumulate stores content_ref when supplied", () => {
  withTempPaths((paths) => {
    const body = "# Accumulated statement\n\nThis is the human-readable source.";
    const ref = writeMarkdownContent(paths, {
      kind: "knowledge",
      recordId: "acc-1",
      version: 1,
      scope: "project:repo-1",
      body,
    });
    const store = new MemoryStore();
    const entry = selfEvolutionAccumulate(store as never, {
      statement: body,
      scenario_key: "dev_standard",
      domain: "knowledge",
      project_scope_id: "project:repo-1",
      content_ref: ref,
    });
    assert.ok(entry.content_ref);
    assert.equal((entry.content_ref as unknown as ContentRef).path, ref.path);
    assert.equal(JSON.stringify(entry).includes("human-readable source"), false);
  });
});

test("accumulateCandidate stores content_ref when supplied", () => {
  withTempPaths((paths) => {
    const body = "# Candidate\n\nReadable candidate body.";
    const ref = writeMarkdownContent(paths, {
      kind: "memory",
      recordId: "cand-1",
      version: 1,
      scope: "project:repo-1",
      body,
    });
    const store = new MemoryStore();
    const record = accumulateCandidate(store as never, {
      asset_kind: "preference",
      asset_ref: { kind: "artifact", id: "artifact:1", version: 1, digest: "sha256:abc" },
      content_digest: "sha256:abc",
      scenario_key: "general",
      scope_envelope: { visibility: "project", project_ids: ["project:repo-1"] },
      content_ref: ref as unknown as JsonObject,
    });
    assert.ok(record.content_ref);
    assert.equal((record.content_ref as unknown as ContentRef).path, ref.path);
  });
});

test("backward compatibility: accumulate works without content_ref", () => {
  const store = new MemoryStore();
  const entry = selfEvolutionAccumulate(store as never, {
    statement: "Use pnpm",
    project_scope_id: "project:repo-1",
  });
  assert.equal(entry.content_ref, undefined);
  assert.ok(entry.statement_digest);
});
