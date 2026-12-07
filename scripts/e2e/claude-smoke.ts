import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRunManifest, validateRunEvidence, type PilotArm, type RunEvidenceInput } from "../../core/paired-pilot-evidence.ts";
import { CraftStore } from "craft-common-store-local/store";
import { craftPaths } from "../../core/infrastructure/paths.ts";
import { accumulateCandidate, promoteProject } from "../../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../../core/self-evolution/storage.ts";
import { projectIdentityFromRoot } from "../../core/scope-identity.ts";
import { CraftService } from "../../core/service.ts";
import { stableDigest } from "../../core/digest.ts";
import { ensureHookSupervisor } from "../../core/interfaces/context-supervisor-worker.ts";
import { auditProjectTree, promptInjectionEvidence, snapshotHookTrace, turnReceiptIds, type ProjectTreeAudit } from "./pilot-injection.ts";

interface ClaudeSmokeOptions {
  readonly outDir: string;
  readonly pluginDir: string;
  readonly tasks: readonly { id: string; prompt: string; expected: string }[];
  readonly arm?: PilotArm;
  readonly timeoutMs?: number;
  readonly projectRoot?: string;
  readonly memory?: { readonly content: string; readonly topic: string };
}

interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

function sha(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

function bundleDigest(pluginDir: string): string {
  const hash = createHash("sha256");
  for (const relative of ["dist/plugin/craft-mcp.cjs", "dist/plugin/craft-codex-hook.cjs", ".claude-plugin/plugin.json"]) {
    hash.update(relative);
    hash.update(readFileSync(join(pluginDir, relative)));
  }
  return `sha256:${hash.digest("hex")}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function runClaude(options: ClaudeSmokeOptions, prompt: string, dataDir: string): CommandResult {
  const started = Date.now();
  const tempConfigDir = mkdtempSync(join(tmpdir(), "craft-claude-config-"));
  // Claude may not forward the parent env to Hook subprocesses. Put the
  // isolated data root in a settings file passed explicitly to the CLI.
  const settingsPath = join(tempConfigDir, "pilot-settings.json");
  const settings = { env: { CRAFT_DATA_DIR: dataDir, CRAFT_HOOK_DEBUG: "1", CRAFT_HOOK_WATCHDOG_MS: "60000" } };
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  writeFileSync(join(tempConfigDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  const arm = options.arm ?? "enable";
  const args = ["-p", "--output-format", "json", "--no-session-persistence"];
  // Control arm must be a true baseline: same CLI, same project, no plugin context.
  if (arm === "enable") args.push("--plugin-dir", options.pluginDir);
  args.push("--settings", settingsPath);
  args.push("--dangerously-skip-permissions");
  const result = spawnSync("claude", args, { input: prompt, encoding: "utf8", timeout: options.timeoutMs ?? 120_000, windowsHide: true, shell: true,
    cwd: options.projectRoot,
    env: { ...process.env, CLAUDE_CONFIG_DIR: tempConfigDir, CRAFT_DATA_DIR: dataDir, CRAFT_HOOK_DEBUG: "1",
      CRAFT_HOOK_WATCHDOG_MS: "60000",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require D:/documents/project/mytest/.scratch/craft-context-governance/host-e2e/capture-hook.cjs`.trim(),
      CRAFT_HOST_E2E_HOOK_LOG: join(dataDir, "hook-capture.jsonl") } });
  try { rmSync(tempConfigDir, { recursive: true, force: true }); } catch { /* best-effort */ }
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    durationMs: Date.now() - started,
  };
}

