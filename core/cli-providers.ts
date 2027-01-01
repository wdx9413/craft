import { spawnSync } from "node:child_process";
import { mkdir, readFile, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { findClaudeExecutable } from "./infrastructure/claude-executable.ts";
import { workbenchCliPath } from "./infrastructure/cli-path.ts";
import { resolveCodexExecutable } from "./infrastructure/codex-executable.ts";
import { initializeConfig, loadConfig, type CraftConfig, type DirectProvider, type InitInput } from "./config.ts";
import { atomicPrivateJson, type craftPaths } from "./infrastructure/paths.ts";
import { credentialStatus, defineProvider, providerFromConfig, specFromConfig, type ModelProviderSpec } from "./model-gateway.ts";
import { storedSecretNames } from "./secrets-store.ts";
import { defaultSettings, normalizeSettings, type CraftModelConfig } from "./settings.ts";

type Paths = ReturnType<typeof craftPaths>;
const ADD = "craft provider add <id> --base-url <URL> --model <MODEL> --api-key-env <NAME> [--protocol openai-compatible|anthropic]";
const EMPTY = `还没有模型。请运行 ${ADD}`;
const USAGE = "用法 craft provider add|list、craft model list|use <id>、craft auth status|login codex|claude";

function checkFields(...fields: string[]) {
  if (fields.some(value => /[\p{Cc}\p{Cf}]|\bsk-|\b(?:api[_-]?key|password|token|secret)\s*=/iu.test(value))) {
    throw new Error("模型配置不能包含密钥或控制字符，请用 --api-key-env 指定环境变量名。");
  }
}

function modelEntry(spec: ModelProviderSpec): CraftModelConfig {
  return { id: spec.provider, name: spec.label, protocol: spec.protocol, baseUrl: spec.base_url,
    model: spec.models.standard!, apiKeyEnv: spec.api_key_env, supportsTools: spec.supports_tools };
}

function parseProvider([id, ...args]: string[]): CraftModelConfig {
  checkFields(id, ...args);
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index], value = args[index + 1];
    if (!["--base-url", "--model", "--api-key-env", "--protocol"].includes(flag) || options.has(flag)
        || !value?.trim() || value.startsWith("--")) throw new Error(ADD);
    options.set(flag, value.trim());
  }
  try {
    return modelEntry(defineProvider({ provider: id, protocol: options.get("--protocol") ?? "openai-compatible",
      base_url: options.get("--base-url"), models: { standard: options.get("--model") }, api_key_env: options.get("--api-key-env") }));
  } catch { throw new Error(`请使用有效的模型 ID、无凭据的 HTTP(S) 地址和大写环境变量名。用法 ${ADD}`); }
}

// The regular settings loader recovers from invalid JSON with defaults. Append to
// the original document so unknown fields and existing model entries survive.
async function readModels(paths: Paths) {
  try {
    const raw = await readFile(paths.settingsFile, "utf8").catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const settings: Record<string, unknown> = raw === null ? defaultSettings(paths) : JSON.parse(raw.replace(/^\uFEFF/u, ""));
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error();
    const { models } = normalizeSettings(settings, paths);
    for (const model of models) {
      checkFields(model.id, model.name, model.model, model.baseUrl, model.apiKeyEnv);
      providerFromConfig({ ...model, name: model.id });
    }
    const entries = Array.isArray(settings.models) ? settings.models : [];
    return { models, append: (model: CraftModelConfig) => atomicPrivateJson(paths.settingsFile,
      { ...settings, models: [...entries, model], updatedAt: new Date().toISOString() }) };
  } catch { throw new Error("无法读取 settings.json，请先检查模型配置。"); }
}

function currentModel(provider: DirectProvider, models: CraftModelConfig[]) {
  checkFields(provider.name, provider.model, provider.baseUrl);
  const spec = providerFromConfig(provider);
  const active = modelEntry(spec);
  // Workbench IDs can include underscores, which the gateway converts to dashes.
  if (models.some(model => model.id === provider.name)) active.id = provider.name;
  const registered = models.find(model => model.id === active.id);
  if (registered && (endpoint(registered) !== endpoint(active) || registered.model !== active.model || registered.apiKeyEnv !== active.apiKeyEnv)) {
    throw new Error("运行配置与同名模型冲突，请先核对 config.json 和 settings.json。");
  }
  return { spec: registered ? specFromConfig(registered) : spec, active, registered };
}

