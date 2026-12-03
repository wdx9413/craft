import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";
import { projectIdentityFromRoot } from "../core/scope-identity.ts";
import { accumulateCandidate } from "../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../core/self-evolution/storage.ts";
import { WorkbenchWebApp } from "../core/interfaces/workbench-server.ts";
import { CraftService } from "../core/service.ts";

test("Workbench governance inbox is project-scoped and routes operator decisions through governance", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-governance-inbox-"));
  const store = await new CraftStore(craftPaths(root)).open();
  const project = await mkdtemp(join(tmpdir(), "craft-governance-project-"));
  try {
    const scope = projectIdentityFromRoot(project).canonical_scope as { id: string };
    const governance = new FileGovernanceStore({ filePath: projectGovernancePath(store.paths, project) });
    const record = accumulateCandidate(governance, {
      asset_kind: "rule",
      asset_ref: { kind: "artifact", id: "artifact:governance-ui", version: 1, digest: "sha256:governance-ui" },
      content_digest: "sha256:governance-ui",
      scenario_key: "coding",
      scope_envelope: { visibility: "project", project_ids: [scope.id] },
    });
    const app = new WorkbenchWebApp(new CraftService(store), "secret", "http://127.0.0.1:4173");
    const call = (method: "GET" | "POST", path: string, body?: unknown) => app.handle({ method, path, token: "secret",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const listed = call("GET", `/api/workbench/governance-inbox?project_root=${encodeURIComponent(project)}`);
    assert.equal(listed.status, 200, listed.body);
    const inbox = JSON.parse(listed.body) as { buckets: { candidate: JsonObject[] }; totals: { candidate: number } };
    assert.equal(inbox.buckets.candidate[0]!.id, record.id);
    assert.equal(inbox.totals.candidate, 1);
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