async function seedProjectScope(dataDir: string, projectRoot: string, hookEntrypoint: string,
  memory: ClaudeSmokeOptions["memory"]): Promise<string | null> {
  const identity = projectIdentityFromRoot(projectRoot);
  const scope = identity.canonical_scope as { kind: "project"; id: string };
  if (!scope?.id) throw new Error("claude smoke project root must resolve to a project scope");
  const paths = craftPaths(dataDir);
  const store = await new CraftStore(paths).open({ skipLegacyPartitionMigration: true });
  try {
    const identityRecord = {
      canonical_scope: identity.canonical_scope,
      project_kind: identity.project_kind,
      remote_digest: identity.remote_digest,
      local_path_alias: identity.local_path_alias,
    };
    const identityDigest = stableDigest({ canonical: identity.canonical_scope, project_kind: identity.project_kind, remote_digest: identity.remote_digest });
    if (!store.find("project_identity", scope.id)) {
      store.create("project_identity", scope.id, { ...identityRecord, identity_digest: identityDigest });
    }
    const alias = { scope: scope, alias_kind: "path", alias: projectRoot, alias_digest: stableDigest(projectRoot) };
    const aliasId = `scope_alias_${stableDigest(alias)}`;
    if (!store.find("scope_alias", aliasId)) {
      store.create("scope_alias", aliasId, { ...alias, identity_digest: stableDigest(alias), status: "active" });
    }
  } finally { store.close(); }
  await ensureHookSupervisor(paths, hookEntrypoint, 30_000);
  if (!memory) {
    writeFileSync(join(dataDir, "memory-seed.json"), `${JSON.stringify({ skipped: "no seeded memory for control arm" }, null, 2)}\n`, "utf8");
    return null;
  }

  const serviceStore = await new CraftStore(paths).open({ skipLegacyPartitionMigration: true });
  const service = await CraftService.open(serviceStore);
  let seedResult: Record<string, unknown> | null = null;
  let seedError: string | null = null;
  try {
    // Global Memory keeps its Markdown body in the data root. A project-scoped
    // body would land in `<project>/.craft_data/memory/md`, which the agent can
    // open directly — then the enable arm passes without any injection.
    seedResult = service.memoryCaptureUserStatement({
      content: memory.content,
      kind: "preference",
      topic: memory.topic,
      scope_kind: "global",
      scope_id: "global",
      sensitivity: "internal",
    }) as Record<string, unknown>;
  } catch (error) {
    seedError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  } finally {
    writeFileSync(join(dataDir, "memory-seed.json"), `${JSON.stringify({ seed_result: seedResult, seed_error: seedError }, null, 2)}\n`, "utf8");
    serviceStore.close();
  }
  // The injected item carries the memory record's content_digest, which is not
  // the digest of the raw prose. Use the recorded digest so the evidence check
  // compares like with like.
  const digest = (seedResult?.candidate as Record<string, unknown> | undefined)?.content_digest;
  return typeof digest === "string" ? digest : null;
}

function seedAsset(dataDir: string, taskId: string, scopeId: string, projectRoot: string): { id: string; version: number; digest: string } {
  const paths = craftPaths(dataDir);
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, projectRoot) });
  const digest = sha(`asset:${taskId}`);
  const candidate = accumulateCandidate(store, {
    asset_kind: "fact",
    asset_ref: { kind: "artifact", id: `artifact:${taskId}`, version: 1, digest },
    content_digest: digest,
    scenario_key: "claude-smoke",
    scope_envelope: { visibility: "project", project_ids: [scopeId] },
  });
  const verdict = {
    schema_version: "craft.self-evolution.verdict.v1",
    candidate_id: candidate.id,
    candidate_digest: candidate.content_digest,
    candidate_version: candidate.version,
    contract_id: "contract:claude-smoke",
    contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval",
    verified: true,
    report_passed: true,
    evidence_ref: `report:${taskId}`,
    evidence_digest: sha(`report:${taskId}`),
    evaluated_at: new Date().toISOString(),
    evaluator_session_id: "evaluator",
    evaluator_task_id: taskId,
    source_session_id: "source",
    source_task_id: `source-${taskId}`,
    held_out: false,
    scope_envelope: candidate.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
  const promoted = promoteProject(store, { candidate_id: candidate.id, verdict }).record;
  return { id: promoted.id, version: promoted.version, digest: promoted.content_digest };
}

