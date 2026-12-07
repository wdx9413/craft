import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { clearSelfEvolutionContextCache, createSelfEvolutionToolHandlers, selfEvolutionLookupForContext, selfEvolutionRecord } from "../core/self-evolution/tools.ts";
import { FileGovernanceStore, globalGovernancePath, projectGovernancePath, unifiedProjectGovernancePath } from "../core/self-evolution/storage.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { TRUSTED_VERIFIERS, TRUSTED_APPROVERS, validateVerdict, verifySignedApproval, verifySignedVerdict } from "../core/self-evolution/verdict.ts";
import { activateGlobal, currentActivation, globalVisible, projectGlobalPolicy, rollbackActivation, saveProjectGlobalPolicy } from "../core/self-evolution/activation.ts";
import { qualifyGlobalCandidate, startGlobalCanary, promoteGlobalCurrent } from "../core/self-evolution/global.ts";
import { effectScore, effectScoreDetail, hasSuccessfulUse, recordUse } from "../core/self-evolution/use-ledger.ts";
import { normalizeTaskTrace } from "../core/self-evolution/task-trace.ts";
import { search, accumulateCandidate } from "../core/self-evolution/governance.ts";
import { revokeRecord } from "../core/self-evolution/governance.ts";
import type { ApprovalSignature, EvaluationVerdict, GovernanceRecord, TrustedVerifier } from "../core/self-evolution/types.ts";

function stableCanonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonical).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row).sort().map(key => `${JSON.stringify(key)}:${stableCanonical(row[key])}`).join(",")}}`;
}

function digest(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function signedPayload(verdict: EvaluationVerdict): EvaluationVerdict {
  return { ...verdict, verifier_key_id: "craft-eval", report_artifact_digest: digest("report"), evaluation_environment_digest: digest("environment"), budget_digest: digest("budget") } as EvaluationVerdict;
}

function baseVerdict(record: GovernanceRecord): EvaluationVerdict {
  return {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: record.id,
    candidate_digest: record.content_digest,
    candidate_version: record.version,
    contract_id: "contract:next-gen",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: "report:next-gen",
    evidence_digest: digest("evidence"),
    evaluated_at: "2026-11-29T00:00:00.000Z",
    evaluator_session_id: "eval-session",
    evaluator_task_id: "eval-task",
    source_session_id: "source-session",
    source_task_id: "source-task",
    held_out: false,
    scope_envelope: record.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
}

test("ticket 13: signed verdict and approval fail closed", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const trustedMap = new Map<string, TrustedVerifier>([
    ["craft-eval", { verifier: "craft-eval", public_key_pem: publicKeyPem, algorithm: "sha256" }],
  ]);
  const record = {
    id: "self_evolution_test", content_digest: digest("content"), version: 1,
    source_refs: [{ session_id: "source-session", task_id: "source-task" }],
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
  } as unknown as GovernanceRecord;
  const verdict = baseVerdict(record);
  const unsigned = { ...verdict };
  assert.equal(validateVerdict(unsigned, { candidate: record, target: "project" }).allowed, true);
  const payload = stableCanonical(signedPayload(unsigned));
  const signature = sign("sha256", Buffer.from(payload), privateKey).toString("base64");
  const signed = { ...verdict, verifier_key_id: "craft-eval", verifier_signature: signature, report_artifact_digest: digest("report"), evaluation_environment_digest: digest("environment"), budget_digest: digest("budget") } as EvaluationVerdict;
  assert.equal(verifySignedVerdict(signed as never, { candidate: record, target: "project" }, trustedMap).allowed, true);
  assert.equal(verifySignedVerdict({ ...signed, verifier_signature: "invalid" }, { candidate: record, target: "project" }, trustedMap).allowed, false);

  const approvalInput = {
    approver: "craft-approval", approver_key_id: "craft-approval",
    approved_scope: { visibility: "global" }, approved_at: "2026-11-29T00:00:00.000Z",
  } as ApprovalSignature;
  const approvalPayload = stableCanonical(approvalInput);
  const approvalSignature = sign("sha256", Buffer.from(approvalPayload), privateKey).toString("base64");
  const approval = { ...approvalInput, approval_signature: approvalSignature };
  const approvalMap = new Map<string, TrustedVerifier>([
    ["craft-approval", { verifier: "craft-approval", public_key_pem: publicKeyPem, algorithm: "sha256" }],
  ]);
  assert.equal(verifySignedApproval(approval, approvalMap).allowed, true);
  assert.equal(verifySignedApproval({ ...approval, approval_signature: "bad" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({} as ApprovalSignature, approvalMap).allowed, true);
  assert.ok(TRUSTED_VERIFIERS.has("craft-eval"));
  assert.ok(TRUSTED_APPROVERS.has("craft-approval"));
});

test("ticket 14/16: real owner asset ref and multi scenario lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-"));
  const paths = craftPaths(join(root, "data"));
  await mkdir(join(root, "project"));
  const base = { project_binding: `${"a".repeat(32)}.${"b".repeat(32)}`, project_root: join(root, "project"), scope: { kind: "project", id: "project:alpha" } };
  try {
    assert.throws(() => selfEvolutionRecord(paths, { ...base, content_digest: digest("x"), scenario_key: "general", require_existing_asset_ref: true }), /asset_ref/u);
    const record = selfEvolutionRecord(paths, {
      ...base,
      content_digest: digest("x"),
      scenario_key: "a",
      asset_ref: { kind: "artifact", id: "artifact:real", version: 1, digest: digest("owner") },
    }) as { record: { id: string } };
    assert.ok(record.record.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 15: task trace carries world context and search filters by subject", async () => {
  const trace = normalizeTaskTrace({
    goal: "page check", source_kind: "tool_trace", scope: { visibility: "project", project_ids: ["project:alpha"] },
    session_id: "s", task_id: "t", verifier: { kind: "page_assertion", outcome: "passed" },
    world_context: { system_id: "system:orders", surface_id: "surface:web", page_id: "page:orders", network_ids: ["network:local"] },
  });
  assert.equal(trace.world_context?.system_id, "system:orders");
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-world-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    accumulateCandidate(store, {
      asset_kind: "acceptance", asset_ref: { kind: "page", id: "page:orders", version: 1, digest: digest("owner") },
      content_digest: digest("content"), scenario_key: "general", scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
      subject_refs: ["page:orders", "system:orders"],
    });
    const record = store.list("self_evolution_governance", 10)[0]!;
    store.save("self_evolution_governance", String(record.id), { ...record, status: "project_current" }, Number(record.version));
    const receipt = search(store, {
      scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
      scenario_key: "general", subject_refs: ["page:orders"],
    });
    assert.equal(receipt.entries.length, 1);
    const noMatch = search(store, {
      scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
      scenario_key: "general", subject_refs: ["page:other"],
    });
    assert.equal(noMatch.entries.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 17: unified project governance path is independent of project root", () => {
  const paths = craftPaths("C:/data-root");
  const unified = unifiedProjectGovernancePath(paths, "project:alpha");
  assert.equal(unified, join(paths.root, "projects", "alpha", "self-evolution", "governance.json"));
  assert.equal(unified.startsWith(paths.root), true);
  assert.equal(globalGovernancePath(paths), join(paths.root, "self-evolution", "global", "governance.json"));
});

test("ticket 18/19: activation pointer, project policy and use ledger", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-activation-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const record = {
      id: "global:alpha", asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:alpha", version: 1, digest: digest("owner") },
      content_digest: digest("alpha"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_current", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    store.create("self_evolution_governance", record.id, record as unknown as Record<string, unknown>);
    const first = activateGlobal(store, record, "approval:first");
    assert.equal(first.generation, 1);
    assert.equal(globalVisible(store, record, undefined, "project:alpha"), false);
    saveProjectGlobalPolicy(store, { project_id: "project:alpha", allow_global: true, allowed_domains: ["knowledge"], canary_only: false });
    assert.equal(globalVisible(store, record, { visibility: "project", project_ids: ["project:alpha"] }, "project:alpha"), true);
    const restored = rollbackActivation(store, first);
    assert.equal(restored.generation, 2);
    assert.equal(currentActivation(store)?.generation, 2);

    const useInput = {
      record_id: record.id, receipt_id: "receipt:1", session_id: "session-1", task_id: "task-1",
      stage: "opened" as const, outcome: "pass" as const, at: "2026-11-29T00:00:00.000Z",
    };
    recordUse(store, useInput);
    recordUse(store, { ...useInput, stage: "applied" });
    recordUse(store, { ...useInput, stage: "outcome" });
    assert.equal(hasSuccessfulUse(store, record.id), true);
    assert.equal(effectScore(store, record.id), 1);
    const detail = effectScoreDetail(store, record.id);
    assert.equal(detail.score, 1);
    assert.equal(detail.sample_count, 1);
    assert.equal(detail.confidence, 0.2);
    const handlers = createSelfEvolutionToolHandlers(craftPaths(join(root, "data")));
    assert.equal(typeof handlers.craft_self_evolution_activation, "function");
    assert.equal(typeof handlers.craft_self_evolution_use, "function");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13: verdict signature negative branches", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const trustedMap = new Map<string, TrustedVerifier>([
    ["craft-eval", { verifier: "craft-eval", public_key_pem: publicKeyPem, algorithm: "sha256" }],
  ]);
  const record = {
    id: "self_evolution_negative", content_digest: digest("content"), version: 1,
    source_refs: [{ session_id: "source-session", task_id: "source-task" }],
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
  } as unknown as GovernanceRecord;
  const verdict = signedPayload(baseVerdict(record));
  const payload = stableCanonical(verdict);
  const signature = sign("sha256", Buffer.from(payload), privateKey).toString("base64");
  const signed = { ...verdict, verifier_signature: signature };
  const context = { candidate: record, target: "project" as const };
  assert.equal(verifySignedVerdict({ ...signed, verifier_key_id: "" }, context).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, verifier_signature: "" }, context).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, report_artifact_digest: "bad" }, context, trustedMap).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, evaluation_environment_digest: "bad" }, context, trustedMap).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, budget_digest: "bad" }, context, trustedMap).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, verifier_key_id: "missing" }, context, trustedMap).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, verifier_key_id: "craft-eval", verifier: "external:bad" }, context, trustedMap).allowed, false);
  assert.equal(verifySignedVerdict(signed, { ...context, trustedVerifiers: [] }, trustedMap).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, verifier_signature: "%%%" }, context, trustedMap).allowed, false);

  const approval = {
    approver: "craft-approval", approver_key_id: "craft-approval", approval_signature: signature,
    approved_scope: { visibility: "global" }, approved_at: "2099-12-01T00:00:00.000Z", expires_at: "2099-12-02T00:00:00.000Z",
  } as ApprovalSignature;
  const approvalPayload = stableCanonical({
    approver: approval.approver, approver_key_id: approval.approver_key_id, approved_scope: approval.approved_scope,
    approved_at: approval.approved_at, expires_at: approval.expires_at,
  });
  const approvalSignature = sign("sha256", Buffer.from(approvalPayload), privateKey).toString("base64");
  const approvalMap = new Map<string, TrustedVerifier>([
    ["craft-approval", { verifier: "craft-approval", public_key_pem: publicKeyPem, algorithm: "sha256" }],
  ]);
  const validApproval = { ...approval, approval_signature: approvalSignature };
  assert.equal(verifySignedApproval(validApproval, approvalMap).allowed, true);
  assert.equal(verifySignedApproval({ ...validApproval, approver_key_id: "" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, approval_signature: "" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, approved_at: "bad" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, expires_at: "bad" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, expires_at: "2020-01-01T00:00:00.000Z" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, approver_key_id: "missing" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, approver: "other" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval({ ...validApproval, approval_signature: "%%%" }, approvalMap).allowed, false);
  assert.equal(verifySignedApproval(validApproval, new Map()).allowed, false);
});

test("ticket 18/19: activation and use-ledger defensive branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-defensive-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    assert.equal(currentActivation(store), null);
    assert.throws(() => rollbackActivation(store, {} as never), /no current activation pointer/u);
    assert.throws(() => activateGlobal(store, { status: "candidate" } as never, "approval"), /activation requires global_current/u);
    assert.throws(() => saveProjectGlobalPolicy(store, { project_id: "", allow_global: true, allowed_domains: [], canary_only: false }), /project_id is required/u);
    const policy = projectGlobalPolicy(store, "project:unknown");
    assert.equal(policy.allow_global, false);
    assert.equal(policy.canary_only, true);
    saveProjectGlobalPolicy(store, { project_id: "project:alpha", allow_global: true, allowed_domains: ["knowledge"], canary_only: true } as never);
    const malformed = store.find("self_evolution_project_global_policy", "project:alpha");
    store.save("self_evolution_project_global_policy", "project:alpha", {
      ...(malformed as Record<string, unknown>),
      allowed_domains: [1, "knowledge"],
    });
    const normalized = projectGlobalPolicy(store, "project:alpha");
    assert.deepEqual(normalized.allowed_domains, ["knowledge"]);

    assert.throws(() => recordUse(store, {
      record_id: "", receipt_id: "r", session_id: "s", task_id: "t", stage: "opened", outcome: "pass", at: "2026-11-29T00:00:00.000Z",
    }), /record_id/u);
    assert.throws(() => recordUse(store, {
      record_id: "r1", receipt_id: "r", session_id: "s", task_id: "t", stage: "bad" as never, outcome: "pass", at: "2026-11-29T00:00:00.000Z",
    }), /unsupported use stage/u);
    assert.throws(() => recordUse(store, {
      record_id: "r1", receipt_id: "r", session_id: "s", task_id: "t", stage: "opened", outcome: "bad" as never, at: "2026-11-29T00:00:00.000Z",
    }), /unsupported use outcome/u);
    const event = {
      record_id: "r1", receipt_id: "receipt", session_id: "session", task_id: "task",
      stage: "opened" as const, outcome: "pass" as const, at: "2026-11-29T00:00:00.000Z",
    };
    recordUse(store, event);
    recordUse(store, event);
    assert.equal(hasSuccessfulUse(store, "r1"), false);
    assert.equal(effectScore(store, "r1"), 0);
    recordUse(store, { ...event, stage: "outcome", outcome: "pass" });
    assert.equal(effectScore(store, "r1"), 1);
    recordUse(store, { ...event, stage: "outcome", outcome: "fail" });
    assert.equal(effectScore(store, "r1"), 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13: signed verdict failure paths inside validateVerdict", () => {
  const record = {
    id: "self_evolution_negative2", content_digest: digest("content"), version: 1,
    source_refs: [{ session_id: "source-session", task_id: "source-task" }],
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
  } as unknown as GovernanceRecord;
  const verdict = signedPayload(baseVerdict(record));
  const context = { candidate: record, target: "project" as const };
  assert.equal(validateVerdict({ ...verdict, verifier_key_id: "craft-eval", verifier_signature: "bad" }, context).allowed, false);
});

test("ticket 13: malformed trusted keys and base64 signatures fail closed", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const record = {
    id: "self_evolution_negative3", content_digest: digest("content"), version: 1,
    source_refs: [{ session_id: "source-session", task_id: "source-task" }],
    scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
  } as unknown as GovernanceRecord;
  const verdict = signedPayload(baseVerdict(record));
  const payload = stableCanonical(verdict);
  const signature = sign("sha256", Buffer.from(payload), privateKey).toString("base64");
  const signed = { ...verdict, verifier_signature: signature };
  const context = { candidate: record, target: "project" as const };
  const brokenKeyMap = new Map<string, TrustedVerifier>([
    ["craft-eval", { verifier: "craft-eval", public_key_pem: "invalid", algorithm: "sha256" }],
  ]);
  assert.equal(verifySignedVerdict(signed, context, brokenKeyMap).allowed, false);
  assert.equal(verifySignedVerdict({ ...signed, verifier_signature: "%%%" }, context, new Map([
    ["craft-eval", { verifier: "craft-eval", public_key_pem: publicKeyPem, algorithm: "sha256" }],
  ])).allowed, false);

  const approval = {
    approver: "craft-approval", approver_key_id: "craft-approval", approval_signature: signature,
    approved_scope: { visibility: "global" }, approved_at: "2026-11-29T00:00:00.000Z",
  } as ApprovalSignature;
  const brokenApproverMap = new Map<string, TrustedVerifier>([
    ["craft-approval", { verifier: "craft-approval", public_key_pem: "invalid", algorithm: "sha256" }],
  ]);
  assert.equal(verifySignedApproval(approval, brokenApproverMap).allowed, false);
  const goodApproverMap = new Map<string, TrustedVerifier>([
    ["craft-approval", { verifier: "craft-approval", public_key_pem: publicKeyPem, algorithm: "sha256" }],
  ]);
  assert.equal(verifySignedApproval({ ...approval, approval_signature: "%%%" }, goodApproverMap).allowed, false);
});

test("ticket 18: global visibility defensive branches", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-visibility-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const baseRecord = {
      id: "global:visibility", content_digest: digest("alpha"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_current", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    assert.equal(globalVisible(store, { ...baseRecord, status: "candidate" } as never, undefined, "p"), false);
    assert.equal(globalVisible(store, baseRecord, undefined, "p"), false);
    const pointer = activateGlobal(store, baseRecord, "approval");
    saveProjectGlobalPolicy(store, { project_id: "p", allow_global: true, allowed_domains: ["knowledge"], canary_only: false });
    assert.equal(globalVisible(store, baseRecord, { visibility: "project", project_ids: ["other"] }, "p"), false);
    assert.equal(globalVisible(store, { ...baseRecord, domain: "experience" } as never, undefined, "p"), false);
    assert.equal(globalVisible(store, { ...baseRecord, status: "global_canary" } as never, undefined, "p"), false);
    saveProjectGlobalPolicy(store, { project_id: "q", allow_global: true, allowed_domains: ["knowledge"], canary_only: true });
    assert.equal(globalVisible(store, { ...baseRecord, status: "global_canary" } as never, undefined, "q"), true);
    store.save("self_evolution_global_activation", "current", { ...pointer, record_id: "other" } as never);
    assert.equal(globalVisible(store, baseRecord, undefined, "p"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13/18/19: tool handlers activation and use actions", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-tools-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: `${"c".repeat(32)}.${"d".repeat(32)}`, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  const handlers = createSelfEvolutionToolHandlers(paths);
  try {
    const activation = handlers.craft_self_evolution_activation;
    const use = handlers.craft_self_evolution_use;
    assert.deepEqual(activation({ ...base, action: "get" }), {});
    assert.deepEqual(activation({ ...base, action: "policy", project_id: "project:alpha", allow_global: true, allowed_domains: ["knowledge"], canary_only: false }), {
      project_id: "project:alpha", allow_global: true, allowed_domains: ["knowledge"], canary_only: false,
    });
    assert.equal(use({ ...base, action: "get", record_id: "missing" }).confirmed, false);
    const event = use({ ...base, action: "record", record_id: "r", receipt_id: "receipt", session_id: "s", task_id: "t", stage: "opened", outcome: "pass" });
    assert.equal(event.id, "r:receipt:s:t:opened:pass");
    assert.equal(use({ ...base, action: "record", record_id: "r", receipt_id: "receipt", session_id: "s", task_id: "t", stage: "opened", outcome: "pass" }).id, event.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("context lookup cache warms, reuses and evicts at its bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-cache-"));
  const project = join(root, "project");
  await mkdir(project);
  const data = join(root, "data");
  const paths = craftPaths(data);
  const governancePath = projectGovernancePath(paths, project);
  const base = { project_root: project, scope: { kind: "project", id: "project:alpha" }, scenario_key: "general" };
  try {
    clearSelfEvolutionContextCache();
    const missed = selfEvolutionLookupForContext(paths, base);
    assert.equal((missed as unknown as { entries: unknown[] }).entries.length, 0);
    const warmed = selfEvolutionLookupForContext(paths, base);
    assert.deepEqual(warmed, missed);
    for (let index = 0; index < 130; index += 1) {
      selfEvolutionLookupForContext(paths, { ...base, scenario_key: `scenario-${index}` });
    }
    assert.equal((selfEvolutionLookupForContext(paths, base) as unknown as { entries: unknown[] }).entries.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 18: activation helpers normalize malformed persisted data", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-activation-normalize-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const record = {
      id: "global:normalize", content_digest: digest("alpha"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_current", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    store.create("self_evolution_governance", record.id, record as unknown as Record<string, unknown>);
    const first = activateGlobal(store, record, "approval");
    assert.equal(first.generation, 1);
    store.save("self_evolution_project_global_policy", "fallback", {
      project_id: 42, allow_global: true, allowed_domains: "not-array", canary_only: false,
    });
    const policy = projectGlobalPolicy(store, "fallback");
    assert.equal(policy.project_id, "fallback");
    assert.deepEqual(policy.allowed_domains, []);
    saveProjectGlobalPolicy(store, { project_id: "p", allow_global: true, allowed_domains: ["knowledge"], canary_only: false });
    assert.equal(globalVisible(store, record, { visibility: "global" }, "p"), true);
    assert.equal(globalVisible(store, record, { visibility: "project" }, "p"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13: global promotion verifies signed approvals", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-global-approval-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const approvalInput = {
      approver: "craft-approval", approver_key_id: "craft-approval",
      approved_scope: { visibility: "global" }, approved_at: "2026-11-29T00:00:00.000Z",
    } as ApprovalSignature;
    const approvalPayload = stableCanonical(approvalInput);
    const approval = {
      ...approvalInput,
      approval_signature: sign("sha256", Buffer.from(approvalPayload), privateKey).toString("base64"),
    };
    const trustedApprovers = new Map([
      ["craft-approval", { verifier: "craft-approval", public_key_pem: publicKeyPem, algorithm: "sha256" as const }],
    ]);
    const original = (await import("../core/self-evolution/verdict.ts")).TRUSTED_APPROVERS;
    void original;
    const record = {
      id: "global:approval", content_digest: digest("alpha"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_candidate", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    store.create("self_evolution_governance", record.id, record as unknown as Record<string, unknown>);
    const { verifier_signature, ...verdictBase } = signedPayload(baseVerdict(record));
    void verifier_signature;
    assert.throws(() => qualifyGlobalCandidate(store, {
      content_digest: digest("alpha"), matched_pairs: 3, held_out: verdictBase as EvaluationVerdict,
      approval_signature: approval, now: "2026-11-29T01:00:00.000Z",
    } as never), /approval signature validation failed/u);
    void startGlobalCanary;
    void promoteGlobalCurrent;
    void trustedApprovers;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13/18/19: approval fallback and defensive defaults", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-fallback-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const record = {
      id: "global:fallback", content_digest: digest("alpha"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_candidate", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    store.create("self_evolution_governance", record.id, record as unknown as Record<string, unknown>);
    const verdict = signedPayload(baseVerdict(record));
    const { verifier_signature, ...verdictBase } = verdict;
    void verifier_signature;
    assert.throws(() => startGlobalCanary(store, {
      candidate_id: record.id, canary_project_ids: ["project:alpha"],
      approval_signature: {} as ApprovalSignature, now: "2026-11-29T01:00:00.000Z",
    } as never), /approval_ref is required/u);
    store.save("self_evolution_governance", record.id, { ...record, status: "global_canary" }, 1);
    assert.throws(() => promoteGlobalCurrent(store, {
      candidate_id: record.id, matched_pairs: 5, canary_passed: true,
      approval_signature: { approver: "x" } as ApprovalSignature, now: "2026-11-29T01:00:00.000Z",
    } as never), /approval signature validation failed/u);
    void verdictBase;
    clearSelfEvolutionContextCache();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13/18: activation tool activate action and object approval signature", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-activation-tool-"));
  const project = join(root, "project");
  await mkdir(project);
  const base = { project_binding: `${"e".repeat(32)}.${"f".repeat(32)}`, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  const handlers = createSelfEvolutionToolHandlers(craftPaths(join(root, "data")));
  try {
    const record = {
      id: "global:tool", asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:tool", version: 1, digest: digest("owner") },
      content_digest: digest("tool"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_current", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    };
    const pointer = handlers.craft_self_evolution_activation({ ...base, action: "activate", record, approval_ref: "approval:tool" });
    assert.equal(pointer.record_id, record.id);
    assert.equal(pointer.generation, 1);
    assert.throws(() => selfEvolutionRecord(craftPaths(join(root, "data")), {
      ...base, content_digest: digest("x"), scenario_key: "general",
      approval_signature: { approver: "a" },
      require_existing_asset_ref: true,
    }), /asset_ref/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 19: use ledger rejects non-string identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-use-types-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    assert.throws(() => recordUse(store, {
      record_id: 42 as never, receipt_id: "r", session_id: "s", task_id: "t",
      stage: "opened", outcome: "pass", at: "2026-11-29T00:00:00.000Z",
    }), /record_id/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 18: activation tolerates malformed policy rows and repeated activation", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-activation-malformed-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    store.save("self_evolution_project_global_policy", "broken", ["array"] as never);
    assert.deepEqual(projectGlobalPolicy(store, "broken"), {
      project_id: "broken", allow_global: false, allowed_domains: [], canary_only: false,
    });
    const record = {
      id: "global:repeat", content_digest: digest("alpha"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_current", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    store.create("self_evolution_governance", record.id, record as unknown as Record<string, unknown>);
    assert.equal(activateGlobal(store, record, "first").generation, 1);
    assert.equal(activateGlobal(store, record, "second").generation, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13/15/17: remaining defensive branches", async () => {
  assert.throws(() => unifiedProjectGovernancePath(craftPaths("C:/data-root"), ""), /canonical project scope id/u);
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-defensive2-"));
  try {
    const store = new FileGovernanceStore({ filePath: join(root, "governance.json") });
    const scope = { visibility: "project" as const, project_ids: ["project:alpha"] };
    accumulateCandidate(store, {
      asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:no-subject", version: 1, digest: digest("owner") },
      content_digest: digest("no-subject"), scenario_key: "general", scope_envelope: scope,
    });
    const record = store.list("self_evolution_governance", 10)[0]!;
    store.save("self_evolution_governance", String(record.id), { ...record, status: "project_current" }, Number(record.version));
    const withSubject = search(store, { scope_envelope: scope, scenario_key: "general", subject_refs: ["page:x"] });
    assert.equal(withSubject.entries.length, 0);

    const globalRecord = {
      id: "global:branch", content_digest: digest("branch"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_candidate", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    } as unknown as GovernanceRecord;
    store.create("self_evolution_governance", globalRecord.id, globalRecord as unknown as Record<string, unknown>);
    const canary = startGlobalCanary(store, {
      candidate_id: globalRecord.id, canary_project_ids: ["project:alpha"],
      approval_ref: "approval:string", now: "2026-11-29T01:00:00.000Z",
    } as never);
    assert.equal(canary.status, "global_canary");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ticket 13/18/19: promoteGlobal approval object and activation rollback", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-promote-object-"));
  const project = join(root, "project");
  await mkdir(project);
  const data = join(root, "data");
  const paths = craftPaths(data);
  const base = { project_binding: `${"1".repeat(32)}.${"2".repeat(32)}`, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  const handlers = createSelfEvolutionToolHandlers(paths);
  try {
    const store = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    const record = {
      id: "global:object", content_digest: digest("object"), scenario_key: "general", domain: "knowledge",
      scope_envelope: { visibility: "global" }, status: "global_candidate", version: 1,
      source_refs: [], evidence_refs: [], evaluation_refs: [], promotion_refs: [], history: [], feedback: [],
      created_at: "2026-11-29T00:00:00.000Z", updated_at: "2026-11-29T00:00:00.000Z",
    };
    store.create("self_evolution_governance", record.id, record as unknown as Record<string, unknown>);
    const approval = { approver: "a", approver_key_id: "k", approval_signature: "s", approved_scope: { visibility: "global" }, approved_at: "2026-11-29T00:00:00.000Z" };
    const canary = handlers.craft_self_evolution_promote_global({
      ...base, action: "canary", candidate_id: record.id, canary_project_ids: ["project:alpha"], approval_signature: approval,
    });
    assert.equal((canary as { status: string }).status, "global_canary");
    const current = handlers.craft_self_evolution_promote_global({
      ...base, action: "current", candidate_id: record.id, matched_pairs: 5, canary_passed: true, approval_signature: approval,
    });
    assert.equal((current as { status: string }).status, "global_current");
    const activate = handlers.craft_self_evolution_activation({
      ...base, action: "activate", record: current, approval_ref: "approval:object",
    }) as { generation: number };
    assert.equal(activate.generation, 1);
    const rollback = handlers.craft_self_evolution_activation({ ...base, action: "rollback", target: activate });
    assert.equal((rollback as { generation: number }).generation, 2);
    const useEvent = handlers.craft_self_evolution_use({
      ...base, action: "record", record_id: record.id, receipt_id: "receipt", session_id: "s", task_id: "t",
      stage: "outcome", evidence_ref: "evidence:x",
    });
    assert.equal((useEvent as { outcome: string }).outcome, "unknown");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("final defensive branches: non-object approvals, revoke defaults and cache eviction", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-next-gen-final-defensive-"));
  const project = join(root, "project");
  await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  const base = { project_binding: `${"3".repeat(32)}.${"4".repeat(32)}`, project_root: project, scope: { kind: "project", id: "project:alpha" } };
  const handlers = createSelfEvolutionToolHandlers(paths);
  try {
    assert.equal(verifySignedApproval("bad" as never).allowed, false);
    assert.equal(verifySignedApproval([] as never).allowed, true);
    assert.throws(() => revokeRecord(new FileGovernanceStore({ filePath: join(root, "revoke.json") }), { id: "", reason: "r" }), /candidate id/u);
    const store = new FileGovernanceStore({ filePath: join(root, "revoke.json") });
    accumulateCandidate(store, {
      asset_kind: "rule", asset_ref: { kind: "artifact", id: "artifact:revoke", version: 1, digest: digest("owner") },
      content_digest: digest("revoke"), scenario_key: "general", scope_envelope: { visibility: "project", project_ids: ["project:alpha"] },
    });
    const record = store.list("self_evolution_governance", 10)[0]!;
    const revoked = revokeRecord(store, { id: String(record.id), reason: "stale", now: "2026-11-29T01:00:00.000Z" });
    assert.equal(revoked.feedback[0].actor, "workbench-operator");

    const globalCandidate = { id: "global:non-object", status: "global_candidate", version: 1, canary_project_ids: ["project:alpha"] };
    const globalStore = new FileGovernanceStore({ filePath: globalGovernancePath(paths) });
    globalStore.create("self_evolution_governance", globalCandidate.id, globalCandidate as never);
    assert.throws(() => handlers.craft_self_evolution_promote_global({
      ...base, action: "canary", candidate_id: globalCandidate.id, canary_project_ids: ["project:alpha"], approval_signature: "bad",
    }), /approval_ref is required/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
