import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openCapabilityService, openSupervisorRuntime } from "../core/interfaces/mcp/runtime.ts";
import { CraftStore } from "../core/infrastructure/store.ts";

test("standalone owners use the Context lifecycle authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-owner-lifecycle-"));
  const env = { CRAFT_DATA_DIR: join(root, "data"), CRAFT_CONTEXT_MEMBERS: "" };
  const project = join(root, "project"); await mkdir(project);
  const context = await openCapabilityService("context", env);
  try {
    context.store.create("scope_alias", "project-path", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: "example" } });
    context.store.create("project_lifecycle", "example", { status: "identity_review" });
    for (const owner of ["knowledge", "memory", "notes", "codebase", "eval"]) {
      const runtime = await openCapabilityService(owner, env);
      try {
        assert.equal(runtime.store.get("project_lifecycle", "example").status, "identity_review");
        assert.throws(() => runtime.store.bindProjectTrace(`${owner}-trace`, "example", project), /PROJECT_LIFECYCLE_BLOCKED/u);
        assert.throws(() => runtime.store.save("project_lifecycle", "example", { status: "available" }), /authority store/u);
      } finally { runtime.close(); }
    }
  } finally { context.close(); await rm(root, { recursive: true, force: true }); }
});

test("startup refuses an installed store without lifecycle authority support", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-legacy-lifecycle-store-"));
  const env = { CRAFT_DATA_DIR: join(root, "data"), CRAFT_CONTEXT_MEMBERS: "" };
  const context = await openCapabilityService("context", env);
  try {
    Object.defineProperty(CraftStore.prototype, "setProjectLifecycleSource", { configurable: true, value: undefined });
    await assert.rejects(openCapabilityService("notes", env), /lacks project lifecycle authority support/u);
  } finally {
    delete (CraftStore.prototype as unknown as Record<string, unknown>).setProjectLifecycleSource;
    context.close(); await rm(root, { recursive: true, force: true });
  }
});

test("supervisor attaches Context authority without assembling peer services", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-supervisor-lifecycle-"));
  const env = { CRAFT_DATA_DIR: join(root, "data"), CRAFT_CONTEXT_MEMBERS: "", CRAFT_STORAGE_OWNER: "runtime" };
  const context = await openCapabilityService("context", env);
  try {
    context.store.create("project_lifecycle", "example", { status: "identity_review" });
    const runtime = await openSupervisorRuntime(env);
    try {
      assert.equal(runtime.store.get("project_lifecycle", "example").status, "identity_review");
      assert.throws(() => runtime.store.bindProjectTrace("blocked-trace", "example"), /PROJECT_LIFECYCLE_BLOCKED/u);
      assert.equal(runtime.service.ownerServices.has("context"), false);
    } finally { runtime.close(); }
  } finally { context.close(); await rm(root, { recursive: true, force: true }); }
});

test("a running owner rejects lifecycle access when Context is created later", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-authority-late-"));
  const env = { CRAFT_DATA_DIR: join(root, "data"), CRAFT_CONTEXT_MEMBERS: "" };
  const runtime = await openCapabilityService("memory", env);
  try {
    assert.equal(runtime.store.find("project_lifecycle", "example"), null);
    const context = await openCapabilityService("context", env);
    try { assert.throws(() => runtime.store.find("project_lifecycle", "example"), /authority changed; restart/u); }
    finally { context.close(); }
  } finally { runtime.close(); await rm(root, { recursive: true, force: true }); }
});

test("a running owner rejects a replaced Context authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-lifecycle-authority-replaced-"));
  const env = { CRAFT_DATA_DIR: join(root, "data"), CRAFT_CONTEXT_MEMBERS: "" };
  const context = await openCapabilityService("context", env);
  const runtime = await openCapabilityService("memory", env);
  try {
    const file = join(env.CRAFT_DATA_DIR, "context", "publication.db");
    await rename(file, `${file}.old`);
    await writeFile(file, "replacement");
    assert.throws(() => runtime.store.find("project_lifecycle", "example"), /authority changed; restart/u);
  } finally { runtime.close(); context.close(); await rm(root, { recursive: true, force: true }); }
});
