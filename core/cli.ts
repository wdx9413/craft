#!/usr/bin/env node
import { DEFAULT_RUNTIME_MEMBERS, openCapabilityService } from "./interfaces/mcp/runtime.ts";
import { agentCommand, probeAgent, reportAgentError } from "./interfaces/cli-agent.ts";
import { checkedProvider, initializeCliConfig, modelChoices, providerCommand } from "./cli-providers.ts";
import { presentStorageOwners, STORAGE_OWNERS } from "./infrastructure/owned-catalog.ts";
import { backupOwnerStorage, backupStorage, restoreStorage } from "./storage-backup.ts";
import { ComponentTraceKernel } from "./component-trace.ts";
import { TraceKernel } from "./trace-kernel.ts";
import { createInterface } from "node:readline/promises";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { pathToFileURL } from "node:url";
import { configureContentLanguage, loadConfig, setMode, type CraftMode, type DirectProvider,
  type InitInput, type RuntimeKind, configureSemanticSearch } from "./config.ts";
import { type EmbeddingProviderConfig } from "./semantic.ts";
import { craftPaths } from "./infrastructure/paths.ts";
import { CraftService } from "./service.ts";
import { CraftStore, type JsonObject } from "./infrastructure/store.ts";
import { LocalMaintenanceWorker, MaintenanceKernel } from "./maintenance.ts";
import { runBuiltinAcceptanceTicks } from "./acceptance-worker.ts";
import { LocalWorkbenchServer } from "./workbench-server.ts";
import { LocalSupervisor, SupervisorClient } from "./supervisor.ts";
import { openBrowser } from "./browser.ts";
import { loadSettingsSync, saveSettingsSync } from "./settings.ts";
import { VERSION } from "./service.ts";
import { credentialStatus, createFetchTransport } from "./model-gateway.ts";
import { hydrateSecretsIntoEnv } from "./secrets-store.ts";
import { digestJson } from "./digest.ts";
import { contextReadinessDoctor } from "./context-readiness-doctor.ts";
import { dispatchHistoricalReplayCommand, historicalReplayContextMembers } from "./historical-replay-cli.ts";
import { ActivationProofKernel } from "./activation-proof.ts";
import { routeOwnedService } from "./application/owner-service.ts";
import { approveDatasecValue, datasecRoot, keepDatasecRedacted, listDatasecReview, type ReviewItem } from "./datasec-review.ts";
import { resolveDatasecPolicy } from "./datasec-policy.ts";
import { installLearningWorkerLaunchAgent, learningWorkerLaunchAgentStatus, startLearningWorkerLaunchAgent,
  stopLearningWorkerLaunchAgent, uninstallLearningWorkerLaunchAgent, upgradeLearningWorkerLaunchAgent,
  type LaunchAgentDependencies } from "./learning-worker-launch-agent.ts";



const HELP = `Craft

Usage:
  craft                         打开对话；首次使用时配置模型
  craft exec "目标"             在当前目录只读执行，返回结果和会话编号
  craft exec --model <id> "目标" 只在本次使用已登记模型，不改默认选择（chat、resume 同样可用）
  craft exec --edit "目标"      在交互终端确认修改范围
  craft exec --expect "文字" "目标"  核对回复是否含指定文字，缺失时以非零状态退出
    加 --expect-file <文件>     改为核对本地文件，不以模型回复为准
  craft chat [--edit]           连续对话，/new 新会话，/exit 退出
  craft exec --json --read-only -  从标准输入读取目标，输出一行 JSON
  craft exec --probe [--model <id>]  检查直连模型配置，不发送请求
  craft sessions                查看这个目录的最近会话
  craft resume <id> ["追问"]    继续指定会话；不是重放原操作
  craft provider add <id> --base-url <URL> --model <MODEL> --api-key-env <NAME>
                              [--protocol openai-compatible|anthropic]
  craft model list              查看模型，* 表示当前选择
  craft model use <id>          为新会话切换模型
  craft auth status             查看凭据是否已配置
  craft auth login codex|claude 使用客户端官方登录入口
  craft init [options]          Configure Craft
  craft config show             Print redacted configuration
  craft config language <tag>   Set generated Knowledge and Experience text language
  craft doctor                  Check runtime, credentials, storage, adapters, and readiness facts
  craft migrate history [--apply]
                                Plan (default) or explicitly apply legacy Knowledge/Experience repair
  craft storage-backup --output <new-directory>   Back up the data directory for maintenance
    --product runtime|codebase [--snapshot-project <absolute-directory>]  包含指定项目的受管快照（可重复）
  craft storage-restore --backup <directory> --output <new-directory>
                                Verify and restore into a new directory
  craft --product <owner> ...   Select the matching capability owner (or CRAFT_STORAGE_OWNER)
  craft version | -v | --version   显示 Craft 版本
  craft run --goal <text>       Run a governed standalone Agent task
  craft run --project <id> ...  Attach the run to a durable Project Brain
  craft run --resume <dispatch> Resume a crashed/running dispatch with the exact goal
  craft mode <name>             Switch agent, supervisor, or provider mode
  craft paths                   Print the ~/.craft_data layout
  craft settings show           Show redacted GUI settings
  craft settings reset          Reset GUI settings without deleting data
  craft datasec review [--json] List ask-mode redaction hits and approve raw values
  craft datasec review --approve <index> | --keep <index>
                                Decide one hit: release the raw value or keep it redacted
  craft datasec review --interactive   Decide each hit one by one (r/k/s/q)
  craft datasec status          Show the effective datasec mode and rules
  craft usage                   Show daily/weekly/monthly/yearly token usage
  craft source add <path>       Add and scan a capability directory
  craft source list             List capability directories
  craft source scan [id]        Incrementally scan sources
  craft capability search <q>   Search indexed capabilities
  craft capability list         List default, installed and disabled capabilities
  craft capability install <id> Install and record a capability as a default
  craft capability disable <id> Disable a capability and persist the choice
  craft capability enable <id>  Re-enable a previously disabled capability
  craft capability uninstall <id>  Retire a capability and record it as disabled
  craft semantic configure ...  Configure optional OpenAI-compatible embeddings
  craft semantic disable         Disable semantic retrieval and use keywords only
  craft semantic status          Show semantic retrieval health
  craft task list               List durable tasks
  craft kit list                List installed Capability Kits
  craft kit install-builtins    Install reviewed built-in Capability Kits
  craft kit describe <id>       Describe the shared Skill/MCP/CLI/plugin surface
  craft notes locations record <path> <description> [--host local|cloud] [--promote]  记录候选；晋升须异步资格审查并确认
  craft notes locations candidates [--limit N] 查看待审查或待确认的 Note 候选
  craft notes locations qualify [--limit N]   运行一轮 Notes 资格审查
  craft notes locations confirm <id> --expected-version N  确认已通过资格审查的 Note
  craft notes locations promote <id>      晋升已资格审查并确认的目录 Note
  craft notes locations resolve --by-desc <text>   用描述找目录（仅正式条目可召回）
  craft notes locations resolve --by-path <path>   查某目录已存的含义
  craft notes locations list [--status observed|promoted] [--host local|cloud]  列出目录备注
  craft kit conformance <id>    Run deterministic Kit Conformance checks
  craft codex prepare ...       Prepare a digest-bound Codex CLI dispatch
  craft codex execute ...       Execute a prepared Codex CLI dispatch
  craft claude prepare ...      Prepare a bounded Claude Code dispatch
  craft claude execute ...      Execute a prepared Claude Code dispatch
  craft host-run get <id>       Inspect a background Host run
  craft host-run cancel <id>    Cancel a live Host run
  craft host-run start ...      Start through the local Supervisor
  craft host-run recover --owner <id> --confirmed
                                Mark confirmed orphaned runs interrupted
  craft supervisor run [--port 0]
                                Run the authenticated local Supervisor
  craft supervisor status       Check the local Supervisor
  craft home                    Show the unified Workbench Home projection
  craft serve [--port 4173]     Start the local-only API (UI disabled by default)
    --workbench-dir <path>     Explicitly mount the separate craft-workbench UI
  craft gui --workbench-dir <path> [--port 4173]  Open an explicitly mounted UI
  craft inbox refresh           Refresh the unified attention inbox
  craft inbox list [options]    List prioritized attention cards
  craft inbox batch-ack|batch-defer --ids <a,b> [--by <user>]
                                Decide a batch with one receipt per card
  craft inbox ack <id>          Acknowledge a card without resolving its source
  craft inbox defer <id> ...    Hide a card until --until <ISO time>
  craft inbox poll [dir ...]    轮询本地/挂载云目录消息源并经门禁存入收件箱（0 Token）
  craft worker tick             Run one safe local maintenance cycle
  craft worker run [options]    Run the persistent local maintenance worker
  craft worker status           Read the last local worker heartbeat
  craft learning-worker launch-agent <install|status|start|stop|resume|upgrade|uninstall> (resume aliases start)
                                Manage the Craft-owned macOS learning Worker
  craft self-evolution replay <preview|capture|cleanup-preview|cleanup-apply> [options]
                                Replay approved historical sessions and clean by digest
  craft command plan --argv '["node","-v"]'
                                Plan a cross-platform command without executing
  craft command run --argv '["node","-v"]'
                                Execute a governed command and return a receipt
  craft command observe <run>   Read a command receipt
  craft command cancel <run>    Cancel a running command
  craft adapter list|get|health|conformance|quarantine|rollback
                                Manage Generic Adapter manifests
  craft adapter install --manifest <file>
                                Install and verify a local adapter manifest
  craft openapi import --file <file>
                                Import OpenAPI operations as a governed adapter

Init options:
  --mode <agent|supervisor|provider>
  --runtime <direct-api|codex-cli|claude-code|unconfigured>
  --provider-protocol <openai-compatible|anthropic>
  --provider-name <name> --base-url <url> --model <model>
  --api-key-env <ENV_NAME>
  --hosts <codex-cli,claude-code,generic-mcp>

Semantic options:
  --provider-name <name> --base-url <url> --model <model>
  --api-key-env <ENV_NAME> [--timeout-ms <100-30000>]

  Worker options:
  --interval-ms <100-3600000>

Run options:
  --goal <text> --tier <small|standard|frontier> [--max-steps <n>]
  [--context-scope <user|project|workspace|task>] [--resume <dispatch_id>]
`;

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function jsonOption(args: string[], name: string): JsonObject | string[] | undefined {
  const raw = option(args, name); if (raw === undefined) return undefined;
  try { return JSON.parse(raw) as JsonObject | string[]; } catch { throw new Error(`${name} must contain valid JSON`); }
}

