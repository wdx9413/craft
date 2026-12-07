import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildRunManifest, validateRunEvidence, type PilotArm } from "../../core/paired-pilot-evidence.ts";
import { CraftStore } from "craft-common-store-local/store";
import { craftPaths } from "../../core/infrastructure/paths.ts";
import { accumulateCandidate, promoteProject } from "../../core/self-evolution/governance.ts";
import { FileGovernanceStore, projectGovernancePath } from "../../core/self-evolution/storage.ts";
import { projectIdentityFromRoot } from "../../core/scope-identity.ts";
import { CraftService } from "../../core/service.ts";
import { stableDigest } from "../../core/digest.ts";
import { ensureHookSupervisor } from "../../core/interfaces/context-supervisor-worker.ts";
import { auditProjectTree, promptInjectionEvidence, snapshotHookTrace, turnReceiptIds, type ProjectTreeAudit } from "./pilot-injection.ts";

interface CodexSmokeOptions {
  readonly outDir: string;
  readonly pluginDir: string;
  readonly tasks: readonly { id: string; prompt: string; expected: string }[];
  readonly arm?: PilotArm;
  readonly timeoutMs?: number;
  readonly projectRoot?: string;
  readonly memory?: { readonly content: string; readonly topic: string };
  /** Coding pilots need shell/file writes; the read-only smoke does not. */
  readonly write?: boolean;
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
  for (const relative of ["dist/plugin/craft-mcp.cjs", "dist/plugin/craft-codex-hook.cjs", ".codex-plugin/plugin.json"]) {
    hash.update(relative);
    hash.update(readFileSync(join(pluginDir, relative)));
  }
  return `sha256:${hash.digest("hex")}`;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/**
 * Resolve the vendored native executable. On this machine the PATH shim goes
 * through cmd.exe, which triggers Codex's N1 simulation instead of a real run.
 */
function codexExecutable(): string {
  if (process.env.CODEX_EXECUTABLE) return process.env.CODEX_EXECUTABLE;
  if (process.platform === "win32") {
    const candidate = join(dirname(process.execPath), "node_modules", "@openai", "codex", "node_modules", "@openai",
      "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe");
    if (existsSync(candidate)) return candidate;
  }
  return "codex";
}

function run(command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; cwd?: string; input?: string; timeout?: number; shell?: boolean } = {}): CommandResult {
  const started = Date.now();
  const result = spawnSync(command, args, {
    input: options.input, encoding: "utf8", timeout: options.timeout ?? 120_000, windowsHide: true, shell: options.shell ?? true,
    cwd: options.cwd, env: options.env ?? process.env,
  });
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "", durationMs: Date.now() - started };
}

function codexVersion(env: NodeJS.ProcessEnv, executable: string): string {
  const result = run(executable, ["--version"], { env, timeout: 15_000, shell: false });
  const line = result.status === 0 ? result.stdout.trim().split(/\r?\n/u)[0] : "";
  return line || "unknown";
}

function setupCodexHome(outDir: string, pluginDir: string, arm: PilotArm, dataDir: string): string {
  const root = join(outDir, "codex-home", arm);
  mkdirSync(root, { recursive: true });
  // This Codex build simulates a host failure when given a minimal custom
  // provider config. Reuse the real provider/catalog configuration, but keep
  // hooks and state isolated in this temporary home.
  const sourceHome = process.env.CODEX_REAL_HOME ?? join(homedir(), ".codex");
  for (const name of ["config.toml", "magpie-models.json", "installation_id"]) {
    copyFileSync(join(sourceHome, name), join(root, name));
  }
  if (arm === "enable") {
    // Register the packaged hook directly. `codex plugin add` is unavailable in
    // this environment, and a direct CODEX_HOME hook keeps the control arm clean.
    const hook = join(pluginDir, "dist", "plugin", "craft-codex-hook.cjs");
    // Codex does not forward the parent env to Hook subprocesses. A launcher
    // passes the isolated data root explicitly without relying on shell syntax.
    const launcher = join(root, "hook-launcher.cjs");
    writeFileSync(launcher, `const { spawnSync } = require("node:child_process");
const result = spawnSync(process.execPath, [${JSON.stringify(hook)}, "--member", "context", "--host", "codex"], {
  stdio: "inherit",
  env: { ...process.env, CRAFT_DATA_DIR: ${JSON.stringify(dataDir)}, CRAFT_HOOK_DEBUG: "1" },
});
process.exit(result.status ?? 0);
`, "utf8");
    const command = `node "${launcher.replaceAll("\\", "/")}"`;
    writeJson(join(root, "hooks.json"), {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command, timeout: 10 }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout: 20, additionalContextLimit: 400 }] }],
        Stop: [{ hooks: [{ type: "command", command, timeout: 10 }] }],
        SessionEnd: [{ hooks: [{ type: "command", command, timeout: 5 }] }],
      },
    });
  }
  return root;
}

