import assert from "node:assert/strict";
import test from "node:test";
import type { JsonObject, SelfEvolutionStore, TaskTrace } from "../core/self-evolution/types.ts";
import {
  activateWorldEntity,
  confirmWorldEntity,
  getWorldEntity,
  linkWorldEntities,
  listWorldEntities,
  listWorldRelations,
  mergeWorldEntities,
  registerWorldEntity,
  resolveWorldEntity,
  scopesCompatible,
  worldEntityId,
} from "../core/self-evolution/world-model.ts";
import { activateScenario, findScenario, matchScenario, registerScenario, retireScenario } from "../core/self-evolution/scenario.ts";
import { deriveAssetKind, normalizeTaskTrace, traceDigest, traceFeatures, traceScope } from "../core/self-evolution/task-trace.ts";
import { confirmNote, createNote, listNotes, revokeNote } from "../core/self-evolution/notes-subject.ts";

class MemoryStore implements SelfEvolutionStore {
  private readonly rows = new Map<string, JsonObject>();

  find(kind: string, id: string): JsonObject | null {
    return this.rows.get(`${kind}:${id}`) ?? null;
  }

  create(kind: string, id: string, payload: JsonObject): JsonObject {
    const key = `${kind}:${id}`;
    if (this.rows.has(key)) throw new Error(`already exists: ${key}`);
    const row = { ...payload, id, version: Number(payload.version ?? 1) };
    this.rows.set(key, row);
    return row;
  }

  save(kind: string, id: string, payload: JsonObject, version?: number): JsonObject {
    const key = `${kind}:${id}`;
    const current = this.rows.get(key);
    const row = { ...payload, id, version: Number(payload.version ?? version ?? Number(current?.version ?? 0) + 1) };
    this.rows.set(key, row);
    return row;
  }

