import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createActionHandlers } from "../core/application/actions/action-handlers.ts";
import { CraftService } from "../core/application/craft-service.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { sessionCloseout } from "../core/application/session-closeout.ts";
import type { SessionCloseoutOwners } from "../core/application/session-closeout.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { ACTIVE_TOOLS } from "../core/interfaces/mcp-server.ts";
import { discoverContextTools } from "../core/mcp/context-tools.ts";
import { stableDigest } from "../core/digest.ts";
import { surfaceToolNames } from "../core/mcp.ts";

async function fixture() {
  const dataRoot = await mkdtemp(join(tmpdir(), "craft-session-closeout-"));
  const projectRoot = join(dataRoot, "project");
  await mkdir(projectRoot);
  const store = await new CraftStore(craftPaths(join(dataRoot, "data"))).open();
  const service = {
    store,
    scopeIdentityResolveProject: (_args: JsonObject) => ({ identity: { canonical_scope: { kind: "project", id: "project-test" } } }),
    memoryMaintenanceRun: () => ({ status: "completed", proposals: [] }),
    memoryGovernance: { governanceTasks: () => ({ candidates: [], corrections: [] }) },
    memoryPromotionRun: () => ({ items: [] }),
    memoryMaintenanceSchedule: () => ({ status: "completed", idempotent: false, receipt: { run_id: "run-1" } }),
    knowledgeClaimList: () => ({ claims: [] }),
    knowledgeAutoReview: () => ({ assessments: [], summary: {}, auto_promote: true }),
    experienceProcedureList: () => ({ items: [] }),
    experienceLearningEvaluationList: () => ({ dispatches: [] }),
    craftNotesScopedQualificationRun: () => ({ processed: 0, qualified: 0, waiting: 0, rejected: 0, items: [] }),
  } satisfies SessionCloseoutOwners;
  return { dataRoot, projectRoot, store, service };
}

test("Session Closeout returns a scoped, content-free report and can be read back", async () => {
  const f = await fixture();
  try {
    const result = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot });
    assert.equal(result.status, "completed");
    assert.equal((result.scope as { kind: string }).kind, "project");
    assert.deepEqual(Object.keys(result.components as object).sort(), ["experience", "knowledge", "memory", "notes"]);
    assert.equal(result.raw_content_stored, false);
    assert.equal(JSON.stringify(result).includes("private"), false);
    const readBack = sessionCloseout(f.service, { action: "get", project_root: f.projectRoot, run_id: result.run_id });
    assert.deepEqual(readBack, result);
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout action runs through CraftService and persists its report", async () => {
  const dataRoot = await mkdtemp(join(tmpdir(), "craft-session-closeout-action-"));
  const projectRoot = join(dataRoot, "project");
  await mkdir(projectRoot);
  const store = await new CraftStore(craftPaths(join(dataRoot, "data"))).open();
  try {
    const service = new CraftService(store);
    service.scopeIdentityResolveProject({ project_root: projectRoot });
    const action = createActionHandlers(service).craft_session_closeout;
    const result = await action({ action: "run", project_root: projectRoot, request_id: "normal-action-entry" });
    assert.equal(result.status, "completed");
    assert.equal((result.scope as { kind: string }).kind, "project");
    assert.equal(result.raw_content_stored, false);
    const readBack = await action({ action: "get", project_root: projectRoot, run_id: String(result.run_id) });
    assert.deepEqual(readBack, result);
  } finally {
    store.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout rejects a missing project identity and unknown runs", async () => {
  const f = await fixture();
  try {
    assert.throws(() => sessionCloseout(f.service, { action: "run" }), /project_root/u);
    assert.throws(() => sessionCloseout(f.service, { action: "get", project_root: f.projectRoot, run_id: "missing" }), /Unknown closeout run/u);
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout request identity is idempotent and the report excludes owner prose", async () => {
  const f = await fixture();
  try {
    Object.assign(f.service, {
      knowledgeClaimList: () => ({ claims: [{ id: "claim-1", content: "secret user prose" }] }),
      knowledgeAutoReview: () => ({ assessments: [{ claim_id: "claim-1", claim_version: 2, verdict: "waiting_for_user", reasons: ["review_required", "secret user prose"], content: "secret user prose" }], summary: {} }),
      memoryGovernance: { governanceTasks: () => ({ candidates: [{ id: "candidate-1", version: 2, status: "conflict_pending", content: "secret user prose" }] }) },
      craftNotesScopedQualificationRun: () => ({ processed: 1, qualified: 1, waiting: 0, rejected: 0, items: [{ note_id: "note-1", status: "qualified", reason: "secret user prose", text: "secret user prose" }] }),
    });
    const first = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: "session-123" });
    const repeated = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: "session-123" });
    assert.deepEqual(repeated, first);
    assert.equal(first.status, "completed");
    assert.equal(JSON.stringify(first).includes("secret user prose"), false);
    assert.equal((first.components as Record<string, { status: string }>).memory.status, "waiting_for_user");
    assert.equal((first.components as Record<string, { status: string }>).notes.status, "waiting_for_user");
    const knowledge = (first.components as Record<string, { scopes: Record<string, { assessments: Array<{ reasons: string[] }> }> }>).knowledge;
    assert.deepEqual(knowledge.scopes.project?.assessments[0]?.reasons, ["review_required"]);
    const notes = (first.components as Record<string, { scopes: Record<string, { candidates: Array<{ reason: string }> }> }>).notes;
    assert.equal(notes.scopes.project?.candidates[0]?.reason, "other");
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout is registered with the memory discovery surface", () => {
  const tool = ACTIVE_TOOLS.find(item => item.name === "craft_session_closeout");
  assert.deepEqual((tool?.inputSchema.properties as Record<string, { enum?: string[] }>).action?.enum, ["run", "get", "resume"]);
  const discovered = discoverContextTools({ intent: "memory", include_all: true });
  assert((discovered.tools as Array<{ name: string }>).some(item => item.name === "craft_session_closeout"));
  assert(surfaceToolNames("component-context-daily").includes("craft_session_closeout"));
});