function commandRequest(args: string[]): JsonObject {
  const parsed = jsonOption(args, "--argv");
  const argv = Array.isArray(parsed) ? parsed : (() => { const marker = args.indexOf("--"); return marker < 0 ? [] : args.slice(marker + 1); })();
  return { argv, cwd: option(args, "--cwd"), shell: args.includes("--shell") ? option(args, "--shell") ?? (process.platform === "win32" ? "powershell.exe" : "/bin/sh") : false,
    timeout_ms: option(args, "--timeout-ms") === undefined ? undefined : Number(option(args, "--timeout-ms")), output_limit: option(args, "--output-limit") === undefined ? undefined : Number(option(args, "--output-limit")),
    effect: option(args, "--effect"), approval_ref: option(args, "--approval"), adapter_id: option(args, "--adapter") };
}

async function promptChoice(question: string, choices: string[]): Promise<number> {
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    stdout.write(`${question}\n${choices.map((item, i) => `  ${i + 1}. ${item}`).join("\n")}\n`);
    const answer = Number(await terminal.question("> "));
    if (!Number.isInteger(answer) || answer < 1 || answer > choices.length) {
      throw new Error("Invalid selection.");
    }
    return answer - 1;
  } finally {
    terminal.close();
  }
}

/** One prompt per reviewable hit: r releases the raw value, k keeps it redacted, s skips.
 * Answers come from an async line iterator rather than repeated question() calls: a piped
 * stdin delivers all lines at once, and question() would drop the ones that arrive between
 * prompts. The iterator preserves them in order for both a TTY and a pipe. */
async function interactiveDatasecReview(review: { root: string; items: readonly ReviewItem[] }): Promise<void> {
  const terminal = createInterface({ input: stdin, output: stdout });
  const lines = terminal[Symbol.asyncIterator]();
  const next = async (): Promise<string> => {
    const result = await lines.next();
    return result.done ? "q" : String(result.value).trim().toLowerCase();
  };
  const applied: Array<{ index: number; action: string }> = [];
  try {
    for (let index = 0; index < review.items.length; index += 1) {
      const item = review.items[index];
      const label = `[${index}] 规则=${item.rule} 预览=${item.preview ?? "（映射已清理）"} 会话=${item.session_hash.slice(0, 12)} 宿主=${item.host} 时间=${item.at ?? "未知"}`;
      if (!item.session_available) { stdout.write(`${label} —— 会话已结束，无法再放行，跳过。\n`); continue; }
      const state = item.approved ? "已放行原文" : item.kept ? "已保持脱敏" : "待决定";
      stdout.write(`${label}（${state}）\n  [r] 放行原文  [k] 保持脱敏  [s] 跳过  [q] 结束 > `);
      const answer = await next();
      if (answer === "q") break;
      if (answer === "s" || answer === "") continue;
      try {
        if (answer === "r") { approveDatasecValue(item); applied.push({ index, action: "release_raw" }); stdout.write("  → 已放行原文（本会话后续同一值不再脱敏）。\n"); }
        else if (answer === "k") { keepDatasecRedacted(item); applied.push({ index, action: "keep_redacted" }); stdout.write("  → 已保持脱敏。\n"); }
        else stdout.write("  → 未识别，跳过。\n");
      } catch (error) {
        stdout.write(`  → 无法记录：${error instanceof Error ? error.message : "unknown"}\n`);
      }
    }
  } finally { terminal.close(); }
  stdout.write(`${JSON.stringify({ applied, total: review.items.length }, null, 2)}\n`);
}

async function interactiveInit(): Promise<InitInput> {
  const mode = "agent";
  const kinds: RuntimeKind[] = ["direct-api", "codex-cli", "claude-code", "unconfigured"];
  const selected = await promptChoice("这次准备用什么？", [
    "我有模型 API 地址和密钥", "本机 Codex CLI", "本机 Claude Code", "稍后配置", "只给其他工具提供 MCP 能力",
  ]);
  if (selected === kinds.length) return { mode: "provider" };
  const runtimeKind = kinds[selected];
  if (runtimeKind !== "direct-api") return { mode, runtimeKind };
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const protocolAnswer = await terminal.question("协议（回车用 openai-compatible，或输入 anthropic）› ");
    const protocol = (protocolAnswer.trim() || "openai-compatible") as DirectProvider["protocol"];
    if (!["openai-compatible", "anthropic"].includes(protocol)) {
      throw new Error("Unsupported provider protocol.");
    }
    const provider = {
      protocol,
      name: (await terminal.question("给模型起个短名 › ")).trim(),
      baseUrl: (await terminal.question("服务地址（不含密钥）› ")).trim(),
      model: (await terminal.question("模型 ID › ")).trim(),
      apiKeyEnv: (await terminal.question("密钥所在的环境变量名（默认 CRAFT_API_KEY，请勿粘贴密钥）› ")).trim() || undefined,
    };
    return { mode, runtimeKind, provider };
  } finally {
    terminal.close();
  }
}

