import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { CraftService } from "../../core/service.ts";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { CraftStore } from "../../core/infrastructure/store.ts";
import { craftPaths, ensureProjectStorageDirectory, projectStorageDirectory, sessionStorageDirectory } from "../../core/infrastructure/paths.ts";
import { DEFAULT_CONTEXT_MEMBERS, openCapabilityService } from "../../core/interfaces/mcp/runtime.ts";
import { defaultSettings } from "../../core/settings.ts";
import { projectIdentityFromRoot } from "../../core/scope-identity.ts";
import { stableDigest } from "../../core/digest.ts";
import { AUTOMATIC_SIGNOFF_POLICY } from '@craft/capability-experience/scenario-evaluation';
import type { JsonObject } from "../../core/infrastructure/store.ts";

const sourceMcpEntrypoint = process.env.CRAFT_SMOKE_MCP_ENTRYPOINT?.trim();
const sourceHookEntrypoint = process.env.CRAFT_SMOKE_HOOK_ENTRYPOINT?.trim();
const plugin = sourceMcpEntrypoint || resolve(import.meta.dirname, "../../plugins/craft-context/dist/plugin/craft-mcp.cjs");
const contextPlugin = plugin;
const packagedContextHook = sourceHookEntrypoint || resolve(import.meta.dirname, "../../plugins/craft-context/dist/plugin/craft-codex-hook.cjs");
const generatedWorkflow = { name: "Automatically distilled verification", description: "A read-only assertion distilled from verified tasks.", inputs: ["project_root", "case_path"],
  steps: [{ id: "sentinel", type: "assertion", evaluator: "file_exists", path: "{{case_path}}", side_effect: "read_only" }] };
const revisedWorkflow = { name: "Automatically distilled verification v2", description: "Keep the prior check and add a newly verified marker.", inputs: ["project_root", "case_path"],
  steps: [{ id: "sentinel", type: "assertion", evaluator: "file_exists", path: "{{case_path}}", side_effect: "read_only" },
    { id: "sentinel-v2", type: "assertion", evaluator: "file_exists", path: "sentinel-v2.txt", side_effect: "read_only" }] };
const delay = (milliseconds: number) => new Promise(resolveDelay => setTimeout(resolveDelay, milliseconds));
const isUnder = (root: string, path: unknown): boolean => {
  if (typeof path !== "string") return false;
  const canonicalRoot = realpathSync(root), canonicalPath = realpathSync(path);
  return canonicalPath === canonicalRoot || canonicalPath.startsWith(`${canonicalRoot}${sep}`);
};
function temporaryMemoryDirectory(sessionId: string): string {
  return join(sessionStorageDirectory(paths, "codex", sessionId), "memory");
}
function scenarioCatalog(projectRoot: string, heldOutPath: string, scenarioKey = "auto-build"): JsonObject {
  const cases = (caseId: string, casePath: string) => [{ case_id: caseId, project_root: projectRoot, inputs: { case_path: casePath } }];
  const trainingSetDigest = stableDigest(cases("shadow", "sentinel.txt"));
  const caseSet = (values: JsonObject[], independent = false) => ({ case_set_ref: stableDigest(values), cases: values,
    ...(independent ? { independent_of_training: true, training_set_digest: trainingSetDigest } : {}) });
  return { schema: "craft.experience-scenario-catalog.v1", scenarios: [{ scenario_key: scenarioKey, verification_commands: ["pnpm test"],
    evaluation: { schema: "craft.experience-evaluation.v1", signoff_policy_ref: AUTOMATIC_SIGNOFF_POLICY,
      stages: { shadow: caseSet(cases("shadow", "sentinel.txt")),
        held_out: caseSet(cases("held-out", heldOutPath), true), canary: caseSet(cases("canary", "sentinel.txt")) } } }] };
}

const dataRoot = await mkdtemp(join(tmpdir(), "craft-auto-evolution-data-"));
const projectRoot = await mkdtemp(join(tmpdir(), "craft-auto-evolution-project-"));
const memoryProjectRoots = [projectRoot, join(dataRoot, "projects", "memory-project-b"), join(dataRoot, "projects", "memory-project-c")];
const paths = craftPaths(dataRoot);
const providerStatePath = join(dataRoot, "model-fixture-state.json");
const modelFixture = resolve(import.meta.dirname, "../../tests/fixtures/mock-learning-model.mjs");
const previousNodeOptions = process.env.NODE_OPTIONS;
const previousLearningApiKey = process.env.CRAFT_LEARNING_E2E_API_KEY;
async function providerCallCount(): Promise<number> {
  try { return Number((JSON.parse(await readFile(providerStatePath, "utf8")) as JsonObject).calls ?? 0); }
  catch { return 0; }
}
function callPackagedMemoryHook(dataRoot: string, input: JsonObject): JsonObject {
  return callPackagedContextHook(dataRoot, input);
}

function listOwned(service: Awaited<ReturnType<typeof openCapabilityService>>["service"], kind: string, limit: number,
  predicate: (row: JsonObject) => boolean = () => true): JsonObject[] {
  const stores = new Set([service.store, ...[...service.ownerServices.values()].map(owner => owner.store)]);
  const records = [...stores].flatMap(store => store.list(kind, limit, predicate));
  const current = new Map<string, JsonObject>();
  for (const record of records) {
    const id = String(record.id), previous = current.get(id);
    if (!previous || Number(record.version ?? 0) >= Number(previous.version ?? 0)) current.set(id, record);
  }
  return [...current.values()].slice(0, limit);
}

