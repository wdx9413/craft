import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExperienceContribution } from "../../craft-capability/capability/craft-experience/contribution.ts";
import { stableDigest } from "craft-common-base/digest";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { DatabaseSync } from "node:sqlite";

test("private insight metadata is authorized before its record file is read", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-insight-private-file-")), project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"c".repeat(64)}`;
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    store.create("experience_procedure", "private-file", { scope, experience_insight_candidate: true, lifecycle: "candidate", routeable: false,
      title: "secret browser", applies_when: "browser", insight: "private", uncertainty: "unknown", scope_envelope: { applicability: { kind: "project", id: scope.slice(8) }, audience: { mode: "private", principal_ids: ["owner"] } } });
    const indexed = JSON.parse(String(store.database.prepare("SELECT payload_json FROM records WHERE kind='experience_procedure' AND id='private-file'").get()!.payload_json));
    const partition = new DatabaseSync(indexed._experience_partition.file);
    try { partition.prepare("UPDATE records SET payload_json=json_set(payload_json,'$._record_file.digest','invalid') WHERE kind='experience_procedure' AND id='private-file'").run(); } finally { partition.close(); }
    assert.throws(() => store.get("experience_procedure", "private-file"));
    const contribution = new ExperienceContribution(store);
    const request = { query: "browser", scope_kind: "project", scope_id: scope.slice(8), max_items: 2, max_chars: 10000 } as const;
    assert.deepEqual((await contribution.contribute(request)).items, []);
    await assert.rejects(contribution.contribute({ ...request, principal_id: "owner" }));
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Experience recalls scoped insights as advisory and tracks source and lifecycle", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-insight-recall-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const id of ["one", "two"]) {
      const project = join(root, id); mkdirSync(project);
      store.create("scope_alias", `alias-${id}`, { status: "active", alias_kind: "path", alias: project,
        alias_digest: stableDigest(project), scope: { kind: "project", id: `project:${id}` } });
    }
    const path = join(realpathSync(join(root, "one")), "source.txt"); writeFileSync(path, "first");
    const source = { path, digest: `sha256:${createHash("sha256").update("first").digest("hex")}` };
    const base = { experience_insight_candidate: true, lifecycle: "candidate", routeable: false, domain: "coding",
      title: "Browser handoff", applies_when: "Shared browser tasks", insight: "Reset browser before handoff",
      uncertainty: "Single observation", source_ref: source, evidence_ids: ["evidence-one"] };
    const one = store.create("experience_procedure", "one-insight", { ...base, scope: "project:one" });
    store.create("experience_procedure", "two-insight", { ...base, scope: "project:two" });
    store.create("experience_procedure", "global-insight", { ...base, domain: null, source_ref: { kind: "verified_host_archive", source_digest: "sha256:sample" }, scope: "global:global" });
    const contribution = new ExperienceContribution(store);
    const request = { query: "browser handoff", scope_kind: "project", scope_id: "one", max_items: 10, max_chars: 10000, domain: "coding" } as const;
    const read = async () => (await contribution.contribute(request)).items;
    let items = await read();
    assert.deepEqual(items.map(item => item.procedure_id), ["one-insight"]);
    assert.equal(items[0]?.status, "待验证"); assert.equal(items[0]?.executable, false); assert.equal(items[0]?.routeable, false);
    assert.equal(items[0]?.applies_when, base.applies_when); assert.deepEqual(items[0]?.source_evidence_ids, ["evidence-one"]);
    assert.equal(items[0]?.source_status, "current");
    writeFileSync(path, "changed"); assert.deepEqual(await read(), []);
    rmSync(path); assert.deepEqual(await read(), []);
    writeFileSync(path, "first");
    const withGlobal = await contribution.contribute({ ...request, scope_stack: [{ kind: "project", id: "one" }, { kind: "global", id: "global" }] });
    assert.deepEqual(new Set(withGlobal.items.map(item => item.procedure_id)), new Set(["one-insight"]));
    assert.equal(((withGlobal.diagnostics as Record<string, unknown>).unavailable_sources as Record<string, unknown>[])[0]?.source_status, "unavailable");
    const verified = new ExperienceContribution(store, async () => "current");
    assert.equal((await verified.contribute({ ...request, scope_stack: [{ kind: "global", id: "global" }] })).items[0]?.source_status, "current");
    const failing = new ExperienceContribution(store, async () => { throw new Error("restart"); });
    assert.equal((await failing.contribute({ ...request, scope_stack: [{ kind: "global", id: "global" }] })).items.length, 0);
    assert.deepEqual((await contribution.contribute({ ...request, domain: "writing" })).items, []);
    assert.deepEqual((await contribution.contribute({ ...request, query: "unrelated" })).items, []);
    assert.deepEqual((await contribution.contribute({ ...request, scope_stack: [{ kind: "session", id: "session" }] })).items, []);
    store.create("experience_procedure", "incomplete-insight", { experience_insight_candidate: true, lifecycle: "candidate", routeable: false,
      scope: "project:one", title: "browser", domain: null });
    const incomplete = (await read()).find(item => item.procedure_id === "incomplete-insight");
    assert.equal(incomplete?.source_ref, null); assert.deepEqual(incomplete?.source_evidence_ids, []); assert.equal(incomplete?.source_status, "unknown");
    store.save("experience_procedure", "incomplete-insight", { experience_insight_candidate: true, lifecycle: "revoked", routeable: false, scope: "project:one" });
    store.save("experience_procedure", String(one.id), { ...base, scope: "project:one", lifecycle: "revoked" });
    assert.deepEqual(await read(), []);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("insight recall reports bounded scans and respects audience restrictions", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-insight-budget-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project),
      scope: { kind: "project", id: "project:one" } });
    const base = { experience_insight_candidate: true, lifecycle: "candidate", routeable: false, scope: "project:one", title: "browser insight", applies_when: "browser", insight: "browser", uncertainty: "one sample", source_ref: null, evidence_ids: [] };
    store.create("experience_procedure", "private", { ...base, scope_envelope: { audience: { mode: "private", principal_ids: ["owner"] } } });
    const contribution = new ExperienceContribution(store);
    const request = { query: "browser", scope_kind: "project", scope_id: "one", max_items: 2, max_chars: 10000 } as const;
    assert.deepEqual((await contribution.contribute(request)).items, []);
    assert.deepEqual((await contribution.contribute({ ...request, principal_id: "owner" })).items.map(item => item.procedure_id), ["private"]);
    for (let i = 0; i < 101; i++) store.create("experience_procedure", `insight-${String(i).padStart(3, "0")}`, base);
    const partial = await contribution.contribute(request);
    assert.equal(partial.items.length, 2);
    assert.equal(partial.diagnostics?.partial, true);
    assert.equal(partial.diagnostics?.partial_reason, "insight_candidate_scan_limit");
    assert(partial.omitted_count > 0);
    assert.deepEqual((await contribution.contribute({ ...request, max_chars: 1 })).items, []);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("Context normal query recalls project insight and excludes stale source", async () => {
  const { CraftService } = await import("../core/service.ts");
  const root = mkdtempSync(join(tmpdir(), "craft-insight-context-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const service = await CraftService.open(store);
    const identity = service.scopeIdentityResolveProject({ project_root: project }).identity as Record<string, unknown>;
    const scope = String((identity.canonical_scope as Record<string, unknown>).id);
    const path = join(realpathSync(project), "source.txt"); writeFileSync(path, "first");
    const source_ref = { path, digest: `sha256:${createHash("sha256").update("first").digest("hex")}` };
    store.create("experience_procedure", "normal-insight", { experience_insight_candidate: true, lifecycle: "candidate", routeable: false,
      scope, title: "browserhandoff", applies_when: "browserhandoff", insight: "reset browserhandoff", uncertainty: "one observation", source_ref, evidence_ids: [] });
    const resolve = () => service.contextResolutionResolve({ query: "browserhandoff", scope_kind: "project", scope_id: scope, members: ["experience"], max_items: 5, max_chars: 10000 });
    const before = JSON.stringify(await resolve()); assert(before.includes("normal-insight"), before);
    writeFileSync(path, "changed");
    const stale = await resolve(); const staleText = JSON.stringify(stale);
    assert(staleText.includes("changed")); assert(!staleText.includes("reset browserhandoff"));
    const sources = (((stale.contributions as Record<string, unknown>[])[0]?.diagnostics as Record<string, unknown>)?.unavailable_sources as Record<string, unknown>[]);
    assert.deepEqual(sources, [{ procedure_id: "normal-insight", procedure_version: 1, source_status: "changed" }]);
    const { McpServer } = await import("../core/mcp.ts");
    const server = new McpServer(service, "component-context-agent");
    const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "craft_context_open", arguments: { project_root: project, query: "browserhandoff", include_codebase: false } } });
    const result = reply?.result as Record<string, unknown>; assert.equal(result.isError, false, JSON.stringify(reply));
    const compact = result.structuredContent as Record<string, unknown>, compactText = JSON.stringify(compact);
    assert(compactText.includes("normal-insight")); assert(compactText.includes("changed"));
    assert(!compactText.includes("reset browserhandoff")); assert(!compactText.includes(path));
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("conflict clues fail closed on stale, timed-out, or inaccessible counterpart sources", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-insight-conflict-boundaries-"));
  const project = join(root, "project"); mkdirSync(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const scope = `project:${"d".repeat(64)}`;
    store.create("scope_alias", "alias", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    const base = { experience_insight_candidate: true, lifecycle: "candidate", routeable: false, scope, title: "browser conflict", applies_when: "browser", insight: "visible advice", uncertainty: "待验证" };
    const first = store.create("experience_procedure", "first", { ...base, source_ref: { kind: "verified_host_archive", id: "first" } });
    const second = store.create("experience_procedure", "second", { ...base, insight: "counterpart private text", source_ref: { kind: "verified_host_archive", id: "second" } });
    store.create("experience_procedure", "model-clue", { insight_conflict: true, scope, lifecycle: "unresolved", provenance: "model_inferred", reason: "private conflict reason", applies_when: "browser", refs: [{ id: first.id, version: first.version }, { id: second.id, version: second.version }] });
    const request = { query: "browser", scope_kind: "project", scope_id: scope.slice(8), max_items: 10, max_chars: 10000 } as const;
    const check = (value: any) => {
      const item = value.items.find((entry: any) => entry.procedure_id === "first");
      assert.equal(item?.conflict_status, "needs_revalidation");
      assert.equal(item?.conflict_clue, undefined);
      assert.doesNotMatch(JSON.stringify(item), /private conflict reason|counterpart private text/u);
    };
    check(await new ExperienceContribution(store, async source => source.id === "second" ? "changed" : "current").contribute(request));
    let secondCalls = 0;
    const timed = new ExperienceContribution(store, async source => source.id !== "second" ? "current"
      : ++secondCalls === 1 ? new Promise<"changed">(() => {}) : "changed");
    check(await timed.contribute(request));
    store.save("experience_procedure", "second", { ...base, insight: "counterpart private text", source_ref: { kind: "verified_host_archive", id: "second" },
      scope_envelope: { audience: { mode: "private", principal_ids: ["owner"] } } });
    const restricted = await new ExperienceContribution(store, async () => "current").contribute(request);
    const visible = restricted.items.find(item => item.procedure_id === "first");
    assert.equal(visible?.conflict_status, undefined);
    assert.equal(visible?.conflict_clue, undefined);
    assert.doesNotMatch(JSON.stringify(restricted), /model-clue|private conflict reason|counterpart private text/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