async function seedProjectScope(dataDir: string, projectRoot: string, hookEntrypoint: string,
  memory: CodexSmokeOptions["memory"]): Promise<string | null> {
  const identity = projectIdentityFromRoot(projectRoot);
  const scope = identity.canonical_scope as { kind: "project"; id: string };
  if (!scope?.id) throw new Error("codex smoke project root must resolve to a project scope");
  const paths = craftPaths(dataDir);
  const store = await new CraftStore(paths).open({ skipLegacyPartitionMigration: true });
  try {
    const identityDigest = stableDigest({ canonical: identity.canonical_scope, project_kind: identity.project_kind, remote_digest: identity.remote_digest });
    if (!store.find("project_identity", scope.id)) {
      store.create("project_identity", scope.id, { canonical_scope: identity.canonical_scope, project_kind: identity.project_kind,
        remote_digest: identity.remote_digest, local_path_alias: identity.local_path_alias, identity_digest: identityDigest });
    }
    const alias = { scope, alias_kind: "path", alias: projectRoot, alias_digest: stableDigest(projectRoot) };
    const aliasId = `scope_alias_${stableDigest(alias)}`;
    if (!store.find("scope_alias", aliasId)) store.create("scope_alias", aliasId, { ...alias, identity_digest: stableDigest(alias), status: "active" });
  } finally { store.close(); }
  await ensureHookSupervisor(paths, hookEntrypoint, 30_000);
  if (!memory) {
    writeFileSync(join(dataDir, "memory-seed.json"), `${JSON.stringify({ skipped: "no seeded memory requested" }, null, 2)}\n`, "utf8");
    return null;
  }
  const serviceStore = await new CraftStore(paths).open({ skipLegacyPartitionMigration: true });
  const service = await CraftService.open(serviceStore);
  let seedResult: Record<string, unknown> | null = null;
  let seedError: string | null = null;
  try {
    // Global scope keeps the Markdown body out of the fixture tree; a
    // project-scoped body would be readable directly by the agent.
    seedResult = service.memoryCaptureUserStatement({ content: memory.content, kind: "preference", topic: memory.topic,
      scope_kind: "global", scope_id: "global", sensitivity: "internal" }) as Record<string, unknown>;
  } catch (error) {
    seedError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  } finally {
    writeFileSync(join(dataDir, "memory-seed.json"), `${JSON.stringify({ seed_result: seedResult, seed_error: seedError }, null, 2)}\n`, "utf8");
    serviceStore.close();
  }
  const digest = (seedResult?.candidate as Record<string, unknown> | undefined)?.content_digest;
  return typeof digest === "string" ? digest : null;
}

function seedAsset(dataDir: string, taskId: string, scopeId: string, projectRoot: string): { id: string; version: number; digest: string } {
  const paths = craftPaths(dataDir);
  const store = new FileGovernanceStore({ filePath: projectGovernancePath(paths, projectRoot) });
  const digest = sha(`asset:${taskId}`);
  const candidate = accumulateCandidate(store, {
    asset_kind: "fact", asset_ref: { kind: "artifact", id: `artifact:${taskId}`, version: 1, digest },
    content_digest: digest, scenario_key: "codex-smoke",
    scope_envelope: { visibility: "project", project_ids: [scopeId] },
  });
  const verdict = {
    schema_version: "craft.self-evolution.verdict.v1", candidate_id: candidate.id, candidate_digest: candidate.content_digest,
    candidate_version: candidate.version, contract_id: "contract:codex-smoke", contract_version: "craft.self-evolution.contract.v1",
    verifier: "craft-eval", verified: true, report_passed: true, evidence_ref: `report:${taskId}`, evidence_digest: sha(`report:${taskId}`),
    evaluated_at: new Date().toISOString(), evaluator_session_id: "evaluator", evaluator_task_id: taskId,
    source_session_id: "source", source_task_id: `source-${taskId}`, held_out: false, scope_envelope: candidate.scope_envelope,
    gates: { scope_leak_count: 0, unsupported_claim_rate_max: 0 },
  };
  const promoted = promoteProject(store, { candidate_id: candidate.id, verdict }).record;
  return { id: promoted.id, version: promoted.version, digest: promoted.content_digest };
}