  list(kind: string, limit = 100, predicate?: (record: JsonObject) => boolean): JsonObject[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${kind}:`))
      .map(([, value]) => value)
      .filter((value) => !predicate || predicate(value))
      .slice(0, limit);
  }
}

const projectScope = { visibility: "project" as const, project_ids: ["project:alpha"] };
const projectScopeB = { visibility: "project" as const, project_ids: ["project:beta"] };

function trace(overrides: Partial<TaskTrace> = {}): TaskTrace {
  return {
    goal: "执行一个通用任务",
    source_kind: "tool_trace",
    steps: [],
    artifacts: [],
    verifier: { kind: "external", outcome: "unknown" },
    user_corrections: [],
    approvals: [],
    scope: projectScope,
    session_id: "session-1",
    task_id: "task-1",
    ...overrides,
  };
}

test("World model separates device, runtime, application instance, system and web surfaces", () => {
  const store = new MemoryStore();
  const device = registerWorldEntity(store, { kind: "device", name: "laptop-a", scope_envelope: projectScope });
  const runtime = registerWorldEntity(store, { kind: "device_runtime", name: "Windows 11", scope_envelope: projectScope,
    attributes: { device_id: device.id, os: "windows", version: "11" } });
  const app = registerWorldEntity(store, { kind: "application", name: "Chrome", scope_envelope: projectScope });
  const instance = registerWorldEntity(store, { kind: "application_instance", name: "Chrome Profile A", scope_envelope: projectScope,
    attributes: { application_id: app.id, runtime_id: runtime.id, profile: "A" } });
  const billing = registerWorldEntity(store, { kind: "system", name: "billing", scope_envelope: projectScope });
  const crm = registerWorldEntity(store, { kind: "system", name: "crm", scope_envelope: projectScope });
  linkWorldEntities(store, { from: instance.id, to: billing.id, kind: "accesses", scope_envelope: projectScope });
  linkWorldEntities(store, { from: instance.id, to: crm.id, kind: "accesses", scope_envelope: projectScope });

  assert.equal(device.kind, "device");
  assert.equal(runtime.attributes.device_id, device.id);
  assert.equal(app.id, instance.attributes.application_id);
  assert.equal(listWorldRelations(store, instance.id).filter((relation) => relation.kind === "accesses").length, 2);
  assert.notEqual(billing.id, crm.id);
});

test("Web surface and page identity include tenant, role and route state; URL alone is not identity", () => {
  const store = new MemoryStore();
  const system = registerWorldEntity(store, { kind: "system", name: "orders", scope_envelope: projectScope });
  const web = registerWorldEntity(store, { kind: "surface", name: "orders-web", scope_envelope: projectScope,
    identity: { system_id: system.id, protocol: "web", origin_group: "admin.example.com", route_family: "/orders" } });
  const api = registerWorldEntity(store, { kind: "surface", name: "orders-api", scope_envelope: projectScope,
    identity: { system_id: system.id, protocol: "api", endpoint_family: "/v1/orders" } });
  const pageA = registerWorldEntity(store, { kind: "page", name: "orders-admin-acme", scope_envelope: projectScope,
    identity: { surface_id: web.id, route_pattern: "/orders/:id", tenant: "acme", role: "admin", view_state: "detail", app_version: "1" } });
  const pageB = registerWorldEntity(store, { kind: "page", name: "orders-viewer-acme", scope_envelope: projectScope,
    identity: { surface_id: web.id, route_pattern: "/orders/:id", tenant: "acme", role: "viewer", view_state: "detail", app_version: "1" } });
  const pageC = registerWorldEntity(store, { kind: "page", name: "orders-admin-other", scope_envelope: projectScope,
    identity: { surface_id: web.id, route_pattern: "/orders/:id", tenant: "other", role: "admin", view_state: "detail", app_version: "1" } });

  assert.notEqual(pageA.id, pageB.id);
  assert.notEqual(pageA.id, pageC.id);
  assert.notEqual(web.id, api.id);
  assert.equal(pageA.attributes.surface_id, web.id);
  assert.notEqual(worldEntityId("page", { surface: web.id, route: "/orders/:id" }), pageA.id);
});

test("Entity confirmation and merge require evidence and preserve provenance", () => {
  const store = new MemoryStore();
  const left = registerWorldEntity(store, { kind: "system", name: "billing-old", scope_envelope: projectScope });
  const right = registerWorldEntity(store, { kind: "system", name: "billing", scope_envelope: projectScope });
  assert.throws(() => confirmWorldEntity(store, left.id, []), /evidence/u);
  const confirmed = confirmWorldEntity(store, left.id, ["evidence:adr-1"]);
  assert.equal(confirmed.status, "confirmed");
  const active = activateWorldEntity(store, left.id, ["evidence:adr-1"]);
  assert.equal(active.status, "active");
  assert.throws(() => mergeWorldEntities(store, left.id, right.id, []), /evidence/u);
  const merged = mergeWorldEntities(store, left.id, right.id, ["evidence:alias-1"]);
  assert.equal(merged.source.status, "merged");
  assert.equal(merged.target.aliases.includes("billing-old"), true);
  assert.equal(merged.relation.kind, "same_as");
  assert.equal(getWorldEntity(store, left.id)?.status, "merged");
});

test("Different devices and runtimes never share identity even with the same path/name", () => {
  const store = new MemoryStore();
  const leftDevice = registerWorldEntity(store, { kind: "device", name: "prod-01", scope_envelope: projectScope });
  const rightDevice = registerWorldEntity(store, { kind: "device", name: "prod-01", scope_envelope: projectScope,
    identity: { name: "prod-01", location: "other-rack" } });
  const leftRuntime = registerWorldEntity(store, { kind: "device_runtime", name: "linux", scope_envelope: projectScope,
    identity: { device_id: leftDevice.id, os: "linux", path: "/srv/app" } });
  const rightRuntime = registerWorldEntity(store, { kind: "device_runtime", name: "linux", scope_envelope: projectScope,
    identity: { device_id: rightDevice.id, os: "linux", path: "/srv/app" } });
  assert.notEqual(leftDevice.id, rightDevice.id);
  assert.notEqual(leftRuntime.id, rightRuntime.id);
  assert.equal(listNotes(store).length, 0);
});

test("Scenario matching uses structured selectors and handles ambiguity/unclassified", () => {
  const store = new MemoryStore();
  const acceptance = registerScenario(store, {
    key: "web.acceptance", domain_hint: "experience", scope_envelope: projectScope,
    selectors: { asset_kind: ["acceptance"], artifact_kind: ["script"], test_outcome: ["passed"] },
    applies_when: "页面验收有独立断言", excludes: "只读说明", reuse_form: "procedure", verification: "external",
  });
  const activeAcceptance = activateScenario(store, acceptance.key, projectScope);
  const acceptanceTrace = normalizeTaskTrace({
    goal: "用完全不同的自然语言描述页面验收", source_kind: "tool_trace", scope: projectScope,
    session_id: "s", task_id: "t",
    steps: [], artifacts: [{ kind: "script", ref: "artifact:script:1", digest: "sha256:1" }],
    verifier: { kind: "page_assertion", outcome: "passed", evidence_ref: "evidence:1" },
  });
  const matched = matchScenario(store, acceptanceTrace, projectScope);
  assert.equal(matched.status, "matched");
  assert.equal(matched.status === "matched" ? matched.scenario.key : "", activeAcceptance.key);
  assert.equal(matched.status === "matched" ? matched.score : 0, 3);

  const duplicate = registerScenario(store, {
    key: "web.acceptance.duplicate", domain_hint: "experience", scope_envelope: projectScope,
    selectors: { asset_kind: ["acceptance"], artifact_kind: ["script"], test_outcome: ["passed"] },
    applies_when: "另一个相同 selector", excludes: "无", reuse_form: "procedure", verification: "external",
  });
  activateScenario(store, duplicate.key, projectScope);
  assert.equal(matchScenario(store, acceptanceTrace, projectScope).status, "ambiguous");
  assert.equal(matchScenario(store, trace(), projectScope).status, "unclassified");
});

test("Task trace derives asset kinds from structure, not goal wording", () => {
  const decision = trace({ source_kind: "approval", approvals: ["approved"] });
  assert.equal(deriveAssetKind(decision), "decision");
  assert.equal(deriveAssetKind({ ...decision, goal: "另一段完全无关的描述" }), "decision");

  const acceptance = trace({
    artifacts: [{ kind: "script", ref: "script:1", digest: "sha256:1" }],
    verifier: { kind: "page_assertion", outcome: "passed" },
  });
  assert.equal(deriveAssetKind(acceptance), "acceptance");
  const diagnostic = trace({ steps: [{ kind: "command", name: "check", outcome: "failed" }] });
  assert.equal(deriveAssetKind(diagnostic), "diagnostic");
  const procedure = trace({ steps: [{ kind: "tool", name: "browser", outcome: "passed" }], verifier: { kind: "test", outcome: "passed" } });
  assert.equal(deriveAssetKind(procedure), "procedure");
  assert.equal(deriveAssetKind(trace({ source_kind: "document" })), "note");
  assert.equal(deriveAssetKind(trace({ artifacts: [{ kind: "script", ref: "script:1", digest: "sha256:1" }] })), "script_artifact");
  assert.deepEqual(traceFeatures(acceptance).asset_kind, ["acceptance"]);
});

test("Notes support extended subjects but reject procedures, scripts and decisions", () => {
  const store = new MemoryStore();
  const note = createNote(store, {
    subject_type: "device_runtime", subject_ref: "device_runtime:prod-01",
    scope_envelope: projectScope, text: "Linux 22.04，运行 billing-api", source_refs: [{ id: "evidence:1" }],
  });
  assert.equal(note.status, "observed");
  const id = store.list("self_evolution_note", 10)[0]!.id as string;
  assert.equal(confirmNote(store, id).status, "confirmed");
});

test("Note lifecycle and scope", () => {
  const store = new MemoryStore();
  const note = createNote(store, {
    subject_type: "surface", subject_ref: "surface:web:billing",
    scope_envelope: projectScope, text: "staging 入口",
  });
  const created = listNotes(store, projectScope, "surface")[0]!;
  const confirmed = confirmNote(store, created.subject_ref === "surface:web:billing" ? (store.list("self_evolution_note", 10)[0]!.id as string) : "missing");
  assert.equal(confirmed.status, "confirmed");
  assert.equal(listNotes(store, projectScopeB).length, 0);
  const id = store.list("self_evolution_note", 10)[0]!.id as string;
  const revoked = revokeNote(store, id, undefined, "no longer current");
  assert.equal(revoked.status, "revoked");
  assert.throws(() => createNote(store, {
    subject_type: "procedure" as never, subject_ref: "procedure:1", scope_envelope: projectScope, text: "bad",
  }), /subject_type/u);
  assert.throws(() => createNote(store, {
    subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "bad", steps: [],
  } as never), /cannot carry/u);
  assert.throws(() => createNote(store, {
    subject_type: "page", subject_ref: "https://admin.example.com/orders", scope_envelope: projectScope, text: "bad",
  }), /raw URL/u);
  assert.equal(note.text.length > 0, true);
});

test("World model validates scopes, kinds, relations and activation preconditions", () => {
  const store = new MemoryStore();
  assert.throws(() => registerWorldEntity(store, { kind: "bad" as never, name: "x", scope_envelope: projectScope }), /kind/u);
  assert.throws(() => registerWorldEntity(store, { kind: "device", name: "x", scope_envelope: { visibility: "project" } as never }), /project_ids/u);
  assert.throws(() => registerWorldEntity(store, { kind: "device", name: "x", scope_envelope: { visibility: "device" } as never }), /device_ids/u);
  assert.throws(() => registerWorldEntity(store, { kind: "device", name: "x", scope_envelope: { visibility: "user" } as never }), /user_id/u);
  assert.throws(() => registerWorldEntity(store, { kind: "device", name: "x", scope_envelope: { visibility: "bad" } as never }), /visibility/u);

  const system = registerWorldEntity(store, { kind: "system", name: "billing", scope_envelope: projectScope });
  assert.equal(getWorldEntity(store, "missing"), null);
  assert.equal(resolveWorldEntity(store, "billing")?.id, system.id);
  assert.equal(resolveWorldEntity(store, "missing"), null);
  assert.deepEqual(listWorldEntities(store, projectScope, "system", "observed").map((entity) => entity.id), [system.id]);
  assert.throws(() => activateWorldEntity(store, system.id, ["evidence:1"]), /confirmed/u);
  assert.throws(() => confirmWorldEntity(store, system.id, []), /evidence/u);

  const other = registerWorldEntity(store, { kind: "system", name: "crm", scope_envelope: projectScopeB });
  const sibling = registerWorldEntity(store, { kind: "system", name: "billing-legacy", scope_envelope: projectScope });
  assert.throws(() => linkWorldEntities(store, { from: system.id, to: other.id, kind: "accesses", scope_envelope: projectScope }), /incompatible/u);
  assert.throws(() => linkWorldEntities(store, { from: system.id, to: "missing", kind: "accesses", scope_envelope: projectScope }), /not found/u);
  assert.throws(() => linkWorldEntities(store, { from: system.id, to: sibling.id, kind: "same_as", scope_envelope: projectScope }), /evidence/u);
  assert.throws(() => linkWorldEntities(store, { from: system.id, to: sibling.id, kind: "bad" as never, scope_envelope: projectScope }), /relation kind/u);
  assert.equal(scopesCompatible({ visibility: "device", device_ids: ["d1"] }, { visibility: "device", device_ids: ["d1"] }), true);
  assert.equal(scopesCompatible({ visibility: "device", device_ids: ["d1"] }, { visibility: "device", device_ids: ["d2"] }), false);
  assert.equal(scopesCompatible({ visibility: "user", user_id: "u1" }, { visibility: "user", user_id: "u1" }), true);
  assert.equal(scopesCompatible({ visibility: "user", user_id: "u1" }, { visibility: "user", user_id: "u2" }), false);
  assert.equal(scopesCompatible({ visibility: "project", project_ids: ["p1"] }, { visibility: "device", device_ids: ["d1"] }), false);
});

test("Task trace rejects malformed input and exposes deterministic features", () => {
  const valid = {
    goal: "goal", source_kind: "tool_trace", scope: projectScope, session_id: "s", task_id: "t",
    steps: [], artifacts: [], verifier: { kind: "test", outcome: "passed" }, user_corrections: [], approvals: [],
  };
  assert.throws(() => normalizeTaskTrace({ ...valid, goal: "" }), /goal/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, source_kind: "bad" }), /source_kind/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, steps: [{ kind: "bad", name: "x", outcome: "passed" }] }), /steps\[0\]\.kind/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, steps: [{ kind: "tool", name: "x", outcome: "bad" }] }), /steps\[0\]\.outcome/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, artifacts: [{ kind: "bad", ref: "r", digest: "d" }] }), /artifacts\[0\]\.kind/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, verifier: { kind: "bad", outcome: "passed" } }), /verifier\.kind/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, session_id: "" }), /session_id/u);
  assert.throws(() => normalizeTaskTrace({ ...valid, scope: { visibility: "project" } }), /project_ids/u);

  const normalized = normalizeTaskTrace({ ...valid, artifacts: [{ kind: "script", ref: "artifact:run", digest: "sha256:1", runtime: "node" }] });
  assert.equal(traceFeatures(normalized).runtime_kind?.[0], "node");
  assert.deepEqual(traceScope(normalized), projectScope);
  assert.equal(traceDigest(normalized).length, 64);
  const stepArtifact = normalizeTaskTrace({ ...valid, steps: [{ kind: "tool", name: "browser", outcome: "passed",
    artifact_refs: [{ kind: "dom", ref: "dom:1", digest: "sha256:1" }] }] });
  assert.equal(stepArtifact.steps[0]?.artifact_refs?.[0]?.kind, "dom");
  assert.equal(deriveAssetKind(normalizeTaskTrace({ ...valid, verifier: { kind: "test", outcome: "failed" } })), "diagnostic");
  assert.equal(deriveAssetKind(normalizeTaskTrace({ ...valid, steps: [{ kind: "tool", name: "browser", outcome: "passed" }] })), "procedure");
});

test("Scenario registration rejects invalid descriptors and supports retirement", () => {
  const store = new MemoryStore();
  const base = {
    domain_hint: "experience" as const, scope_envelope: projectScope, selectors: { asset_kind: ["procedure" as const] },
    applies_when: "when", excludes: "not", reuse_form: "procedure" as const, verification: "external" as const,
  };
  assert.throws(() => registerScenario(store, { ...base, key: "Bad Key" }), /key/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", domain_hint: "bad" as never }), /domain/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", selectors: {} }), /selector/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", selectors: { bad: ["x"] } as never }), /unsupported field/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", selectors: { asset_kind: ["bad"] } as never }), /asset kind/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", selectors: { artifact_kind: ["bad"] } as never }), /artifact kind/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", version: 0 }), /version/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", status: "bad" as never }), /status/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", reuse_form: "bad" as never }), /reuse_form/u);
  assert.throws(() => registerScenario(store, { ...base, key: "x", verification: "bad" as never }), /verification/u);

  const scenario = registerScenario(store, { ...base, key: "retire.me", status: "active" });
  assert.equal(findScenario(store, "retire.me", projectScope).key, "retire.me");
  assert.equal(retireScenario(store, "retire.me", projectScope).status, "retired");
  assert.throws(() => activateScenario(store, "retire.me", projectScope), /retired/u);
  assert.throws(() => findScenario(store, "missing", projectScope), /not found/u);
  const fileScenario = registerScenario(store, { ...base, key: "file.me", status: "active",
    selectors: { file_glob: ["*scripts*"] } });
  const fileTrace = normalizeTaskTrace({ goal: "x", source_kind: "tool_trace", scope: projectScope, session_id: "s", task_id: "t",
    steps: [], artifacts: [{ kind: "document", ref: "artifact:scripts/build", digest: "sha256:1" }],
    verifier: { kind: "external", outcome: "unknown" } });
  assert.equal(matchScenario(store, fileTrace, projectScope).status, "matched");
  assert.equal(findScenario(store, fileScenario.key, projectScope).key, "file.me");
});

test("Notes reject invalid status/version and support filtered listing/revocation", () => {
  const store = new MemoryStore();
  const note = createNote(store, { subject_type: "page", subject_ref: "page:1", scope_envelope: projectScope, text: "owner" });
  const id = store.list("self_evolution_note", 10)[0]!.id as string;
  assert.equal(listNotes(store, projectScope, "page", "observed")[0]!.subject_ref, note.subject_ref);
  assert.throws(() => confirmNote(store, id, 999), /version mismatch/u);
  assert.throws(() => createNote(store, { subject_type: "page", subject_ref: "page:2", scope_envelope: projectScope, text: "x", status: "bad" as never }), /status/u);
  assert.throws(() => revokeNote(store, id, 999), /version mismatch/u);
  assert.equal(revokeNote(store, id).status, "revoked");
  assert.throws(() => confirmNote(store, id), /revoked/u);
  assert.throws(() => listNotes(store, projectScope, "bad" as never), /subject_type/u);
});


test("cluster identity uses the platform resource ID or an unconfirmed source-local observation", () => {
  const store = new MemoryStore();
  const add = (identity: JsonObject) => registerWorldEntity(store, {
    kind: "cluster", name: "Logbook", scope_envelope: projectScope, identity,
  });
  const stable = add({ source_platform: "inventory", resource_id: "lb-17", environment: "test" });
  assert.equal(add({ source_platform: "inventory", resource_id: "lb-17", address: "example.test" }).id, stable.id);
  assert.equal(stable.attributes.membership, "unknown");
  const observed = add({ source_ref: "artifact:logbook", environment: "test" });
  assert.equal(observed.status, "candidate");
  assert.notEqual(observed.id, add({ source_ref: "artifact:logbook", environment: "staging" }).id);
  assert.equal(resolveWorldEntity(store, "Logbook", projectScope), null);
  assert.equal(resolveWorldEntity(store, observed.id, projectScope)?.id, observed.id);
  assert.throws(() => add({ address: "example.test" }), /source reference/u);
  assert.notEqual(add({ source_platform: "other-inventory", resource_id: "lb-17" }).id, stable.id);
  const system = registerWorldEntity(store, { kind: "system", name: "Logbook system", scope_envelope: projectScope,
    identity: { key: "logbook" }, attributes: { summary: "工单系统", knowledge_ref: "knowledge:logbook" } });
  assert.equal(system.attributes.summary, "工单系统");
  assert.equal(system.attributes.knowledge_ref, "knowledge:logbook");
  const entry = registerWorldEntity(store, { kind: "endpoint", name: "Logbook entry", scope_envelope: projectScope,
    identity: { surface_id: "logbook-https", path: "/" } });
  linkWorldEntities(store, { from: system.id, to: stable.id, kind: "contains", scope_envelope: projectScope });
  linkWorldEntities(store, { from: stable.id, to: entry.id, kind: "accessed_via", scope_envelope: projectScope });
  assert.equal(listWorldRelations(store, stable.id).length, 2);
  assert.equal(listWorldEntities(store, projectScope, "service_instance").length, 0);
});

test("authorized project stores derive the same reference for a shared stable cluster", () => {
  const firstStore = new MemoryStore();
  const secondStore = new MemoryStore();
  const first = registerWorldEntity(firstStore, { kind: "cluster", name: "shared cluster", scope_envelope: projectScope,
    identity: { source_platform: "inventory", resource_id: "shared-17" } });
  const otherProject = { visibility: "project" as const, project_ids: ["project:other"] };
  const second = registerWorldEntity(secondStore, { kind: "cluster", name: "shared cluster", scope_envelope: otherProject,
    identity: { source_platform: "inventory", resource_id: "shared-17" } });
  assert.equal(first.id, second.id);
  assert.deepEqual(second.scope_envelope.project_ids, ["project:other"]);
  assert.equal(resolveWorldEntity(firstStore, first.id, otherProject), null);
  assert.equal(resolveWorldEntity(secondStore, second.id, projectScope), null);
  assert.equal(listWorldEntities(firstStore, otherProject, "cluster").length, 0);
  assert.equal(listWorldEntities(secondStore, projectScope, "cluster").length, 0);
});