function callPackagedContextHook(dataRoot: string, input: JsonObject): JsonObject {
  const result = spawnSync(process.execPath, [packagedContextHook, "--member", "context"], {
    cwd: typeof input.cwd === "string" ? input.cwd : projectRoot,
    env: { ...process.env, CRAFT_DATA_DIR: dataRoot }, input: JSON.stringify(input), encoding: "utf8", timeout: 10_000,
  });
  assert.equal(result.error, undefined, `packaged Context Hook must start: ${result.error?.message ?? ""}`);
  assert.equal(result.status, 0, `packaged Context Hook must exit cleanly: ${result.stderr}`);
  try { return JSON.parse(result.stdout) as JsonObject; }
  catch { assert.fail(`packaged Context Hook must return JSON: ${result.stdout}`); }
}

function recordVerifiedContextTask(dataRoot: string, sessionId: string, turnId: string): void {
  const base = { cwd: projectRoot, session_id: sessionId, turn_id: turnId };
  callPackagedContextHook(dataRoot, { ...base, hook_event_name: "UserPromptSubmit", prompt: "Complete and verify this project change." });
  callPackagedContextHook(dataRoot, { ...base, hook_event_name: "PostToolUse", tool_name: "Edit" });
  callPackagedContextHook(dataRoot, { ...base, hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "pnpm test" }, tool_response: { exit_code: 0 } });
  callPackagedContextHook(dataRoot, { ...base, hook_event_name: "Stop" });
  callPackagedContextHook(dataRoot, { ...base, hook_event_name: "SessionEnd" });
}

interface ContextWorkerProbe {
  seed?(dataRoot: string): Promise<void>;
  environment?: NodeJS.ProcessEnv;
  verifyArtifact?(dataRoot: string): Promise<void>;
  cleanup?(): Promise<void>;
}

async function verifyContextWorker(component: "knowledge" | "experience", expected: string[], forbidden: string[], probe: ContextWorkerProbe = {}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), `craft-${component}-worker-data-`));
  const entrypoint = resolve(import.meta.dirname, "../../plugins/craft-context/dist/plugin/craft-experience-learning-worker.js");
  try { await probe.seed?.(root); }
  catch (error) { await rm(root, { recursive: true, force: true }); await probe.cleanup?.(); throw error; }
  const mcpEntrypoint = contextPlugin;
  const processHandle = spawn(process.execPath, [entrypoint, "--once"], { env: { ...process.env,
    ...probe.environment, CRAFT_DATA_DIR: root, CRAFT_CONTINUOUS_LEARNING: "1", CRAFT_LEARNING_COMPONENTS: component,
    CRAFT_EXPERIENCE_MCP_COMMAND: process.execPath,
    CRAFT_EXPERIENCE_MCP_ARGS: JSON.stringify([mcpEntrypoint, "--surface", "component-context-complete"]),
    CRAFT_KNOWLEDGE_POLL_MS: "1000", CRAFT_EXPERIENCE_POLL_MS: "1000" },
    stdio: ["pipe", "pipe", "pipe"] });
  let output = "", errors = "";
  processHandle.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  processHandle.stderr.setEncoding("utf8").on("data", chunk => { errors += chunk; });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose, rejectClose) => {
    processHandle.once("error", rejectClose);
    processHandle.once("close", (code, signal) => resolveClose({ code, signal }));
  });
  try {
    const exit = await Promise.race([closed, delay(30_000).then(() => { throw new Error(`${component} packaged learning worker timed out`); })]);
    assert.equal(exit.code, 0, `${component} packaged learning worker failed: stdout=${output}; stderr=${errors}`);

    const paths = craftPaths(root);
    let observedCalls = new Set<string>();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const store = await new CraftStore(paths).open();
      try { observedCalls = new Set(store.list("trace_event", 10_000).map(row => String(row.operation_id))); }
      finally { store.close(); }
      if (expected.every(name => observedCalls.has(name))) break;
      await delay(100);
    }
    for (const name of expected) assert(observedCalls.has(name), `${component} package worker must call ${name}; stderr=${errors}`);
    for (const name of forbidden) assert(!observedCalls.has(name), `${component} package worker must not call ${name}`);
    assert(!/learning worker failed|learning worker stopped/iu.test(errors), `${component} package worker must not report a worker failure: ${errors}`);
    await probe.verifyArtifact?.(root);
  } finally {
    if (processHandle.exitCode === null) { processHandle.kill("SIGKILL"); await closed; }
    await rm(root, { recursive: true, force: true });
    await probe.cleanup?.();
  }
}

