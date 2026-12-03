import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { projectOwnerInventory } from "../core/application/project-owner-inventory.ts";
import { projectArchivePreflight } from "../core/application/project-archive-preflight.ts";

function row(store: CraftStore, kind: string, id: string, version: number, payload: string) {
  store.database.prepare("INSERT INTO records(kind,id,version,payload_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
    .run(kind, id, version, payload, "2020-01-01", "2020-01-01");
}

test("owner inventory preserves historical versions and never exposes central payloads", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-inventory-"));
  const knowledge = await new CraftStore(craftPaths(join(root, "knowledge"))).open();
  const memory = await new CraftStore(craftPaths(join(root, "memory"))).open();
  const project = join(root, "project"); mkdirSync(project);
  try {
    row(knowledge, "claim", "a", 1, JSON.stringify({ scope: { kind: "project", id: "project:target" }, text: "private-first-version" }));
    row(knowledge, "claim", "a", 2, JSON.stringify({ scope: { kind: "project", id: "project:other" }, text: "private-other-project" }));
    row(knowledge, "claim", "b", 1, JSON.stringify({ scope: { kind: "project" }, project_id: "target", text: "must-not-fallback" }));
    row(memory, "memory", "a", 1, JSON.stringify({ _memory_partition: { scope: { kind: "project", id: "target" } }, text: "private-memory" }));
    const owners = new Map([["knowledge", knowledge], ["memory", memory]]);
    const preflight = projectArchivePreflight(knowledge, "project:target", [project], { ownerStores: owners, ownerLimit: 100 });
    const catalogs = preflight.central_owner_catalogs as { status: string; owners: Record<string, ReturnType<typeof projectOwnerInventory>> };
    assert.equal(catalogs.status, "partial");
    assert.deepEqual(catalogs.owners.knowledge.records.map(item => [item.id, item.version]), [["a", 1]]);
    assert.equal(catalogs.owners.knowledge.unknown_count, 1);
    assert.deepEqual(catalogs.owners.memory.records.map(item => [item.id, item.version]), [["a", 1]]);
    assert.equal(catalogs.owners.context.status, "unknown");
    assert.equal(catalogs.owners.context.reason, "owner_unavailable");
    assert.match(String(catalogs.owners.knowledge.records[0]!.payload_digest), /^sha256:[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(preflight).includes("private-"), false);
    assert.equal(JSON.stringify(preflight).includes("must-not-fallback"), false);
    assert.equal(preflight.archive_ready, false);
    assert.equal(preflight.inventory_complete, false);
    const archivePage = projectOwnerInventory(knowledge, "knowledge", "project:target", { limit: 10, include_payload: true });
    assert.equal(JSON.parse(String(archivePage.records[0]?.payload_json)).text, "private-first-version");
    assert.equal(archivePage.records[0]?.payload_digest, catalogs.owners.knowledge.records[0]?.payload_digest);
    assert.equal(JSON.stringify(catalogs.owners.knowledge).includes("private-first-version"), false);
    const first = projectOwnerInventory(knowledge, "knowledge", "project:target", { limit: 1 });
    const resumed = projectArchivePreflight(knowledge, "project:target", [project], {
      ownerStores: owners, ownerLimit: 1, ownerCursors: { knowledge: first.next_cursor! },
    });
    const resumedOwners = (resumed.central_owner_catalogs as { owners: Record<string, ReturnType<typeof projectOwnerInventory>> }).owners;
    assert.equal(resumedOwners.knowledge.scanned_count, 1);
    assert.deepEqual(resumedOwners.knowledge.records, []);
  } finally { memory.close(); knowledge.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owner inventory resumes bounded pages and rejects changed or foreign catalogs", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-pages-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    for (const id of ["a", "b", "c"]) row(store, "claim", id, 1, JSON.stringify({ scope: "project:target" }));
    const first = projectOwnerInventory(store, "knowledge", "target", { limit: 1 });
    assert.deepEqual(first.records.map(item => item.id), ["a"]);
    assert.equal(first.has_more, true);
    const second = projectOwnerInventory(store, "knowledge", "target", { limit: 1, cursor: first.next_cursor! });
    assert.deepEqual(second.records.map(item => item.id), ["b"]);
    assert.throws(() => projectOwnerInventory(store, "knowledge", "other", { cursor: first.next_cursor! }), /different store/);
    assert.throws(() => projectOwnerInventory(store, "memory", "target", { cursor: first.next_cursor! }), /different store/);
    const writer = new DatabaseSync(store.paths.databaseFile);
    try { writer.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=?")
      .run(JSON.stringify({ scope: "project:target", changed: true }), "claim", "a", 1); }
    finally { writer.close(); }
    const changed = projectOwnerInventory(store, "knowledge", "target", { limit: 1, cursor: second.next_cursor! });
    assert.equal(changed.status, "unknown");
    assert.equal(changed.reason, "catalog_changed_restart_required");
    assert.equal(changed.next_cursor, null);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owner inventory reports unreadable catalogs and unclassifiable or oversized records as unknown", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-unknown-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    row(store, "claim", "a", 1, "not-json");
    row(store, "claim", "b", 1, JSON.stringify({ scope: { kind: "project", id: "target" }, body: "x".repeat(1_048_576) }));
    row(store, "claim", "c", 1, JSON.stringify({ scope: "global", project_id: "target" }));
    const page = projectOwnerInventory(store, "knowledge", "target", { limit: 10 });
    assert.equal(page.status, "observed");
    assert.equal(page.unknown_count, 3);
    assert.deepEqual(page.records, []);
    assert.equal(projectOwnerInventory(undefined, "memory", "target").reason, "owner_unavailable");
    store.close();
    assert.equal(projectOwnerInventory(store, "knowledge", "target").reason, "owner_catalog_unavailable");
    assert.throws(() => projectOwnerInventory(store, "knowledge", "target", { limit: 0 }), /1\.\.100/);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owner inventory fails closed for ambiguous scope declarations", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-scopes-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  try {
    const values: Array<[string, unknown]> = [
      ["match-fields", { scope_kind: "project", scope_id: "project:target" }],
      ["match-meta", { metadata: { scope: "project:target", project_scope_id: "project:target" } }],
      ["match-both", { scope: { kind: "project", id: "target" }, project_id: "project:target" }],
      ["other-global", { scope: "global" }], ["other-project", { scope: "project:other" }],
      ["unknown-scope-kind", { scope_kind: "project" }], ["unknown-project-id", { project_id: 42 }],
      ["unknown-meta-type", { metadata: "bad" }], ["unknown-meta-scope", { metadata: { scope: {} } }],
      ["unknown-meta-project", { metadata: { project_scope_id: 42 } }], ["unknown-pointer", { _memory_partition: "bad" }],
      ["unknown-pointer-scope", { _knowledge_partition: { scope: "project" } }],
      ["unknown-conflict", { scope: "project:target", project_scope_id: "project:other" }],
      ["unknown-empty", {}], ["unknown-empty-scope", { scope: "project:" }], ["unknown-kind", { scope: ":target" }],
      ["unknown-array", []], ["unknown-null", null], ["unknown-scope-array", { scope: [] }],
    ];
    for (const [id, value] of values) row(store, "claim", id, 1, JSON.stringify(value));
    const page = projectOwnerInventory(store, "knowledge", "target", { limit: 100 });
    assert.deepEqual(page.records.map(item => item.id), ["match-both", "match-fields", "match-meta"]);
    assert.equal(page.unknown_count, 14);
    assert.equal(page.has_more, false);
    assert.equal(page.inventory_complete, false);
    assert.throws(() => projectOwnerInventory(store, "", "target"), /requires an owner/);
    assert.throws(() => projectOwnerInventory(store, "knowledge", "project:"), /requires an owner/);
    assert.throws(() => projectOwnerInventory(store, "knowledge", "target", { limit: 101 }), /1\.\.100/);
    assert.throws(() => projectOwnerInventory(store, "knowledge", "target", { cursor: "garbage" }), /cursor is invalid/);
    assert.throws(() => projectOwnerInventory(store, "knowledge", "target", { cursor: "a".repeat(4097) }), /cursor is invalid/);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owner inventory discards a page if another connection changes its catalog during the read", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-race-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const writer = new DatabaseSync(store.paths.databaseFile);
  const original = store.readSnapshot.bind(store);
  try {
    row(store, "claim", "a", 1, JSON.stringify({ scope: "project:target" }));
    store.readSnapshot = ((operation) => {
      const result = original(operation);
      writer.prepare("UPDATE records SET payload_json=? WHERE kind=? AND id=? AND version=?")
        .run(JSON.stringify({ scope: "project:other" }), "claim", "a", 1);
      return result;
    }) as typeof store.readSnapshot;
    const result = projectOwnerInventory(store, "knowledge", "target");
    assert.equal(result.status, "unknown");
    assert.equal(result.reason, "catalog_changed_restart_required");
    assert.deepEqual(result.records, []);
  } finally { store.readSnapshot = original; writer.close(); store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("owner inventory refuses to scan without its project authority", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-project-owner-authority-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open();
  const find = store.find.bind(store);
  try {
    row(store, "claim", "a", 1, JSON.stringify({ scope: "project:target" }));
    store.find = ((kind, id, ...args) => {
      if (kind === "project_lifecycle") throw new Error("authority unavailable");
      return find(kind, id, ...args);
    }) as typeof store.find;
    const info = projectOwnerInventory(store, "knowledge", "target");
    assert.equal(info.status, "unknown");
    assert.equal(info.reason, "owner_catalog_unavailable");
    assert.deepEqual(info.records, []);
  } finally { store.find = find; store.close(); rmSync(root, { recursive: true, force: true }); }
});
