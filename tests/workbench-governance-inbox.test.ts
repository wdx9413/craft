import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { projectIdentityFromRoot } from "../core/scope-identity.ts";
import { stableDigest } from "../core/digest.ts";
import { accumulateCandidate } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import { WorkbenchWebApp } from "../core/interfaces/workbench-server.ts";
import { CraftService } from "../core/service.ts";
import { writeMarkdownContent } from "../core/markdown-index.ts";

test("Workbench governance inbox is project-scoped and routes operator decisions through governance", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-inbox-"));
  const store = await new CraftStore(craftPaths(root)).open();
  const project = await mkdtemp(join(tmpdir(), "craft-governance-project-"));
  try {
    const identity = projectIdentityFromRoot(project);
    const scope = identity.canonical_scope as { id: string };
    const identityDigest = stableDigest({ canonical: identity.canonical_scope, project_kind: identity.project_kind, remote_digest: identity.remote_digest });
    store.create("project_identity", scope.id, { canonical_scope: identity.canonical_scope, project_kind: identity.project_kind,
      remote_digest: identity.remote_digest, local_path_alias: identity.local_path_alias, identity_digest: identityDigest });
    const alias = { scope, alias_kind: "path", alias: project, alias_digest: stableDigest(project) };
    store.create("scope_alias", `scope_alias_${stableDigest(alias)}`, { ...alias, identity_digest: stableDigest(alias), status: "active" });
    const service = new CraftService(store);
    const governance = new FileGovernanceStore({ filePath: projectGovernancePath(store.paths, project) });
    const body = "# Governance UI\n\nThis body is readable by a human but never projected into the inbox.";
    const contentRef = writeMarkdownContent(store.paths, {
      kind: "memory", recordId: "governance-ui", version: 1, scope: scope.id, body,
      title: "Governance UI", projectRoot: project, contentStore: store.contentStore,
    });
    assert.equal(contentRef.path.startsWith(join(project, ".craft_data", "memory", "md")), true, contentRef.path);
    const record = accumulateCandidate(governance, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: "artifact:governance-ui", version: 1, digest: "sha256:governance-ui" },
      content_digest: "sha256:governance-ui",
      scenario_key: "coding",
      scope_envelope: { visibility: "project", project_ids: [scope.id] },
      content_ref: contentRef as unknown as JsonObject,
    });
    const app = new WorkbenchWebApp(service, "secret", "http://127.0.0.1:4173");
    const call = (method: "GET" | "POST", path: string, body?: unknown) => app.handle({ method, path, token: "secret",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const listed = call("GET", `/api/workbench/governance-inbox?project_root=${encodeURIComponent(project)}`);
    assert.equal(listed.status, 200, listed.body);
    const inbox = JSON.parse(listed.body) as { buckets: { candidate: JsonObject[] }; totals: { candidate: number } };
    assert.equal(inbox.buckets.candidate[0]!.id, record.id);
    assert.equal(inbox.buckets.candidate[0]!.human_readable, true);
    assert.equal((inbox.buckets.candidate[0]!.content_ref as JsonObject).record_id, "governance-ui");
    assert.equal(inbox.totals.candidate, 1);
    // The inbox carries a pointer, never the Markdown body or its filesystem path.
    assert.equal(listed.body.includes("This body is readable"), false);
    assert.equal(listed.body.includes(contentRef.path), false);
    const viewed = call("GET", `/api/workbench/markdown-view?project_root=${encodeURIComponent(project)}&id=${encodeURIComponent(record.id)}`);
    assert.equal(viewed.status, 200, viewed.body);
    assert.equal((JSON.parse(viewed.body) as { content: string }).content, body);
    assert.equal(viewed.body.includes(contentRef.path), false);
    const layout = call("GET", `/api/workbench/human-readable-layout?project_root=${encodeURIComponent(project)}`);
    assert.equal(layout.status, 200, layout.body);
    const tree = JSON.parse(layout.body) as { content_free: boolean; entries: Array<Record<string, unknown>> };
    assert.equal(tree.content_free, true);
    assert.equal(tree.entries.some(entry => entry.kind === "mirror" && String(entry.relative_path).includes("governance-ui")), true);
    assert.equal(tree.entries.some(entry => String(entry.relative_path).startsWith("project/.craft_data/memory/md/")), true);
    assert.equal(call("GET", "/api/workbench/governance-inbox").status, 422);
    assert.equal(call("POST", "/api/workbench/governance-decide", { project_root: project, id: record.id, decision: "maybe" }).status, 422);
    assert.equal(call("POST", "/api/workbench/governance-decide", { project_root: project, id: record.id, decision: "confirmed" }).status, 200);
    assert.equal(call("POST", "/api/workbench/governance-decide", { project_root: project, id: record.id, decision: "rejected" }).status, 422);
    assert.equal(call("POST", "/api/workbench/governance-decide", { project_root: project, id: record.id, decision: "rejected", reason: "stale" }).status, 200);
    assert.equal(call("POST", "/api/workbench/governance-decide", { project_root: project, id: record.id, decision: "revoked", reason: "" }).status, 200);
    const after = JSON.parse(call("GET", `/api/workbench/governance-inbox?project_root=${encodeURIComponent(project)}`).body) as {
      buckets: { candidate: JsonObject[]; revoked: JsonObject[] };
    };
    assert.equal(after.buckets.candidate.length, 0);
    assert.equal(after.buckets.revoked.length, 1);
  } finally {
    store.close();
    await rm(project, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