let child: ChildProcessWithoutNullStreams | undefined;
let ownedRuntime: Awaited<ReturnType<typeof openCapabilityService>> | undefined;
let childOutput = "", childError = "";
let childClosed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
try {
  await mkdir(projectRoot, { recursive: true });
  const runtimeEnvironment = { ...process.env, CRAFT_DATA_DIR: dataRoot, CRAFT_CONTEXT_MEMBERS: "" };
  const runtimeOwner = await openCapabilityService("runtime", runtimeEnvironment);
  runtimeOwner.close();
  await writeFile(providerStatePath, JSON.stringify({ calls: 0 }));
  process.env.NODE_OPTIONS = [previousNodeOptions, `--import=${pathToFileURL(modelFixture).href}`].filter(Boolean).join(" ");
  await writeFile(join(projectRoot, "sentinel.txt"), "shadow and canary fixture");
  await writeFile(join(projectRoot, "held-out-sentinel.txt"), "independent held-out fixture");
  const knowledgeText = "# Project rule\nRun focused verification before delivery.\n";
  const knowledgeSourceRoots = ["a", "b"].map(name => join(projectRoot, `knowledge-${name}`));
  for (const [index, sourceRoot] of knowledgeSourceRoots.entries()) {
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "README.md"), knowledgeText);
  }
  await Promise.all(memoryProjectRoots.slice(1).map(root => mkdir(root, { recursive: true })));
  const settings = defaultSettings(paths);
  settings.models = [{ id: "local-e2e", name: "local-e2e", protocol: "openai-compatible", baseUrl: "http://craft-e2e.invalid/v1",
    model: "local-e2e-model", apiKeyEnv: "CRAFT_LEARNING_E2E_API_KEY", supportsTools: false }];
  await writeFile(paths.settingsFile, JSON.stringify(settings));
  process.env.CRAFT_LEARNING_E2E_API_KEY = "local-test-credential";
  ownedRuntime = await openCapabilityService("context", { ...runtimeEnvironment, CRAFT_CONTEXT_MEMBERS: DEFAULT_CONTEXT_MEMBERS });
  const service = ownedRuntime.service;

  const memorySessions: string[] = [];
    ensureProjectStorageDirectory(paths, projectRoot);
    const project = (service.scopeIdentityResolveProject({ project_root: projectRoot }).identity as JsonObject).canonical_scope as JsonObject;
    for (const member of ["knowledge", "memory", "experience"]) {
      const owner = service.ownerServices.get(member);
      assert(owner, `${member} owner must be available in the packaged Context composition`);
      const identity = owner.scopeIdentityResolveProject({ project_root: projectRoot }).identity as JsonObject;
      assert.deepEqual(identity.canonical_scope, project, `${member} owner must bind the same canonical project identity as Context`);
    }
    for (const [index, sourceRoot] of knowledgeSourceRoots.entries()) service.knowledgeSourceRegister({ source_id: `e2e-knowledge-${index}`,
      kind: "readme", label: `Verified fixture ${index}`, scope_kind: "project", scope_id: project.id, locator: sourceRoot,
      content_digest: `fixture:${index}`, trust: "verified", access: "read_only" });
    for (const [projectIndex, root] of memoryProjectRoots.entries()) {
      for (const sessionId of [`memory-e2e-${projectIndex}-a`, `memory-e2e-${projectIndex}-b`]) {
        memorySessions.push(sessionId);
        callPackagedMemoryHook(dataRoot, { hook_event_name: "UserPromptSubmit", cwd: root, session_id: sessionId, prompt: "记住：代码评审优先使用小范围可复现验证" });
      }
    }
    const memoryOwner = service.ownerServices.get("memory");
    assert(memoryOwner, "Memory owner must be available for its packaged asynchronous worker");
    // Keep source sessions available for recovery, then let the packaged Context worker consume pending Memory intents.
    for (const sessionId of memorySessions) {
      callPackagedMemoryHook(dataRoot, { hook_event_name: "SessionEnd", cwd: projectRoot, session_id: sessionId });
      assert(!memoryOwner.memoryGovernance.ledger.files.isSessionArchived(sessionId), "SessionEnd must preserve Memory sources for explicit reconciliation");
    }
    const scenarioDirectory = join(ensureProjectStorageDirectory(paths, projectRoot), "experience");
    await mkdir(scenarioDirectory, { recursive: true });
    await writeFile(join(scenarioDirectory, "experience-scenarios.json"), JSON.stringify(scenarioCatalog(projectRoot, "held-out-sentinel.txt")));
    recordVerifiedContextTask(dataRoot, "experience-session-one", "experience-turn-one");
    recordVerifiedContextTask(dataRoot, "experience-session-two", "experience-turn-two");
    const requests = listOwned(service, "workflow_evolution_request", 100);
    assert.equal(listOwned(service, "workflow_evolution_observation", 100).filter(row => row.scenario_key && String(row.scenario_key).startsWith("scenario:")).length, 2,
      "packaged Context Hook must turn two independent edit-and-passed-verification turns into Experience observations");
    const request = requests.find(row => row.lifecycle === "awaiting_model");
    assert(request, "the second independently verified Hook turn must automatically produce a Workflow Evolution request");
    const ticket = listOwned(service, "evaluation_model_ticket", 100, row => row.purpose === "workflow_evolution"
      && (row.target as JsonObject | undefined)?.id === request.id)[0];
    assert(ticket, "automatic Hook completion must issue a model ticket");
    assert.match(String(ticket.profile_id), /^evaluation_model_profile_auto_/u,
      "the only configured Craft model must bootstrap a bounded workflow evolution profile and ticket");
    assert.equal(ticket.status, "ready_for_adapter");
    const profileOwner = [service, ...service.ownerServices.values()].find(owner => owner.store.find("evaluation_model_profile", String(ticket.profile_id)));
    assert(profileOwner, "automatic Workflow Evolution ticket must reference a persisted owned model profile");
    const profile = profileOwner.evaluationModelProfileGet({ profile_id: String(ticket.profile_id) }).profile as JsonObject;
    assert.equal(profile.provider, "local-e2e");
    assert.equal(profile.model, "local-e2e-model");
    assert.equal(profile.network_execution_enabled, true);
    assert.equal(profile.max_attempts, 1);
    assert.equal(profile.max_output_tokens, 2_048);

  child = spawn(process.execPath, [plugin, "--product", "context"], { env: { ...process.env, CRAFT_DATA_DIR: dataRoot,
    CRAFT_CONTINUOUS_LEARNING: "1", CRAFT_LEARNING_WORKER_MODE: "embedded", CRAFT_LEARNING_E2E_API_KEY: "local-test-credential", CRAFT_EXPERIENCE_POLL_MS: "1000",
    CRAFT_KNOWLEDGE_POLL_MS: "1000", CRAFT_LEARNING_E2E_PROVIDER_STATE: providerStatePath,
    CRAFT_LEARNING_E2E_WORKFLOWS: JSON.stringify([generatedWorkflow, revisedWorkflow]) }, stdio: ["pipe", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8").on("data", chunk => { childOutput += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { childError += chunk; });
  childClosed = new Promise((resolveClose, rejectClose) => {
    child!.once("error", rejectClose);
    child!.once("close", (code, signal) => resolveClose({ code, signal }));
  });

  let memoryPromoted = false;
  for (let attempt = 0; attempt < 900; attempt += 1) {
    memoryPromoted = memoryProjectRoots.every(root => existsSync(join(projectStorageDirectory(paths, root), "memory", "memory.md")))
      && memorySessions.every(sessionId => !existsSync(temporaryMemoryDirectory(sessionId)));
    if (memoryPromoted) break;
    await delay(100);
  }
  assert(memoryPromoted, `the packaged asynchronous Memory worker must promote repeated same-project evidence and release archived session content; stderr=${childError}`);
  const globalMemoryPath = join(memoryOwner.store.paths.memoryDir, "memory.md");
  assert(existsSync(globalMemoryPath), `global Memory projection was not written; ledger=${JSON.stringify(listOwned(service, "memory_ledger", 100).map(({ id, status, kind, scope, topic, content_digest }) => ({ id, status, kind, scope, topic, content_digest })))}; hook_failures=${JSON.stringify(service.store.events("codex-hook").filter(event => event.event_type === "codex_hook.failed").map(event => event.payload))}; receipts=${JSON.stringify(listOwned(service, "activation_proof_receipt", 100))}`);
  assert.match(await readFile(globalMemoryPath, "utf8"), /小范围可复现验证/u,
    "the packaged worker must promote three independent project scopes into global Memory");
  for (const root of memoryProjectRoots) assert.match(await readFile(join(projectStorageDirectory(paths, root), "memory", "memory.md"), "utf8"), /小范围可复现验证/u,
    "the packaged worker must make repeated same-project Memory available to that project");
  assert(listOwned(service, "activation_proof_receipt", 1_000, proof => proof.component === "memory" && proof.event === "UserPromptSubmit" && proof.memory_written === true).length > 0,
    "automatic Memory capture must leave a current Host invocation receipt");
  assert(listOwned(service, "trace_event", 10_000, event => event.source === "craft-hook" && event.operation_id === "handle.context.UserPromptSubmit").length > 0,
    "Memory Hook invocation must leave a queryable component trace");

  let procedureCandidate: JsonObject | undefined;
  let evidenceCount = 0;
  let evidenceStages = new Set<string>();
  let runCount = 0;
  let knowledgeCandidateReady = false;
  let knowledgeCandidate: JsonObject | undefined;
  let knowledgeReviewReasons: string[] = [];
  let knowledgeIngestCallsBeforeUpdate = 0;
  let revisedKnowledgeClaim: JsonObject | undefined;
  let originalKnowledgeClaimStale = false;
  let revisedKnowledgeSupportCount = 0;
  let knowledgeIngestCallsAfterUpdate = 0;
  let tracedCalls = new Set<string>();
  let diagnostic: JsonObject = {};
  const expectedCalls = new Set(["handle.context.UserPromptSubmit", "craft_experience_procedure_submit", "craft_experience_learning_evaluation_dispatch",
    "craft_experience_learning_evaluation_run", "craft_knowledge_source_ingest"]);
  for (let attempt = 0; attempt < 300; attempt += 1) {
      procedureCandidate = listOwned(service, "experience_procedure", 100, row => row.title === generatedWorkflow.name
        && row.procedure_kind === "workflow" && row.lifecycle === "candidate" && row.routeable === false)[0];
      const evaluationEvidence = listOwned(service, "evidence", 100, row => {
        const metadata = row.metadata as JsonObject | undefined;
        return typeof metadata?.experience_evaluation_dispatch_id === "string";
      });
      evidenceCount = evaluationEvidence.length;
      evidenceStages = new Set(evaluationEvidence.map(row => String((row.metadata as JsonObject).stage)));
      runCount = listOwned(service, "workflow_run", 100, row => typeof row.evaluator_dispatch_id === "string").length;
      knowledgeCandidate = listOwned(service, "knowledge_claim", 100, row => row.status === "candidate").find(claim =>
        listOwned(service, "knowledge_claim_support", 1_000, support => support.claim_id === claim.id).length >= 2);
      knowledgeCandidateReady = Boolean(knowledgeCandidate);
      knowledgeReviewReasons = knowledgeCandidate ? listOwned(service, "knowledge_auto_review", 100, row => row.claim_id === knowledgeCandidate!.id)
        .flatMap(row => Array.isArray(row.reasons) ? row.reasons.map(String) : []) : [];
      knowledgeIngestCallsBeforeUpdate = listOwned(service, "trace_event", 10_000, row => row.operation_id === "craft_knowledge_source_ingest").length;
      tracedCalls = new Set(listOwned(service, "trace_event", 10_000, row => expectedCalls.has(String(row.operation_id))).map(row => String(row.operation_id)));
      diagnostic = { requests: listOwned(service, "workflow_evolution_request", 20).map(({ id, lifecycle }) => ({ id, lifecycle })),
        knowledge_claims: listOwned(service, "knowledge_claim", 100).map(({ id, status, scenario_key, scope }) => ({ id, status, scenario_key: scenario_key ?? null, scope })),
        knowledge_classification_tickets: listOwned(service, "evaluation_model_ticket", 100, row => row.purpose === "knowledge_scenario_classification")
          .map(({ id, status, target }) => ({ id, status, target })),
        tickets: listOwned(service, "evaluation_model_ticket", 20).map(({ id, lifecycle, readiness, target }) => ({ id, lifecycle, readiness, target })),
        procedures: listOwned(service, "experience_procedure", 20).map(({ id, lifecycle, title, procedure_kind, routeable, scenario_key, scenario_signature }) => ({ id, lifecycle, title, procedure_kind, routeable, scenario_key, scenario_signature })),
        dispatches: listOwned(service, "experience_evaluation_dispatch", 20).map(({ id, stage, status, reason }) => ({ id, stage, status, reason })),
        workflow_runs: listOwned(service, "workflow_run", 20).map(({ id, procedure_id, evaluator_dispatch_id, case_id, status, results }) => ({ id, procedure_id, evaluator_dispatch_id, case_id, status, results })),
        provider_calls: await providerCallCount(), knowledge_candidate_ready: knowledgeCandidateReady, knowledge_review_reasons: knowledgeReviewReasons,
        traced_calls: [...tracedCalls] };
    const heldOutAwaitingAdapter = (diagnostic.dispatches as JsonObject[]).some(item => item.stage === "held_out" && item.status === "awaiting_adapter");
    if (procedureCandidate && evidenceCount === 1 && evidenceStages.size === 1 && evidenceStages.has("shadow") && runCount === 1 && knowledgeCandidateReady
      && knowledgeReviewReasons.includes("independent_effectiveness_evaluation_required")
      && tracedCalls.size === expectedCalls.size && await providerCallCount() === 1 && heldOutAwaitingAdapter) break;
    await delay(100);
  }

  assert(procedureCandidate, `packaged Context worker did not retain its unpublished Workflow candidate; stderr=${childError}; state=${JSON.stringify(diagnostic)}`);
  assert.equal(evidenceCount, 1, "Only Shadow may be recorded by the local evaluator before a trusted Held-out report");
  assert.deepEqual(evidenceStages, new Set(["shadow"]), "untrusted local checks must not pass Held-out, Signoff, or Canary");
  assert.equal(runCount, 1, "The local evaluator may execute Shadow but must not impersonate the independent held-out evaluator");
  assert(diagnostic.dispatches && (diagnostic.dispatches as JsonObject[]).some(item => item.stage === "held_out" && item.status === "awaiting_adapter"),
    `the exact candidate must remain queued for an independent trusted task-effect evaluator; state=${JSON.stringify(diagnostic)}; worker=${childOutput}`);
  assert(knowledgeCandidateReady, `two independently registered verified Knowledge sources must produce a supported candidate; state=${JSON.stringify(diagnostic)}; stderr=${childError}`);
  assert(knowledgeReviewReasons.includes("independent_effectiveness_evaluation_required"),
    `Knowledge must remain unpromoted until independent held-out effectiveness evidence exists; state=${JSON.stringify(diagnostic)}; stderr=${childError}`);
  const knowledgeOwner = service.ownerServices.get("knowledge");
  assert(knowledgeOwner && existsSync(knowledgeOwner.store.paths.databaseFile),
    "Knowledge artifacts must persist in the configured .craft_data Knowledge owner catalog");
  assert(isUnder(join(projectStorageDirectory(paths, projectRoot), "knowledge", "md"), (knowledgeCandidate!.content_ref as JsonObject | undefined)?.path),
    "Project-scoped Knowledge Markdown must stay under shared project storage");
  assert(isUnder(join(projectStorageDirectory(paths, projectRoot), "experience", "md"), (procedureCandidate!.content_ref as JsonObject | undefined)?.path),
    "Project-scoped Experience review content must stay under shared project storage");
  assert(isUnder(join(projectStorageDirectory(paths, projectRoot), "experience", "graph"), (procedureCandidate!.definition_ref as JsonObject | undefined)?.path),
    "Project-scoped Experience definitions must stay under shared project storage");
  assert.deepEqual(tracedCalls, expectedCalls, "worker model, submission, evaluation and Knowledge calls must be traced");
  assert.equal(await providerCallCount(), 1, "the packaged worker must execute one model request against the local fixture");

  const originalKnowledgeDigest = String(knowledgeCandidate!.content_digest);
  const revisedKnowledgeText = "# Project rule\nRun focused and full verification before delivery.\n";
  for (const sourceRoot of knowledgeSourceRoots) await writeFile(join(sourceRoot, "README.md"), revisedKnowledgeText);
  let knowledgeRevisionDiagnostic: JsonObject = {};
  for (let attempt = 0; attempt < 750; attempt += 1) {
      const claims = listOwned(service, "knowledge_claim", 1_000);
      knowledgeIngestCallsAfterUpdate = listOwned(service, "trace_event", 10_000, row => row.operation_id === "craft_knowledge_source_ingest").length;
      const original = claims.find(claim => claim.content_digest === originalKnowledgeDigest);
      originalKnowledgeClaimStale = original?.status === "stale";
      revisedKnowledgeClaim = claims.find(claim => claim.status === "candidate" && claim.content_digest !== originalKnowledgeDigest
        && listOwned(service, "knowledge_claim_support", 1_000, support => support.claim_id === claim.id).length >= 2);
      revisedKnowledgeSupportCount = revisedKnowledgeClaim
        ? listOwned(service, "knowledge_claim_support", 1_000, support => support.claim_id === revisedKnowledgeClaim!.id).length : 0;
      knowledgeRevisionDiagnostic = { original_claim_status: original?.status ?? null,
        revised_claims: claims.filter(claim => claim.content_digest !== originalKnowledgeDigest).map(({ id, status, content_digest }) => ({ id, status, content_digest })),
        source_revisions: listOwned(service, "knowledge_source_revision", 100, revision => revision.status === "current").map(({ id, source_id }) => ({ id, source_id })) };
    if (originalKnowledgeClaimStale && revisedKnowledgeClaim) break;
    await delay(100);
  }
  assert(originalKnowledgeClaimStale,
    `a changed trusted Source must stale the prior Knowledge candidate; state=${JSON.stringify(knowledgeRevisionDiagnostic)}`);
  assert(revisedKnowledgeClaim,
    `independent updated Sources must create a revised Knowledge candidate; state=${JSON.stringify(knowledgeRevisionDiagnostic)}`);
  assert.notEqual(revisedKnowledgeClaim!.content_digest, originalKnowledgeDigest, "Knowledge iteration must create a new immutable Claim identity");
  assert.equal(revisedKnowledgeSupportCount, 2,
    "the revised Claim must retain independent support from both verified Sources");
  assert(knowledgeIngestCallsAfterUpdate > knowledgeIngestCallsBeforeUpdate,
    "the revised Knowledge candidate must be caused by a later, traceable worker ingestion pass");

  const firstProcedureId = String(procedureCandidate!.id);
  const firstProcedureVersion = Number(procedureCandidate!.version);
  await writeFile(join(projectRoot, "sentinel-v2.txt"), "newly observed marker");
  await writeFile(join(projectRoot, "held-out-sentinel-v2.txt"), "independent held-out fixture for iteration two");
  const scenarioPath = join(projectStorageDirectory(paths, projectRoot), "experience", "experience-scenarios.json");
  await writeFile(scenarioPath, JSON.stringify(scenarioCatalog(projectRoot, "held-out-sentinel-v2.txt")));

  recordVerifiedContextTask(dataRoot, "experience-session-three", "experience-turn-three");
  {
    const scenario = String(listOwned(service, "workflow_evolution_observation", 100)[0]?.scenario_key ?? "");
    assert.equal(listOwned(service, "workflow_evolution_request", 100, row => row.scenario_key === scenario).length, 2,
      "a later packaged Hook verification must create a second request for the same scenario, even if the worker already consumed it");
  }

  let evolved: JsonObject | undefined;
  let evolvedEvidence: JsonObject[] = [];
  let evolvedRunCount = 0;
  let evolvedTraceCalls = new Set<string>();
  let heldOutAwaiting = false;
  for (let attempt = 0; attempt < 300; attempt += 1) {
      evolved = listOwned(service, "experience_procedure", 100, row => row.title === revisedWorkflow.name && row.lifecycle === "candidate" && row.routeable === false)[0];
      evolvedEvidence = listOwned(service, "evidence", 100, row => typeof (row.metadata as JsonObject | undefined)?.experience_evaluation_dispatch_id === "string");
      evolvedRunCount = listOwned(service, "workflow_run", 100, row => typeof row.evaluator_dispatch_id === "string").length;
      evolvedTraceCalls = new Set(listOwned(service, "trace_event", 10_000, row => expectedCalls.has(String(row.operation_id))).map(row => String(row.operation_id)));
      heldOutAwaiting = listOwned(service, "experience_evaluation_dispatch", 100, row => row.procedure_id === evolved?.id
        && row.stage === "held_out" && row.status === "awaiting_adapter").length > 0;
    if (evolved && evolvedEvidence.length === 2 && evolvedRunCount === 2 && heldOutAwaiting
      && evolvedTraceCalls.size === expectedCalls.size && await providerCallCount() === 2) break;
    await delay(100);
  }

  assert(evolved, "a later observation must create a new Experience Procedure candidate");
  assert.equal(evolved.id, firstProcedureId, "iteration must version the same scenario Procedure instead of creating a parallel artifact");
  assert(Number(evolved.version) > firstProcedureVersion, "the immutable candidate revision must advance");
  assert.equal(evolved.routeable, false, "candidate Workflow changes stay unpublished without another trusted paired report");
  assert.equal(evolvedEvidence.length, 2, "the second iteration may add Shadow Evidence only");
  assert.equal(evolvedRunCount, 2, "the local evaluator must not execute held-out or Canary task effects");
  assert(heldOutAwaiting, "the second exact Procedure revision must wait for independent task-effect evaluation");
  assert.deepEqual(evolvedTraceCalls, expectedCalls, "both iterations and their Knowledge sync calls must remain observable");
  assert.equal(await providerCallCount(), 2, "the Worker must request a new model proposal for the later iteration");
  assert.equal(listOwned(service, "experience_release", 100, row => row.id === firstProcedureId).length, 0,
    "neither candidate may publish a release before trusted held-out evaluation");

  child.stdin.end();
  const exit = await childClosed;
  assert.equal(exit.code, 0, childError);
  assert.equal(childOutput, "", "background Worker output must not leak into the MCP protocol stream");
  const standaloneKnowledgeProject = await mkdtemp(join(tmpdir(), "craft-standalone-knowledge-project-"));
  const standaloneKnowledgeProbe: ContextWorkerProbe = {
    seed: async standaloneRoot => {
      await mkdir(standaloneKnowledgeProject, { recursive: true });
      const sourceRoots = ["source-a", "source-b"].map(name => join(standaloneKnowledgeProject, name));
      for (const sourceRoot of sourceRoots) {
        await mkdir(sourceRoot, { recursive: true });
        await writeFile(join(sourceRoot, "README.md"), "# Standalone verified rule\nRun focused checks before delivery.\n");
      }
      const standalonePaths = craftPaths(standaloneRoot);
      const store = await new CraftStore(standalonePaths).open();
      try {
        ensureProjectStorageDirectory(standalonePaths, standaloneKnowledgeProject);
        const project = projectIdentityFromRoot(standaloneKnowledgeProject).canonical_scope as JsonObject;
        const service = new CraftService(store);
        service.scopeAliasBind({ scope_kind: "project", scope_id: project.id, alias_kind: "path", alias: standaloneKnowledgeProject });
        for (const [index, sourceRoot] of sourceRoots.entries()) service.knowledgeSourceRegister({ source_id: `standalone-knowledge-${index}`,
          kind: "readme", label: `Standalone verified source ${index}`, scope_kind: "project", scope_id: project.id, locator: sourceRoot,
          content_digest: `standalone-fixture:${index}`, trust: "verified", access: "read_only" });
      } finally { store.close(); }
    },
    verifyArtifact: async standaloneRoot => {
      const standalonePaths = craftPaths(standaloneRoot);
      let promoted: JsonObject | undefined;
      let calls = new Set<string>();
      let reviewReasons: string[] = [];
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const store = await new CraftStore(standalonePaths).open();
        try {
          promoted = store.list("knowledge_claim", 100, claim => claim.status === "candidate").find(claim =>
            store.list("knowledge_claim_support", 1_000, support => support.claim_id === claim.id).length >= 2);
          reviewReasons = promoted ? store.list("knowledge_auto_review", 100, item => item.claim_id === promoted!.id)
            .flatMap(item => Array.isArray(item.reasons) ? item.reasons.map(String) : []) : [];
          calls = new Set(store.list("trace_event", 10_000, event => ["craft_knowledge_source_list", "craft_knowledge_source_ingest"].includes(String(event.operation_id)))
            .map(event => String(event.operation_id)));
        } finally { store.close(); }
        if (promoted && calls.size === 1) break;
        await delay(100);
      }
      assert(promoted, "Context Knowledge worker must generate a supported candidate from two independent verified Sources");
      assert(reviewReasons.includes("independent_effectiveness_evaluation_required"),
        "Context Knowledge worker must refuse promotion without an independent held-out effectiveness run");
      assert.deepEqual(calls, new Set(["craft_knowledge_source_ingest"]), "Context Knowledge ingestion must be traced");
      assert(existsSync(standalonePaths.knowledgeDatabaseFile), "Context Knowledge records must persist under the configured .craft_data root");
      assert(isUnder(join(projectStorageDirectory(standalonePaths, standaloneKnowledgeProject), "knowledge", "md"), (promoted!.content_ref as JsonObject | undefined)?.path),
        "Project-scoped Context Knowledge content must remain under shared project storage");
    },
    cleanup: async () => { await rm(standaloneKnowledgeProject, { recursive: true, force: true }); },
  };
  await verifyContextWorker("knowledge", ["craft_knowledge_source_ingest"], [], standaloneKnowledgeProbe);

  const standaloneExperienceProject = await mkdtemp(join(tmpdir(), "craft-standalone-experience-project-"));
  const standaloneExperienceState = join(tmpdir(), `craft-standalone-experience-provider-${process.pid}-${Date.now()}.json`);
  const standaloneExperienceProbe: ContextWorkerProbe = {
    seed: async standaloneRoot => {
      await mkdir(standaloneExperienceProject, { recursive: true });
      await writeFile(join(standaloneExperienceProject, "sentinel.txt"), "standalone candidate marker");
      await writeFile(join(standaloneExperienceProject, "held-out-sentinel.txt"), "standalone held-out marker");
      await writeFile(standaloneExperienceState, JSON.stringify({ calls: 0 }));
      const standalonePaths = craftPaths(standaloneRoot);
      const settings = defaultSettings(standalonePaths);
      settings.models = [{ id: "local-e2e", name: "local-e2e", protocol: "openai-compatible", baseUrl: "http://craft-e2e.invalid/v1",
        model: "local-e2e-model", apiKeyEnv: "CRAFT_LEARNING_E2E_API_KEY", supportsTools: false }];
      await writeFile(standalonePaths.settingsFile, JSON.stringify(settings));
      const store = await new CraftStore(standalonePaths).open();
      try {
        const service = new CraftService(store);
        const context = await service.contextOpen({ project_root: standaloneExperienceProject, query: "verified standalone scenario", include_codebase: false });
        const receiptId = String((context.receipt as JsonObject).id);
        const project = projectIdentityFromRoot(standaloneExperienceProject).canonical_scope as JsonObject;
        for (const [index, taskId] of ["standalone-task-one", "standalone-task-two"].entries()) {
          const result = service.learningCycleFinalize({ host: "mcp_host", session_id: `standalone-session-${index + 1}`, task_id: taskId,
            turn_id: `turn-${taskId}`, context_receipt_id: receiptId,
            verified: true, verification_outcome: "passed", verification_ref: `standalone:${taskId}`, scenario_key: "standalone-auto" });
          assert.equal(result.status, taskId.endsWith("two") ? "candidate_request" : "observed");
        }
        const scenarioDirectory = join(ensureProjectStorageDirectory(standalonePaths, standaloneExperienceProject), "experience");
        await mkdir(scenarioDirectory, { recursive: true });
        await writeFile(join(scenarioDirectory, "experience-scenarios.json"),
          JSON.stringify(scenarioCatalog(standaloneExperienceProject, "held-out-sentinel.txt", "standalone-auto")));
      } finally { store.close(); }
    },
    environment: { CRAFT_LEARNING_E2E_PROVIDER_STATE: standaloneExperienceState, CRAFT_LEARNING_E2E_WORKFLOWS: JSON.stringify([generatedWorkflow]) },
    verifyArtifact: async standaloneRoot => {
      const standalonePaths = craftPaths(standaloneRoot);
      let procedure: JsonObject | undefined;
      let stages = new Set<string>();
      let runCount = 0;
      let calls = new Set<string>();
      const expected = ["craft_experience_procedure_submit", "craft_experience_learning_evaluation_dispatch", "craft_experience_learning_evaluation_run"];
      for (let attempt = 0; attempt < 300; attempt += 1) {
        const store = await new CraftStore(standalonePaths).open();
        try {
          procedure = store.list("experience_procedure", 100, item => item.title === generatedWorkflow.name && item.lifecycle === "candidate" && item.routeable === false)[0];
          const evidence = store.list("evidence", 100, item => typeof (item.metadata as JsonObject | undefined)?.experience_evaluation_dispatch_id === "string");
          stages = new Set(evidence.map(item => String((item.metadata as JsonObject).stage)));
          runCount = store.list("workflow_run", 100, item => typeof item.evaluator_dispatch_id === "string").length;
          calls = new Set(store.list("trace_event", 10_000, event => expected.includes(String(event.operation_id))).map(event => String(event.operation_id)));
        } finally { store.close(); }
          if (procedure && stages.size === 1 && stages.has("shadow") && runCount === 1 && calls.size === expected.length) break;
        await delay(100);
      }
      assert(procedure, "Context Experience worker must submit and retain a generated Workflow candidate");
      assert.deepEqual(stages, new Set(["shadow"]), "Context Experience must await a trusted held-out report before progressing");
      assert.equal(runCount, 1, "Context Experience may run Shadow before independent evaluation");
      assert.deepEqual(calls, new Set(expected), "Context Experience ticket, distillation, submission and evaluation calls must be traced");
      assert.equal(Number((JSON.parse(await readFile(standaloneExperienceState, "utf8")) as JsonObject).calls), 1,
        "Context Experience must send one bounded provider request to the local model fixture");
      assert(isUnder(join(projectStorageDirectory(standalonePaths, standaloneExperienceProject), "experience", "md"), (procedure!.content_ref as JsonObject | undefined)?.path),
        "Project-scoped Context Experience review content must remain under shared project storage");
      assert(isUnder(join(projectStorageDirectory(standalonePaths, standaloneExperienceProject), "experience", "graph"), (procedure!.definition_ref as JsonObject | undefined)?.path),
        "Project-scoped Context Experience definitions must remain under shared project storage");
      const releaseStore = await new CraftStore(standalonePaths).open();
      try { assert.equal(releaseStore.find("experience_release", String(procedure!.id)), null,
        "a candidate without trusted held-out Evidence must never publish a release"); }
      finally { releaseStore.close(); }
    },
    cleanup: async () => { await Promise.all([rm(standaloneExperienceProject, { recursive: true, force: true }), rm(standaloneExperienceState, { force: true })]); },
  };
  await verifyContextWorker("experience", ["craft_experience_procedure_submit", "craft_experience_learning_evaluation_dispatch",
    "craft_experience_learning_evaluation_run"], [], standaloneExperienceProbe);
  process.stdout.write("Context Hook queued Memory evidence; the packaged Context worker promoted it across project and global tiers, generated a supported Knowledge candidate pending independent effectiveness evidence, and retained an Experience Workflow candidate at the trusted Held-out gate.\n");
} finally {
  if (child && child.exitCode === null) {
    child.stdin.end();
    const stopped = await Promise.race([childClosed!.then(() => true), delay(5_000).then(() => false)]);
    if (!stopped) { child.kill("SIGKILL"); await childClosed; }
  }
  if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
  else process.env.NODE_OPTIONS = previousNodeOptions;
  if (previousLearningApiKey === undefined) delete process.env.CRAFT_LEARNING_E2E_API_KEY;
  else process.env.CRAFT_LEARNING_E2E_API_KEY = previousLearningApiKey;
  ownedRuntime?.close();
  await Promise.all([rm(dataRoot, { recursive: true, force: true }), rm(projectRoot, { recursive: true, force: true })]);
}