test("Session Closeout resume retries only failed components", async () => {
  const f = await fixture();
  try {
    let notesCalls = 0;
    let memoryCalls = 0;
    Object.assign(f.service, {
      memoryMaintenanceRun: () => { memoryCalls++; return { status: "completed", findings: [] }; },
      craftNotesScopedQualificationRun: () => {
        notesCalls++;
        if (notesCalls === 1) throw new Error("temporary storage failure");
        return { processed: 0, qualified: 0, waiting: 0, rejected: 0, items: [] };
      },
    });
    const first = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: "resume-me" });
    assert.equal(first.status, "partial");
    const resumed = sessionCloseout(f.service, { action: "resume", project_root: f.projectRoot, run_id: "resume-me" });
    assert.equal(resumed.status, "completed");
    assert.equal(notesCalls, 2);
    assert.equal(memoryCalls, 1);
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout and SessionEnd derive the same idempotent maintenance lease", async () => {
  const f = await fixture();
  try {
    let leaseId = "";
    Object.assign(f.service, { memoryMaintenanceSchedule: (args: { lease_id: string }) => {
      leaseId = args.lease_id;
      return { status: "completed", idempotent: true, receipt: { run_id: `scheduled_${leaseId}` } };
    } });
    const result = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, session_id: "host-session-4", session_host: "codex" });
    assert.equal(result.run_id, `session_closeout_${stableDigest({ scope: "project-test", host: "codex", session_id: "host-session-4" }).slice(-32)}`);
    assert.equal(leaseId, `hook-memory-${stableDigest({ host: "codex", member: "memory", session_id: "host-session-4" }).slice(-32)}`);
    const memory = (result.components as Record<string, { scopes: Record<string, Record<string, unknown>> }>).memory;
    assert.deepEqual(memory.scopes.project!.archive_maintenance, {
      status: "completed", request_ref: `scheduled_${leaseId}`, idempotent: true, shared_with_session_end: true,
    });
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout includes only the explicitly supplied user scope", async () => {
  const f = await fixture();
  try {
    const knowledgeScopes: string[] = [];
    const noteScopes: string[] = [];
    Object.assign(f.service, { knowledgeClaimList: (args: { scope_kind: string; scope_id: string }) => {
      knowledgeScopes.push(`${args.scope_kind}:${args.scope_id}`);
      return { claims: [] };
    }, craftNotesScopedQualificationRun: (args: { scope_kind: string; scope_id: string }) => {
      noteScopes.push(`${args.scope_kind}:${args.scope_id}`);
      return { processed: 0, qualified: 0, waiting: 0, rejected: 0, items: [] };
    } });
    const result = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: "scoped", user_scope_id: "user-1" });
    assert.deepEqual(knowledgeScopes, ["project:project-test", "user:user-1"]);
    assert.deepEqual(noteScopes, ["project:project-test"]);
    assert.deepEqual(Object.keys(((result.components as Record<string, { scopes: object }>).knowledge.scopes)).sort(), ["project", "user"]);
    const notes = (result.components as Record<string, { status: string; scopes: Record<string, { status: string; reason?: string }> }>).notes;
    assert.equal(notes.status, "partially_checked");
    assert.deepEqual(notes.scopes.user, { status: "not_run", reason: "user_scope_attribution_unavailable" });
    assert.equal(result.status, "partial");
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout summarizes a receipt even when optional scheduler fields are absent", async () => {
  const f = await fixture();
  try {
    Object.assign(f.service, { memoryMaintenanceSchedule: () => ({}) });
    const result = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, session_id: "session-no-receipt" });
    const memory = (result.components as Record<string, { scopes: Record<string, Record<string, unknown>> }>).memory;
    assert.deepEqual(memory.scopes.project!.archive_maintenance, {
      status: "completed", request_ref: `scheduled_hook-memory-${stableDigest({ host: "codex", member: "memory", session_id: "session-no-receipt" }).slice(-32)}`,
      idempotent: false, shared_with_session_end: true,
    });
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout can recover a failed shared SessionEnd lease", async () => {
  const f = await fixture();
  try {
    let calls = 0;
    Object.assign(f.service, { memoryMaintenanceSchedule: () => {
      calls++;
      if (calls === 1) throw new Error("temporary schedule failure");
      return { status: "completed", idempotent: true };
    } });
    const first = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, session_id: "session-5", session_host: "claude" });
    assert.equal(first.status, "partial");
    const resumed = sessionCloseout(f.service, { action: "resume", project_root: f.projectRoot, run_id: first.run_id, session_id: "session-5", session_host: "claude" });
    assert.equal(resumed.status, "completed");
    assert.equal(calls, 2);
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout reports existing Experience evaluation and missing Notes item details", async () => {
  const f = await fixture();
  try {
    Object.assign(f.service, {
      experienceProcedureList: () => ({ procedures: [{ id: "procedure-1", version: 3, lifecycle: "candidate", routeable: false }] }),
      experienceLearningEvaluationList: () => ({ dispatches: [{ id: "dispatch-1", procedure_id: "procedure-1", stage: "held_out", status: "awaiting_adapter" }] }),
      craftNotesScopedQualificationRun: () => ({ processed: 0, qualified: 0, waiting: 0, rejected: 0 }),
    });
    const result = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot });
    const components = result.components as Record<string, { status: string; scopes?: Record<string, { status: string; evaluations?: unknown[] }> }>;
    assert.equal(components.experience?.status, "evaluation_pending");
    assert.equal(components.experience?.scopes?.project?.status, "evaluation_pending");
    assert.equal(components.experience?.scopes?.project?.evaluations?.length, 1);
    assert.equal(components.notes?.status, "checked");
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout preserves other components after owner errors and can keep a partial resume", async () => {
  const f = await fixture();
  try {
    Object.assign(f.service, {
      memoryMaintenanceRun: (args: { scope_kind: string }) => {
        if (args.scope_kind === "user") throw new TypeError("temporary");
        return { findings: [] };
      },
      craftNotesScopedQualificationRun: () => { throw new Error("still unavailable"); },
    });
    const first = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, user_scope_id: "user-1", request_id: "partial-resume" });
    const memory = (first.components as Record<string, { status: string; scopes: Record<string, { status: string; error?: string }> }>).memory;
    assert.equal(memory.status, "failed");
    assert.equal(memory.scopes.project?.status, "checked");
    assert.equal(memory.scopes.user?.error, "TypeError");
    const resumed = sessionCloseout(f.service, { action: "resume", project_root: f.projectRoot, user_scope_id: "user-1", run_id: "partial-resume" });
    assert.equal(resumed.status, "partial");
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout safely summarizes sparse and malformed owner projections", async () => {
  const f = await fixture();
  try {
    Object.assign(f.service, {
      memoryMaintenanceRun: () => ({ findings: "unexpected" }),
      memoryGovernance: { governanceTasks: (args: { scope_kind: string }) => {
        if (args.scope_kind === "user") throw "untyped failure";
        return { candidates: null };
      } },
      memoryPromotionRun: () => ({ items: null }),
      knowledgeClaimList: () => ({ claims: [{ id: "claim-project" }] }),
      knowledgeAutoReview: () => ({ assessments: [{ claim_id: "claim-project", verdict: "promoted", reasons: "unexpected" }] }),
      experienceProcedureList: (args: { scope: string }) => args.scope === "project:project-test" ? { procedures: [{ procedure_id: "procedure-2", procedure_version: 4 }, {}] } : { procedures: null },
      experienceLearningEvaluationList: (args: { program_memory_scope_id: string }) => args.program_memory_scope_id === "project:project-test"
        ? { dispatches: [null, { status: "pending" }] } : { dispatches: null },
      craftNotesScopedQualificationRun: () => ({ processed: "1", qualified: -1, waiting: null, rejected: -3, items: null }),
    });
    const result = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, user_scope_id: "user-2" });
    const components = result.components as Record<string, { status: string; error?: string; scopes?: Record<string, Record<string, unknown>>; promoted?: number }>;
    assert.equal(components.memory?.scopes?.user?.error, "UnknownError");
    assert.equal(components.knowledge?.scopes?.project?.promoted, 1);
    assert.equal(components.experience?.status, "checked");
    assert.equal(components.notes?.scopes?.project?.processed, 0);
    Object.assign(f.service, {
      knowledgeClaimList: (args: { scope_kind: string }) => args.scope_kind === "project" ? { claims: [{ id: "claim-project" }] } : { claims: null },
      knowledgeAutoReview: () => ({ assessments: null }),
    });
    sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, user_scope_id: "user-2", request_id: "sparse-knowledge" });
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});