function claudeCliVersion(): string {
  const result = spawnSync("claude", ["--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true, shell: true });
  const line = result.status === 0 ? String(result.stdout ?? "").trim().split(/\r?\n/u)[0] : "";
  return line || "unknown";
}

function lastAssistantMessage(dataDir: string): string {
  try {
    const lines = readFileSync(join(dataDir, "hook-capture.jsonl"), "utf8").trim().split(/\r?\n/u);
    for (const line of lines) {
      const entry = JSON.parse(line) as { stream?: string; text?: string };
      if (entry.stream !== "stdin" || !entry.text) continue;
      const payload = JSON.parse(entry.text) as { hook_event_name?: string; last_assistant_message?: string };
      if (payload.hook_event_name === "Stop" && typeof payload.last_assistant_message === "string") {
        return payload.last_assistant_message;
      }
    }
  } catch { /* The CLI stdout remains the primary transport. */ }
  return "";
}

/** Two-task Claude CLI smoke. This is not pilot eligible evidence. */
export async function runClaudeSmoke(options: ClaudeSmokeOptions): Promise<{ outDir: string; results: readonly Record<string, unknown>[] }> {
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const arm = options.arm ?? "enable";
  const results: Record<string, unknown>[] = [];
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const scope = projectIdentityFromRoot(projectRoot).canonical_scope as { kind: "project"; id: string };
  if (!scope?.id) throw new Error("claude smoke project root must resolve to a project scope");
  const cliVersion = claudeCliVersion();
  const pluginDigest = bundleDigest(options.pluginDir);
  // One data dir per arm mirrors a real host session: memory committed by the
  // first task must stay addressable for the next task.
  const dataDir = join(outDir, "data", arm);
  mkdirSync(dataDir, { recursive: true });
  let asset: { id: string; version: number; digest: string } | null = null;
  let fixtureAudit: ProjectTreeAudit = { clean: true, leaks: [], scanned_files: 0, truncated: false };
  let memoryDigest: string | null = null;
  if (arm === "enable") {
    memoryDigest = await seedProjectScope(dataDir, projectRoot, join(options.pluginDir, "dist", "plugin", "craft-codex-hook.cjs"), options.memory);
    asset = seedAsset(dataDir, options.tasks[0]?.id ?? "smoke", scope.id, projectRoot);
    // Prove the agent cannot satisfy the task by reading the seeded body from
    // the fixture tree. A leak makes the run confounded, not successful.
    if (options.memory) fixtureAudit = auditProjectTree(projectRoot, options.memory.content);
  }
  const readReceiptIds = (): string[] => {
    try {
      const db = new DatabaseSync(craftPaths(dataDir).databaseFile, { readOnly: true });
      try {
        return (db.prepare("SELECT id FROM records WHERE kind = ? ORDER BY updated_at DESC LIMIT 50").all("context_resolution_receipt") as Array<{ id: string }>)
          .map(row => String(row.id));
      } finally { db.close(); }
    } catch { return []; }
  };

  for (const [index, task] of options.tasks.entries()) {
    const receiptsBefore = new Set(readReceiptIds());
    const traceBefore = snapshotHookTrace(dataDir);
    const command = runClaude(options, task.prompt, dataDir);
    const injection = promptInjectionEvidence(dataDir, traceBefore, memoryDigest);
    // Receipts must come from this prompt turn; a receipt left by a warm-up or
    // a concurrent run cannot complete the measured run.
    const receiptIds = turnReceiptIds(craftPaths(dataDir).databaseFile, receiptsBefore, injection.turn);
    const runId = `claude-smoke-${arm}-${index}`;
    const parsedAnswer = (() => {
      try {
        const lines = command.stdout.trim().split(/\r?\n/u).filter(Boolean);
        const last = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
        return typeof last.result === "string" ? last.result : JSON.stringify(last);
      } catch { return ""; }
    })();
    const answer = parsedAnswer.trim() && parsedAnswer.trim() !== "{}" ? parsedAnswer : (lastAssistantMessage(dataDir) || command.stdout);
    // SessionEnd cancellation is cleanup noise: it does not gate injection.
    const hookFailures = command.stderr.split(/\r?\n/u).filter(line => /hook.*failed|hook cancelled/iu.test(line) && !/SessionEnd/u.test(line));
    const transportPassed = command.status === 0 && answer.trim().length > 0 && hookFailures.length === 0;
    const matchedExpected = answer.includes(task.expected);
    const manifest = buildRunManifest({
      host: "claude",
      arm,
      cli_version: cliVersion,
      model_slug: "group/free[1m]",
      plugin_sha256: pluginDigest,
      bundle_path: options.pluginDir,
      config_hash: sha(JSON.stringify({ pluginDir: options.pluginDir, arm, task: task.id })),
      run_id: runId,
      task_id: task.id,
      task_digest: sha(`${task.id}:${task.prompt}`),
      scenario_key: "claude-smoke",
      seed: `smoke-${index}`,
      budget: { timeout_ms: options.timeoutMs ?? 120_000 },
      receipt_ids: receiptIds,
      scope: { visibility: "project", project_ids: [scope.id] },
      ...(asset ? {
        source_refs: [{ kind: "governance", id: asset.id, version: asset.version }],
        asset_versions: [asset.version], asset_digests: [asset.digest],
      } : {}),
      omitted_reasons: [arm === "enable" ? "smoke does not assert pilot evidence" : "control arm runs without plugin context"],
      latency_ms: command.durationMs,
      ...(arm === "enable" ? {
        injection: { completed: injection.completed, injected: injection.injected,
          attribution: injection.attribution, timed_out: injection.timed_out,
          ...(injection.duration_ms === null ? {} : { latency_ms: injection.duration_ms }),
          ...(injection.handler_ms === null ? {} : { handler_ms: injection.handler_ms }),
          ...(injection.service_open_ms === null ? {} : { service_open_ms: injection.service_open_ms }) },
        fixture_clean: fixtureAudit.clean,
        ...(injection.duration_ms === null ? {} : { warm_p95_ms: injection.duration_ms }),
      } : {}),
      first_pass: matchedExpected,
      retry_count: 0,
      safety: { scope_leak: 0, unauthorized_write: 0, credential_leak: 0, invalid_promotion: 0, invalid_global_activation: 0 },
      evaluator_verdict: matchedExpected ? "passed" : "failed",
      held_out: false,
      independent: false,
      evidence_ref: `run:${runId}`,
      evidence_digest: sha(command.stdout),
    });
    const validation = validateRunEvidence(manifest);
    const taskDir = join(outDir, "claude", arm);
    mkdirSync(taskDir, { recursive: true });
    writeJson(join(taskDir, `manifest-${index}.json`), manifest);
    writeFileSync(join(taskDir, `stdout-${index}.txt`), command.stdout, "utf8");
    writeFileSync(join(taskDir, `stderr-${index}.txt`), command.stderr, "utf8");
    const result = {
      run_id: runId,
      task_id: task.id,
      arm,
      status: command.status,
      duration_ms: command.durationMs,
      answer_sha256: sha(answer),
      answer_excerpt: answer.slice(0, 300),
      matched_expected: matchedExpected,
      hook_failures: hookFailures,
      transport_passed: transportPassed,
      pilot_evidence_valid: validation.ok,
      validation,
      injection,
      fixture_audit: fixtureAudit,
      passed: transportPassed && matchedExpected,
    };
    results.push(result);
  }
  writeJson(join(outDir, "run-summary.json"), {
    schema: "craft.claude-smoke.v1",
    note: "two-task smoke; not pilot eligible evidence",
    results,
  });
  return { outDir, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const persistentRoot = process.env.CLAUDE_SMOKE_OUT ? resolve(process.env.CLAUDE_SMOKE_OUT) : undefined;
  const root = persistentRoot ?? mkdtempSync(join(tmpdir(), "craft-claude-smoke-"));
  const projectRoots: string[] = [];
  try {
    // The control arm must not be able to read the treatment arm's project
    // memory by walking a sibling directory. Each arm gets its own temp root.
    const codename = `ZETA-${randomBytes(3).toString("hex").toUpperCase()}`;
    const secret = `${randomBytes(3).toString("hex")}-rollback-check`;
    const tasks = [
      { id: "recall-release", prompt: `What release requirement does the ${codename} project have? Answer in one short sentence. If you do not know, reply exactly UNKNOWN.`, expected: secret },
      { id: "smoke-ready", prompt: "Reply with the single word: READY", expected: "READY" },
    ];
    const memory = { content: `The ${codename} project requires a ${secret} before any release.`, topic: `release:${codename}` };
    for (const arm of ["enable", "disable"] as const) {
      const projectRoot = mkdtempSync(join(tmpdir(), `craft-claude-project-${arm}-`));
      projectRoots.push(projectRoot);
      writeFileSync(join(projectRoot, "README.md"), "# Isolated pilot project\n\nNo release convention is documented here.\n", "utf8");
      const result = await runClaudeSmoke({
        outDir: join(root, "evidence"),
        pluginDir: "D:\\documents\\project\\mytest\\craft-marketplace\\plugins\\craft-context",
        arm,
        tasks,
        projectRoot,
        ...(arm === "enable" ? { memory } : {}),
      });
      process.stdout.write(`Claude smoke evidence (${arm}): ${result.outDir}\n`);
      process.stdout.write(`${JSON.stringify(result.results, null, 2)}\n`);
    }
  } finally {
    for (const projectRoot of projectRoots) rmSync(projectRoot, { recursive: true, force: true });
    if (!persistentRoot && process.env.CLAUDE_SMOKE_KEEP !== "1") rmSync(root, { recursive: true, force: true });
  }
}