function nonInteractiveInit(args: string[]): InitInput {
  const mode = option(args, "--mode") as CraftMode | undefined;
  if (!mode) throw new Error("Non-interactive init requires --mode.");
  const runtimeKind = option(args, "--runtime") as RuntimeKind | undefined;
  const hosts = option(args, "--hosts")?.split(",").filter(Boolean) as InitInput["supervisorHosts"];
  let provider: DirectProvider | undefined;
  if (runtimeKind === "direct-api") {
    provider = {
      protocol: option(args, "--provider-protocol") as DirectProvider["protocol"],
      name: option(args, "--provider-name") || "",
      baseUrl: option(args, "--base-url") || "",
      model: option(args, "--model") || "",
      apiKeyEnv: option(args, "--api-key-env"),
    };
  }
  return { mode, runtimeKind, provider, supervisorHosts: hosts };
}

function embeddingProvider(args: string[]): EmbeddingProviderConfig {
  const timeout = option(args, "--timeout-ms");
  return { protocol: "openai-compatible", name: option(args, "--provider-name") || "", baseUrl: option(args, "--base-url") || "",
    model: option(args, "--model") || "", apiKeyEnv: option(args, "--api-key-env"),
    ...(timeout === undefined ? {} : { timeoutMs: Number(timeout) }) };
}

function publicConfig(config: Awaited<ReturnType<typeof loadConfig>>): unknown {
  if (!config) return null;
  const semanticSearch = config.semanticSearch ? { provider: { ...config.semanticSearch.provider,
    apiKeyConfiguredBy: config.semanticSearch.provider.apiKeyEnv || null } } : undefined;
  return {
    ...config,
    runtime: config.runtime.provider
      ? { ...config.runtime, provider: { ...config.runtime.provider, apiKeyConfiguredBy: config.runtime.provider.apiKeyEnv || null } }
      : config.runtime,
    ...(semanticSearch ? { semanticSearch } : {}),
  };
}

type CliRuntime = Awaited<ReturnType<typeof openCapabilityService>>;

function ownedStores(owned: CliRuntime): Map<string, CraftStore> {
  const stores = new Map<string, CraftStore>();
  if (owned.service.storageOwner) stores.set(owned.service.storageOwner, owned.store);
  for (const [owner, service] of owned.service.ownerServices) stores.set(owner, service.store);
  return stores;
}

async function doctor(paths: ReturnType<typeof craftPaths>, owned?: CliRuntime): Promise<JsonObject> {
  const config = await loadConfig(paths);
  const store = owned?.store ?? await new CraftStore(paths).open();
  let activation: JsonObject, readiness: JsonObject;
  try {
    if (owned) {
      const stores = ownedStores(owned);
      activation = new ActivationProofKernel(stores.get("context") ?? store, [...new Set(stores.values())]).doctor({});
      readiness = contextReadinessDoctor(store, {}, { stores });
    } else {
      activation = new CraftService(store).activationProofDoctor({});
      readiness = contextReadinessDoctor(store);
    }
  } finally { if (!owned) store.close(); }
  const result: JsonObject = {
    version: VERSION,
    node: process.versions.node,
    node_supported: Number(process.versions.node.split(".")[0]) >= 23,
    initialized: Boolean(config),
    data_root: paths.root,
  };
  if (!config) return { ...result, activation, readiness, status: "needs_init", next: (await modelChoices(paths)).length ? 'craft model list' : 'craft init' };
  const runtime = config.runtime;
  const provider = runtime.provider ? await checkedProvider(runtime.provider, config, paths) : null;
  const native = runtime.kind === 'codex-cli' || runtime.kind === 'claude-code';
  const ready = config.activeMode === 'agent' && provider && credentialStatus(provider).configured;
  const setup = native || provider ? 'craft auth status' : (await modelChoices(paths)).length ? 'craft model list' : 'craft init';
  return { ...result, runtime: runtime.kind, provider: provider ? { ...credentialStatus(provider), model: runtime.provider?.model } : null,
    storage: { database: store.paths.databaseFile, exists: await fileExists(store.paths.databaseFile) },
    activation, readiness,
    status: ready ? 'ready' : native ? 'host_login_unverified' : 'needs_configuration',
    next: ready ? 'craft exec "目标"' : setup };
}

/** Read only already-persisted Host proof; doctor never pretends config is execution. */
async function activationDoctor(paths: ReturnType<typeof craftPaths>): Promise<JsonObject> {
  if (!await fileExists(paths.databaseFile)) return { status: "storage_unavailable", reason: "no_local_store" };
  return withDoctorStore(paths, store => new CraftService(store).activationProofDoctor({}));
}

async function withDoctorStore<T>(paths: ReturnType<typeof craftPaths>, run: (store: CraftStore) => T): Promise<T> {
  const store = await new CraftStore(paths).open();
  try { return run(store); }
  finally { store.close(); }
}

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

/**
 * Resolve the real context for a standalone run instead of pretending there is
 * none. Every ref is digest-bound and every selection records *why* it was
 * chosen, so a degraded run (for example, no embedding provider) is visible in
 * the manifest rather than silently looking like a healthy one.
 */
export async function resolveStandaloneContext(service: CraftService, input: { goal: string; projectRoot: string; contextScope: string; scopeId: string }): Promise<JsonObject> {
  const rationale: string[] = [];
  const excluded: string[] = [];
  const knowledgeRefs: string[] = [];
  const capabilityRefs: string[] = [];
  // Indexing project files must establish the same canonical root registry used
  // by scoped Memory/Knowledge writes. Without it, a later partitioned read can
  // fail closed even though this command already has the real project root.
  service.scopeAliasMigrate({ project_root: input.projectRoot, legacy_scope_id: input.scopeId });
  try {
    const sync = service.knowledgeIndexSync({ project_root: input.projectRoot, limit: 2000 });
    const plan = (sync.plan ?? {}) as JsonObject;
    rationale.push(`knowledge_index_sync:added=${String(plan.added ?? 0)},changed=${String(plan.changed ?? 0)},removed=${String(plan.removed ?? 0)}`);
  } catch (error) {
    excluded.push(`knowledge_index:${(error as Error).message}`);
  }
  try {
    const hits = service.knowledgeSearch({ query: input.goal, limit: 6 }).hits as JsonObject[];
    if (hits.length === 0) rationale.push("knowledge:no_match"); else rationale.push(`knowledge:bm25_top${hits.length}`);
    for (const hit of hits) knowledgeRefs.push(`knowledge://${String(hit.path)}#${String(hit.heading)}@${digestJson({ path: hit.path, heading: hit.heading })}`);
  } catch (error) {
    excluded.push(`knowledge_search:${(error as Error).message}`);
  }
  try {
    const capabilities = await service.capabilitySearch({ query: input.goal, limit: 6 });
    const found = capabilities.capabilities as JsonObject[];
    if (found.length === 0) rationale.push("capability:no_match"); else rationale.push(`capability:hybrid_top${found.length}`);
    for (const capability of found) capabilityRefs.push(`capability://${String(capability.id)}@${String(capability.version)}`);
    if ((capabilities.semantic_search as JsonObject)?.mode !== "ready") rationale.push("degraded:no_embedding_provider");
  } catch (error) {
    excluded.push(`capability_search:${(error as Error).message}`);
  }
  const resolution = await service.contextResolutionResolve({ query: input.goal, scope_kind: input.contextScope, scope_id: input.scopeId, receipt_id: `standalone-ctx-${digestJson({ goal: input.goal, scope: input.contextScope, id: input.scopeId }).slice(7, 19)}` });
  const receipt = resolution.receipt as JsonObject;
  const memoryRefs = Array.isArray(receipt.memory_refs) ? receipt.memory_refs as JsonObject[] : [];
  if (memoryRefs.length === 0) rationale.push(`memory:${input.contextScope}_no_match`); else rationale.push(`memory:${input.contextScope}_top${memoryRefs.length}`);
  rationale.push(`retrieval_mode:${String(receipt.retrieval_mode ?? "keyword")}`);
  const omitted = Number(receipt.omitted_count ?? 0);
  if (omitted > 0) excluded.push(`context_resolution:omitted=${omitted}`);
  return { knowledge_refs: knowledgeRefs, capability_refs: capabilityRefs, memory_refs: memoryRefs.map((ref) => `memory://${String(ref.memory_id)}@${String(ref.memory_version)}`), excluded_refs: excluded, selection_rationale: rationale };
}