test("Session Closeout rejects malformed actions, IDs, and project identity", async () => {
  const f = await fixture();
  try {
    assert.throws(() => sessionCloseout(f.service, { action: "other" }), /action must be/u);
    assert.throws(() => sessionCloseout(f.service, { action: "get" }), /run_id is required/u);
    assert.throws(() => sessionCloseout(f.service, { action: "resume", run_id: "missing" }), /project_root is required/u);
    assert.throws(() => sessionCloseout(f.service, { action: "resume", project_root: f.projectRoot }), /run_id is required/u);
    assert.throws(() => sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: "private user phrase" }), /bounded identifier/u);
    assert.throws(() => sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, user_scope_id: "private user phrase" }), /bounded identity/u);
    const report = sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: "scope-conflict" });
    Object.assign(f.service, { scopeIdentityResolveProject: () => ({ identity: { canonical_scope: { kind: "project", id: "another-project" } } }) });
    assert.throws(() => sessionCloseout(f.service, { action: "run", project_root: f.projectRoot, request_id: report.run_id }), /identity conflict/u);
    assert.throws(() => sessionCloseout(f.service, { action: "resume", project_root: f.projectRoot, run_id: report.run_id }), /Unknown closeout run/u);
    Object.assign(f.service, { scopeIdentityResolveProject: () => ({ identity: { canonical_scope: { kind: "user", id: "user-1" } } }) });
    assert.throws(() => sessionCloseout(f.service, { action: "run", project_root: f.projectRoot }), /Project identity is unavailable/u);
  } finally {
    f.store.close();
    await rm(f.dataRoot, { recursive: true, force: true });
  }
});