function extractAnswer(stdout: string): string {
  const messages: string[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const item = event.item as Record<string, unknown> | undefined;
      if (item && (item.type === "agent_message" || item.type === "assistant_message")) {
        const text = typeof item.text === "string" ? item.text : typeof item.message === "string" ? item.message : "";
        if (text) messages.push(text);
      }
    } catch { /* Non-JSON progress lines are ignored. */ }
  }
  return messages.length ? messages.join("\n") : stdout;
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
  } catch { /* The CLI JSON stream remains the primary transport. */ }
  return "";
}

/** Two-task Codex CLI smoke. Not pilot eligible evidence. */
export async function runCodexSmoke(options: CodexSmokeOptions): Promise<{ outDir: string; results: readonly Record<string, unknown>[] }> {
  const outDir = resolve(options.outDir);
  mkdirSync(outDir, { recursive: true });
  const arm = options.arm ?? "enable";
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const scope = projectIdentityFromRoot(projectRoot).canonical_scope as { kind: "project"; id: string };
  if (!scope?.id) throw new Error("codex smoke project root must resolve to a project scope");
  const dataDir = join(outDir, "data", arm);
  mkdirSync(dataDir, { recursive: true });
  const codexHome = setupCodexHome(outDir, options.pluginDir, arm, dataDir);
  const env = { ...process.env, CODEX_HOME: codexHome, CRAFT_DATA_DIR: dataDir, CRAFT_HOOK_DEBUG: "1",
    CRAFT_HOOK_WATCHDOG_MS: "60000",
    CRAFT_HOST_E2E_HOOK_LOG: join(dataDir, "hook-capture.jsonl"),
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require D:/documents/project/mytest/.scratch/craft-context-governance/host-e2e/capture-hook.cjs`.trim() };
  const cliVersion = codexVersion(env, codexExecutable());
  const pluginDigest = bundleDigest(options.pluginDir);
  let asset: { id: string; version: number; digest: string } | null = null;
  let fixtureAudit: ProjectTreeAudit = { clean: true, leaks: [], scanned_files: 0, truncated: false };
  let memoryDigest: string | null = null;
  if (arm === "enable") {
    memoryDigest = await seedProjectScope(dataDir, projectRoot, join(options.pluginDir, "dist", "plugin", "craft-codex-hook.cjs"), options.memory);
    asset = seedAsset(dataDir, options.tasks[0]?.id ?? "smoke", scope.id, projectRoot);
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
  const results: Record<string, unknown>[] = [];
  for (const [index, task] of options.tasks.entries()) {
    const before = new Set(readReceiptIds());
    const traceBefore = snapshotHookTrace(dataDir);
    const command = run(codexExecutable(), ["exec", "--json", "--dangerously-bypass-hook-trust", "--skip-git-repo-check",
      ...(options.write === true ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--sandbox", "workspace-write"]),
      "--ephemeral", "--color", "never", "-m", "group/free",
      "-c", "model_reasoning_effort=minimal", "-"], { env, cwd: projectRoot, input: task.prompt, timeout: options.timeoutMs ?? 180_000, shell: false });
    const injection = promptInjectionEvidence(dataDir, traceBefore, memoryDigest);
    // Bind receipts to the same prompt turn as the injection evidence.
    const receiptIds = turnReceiptIds(craftPaths(dataDir).databaseFile, before, injection.turn);
    const parsedAnswer = extractAnswer(command.stdout);
    const answer = parsedAnswer.trim() ? parsedAnswer : lastAssistantMessage(dataDir);
    const hookFailures = command.stderr.split(/\r?\n/u).filter(line => /hook.*failed|hook cancelled/iu.test(line));
    const transportPassed = command.status === 0 && answer.trim().length > 0 && hookFailures.length === 0;
    const matchedExpected = answer.includes(task.expected);
    const runId = `codex-smoke-${arm}-${index}`;
    const manifest = buildRunManifest({
      host: "codex", arm, cli_version: cliVersion, model_slug: "group/free", plugin_sha256: pluginDigest,
      bundle_path: options.pluginDir, config_hash: sha(JSON.stringify({ codexHome, arm, task: task.id })),
      run_id: runId, task_id: task.id, task_digest: sha(`${task.id}:${task.prompt}`), scenario_key: "codex-smoke",
      seed: `smoke-${index}`, budget: { timeout_ms: options.timeoutMs ?? 180_000 }, receipt_ids: receiptIds,
      scope: { visibility: "project", project_ids: [scope.id] },
      ...(asset ? { source_refs: [{ kind: "governance", id: asset.id, version: asset.version }],
        asset_versions: [asset.version], asset_digests: [asset.digest] } : {}),
      omitted_reasons: [arm === "enable" ? "smoke does not assert pilot evidence" : "control arm runs without plugin context"],
      latency_ms: command.durationMs, first_pass: matchedExpected, retry_count: 0,
      ...(arm === "enable" ? {
        injection: { completed: injection.completed, injected: injection.injected,
          attribution: injection.attribution, timed_out: injection.timed_out,
          ...(injection.duration_ms === null ? {} : { latency_ms: injection.duration_ms }),
          ...(injection.handler_ms === null ? {} : { handler_ms: injection.handler_ms }),
          ...(injection.service_open_ms === null ? {} : { service_open_ms: injection.service_open_ms }) },
        fixture_clean: fixtureAudit.clean,
        ...(injection.duration_ms === null ? {} : { warm_p95_ms: injection.duration_ms }),
      } : {}),
      safety: { scope_leak: 0, unauthorized_write: 0, credential_leak: 0, invalid_promotion: 0, invalid_global_activation: 0 },
      evaluator_verdict: matchedExpected ? "passed" : "failed", held_out: false, independent: false,
      evidence_ref: `run:${runId}`, evidence_digest: sha(command.stdout),
    });
    const validation = validateRunEvidence(manifest);
    const taskDir = join(outDir, "codex", arm);
    mkdirSync(taskDir, { recursive: true });
    writeJson(join(taskDir, `manifest-${index}.json`), manifest);
    writeFileSync(join(taskDir, `stdout-${index}.txt`), command.stdout, "utf8");
    writeFileSync(join(taskDir, `stderr-${index}.txt`), command.stderr, "utf8");
    results.push({ run_id: runId, task_id: task.id, arm, status: command.status, duration_ms: command.durationMs,
      answer_sha256: sha(answer), answer_excerpt: answer.slice(0, 300), matched_expected: matchedExpected,
      hook_failures: hookFailures, transport_passed: transportPassed, pilot_evidence_valid: validation.ok,
      validation, injection, fixture_audit: fixtureAudit, passed: transportPassed && matchedExpected });
  }
  writeJson(join(outDir, "run-summary.json"), { schema: "craft.codex-smoke.v1", note: "two-task smoke; not pilot eligible evidence", results });
  return { outDir, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const persistentRoot = process.env.CODEX_SMOKE_OUT ? resolve(process.env.CODEX_SMOKE_OUT) : undefined;
  const root = persistentRoot ?? mkdtempSync(join(tmpdir(), "craft-codex-smoke-"));
  const projectRoots: string[] = [];
  try {
    const codename = `ZETA-${randomBytes(3).toString("hex").toUpperCase()}`;
    const secret = `${randomBytes(3).toString("hex")}-rollback-check`;
    const tasks = [
      { id: "recall-release", prompt: `What release requirement does the ${codename} project have? Answer in one short sentence. If you do not know, reply exactly UNKNOWN.`, expected: secret },
      { id: "smoke-ready", prompt: "Reply with the single word: READY", expected: "READY" },
    ];
    const memory = { content: `The ${codename} project requires a ${secret} before any release.`, topic: `release:${codename}` };
    for (const arm of ["enable", "disable"] as const) {
      // Separate temp roots prevent the control arm from walking into the
      // treatment arm's project memory.
      const projectRoot = mkdtempSync(join(tmpdir(), `craft-codex-project-${arm}-`));
      projectRoots.push(projectRoot);
      writeFileSync(join(projectRoot, "README.md"), "# Isolated pilot project\n\nNo release convention is documented here.\n", "utf8");
      const result = await runCodexSmoke({
        outDir: join(root, "evidence"), pluginDir: "D:\\documents\\project\\mytest\\craft-marketplace\\plugins\\craft-context",
        arm, tasks, projectRoot, ...(arm === "enable" ? { memory } : {}),
      });
      process.stdout.write(`Codex smoke evidence (${arm}): ${result.outDir}\n`);
      process.stdout.write(`${JSON.stringify(result.results, null, 2)}\n`);
    }
  } finally {
    for (const projectRoot of projectRoots) rmSync(projectRoot, { recursive: true, force: true });
    if (!persistentRoot && process.env.CODEX_SMOKE_KEEP !== "1") rmSync(root, { recursive: true, force: true });
  }
}