function endpoint(provider: DirectProvider) {
  return `${provider.protocol} ${new URL(provider.baseUrl).href.replace(/\/+$/u, "")}`;
}

const HOST_CREDENTIALS = new Set(["CODEX_CLI_AUTH_STORE", "CLAUDE_CODE_AUTH_STORE", "CODEX_ACCESS_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]);

function checkCredential(model: CraftModelConfig, models: CraftModelConfig[], config: CraftConfig | null) {
  if (HOST_CREDENTIALS.has(model.apiKeyEnv)) throw new Error("宿主凭据不能用作直连 API 密钥。");
  const others: DirectProvider[] = [...models];
  if (config?.semanticSearch) others.push(config.semanticSearch.provider);
  if (others.some(other => other.apiKeyEnv?.toUpperCase() === model.apiKeyEnv && endpoint(other) !== endpoint(model))) {
    throw new Error("此凭据已用于另一端点，请指定独立的 --api-key-env。");
  }
}

/** Init, probe and execution must check the same destination as `model use`. */
export async function checkedProvider(provider: DirectProvider, config: CraftConfig | null, paths: Paths) {
  const { models } = await readModels(paths);
  const { spec, active } = currentModel(provider, models);
  if (config?.runtime.kind === 'direct-api') models.push(modelEntry(providerFromConfig(config.runtime.provider!)));
  checkCredential(active, models, config);
  return spec;
}

export async function initializeCliConfig(input: InitInput, paths: Paths) {
  return withModelLock(paths, async () => {
    if (input.provider) await checkedProvider(input.provider, await loadConfig(paths), paths);
    return initializeConfig(input, paths);
  });
}

function directProvider(model: CraftModelConfig): DirectProvider {
  const { protocol, baseUrl, apiKeyEnv } = model;
  let name = model.id;
  try {
    if (providerFromConfig(model).provider === model.id) name = model.name;
  } catch { /* A Workbench display label need not be a valid gateway ID. */ }
  return { name, protocol, baseUrl, model: model.model, apiKeyEnv };
}

export const selectionHint = '尚未选用模型。运行 craft model list 查看，临时用 --model <id>，设为默认用 craft model use <id>。';

/** The terminal needs a choice of destinations, never the stored credentials. */
export async function modelChoices(paths: Paths) {
  const { models } = await readModels(paths);
  return models.map(({ id, model, baseUrl }) => ({ id, model, baseUrl }));
}

async function catalog(paths: Paths, config: CraftConfig | null) {
  const { models, append } = await readModels(paths);
  const { active, registered } = config?.runtime.kind === 'direct-api' ? currentModel(config.runtime.provider!, models) : { active: undefined, registered: undefined };
  // An init-only model belongs in the same list as models saved in settings.json.
  if (active && !registered) models.unshift(active);
  return { models, append, active, registered };
}

/** A temporary choice must have the same identity as the corresponding default, including an implicit key name. */
export async function namedProvider(id: string, paths: Paths) {
  const config = await loadConfig(paths);
  const { models, active } = await catalog(paths, config);
  if (active?.id === id) return config!.runtime.provider;
  const model = models.find(entry => entry.id === id);
  return model && directProvider(model);
}

async function select(model: CraftModelConfig, config: CraftConfig | null, paths: Paths) {
  const provider = directProvider(model);
  if (!config) await initializeConfig({ mode: "agent", runtimeKind: "direct-api", provider }, paths);
  else await atomicPrivateJson(paths.configFile, { ...config, runtime: { kind: "direct-api", provider }, updatedAt: new Date().toISOString() });
}

function login(host: string, paths: Paths): string {
  if (host !== "codex" && host !== "claude") throw new Error(USAGE);
  const args = host === "codex" ? ["login"] : ["auth", "login"];
  const command = [host, ...args].join(" ");
  const guide = `请在交互终端运行 ${command}，按官方 CLI 提示登录。宿主登录不会配置直连 API。`;
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY || process.env.CI) return guide;

  // Forward the native profile and terminal, without handing model keys to a subprocess.
  const path = workbenchCliPath();
  const env: NodeJS.ProcessEnv = { PATH: path, DISABLE_AUTOUPDATER: "1" };
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TEMP", "TMP", "TMPDIR", "LANG", "TERM",
    "DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) {
    env[name] = process.env[name];
  }
  let result;
  try {
    const executable = host === "codex" ? resolveCodexExecutable(path, process.platform, process.arch, paths.settingsFile)
      : findClaudeExecutable(path, process.platform, paths.settingsFile);
    result = spawnSync(executable, args, { stdio: "inherit", shell: false, env });
  } catch { return `无法启动官方 CLI。${guide}`; }
  if (result.error) return `无法启动官方 CLI。${guide}`;
  if (result.status !== 0) throw new Error(`登录未完成。${guide}`);
  return `${command} 已完成。登录由宿主管理，直连 API 配置未变。`;
}