async function runStandalone(args: string[], paths: ReturnType<typeof craftPaths>, owned?: CliRuntime): Promise<JsonObject> {
  const config = await loadConfig(paths);
  if (!config) throw new Error("Craft is not initialized; run `craft init --mode agent --runtime direct-api ...` first.");
  if (config.runtime.kind !== "direct-api" || !config.runtime.provider) throw new Error("`craft run` currently requires a direct-api runtime; configure it with `craft init`.");
  const resumeId = option(args, "--resume");
  const goal = option(args, "--goal");
  const projectId = option(args, "--project") ?? "local";
  if (!resumeId && !goal?.trim()) throw new Error("run requires --goal <text> or --resume <dispatch_id> with --goal");
  const provider = await checkedProvider(config.runtime.provider, config, paths);
  // A missing key otherwise surfaces as an opaque runtime verdict after the
  // session, dispatch and evidence rows are already written, so the user sees
  // "failed" with no idea what to fix. Check the credential before any of that.
  const credential = credentialStatus(provider);
  if (!credential.configured) {
    throw new Error(`Model ${credential.provider} has no credential: set ${credential.api_key_env}, or configure the key in the Workbench (Settings → 模型).`);
  }
  const store = owned?.store ?? await new CraftStore(paths).open();
  const service = routeOwnedService(new CraftService(store, undefined, undefined, undefined, undefined, undefined, [], [provider], createFetchTransport(), undefined, config.contentLanguage, undefined, undefined, undefined,
    owned ? { contributors: [], stores: ownedStores(owned), services: owned.service.ownerServices, owner: owned.service.storageOwner ?? "runtime" } : undefined));
  try {
    const existingDispatch = resumeId ? store.get("internal_dispatch", resumeId) : null;
    const existingTask = existingDispatch ? store.get("task", String(existingDispatch.task_id)) : null;
    const effectiveProjectId = existingTask?.project_id === null || existingTask?.project_id === undefined ? projectId : String(existingTask.project_id);
    service.projectBrainOpen({ project_id: effectiveProjectId, name: effectiveProjectId });
    const task = existingDispatch
      ? existingTask as JsonObject
      : service.taskOpen({ title: option(args, "--title") ?? goal!.slice(0, 80), goal, project_id: effectiveProjectId }).task as JsonObject;
    if (!existingDispatch) service.projectBrainGoalSave({ project_id: effectiveProjectId, title: task.title, metric: "acceptance" });
    const existingSessionId = existingDispatch?.session_id === undefined || existingDispatch.session_id === null ? null : String(existingDispatch.session_id);
    const session = existingSessionId
      ? service.workSessionGet({ session_id: existingSessionId }).session as JsonObject
      : service.workSessionPrepare({ project_id: effectiveProjectId, task_id: task.id, goal: task.goal, model: provider.provider, host: "internal", selection_rationale: ["default internal runtime", "bounded read-only Craft tool surface"] }).session as JsonObject;
    const driver = service.hostDriver("internal");
    if (!driver) throw new Error("Internal Host Driver is unavailable");
    const prompt = goal ?? String(task.goal);
    const prepared = existingDispatch ? { dispatch: existingDispatch } : driver.prepare({ task_id: task.id, prompt, provider: provider.provider, session_id: session.id, context_digest: session.context_digest, tier: option(args, "--tier") ?? "standard",
      ...(option(args, "--max-steps") ? { limits: { max_steps: Number(option(args, "--max-steps")) } } : {}) }) as JsonObject;
    const dispatch = prepared.dispatch as JsonObject;
    service.workSessionBindDispatch({ session_id: session.id, dispatch_id: dispatch.id });
    const contextScope = option(args, "--context-scope") ?? "project";
    if (!["user", "project", "workspace", "task"].includes(contextScope)) throw new Error("--context-scope must be one of user|project|workspace|task");
    const resolved = await resolveStandaloneContext(service, { goal: prompt, projectRoot: paths.root, contextScope, scopeId: effectiveProjectId });
    const context = service.contextManifestSave({ manifest_id: `context-${dispatch.id}`, project_id: effectiveProjectId, task_id: task.id, model: config.runtime.provider.model, host: "internal", acceptance_ref: `acceptance:${task.id}`, knowledge_refs: (resolved.knowledge_refs as string[]) ?? [], capability_refs: (resolved.capability_refs as string[]) ?? [], workflow_refs: [], excluded_refs: (resolved.excluded_refs as string[]) ?? [], selection_rationale: ((resolved.selection_rationale as string[]) ?? []).join("; ") }).manifest as JsonObject;
    const verified = service.verifiedWorkPrepare({ work_id: `verified-${dispatch.id}`, task_id: task.id, context_manifest_id: context.id, host: "internal", model: config.runtime.provider.model, effect: "read_only", workspace_digest: digestJson(paths.root), action_digest: digestJson({ prompt, dispatch_id: dispatch.id }), acceptance_ref: `acceptance:${task.id}` });
    service.verifiedWorkAuthorize({ work_id: (verified.work as JsonObject).id, authorization_ref: "local-read" });
    const executed = await driver.execute({ dispatch_id: dispatch.id, prompt, ...(existingDispatch ? { resume: true } : {}) });
    const receipt = executed.receipt as JsonObject;
    const hostStatus = receipt.status === "completed" ? "completed" : "failed";
    const evidence = service.evidenceRecord({ evidence_id: `standalone-evidence-${dispatch.id}`, source_type: "program", confidence: hostStatus === "completed" ? "bounded" : "confirmed", claim: `Internal Host returned ${hostStatus}; independent acceptance is still required.`, locator: `internal-dispatch:${dispatch.id}` });
    const artifact = service.artifactRegister({ artifact_id: `standalone-artifact-${dispatch.id}`, kind: "host_receipt", name: `Internal Host receipt ${dispatch.id}`, uri: String(receipt.uri ?? `craft://internal/${dispatch.id}`), digest: receipt.digest ?? null, producer_type: "internal_host", producer_id: dispatch.id });
    service.verifiedWorkAction({ work_id: (verified.work as JsonObject).id, action_contract: { operation: "model_loop", dispatch_id: dispatch.id }, idempotency_key: "host-receipt", input_digest: digestJson(prompt), result_digest: digestJson(receipt) });
    service.verifiedWorkReobserve({ work_id: (verified.work as JsonObject).id, observed_digest: digestJson(paths.root), expected_digest: digestJson(paths.root) });
    const gate = service.acceptanceGatePrepare({ gate_id: `standalone-gate-${dispatch.id}`, task_id: task.id, work_id: (verified.work as JsonObject).id, acceptance_ref: `acceptance:${task.id}`, required_artifact_ids: [artifact.id], required_evidence_ids: [evidence.id] });
    const completedSession = service.workSessionComplete({ session_id: session.id, status: hostStatus === "completed" ? "needs_review" : "failed", summary: hostStatus === "completed" ? "Host finished; independent acceptance is pending." : String(receipt.failure ?? "Host failed") });
    return { version: VERSION, project_id: effectiveProjectId, session: completedSession.session, task, ...executed, acceptance: gate, outcome: null } as JsonObject;
  } finally { if (!owned) store.close(); }
}