export async function providerCommand(args: string[], paths: ReturnType<typeof craftPaths>): Promise<string> {
  const [command, action, id] = args;
  if (command === "auth" && action === "login" && args.length === 3) return login(id, paths);
  const writes = (command === "provider" && action === "add") || (command === "model" && action === "use");
  return writes ? withModelLock(paths, () => modelCommand(args, paths)) : modelCommand(args, paths);
}

async function withModelLock<T>(paths: Paths, write: () => Promise<T>) {
  // Atomic renames alone cannot protect a read-modify-write across two CLI processes.
  const lock = join(paths.root, ".cli-providers.lock");
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  try { await mkdir(lock, { mode: 0o700 }); }
  catch { throw new Error("无法锁定模型配置，请稍后重试或检查 .cli-providers.lock。"); }
  try { return await write(); }
  finally { await rmdir(lock); }
}

async function modelCommand(args: string[], paths: Paths): Promise<string> {
  const [command, action, id] = args;
  const config = await loadConfig(paths).catch(() => { throw new Error("无法读取 config.json，请先检查运行配置。"); });
  const hint = config && config.activeMode !== "agent" ? `。当前为 ${config.activeMode} 模式，运行前请执行 craft mode agent` : "";
  const { models, append, active, registered } = await catalog(paths, config);
  if (command === "auth" && action === "status" && args.length === 2) {
    if (config?.runtime.kind === "codex-cli") return `Codex CLI 登录状态请运行 codex login status${hint}`;
    if (config?.runtime.kind === "claude-code") return `Claude Code 登录状态请运行 claude auth status${hint}`;
    if (!active) return (models.length ? selectionHint : EMPTY) + hint;
    checkCredential(active, models, config);
    const status = credentialStatus(specFromConfig(registered ?? active));
    const configured = status.configured || storedSecretNames(paths).includes(active.apiKeyEnv);
    return `${active.id}  ${active.apiKeyEnv} ${configured ? "已配置（未联网验证）" : "未配置"}${hint}`;
  }
  if ((command === "provider" || command === "model") && action === "list" && args.length === 2) {
    return models.map(model => {
      const details = command === "provider" ? `${model.protocol}  ${model.baseUrl}  ${model.apiKeyEnv}` : model.model;
      return `${active?.id === model.id ? "*" : " "} ${model.id}  ${details}`;
    }).join("\n") || EMPTY;
  }
  if (command === "provider" && action === "add") {
    const model = parseProvider(args.slice(2));
    if (models.some(m => m.id === model.id)) throw new Error("模型 ID 已存在，请换一个 ID。");
    checkCredential(model, models, config);
    await append(model);
    if (!config && models.length === 0) {
      await select(model, config, paths);
      return `已添加并选用 ${model.id}`;
    }
    return `已添加 ${model.id}。切换请运行 craft model use ${model.id}${hint}`;
  }
  if (command === "model" && action === "use" && args.length === 3) {
    const model = models.find(m => m.id === id);
    if (!model) throw new Error("找不到模型，请运行 craft model list。");
    checkCredential(model, models, config);
    if (active?.id !== id) {
      if (active && !registered) await append(active);
      await select(model, config, paths);
    }
    return `已选用 ${model.id}（${model.model}）${hint}`;
  }
  throw new Error(USAGE);
}