export async function main(args = process.argv.slice(2), launchAgentDependencies: LaunchAgentDependencies = {}): Promise<void> {
  const optionEnd = args.indexOf('--');
  const flags = optionEnd < 0 ? args : args.slice(0, optionEnd);
  const productIndex = flags.indexOf('--product');
  const requested = option(flags, '--product') ?? process.env.CRAFT_STORAGE_OWNER;
  if (productIndex >= 0 && !option(flags, '--product')) throw new Error('--product requires a capability owner');
  if (productIndex >= 0) args = args.filter((_, index) => index !== productIndex && index !== productIndex + 1);

  if (["storage-backup", "storage-restore"].includes(args[0] ?? "") && !args.includes("--help") && !args.includes("-h")) {
    const output = option(args, "--output");
    if (!output) throw new Error("--output must name a new directory outside the source");
    const archive = option(args, "--backup");
    if (args[0] === "storage-restore" && !archive) throw new Error("--backup is required for storage-restore");
    const backupOwner = requested === undefined ? undefined : STORAGE_OWNERS.find(owner => owner === requested);
    if (requested && !backupOwner) throw new Error("Unknown storage owner for backup");
    if (args[0] === "storage-restore" && productIndex >= 0) throw new Error("Storage restore uses the owner bound in its manifest; omit --product");
    const projects = args.flatMap((arg, index) => arg === '--snapshot-project' ? [args[index + 1] ?? ''] : []);
    if (projects.length && (args[0] !== 'storage-backup' || !backupOwner)) throw new Error('--snapshot-project requires a Runtime or Codebase owner backup');
    const manifest = args[0] === "storage-backup" ? backupOwner ? await backupOwnerStorage(craftPaths().root, backupOwner, output, projects) : await backupStorage(craftPaths().root, output) : await restoreStorage(archive!, output);
    stdout.write(`${JSON.stringify({ output, files: manifest.entries.length, schema: manifest.schema, original_root: manifest.source_root, owner: manifest.owner ?? null, external_references: manifest.external_references ?? [], revalidation_required: manifest.relocation?.revalidation_required ?? [], activation: args[0] === "storage-restore" ? manifest.owner ? manifest.external_references?.length ? "restored_owner_requires_external_owners_and_revalidation" : "restored_owner_ready; revalidate dependent formal proofs" : "staged_restore; place at original_root offline before starting Craft" : "backup_only" })}\n`);
    return;
  }
  if (args[0] === "learning-worker" && args[1] === "launch-agent" && !args.includes("--help") && !args.includes("-h")) {
    await dispatchMain(args, undefined, launchAgentDependencies);
    return;
  }
  if (args[0] === "learning-worker" && !args.includes("--help") && !args.includes("-h")) {
    throw new Error("learning-worker requires the launch-agent subcommand");
  }
  if (flags.includes('--help') || flags.includes('-h') || args[0] === 'paths') return dispatchMain(args);
  if (['version', '--version', '-v'].includes(args[0])) {
    stdout.write(`${VERSION}\n`);
    return;
  }
  // `datasec` reads only local files and settings; opening the storage owner would add
  // seconds of startup to a review command that never touches it. An explicit owner still
  // goes through the normal ownership checks below.
  if (args[0] === "datasec" && requested === undefined) return dispatchMain(args);
  const paths = craftPaths();
  if (["model", "provider", "auth"].includes(args[0])) {
    if (requested && requested !== "runtime") throw new Error("模型配置属于 runtime，请勿指定其他 --product。");
    stdout.write(`${await providerCommand(args, paths)}\n`);
    return;
  }
  if ((args.length === 0 && stdin.isTTY && stdout.isTTY) || args[0] === "run") {
    const config = await loadConfig(paths);
    if (config?.activeMode === "agent" && config.runtime.kind !== "unconfigured") {
      if (!args.length) args = ["chat"];
      else if (config.runtime.kind !== "direct-api") {
        if (args.length !== 3 || args[1] !== "--goal") throw new Error('原生客户端请使用 craft run --goal "目标" 或 craft exec。');
        args = ["exec", "--json", "--", args[2]!];
      }
    } else if (!args.length && (!config || config.activeMode === 'agent')) {
      const choices = await modelChoices(paths);
      if (choices.length) {
        const index = await promptChoice('本次对话用哪个模型？默认设置不变。', choices.map(item => `${item.id} · ${item.model} · ${item.baseUrl}`));
        args = ['chat', '--model', choices[index].id];
      }
    }
  }
  const inferred = args[0] === "notes" ? "notes" : args[0] === "self-evolution" ? "context" : "runtime";
  const hasSharedDatabase = [paths.databaseFile, paths.legacyDatabaseFile].some(path => lstatSync(path, { throwIfNoEntry: false })?.isFile());
  const owned = requested !== undefined || presentStorageOwners(paths.root).length > 0 || !hasSharedDatabase;
  if (["exec", "chat", "sessions", "resume"].includes(args[0] ?? "")) {
    try {
      if (requested && requested !== "runtime") throw new Error("Agent commands require runtime storage");
      if (args[0] === 'exec' && flags.includes('--probe')) {
        if (!(args.length === 2 || args.length === 4 && args[2] === '--model') || args[1] !== '--probe') throw new Error('Invalid probe options');
        stdout.write(`${JSON.stringify(await probeAgent(args[3]))}\n`);
        return;
      }
      if (owned) {
        const runtime = await openCapabilityService("runtime", { ...process.env, CRAFT_CONTEXT_MEMBERS: process.env.CRAFT_CONTEXT_MEMBERS ?? DEFAULT_RUNTIME_MEMBERS });
        try { await agentCommand(runtime.service, args); } finally { runtime.close(); }
      } else {
        const store = await new CraftStore(paths).open();
        try { await agentCommand(new CraftService(store), args); } finally { store.close(); }
      }
    } catch (error) {
      const json = flags.includes('--json') || flags[0] === 'run';
      reportAgentError(error, json, json ? stdout : process.stderr);
    }
    return;
  }
  if (owned) {
    if (![undefined, "doctor", "run", "config", "mode", "semantic", "source", "capability", "task", "kit", "worker", "inbox", "home", "serve", "gui", "usage", "settings", "datasec", "codex", "claude", "host-run", "supervisor", "command", "adapter", "openapi", "migrate", "notes", "self-evolution", "init"].includes(args[0])) throw new Error(`Unknown command: ${args[0]}`);
    if (requested && requested !== inferred) throw new Error(`CLI ${args[0] ?? "home"} belongs to ${inferred}; --product ${requested} cannot own this command`);
    if (args[0] === "migrate") throw new Error("Owned storage history requires the verified capability migration entry points shipped in the Craft package: dist/scripts/owner-history-archive.js, dist/scripts/owner-history-compress.js, dist/scripts/owner-history-import.js, dist/scripts/owner-storage-cutover.js and dist/scripts/storage-capacity.js");
    const replayMembers = historicalReplayContextMembers(args, process.env.CRAFT_CONTEXT_MEMBERS);
    const runtimeEnvironment = args[0] === "run" && inferred === "runtime"
      ? { ...process.env, CRAFT_CONTEXT_MEMBERS: process.env.CRAFT_CONTEXT_MEMBERS ?? DEFAULT_RUNTIME_MEMBERS }
      : replayMembers ? { ...process.env, CRAFT_CONTEXT_MEMBERS: replayMembers } : process.env;
    const runtime = await openCapabilityService(inferred, runtimeEnvironment);
    try {
      await new ComponentTraceKernel(new TraceKernel(runtime.store), "cli").run({ requestId: "command", component: "craft-cli", operation: "command", input: { args }, handler: () => dispatchMain(args, runtime) });
    } finally { runtime.close(); }
    return;
  }
  const store = await new CraftStore(craftPaths()).open();
  try {
    await new ComponentTraceKernel(new TraceKernel(store), "cli").run({ requestId: "command", component: "craft-cli", operation: "command", input: { args }, handler: () => dispatchMain(args) });
  } finally { store.close(); }
}

async function dispatchMain(args: string[], owned?: CliRuntime, launchAgentDependencies: LaunchAgentDependencies = {}): Promise<void> {
  const paths = craftPaths();
  // Keys pasted in the Workbench live in an owner-only secrets.json; make them
  // visible to the model gateway once, without ever overriding a real env var.
  hydrateSecretsIntoEnv(paths);
  if (args.includes("--help") || args.includes("-h")) {
    stdout.write(HELP);
    return;
  }
  if (args[0] === "paths") {
    stdout.write(`${JSON.stringify(paths, null, 2)}\n`);
    return;
  }
  if (args[0] === "learning-worker" && args[1] === "launch-agent") {
    let result: unknown;
    switch (args[2]) {
      case "install": result = installLearningWorkerLaunchAgent(launchAgentDependencies); break;
      case "status": result = learningWorkerLaunchAgentStatus(launchAgentDependencies); break;
      case "start":
      case "resume": result = startLearningWorkerLaunchAgent(launchAgentDependencies); break;
      case "stop": result = stopLearningWorkerLaunchAgent(launchAgentDependencies); break;
      case "upgrade": result = upgradeLearningWorkerLaunchAgent(launchAgentDependencies); break;
      case "uninstall": result = uninstallLearningWorkerLaunchAgent(launchAgentDependencies); break;
      default: throw new Error("learning-worker launch-agent requires install, status, start, stop, resume, upgrade, or uninstall");
    }
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (args[0] === "self-evolution" && args[1] === "replay") {
    if (!owned) throw new Error("Historical replay requires the Context owner runtime");
    await dispatchHistoricalReplayCommand(args, owned.service);
    return;
  }
  if (args[0] === "datasec" && args[1] === "review") {
    const json = args.includes("--json");
    const approve = option(args, "--approve");
    const keep = option(args, "--keep");
    const interactive = args.includes("--interactive") || args.includes("-i");
    const review = listDatasecReview();
    if (approve === undefined && keep === undefined) {
      if (json) { stdout.write(`${JSON.stringify(review, null, 2)}\n`); return; }
      if (!review.items.length) { stdout.write("craft-datasec：没有待复核的 ask 模式命中。\n"); return; }
      if (interactive) {
        await interactiveDatasecReview(review);
        return;
      }
      stdout.write(`craft-datasec：${review.items.length} 项待复核（状态目录 ${review.root}）\n`);
      review.items.forEach((item, index) => {
        const state = !item.session_available ? "会话已结束" : item.approved ? "已放行原文" : item.kept ? "已保持脱敏" : "待决定";
        stdout.write(`  [${index}] ${state} 规则=${item.rule} 预览=${item.preview ?? "（映射已清理）"} 会话=${item.session_hash.slice(0, 12)} 宿主=${item.host} 时间=${item.at ?? "未知"}\n`);
      });
      stdout.write("使用 --approve <序号> 放行原文，--keep <序号> 保持脱敏，或 --interactive 逐项决定。\n");
      return;
    }
    const raw = approve ?? keep;
    const index = Number(raw);
    if (!Number.isSafeInteger(index) || index < 0 || index >= review.items.length) throw new Error("datasec review requires a valid item index from the list");
    const item = review.items[index];
    if (!item.session_available) throw new Error("datasec review 无法记录决定：该会话的本地状态已清理（SessionEnd 或 TTL 清理）。");
    let result: { approved: boolean; rule: string; digest: string };
    try {
      result = approve === undefined ? keepDatasecRedacted(item) : approveDatasecValue(item);
    } catch (error) {
      // The session directory is removed by SessionEnd or the 7-day TTL sweep; an approval
      // cannot be recorded after that.
      throw new Error(`datasec review 无法记录决定：该会话的本地状态已清理（${error instanceof Error ? error.message : "unknown"}）。`);
    }
    stdout.write(`${JSON.stringify({ index, ...result, action: result.approved ? "release_raw" : "keep_redacted" }, null, 2)}\n`);
    return;
  }
  if (args[0] === "datasec" && args[1] === "status") {
    const settings = loadSettingsSync(paths);
    const fromEnv = process.env.CRAFT_DATASEC_MODE;
    const mode = fromEnv !== undefined && ["silent", "notify", "ask"].includes(fromEnv) ? fromEnv : settings.datasec.mode;
    const policy = resolveDatasecPolicy({ datasec: settings.datasec });
    stdout.write(`${JSON.stringify({ mode, mode_source: fromEnv !== undefined ? "CRAFT_DATASEC_MODE" : "settings",
      rules: settings.datasec.rules, enabled_rules: policy.enabled, policy_source: policy.source, policy_digest: policy.digest,
      gateway: settings.datasec.gateway, state_dir: datasecRoot() }, null, 2)}\n`);
    return;
  }
  if (args[0] === "datasec") throw new Error("datasec requires review or status.");
  if (args[0] === "doctor") {
    stdout.write(`${JSON.stringify(await doctor(paths, owned), null, 2)}\n`);
    return;
  }
  if (args[0] === "run") {
    stdout.write(`${JSON.stringify(await runStandalone(args.slice(1), paths, owned), null, 2)}\n`);
    return;
  }
  if (args[0] === "config" && args[1] === "show") {
    stdout.write(`${JSON.stringify(publicConfig(await loadConfig(paths)), null, 2)}\n`);
    return;
  }
  if (args[0] === "config" && args[1] === "language") {
    if (!args[2]) throw new Error("config language requires a BCP 47 language tag, such as zh-CN or en-US.");
    stdout.write(`${JSON.stringify(publicConfig(await configureContentLanguage(args[2], paths)), null, 2)}\n`);
    return;
  }
  if (args[0] === "mode") {
    if (!args[1]) throw new Error("mode requires agent, supervisor, or provider.");
    stdout.write(`${JSON.stringify(await setMode(args[1] as CraftMode, paths), null, 2)}\n`);
    return;
  }
  if (args[0] === "semantic") {
    if (args[1] === "configure") {
      stdout.write(`${JSON.stringify(publicConfig(await configureSemanticSearch({ provider: embeddingProvider(args.slice(2)) }, paths)), null, 2)}\n`);
      return;
    }
    if (args[1] === "disable") {
      stdout.write(`${JSON.stringify(publicConfig(await configureSemanticSearch(undefined, paths)), null, 2)}\n`);
      return;
    }
    if (args[1] === "status") {
      const store = owned?.store ?? await new CraftStore(paths).open();
      try { stdout.write(`${JSON.stringify((owned?.service ?? await CraftService.open(store)).semanticSearchStatus(), null, 2)}\n`); }
      finally { if (!owned) store.close(); }
      return;
    }
    throw new Error("semantic requires configure, disable, or status.");
  }
  if (["source", "capability", "task", "kit", "worker", "inbox", "home", "serve", "gui", "usage", "settings", "codex", "claude", "host-run", "supervisor", "command", "adapter", "openapi", "migrate", "notes"].includes(args[0] ?? "")) {
    const store = owned?.store ?? await new CraftStore(paths).open();
    const service = owned?.service ?? await CraftService.open(store);
    try {
      let result: unknown;
      if (args[0] === "migrate" && args[1] === "history") {
        const apply = args.includes("--apply");
        result = { knowledge: service.componentHistoryKnowledgeReviewedMigrate({ apply }), experience: service.componentHistoryExperienceMigrate({ apply }), mode: apply ? "applied" : "dry_run" };
      }
      else if (args[0] === "command" && args[1] === "plan") result = service.commandPlan(commandRequest(args));
      else if (args[0] === "command" && args[1] === "run") result = await service.commandRun(commandRequest(args));
      else if (args[0] === "command" && args[1] === "observe") result = service.commandObserve({ run_id: args[2] });
      else if (args[0] === "command" && args[1] === "cancel") result = service.commandCancel({ run_id: args[2] });
      else if (args[0] === "command" && args[1] === "retry") result = await service.commandRetry({ run_id: args[2] });
      else if (args[0] === "adapter" && args[1] === "list") result = service.adapterManifestList({ limit: option(args, "--limit") === undefined ? 50 : Number(option(args, "--limit")) });
      else if (args[0] === "adapter" && args[1] === "get") result = service.adapterManifestGet({ adapter_id: args[2] });
      else if (args[0] === "adapter" && args[1] === "health") result = service.adapterHealth({ adapter_id: args[2] });
      else if (args[0] === "adapter" && args[1] === "conformance") result = service.adapterConformance({ adapter_id: args[2] });
      else if (args[0] === "adapter" && args[1] === "quarantine") result = service.adapterQuarantine({ adapter_id: args[2], reason: option(args, "--reason") });
      else if (args[0] === "adapter" && args[1] === "rollback") result = service.adapterRollback({ adapter_id: args[2] });
      else if (args[0] === "adapter" && args[1] === "install") result = await service.adapterInstall({ manifest_path: option(args, "--manifest"), integrity: option(args, "--integrity") });
      else if (args[0] === "openapi" && args[1] === "import") result = await service.openApiImport({ document: await readFile(String(option(args, "--file")), "utf8") });
      else if (args[0] === "source" && args[1] === "add") result = await service.sourceAdd({ path: args[2] });
      else if (args[0] === "source" && args[1] === "list") result = service.sourceList();
      else if (args[0] === "source" && args[1] === "scan") result = await service.sourceScan({ source_id: args[2] });
      else if (args[0] === "capability" && args[1] === "search") result = await service.capabilitySearch({ query: args.slice(2).join(" ") });
      else if (args[0] === "capability" && ["disable", "enable", "uninstall", "install", "list"].includes(args[1] ?? "")) {
        const name = args[2];
        const action = args[1]!;
        const settings = loadSettingsSync(paths);
        const { defaults, installed, disabled } = settings.capabilities;
        if (action === "list") {
          result = { ...settings.capabilities, lifecycle: service.capabilityLifecycleList() };
        } else {
          if (!name) throw new Error(`capability ${action} requires a capability id`);
          if (action === "disable" || action === "uninstall") {
            const next = saveSettingsSync({ capabilities: {
              installed: installed.filter(item => item !== name),
              disabled: disabled.includes(name) ? disabled : [...disabled, name],
            } }, paths);
            if (action === "disable") service.capabilityLifecycleDisable({ capability_id: name, reason: "user_disabled" });
            else service.capabilityLifecycleRetire({ capability_id: name, reason: "user_uninstalled" });
            result = { name, action, capabilities: next.capabilities };
          } else if (action === "enable") {
            const next = saveSettingsSync({ capabilities: {
              disabled: disabled.filter(item => item !== name),
              installed: installed.includes(name) ? installed : [...installed, name],
            } }, paths);
            service.capabilityLifecycleInstall({ capability_id: name });
            service.capabilityLifecycleActivate({ capability_id: name });
            result = { name, action, capabilities: next.capabilities };
          } else {
            const next = saveSettingsSync({ capabilities: {
              installed: installed.includes(name) ? installed : [...installed, name],
              disabled: disabled.filter(item => item !== name),
              defaults: defaults.includes(name) ? defaults : [...defaults, name],
            } }, paths);
            service.capabilityLifecycleRegister({ capability_id: name, name, source: `marketplace:${name}`, effect: "read_only" });
            service.capabilityLifecycleInstall({ capability_id: name });
            result = { name, action, capabilities: next.capabilities };
          }
        }
      }
      else if (args[0] === "task" && args[1] === "list") result = service.taskList({});
      else if (args[0] === "kit" && args[1] === "list") result = service.capabilityKitList({});
      else if (args[0] === "kit" && args[1] === "install-builtins") result = service.capabilityKitInstallBuiltins();
      else if (args[0] === "kit" && args[1] === "describe") result = service.capabilityKitDistribution({ kit_id: args[2] });
      else if (args[0] === "kit" && args[1] === "conformance") result = service.capabilityKitConformance({ kit_id: args[2] });
      else if (args[0] === "codex" && args[1] === "prepare") result = service.codexDispatchPrepare({ task_id: option(args, "--task"), workspace: option(args, "--workspace"), prompt: option(args, "--prompt"), dispatch_id: option(args, "--id"), sandbox: option(args, "--sandbox"), model: option(args, "--model"), timeout_ms: option(args, "--timeout-ms"), output_limit: option(args, "--output-limit") });
      else if (args[0] === "codex" && args[1] === "execute") result = await service.codexDispatchExecute({ dispatch_id: option(args, "--id"), prompt: option(args, "--prompt"), authorization_request_id: option(args, "--authorization"), notification_ref: option(args, "--notification-ref") });
      else if (args[0] === "claude" && args[1] === "prepare") result = service.claudeDispatchPrepare({ task_id: option(args, "--task"), workspace: option(args, "--workspace"), prompt: option(args, "--prompt"), dispatch_id: option(args, "--id"), sandbox: option(args, "--sandbox"), model: option(args, "--model"), max_turns: option(args, "--max-turns"), max_budget_usd: option(args, "--max-budget-usd"), timeout_ms: option(args, "--timeout-ms"), output_limit: option(args, "--output-limit") });
      else if (args[0] === "claude" && args[1] === "execute") result = await service.claudeDispatchExecute({ dispatch_id: option(args, "--id"), prompt: option(args, "--prompt"), authorization_request_id: option(args, "--authorization"), notification_ref: option(args, "--notification-ref") });
      else if (args[0] === "host-run" && args[1] === "start") result = await new SupervisorClient(paths).call("POST", "/runs/start", { host: option(args, "--host"), dispatch_id: option(args, "--dispatch"), prompt: option(args, "--prompt"), run_id: option(args, "--id"), authorization_request_id: option(args, "--authorization"), notification_ref: option(args, "--notification-ref") });
      else if (args[0] === "host-run" && args[1] === "get") result = await new SupervisorClient(paths).call("GET", `/runs/${encodeURIComponent(String(args[2] ?? ""))}`);
      else if (args[0] === "host-run" && args[1] === "cancel") result = await new SupervisorClient(paths).call("POST", `/runs/${encodeURIComponent(String(args[2] ?? ""))}/cancel`, { reason: option(args, "--reason") ?? "user_requested" });
      else if (args[0] === "host-run" && args[1] === "recover") result = service.hostRunRecover({ owner_id: option(args, "--owner"), confirmed_original_runner_stopped: args.includes("--confirmed") });
      else if (args[0] === "home" && args.length === 1) result = service.homeView({ limit: option(args, "--limit") });
      else if (args[0] === "supervisor" && args[1] === "status") result = await new SupervisorClient(paths).status();
      else if (args[0] === "supervisor" && args[1] === "run") {
        const supervisor = new LocalSupervisor(service, paths); const started = await supervisor.start(option(args, "--port") === undefined ? 0 : Number(option(args, "--port")));
        stdout.write(`Craft Supervisor: ${String(started.url)}\n`); await new Promise<void>((resolve) => { const stop = () => resolve(); process.once("SIGINT", stop); process.once("SIGTERM", stop); }); await supervisor.close(); return;
      }
      else if (args[0] === "usage") result = service.usageReport({ from: option(args, "--from"), to: option(args, "--to") });
      else if (args[0] === "settings" && args[1] === "show") result = service.settingsGet();
      else if (args[0] === "settings" && args[1] === "reset") result = service.settingsReset();
      else if (args[0] === "settings" && args[1] === "update") result = service.settingsUpdate(JSON.parse(option(args, "--json") ?? "{}") as JsonObject);
      else if (args[0] === "serve" || args[0] === "gui") {
        const directory = option(args, "--workbench-dir");
        if (args[0] === "gui" && !directory) throw new Error("Workbench has moved to craft-workbench; use its start command or pass --workbench-dir explicitly");
        const workbenchDir = directory ? resolve(directory) : null;
        if (workbenchDir !== null) await access(resolve(workbenchDir, "index.html"));
        const supervisor = new LocalSupervisor(service, paths); const supervisorRun = await supervisor.startOrReuse(0); const server = new LocalWorkbenchServer(service, undefined, { workbenchDir });
        try { const started = await server.start(option(args, "--port") === undefined ? 4173 : Number(option(args, "--port"))); const workbenchUrl = started.url.replace("/#token=", "/workbench#token=");
          stdout.write(`Craft API: ${started.url}\n`);
          if (workbenchDir !== null) stdout.write(`Craft Workbench: ${workbenchUrl}\n`);
          if (args[0] === "gui") openBrowser(workbenchUrl, process.platform, undefined, { mode: loadSettingsSync(paths).workbench.browserMode }); await new Promise<void>((resolve) => {
            const parentPipe = args.includes("--parent-stdin");
            const stop = () => { process.off("SIGINT", stop); process.off("SIGTERM", stop); if (parentPipe) { process.stdin.off("end", stop); process.stdin.pause(); } resolve(); };
            process.once("SIGINT", stop); process.once("SIGTERM", stop);
            if (parentPipe) { process.stdin.once("end", stop); process.stdin.resume(); }
          }); }
        finally { await server.close(); if (supervisorRun.owned) await supervisor.close(); } return;
      }
      else if (args[0] === "inbox" && args[1] === "refresh") result = service.attentionRefresh({ limit: option(args, "--limit") });
      else if (args[0] === "inbox" && args[1] === "list") result = service.attentionList({ audience: option(args, "--audience"), limit: option(args, "--limit") });
      else if (args[0] === "inbox" && args[1] === "ack") result = service.attentionDecide({ item_id: args[2], decision: "acknowledge", decided_by: option(args, "--by") ?? "local-user", reason: option(args, "--reason") });
      else if (args[0] === "inbox" && args[1] === "defer") result = service.attentionDecide({ item_id: args[2], decision: "defer", decided_by: option(args, "--by") ?? "local-user", deferred_until: option(args, "--until"), reason: option(args, "--reason") });
      else if (args[0] === "inbox" && (args[1] === "batch-ack" || args[1] === "batch-defer")) result = service.attentionDecideBatch({
        item_ids: option(args, "--ids")?.split(",").map((id) => id.trim()).filter(Boolean) ?? [],
        decision: args[1] === "batch-defer" ? "defer" : "acknowledge",
        decided_by: option(args, "--by") ?? "local-user",
        deferred_until: option(args, "--until"), reason: option(args, "--reason"),
      });
      else if (args[0] === "inbox" && args[1] === "poll") {
        // 消息插件本地轮询：把 drop 目录（可指向挂载的云电脑目录）里的新消息
        // 经 messageIngest 门禁（脱敏+归一）存入收件箱。纯工程、0 Token。
        const dropDirs = args.slice(2).filter((token) => !token.startsWith("--"));
        result = await service.messagePoll({ drop_dirs: dropDirs });
      }
      else if (args[0] === "worker") {
        const runFileAcceptance = () => runBuiltinAcceptanceTicks(service);
        // 定时消息拉取：只有 settings.messageSources.enabled 打开且到达
        // intervalMs 才轮询；纯工程、0 Token，一源失败由 messagePoll 按源上报。
        let lastMessagePollAt = 0;
        let lastContextSyncAt = 0;
        const pollConfiguredMessages = async () => {
          const sources = loadSettingsSync(paths).messageSources;
          if (!sources.enabled) return;
          const now = Date.now();
          if (now - lastMessagePollAt < sources.intervalMs) return;
          lastMessagePollAt = now;
          await service.messagePoll();
        };
        const syncConfiguredContext = async () => {
          const sync = loadSettingsSync(paths).contextSync;
          if (!sync.enabled) return;
          const now = Date.now();
          if (now - lastContextSyncAt < sync.intervalMs) return;
          lastContextSyncAt = now;
          await service.contextSyncRun();
        };
        const worker = new LocalMaintenanceWorker(new MaintenanceKernel(service), paths, { afterTick: async () => {
          await runFileAcceptance(); await pollConfiguredMessages(); await syncConfiguredContext();
        } });
        if (args[1] === "tick") result = { maintenance: new MaintenanceKernel(service).tick(), acceptance: await runFileAcceptance() };
        else if (args[1] === "status") result = await worker.status();
        else if (args[1] === "run") {
          const controller = new AbortController(); const stop = () => controller.abort(); process.once("SIGINT", stop); process.once("SIGTERM", stop);
          try { result = await worker.run({ intervalMs: option(args, "--interval-ms") === undefined ? undefined : Number(option(args, "--interval-ms")), signal: controller.signal }); }
          finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
        } else throw new Error("worker requires tick, run, or status.");
      }
      else if (args[0] === "notes") {
        if (args[1] !== "locations") throw new Error("notes requires the locations subcommand.");
        const subcommand = args[2];
        const locationArgs = [args[0], ...args.slice(2)];
        const host = option(args, "--host");
        const promote = args.includes("--promote");
        if (subcommand === "record") {
          if (!locationArgs[2] || !locationArgs[3]) throw new Error("notes locations record requires <path> and <description>");
          result = service.craftNotesLocationRecord({ path: locationArgs[2], description: locationArgs[3], host_kind: host, promote });
        } else if (subcommand === "candidates") {
          result = service.craftNotesCandidateList({ limit: option(args, "--limit") });
        } else if (subcommand === "qualify") {
          result = service.craftNotesQualificationRun({ limit: option(args, "--limit") });
        } else if (subcommand === "confirm") {
          if (!locationArgs[2]) throw new Error("notes locations confirm requires <id>");
          const expectedVersion = option(args, "--expected-version");
          if (!expectedVersion || !Number.isSafeInteger(Number(expectedVersion)) || Number(expectedVersion) < 1)
            throw new Error("notes locations confirm requires --expected-version <positive integer>");
          result = service.craftNotesConfirm({ id: locationArgs[2], expected_version: Number(expectedVersion) });
        } else if (subcommand === "promote") {
          if (!locationArgs[2]) throw new Error("notes locations promote requires <id>");
          result = service.craftNotesLocationPromote({ id: locationArgs[2] });
        } else if (subcommand === "resolve") {
          const byDesc = option(args, "--by-desc"); const byPath = option(args, "--by-path");
          if (byDesc === undefined && byPath === undefined) throw new Error("notes locations resolve requires --by-desc <text> or --by-path <path>");
          result = service.craftNotesLocationResolve({ description: byDesc, path: byPath, limit: option(args, "--limit") });
        } else if (subcommand === "list") {
          result = service.craftNotesLocationList({ status: option(args, "--status"), host_kind: host, limit: option(args, "--limit") });
        } else throw new Error("notes locations requires record, candidates, qualify, confirm, promote, resolve, or list.");
      }
      else throw new Error(`Unknown command: ${args.join(" ")}`);
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally { if (!owned) store.close(); }
    return;
  }
  if (args[0] === "init" && args.length > 1) {
    const saved = await initializeCliConfig(nonInteractiveInit(args.slice(1)), paths);
    stdout.write(`${JSON.stringify(publicConfig(saved), null, 2)}\n`);
    return;
  }
  if (args.length && args[0] !== "init") throw new Error(`Unknown command: ${args.join(" ")}`);
  let config = await loadConfig(paths);
  if (args[0] === "init" || !config) {
    if (!stdin.isTTY || !stdout.isTTY) throw new Error("非交互环境请使用 craft init --mode 或 craft provider add。");
    config = await initializeCliConfig(await interactiveInit(), paths);
  }
  stdout.write(config.activeMode === "agent"
    ? config.runtime.kind === "unconfigured" ? "需要模型时再运行 craft init。\n" : "运行 craft 开始对话，或用 craft exec 发送一个目标。\n"
    : config.activeMode === "supervisor"
      ? `已配置客户端：${config.supervisor.hosts.join(", ") || "无"}\n`
      : "已配置为能力提供方，可以从插件或 MCP 连接。\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`craft: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
