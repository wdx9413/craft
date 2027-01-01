import assert from "node:assert/strict";
import childProcess, { type SpawnSyncOptions } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkedProvider, initializeCliConfig, namedProvider, providerCommand } from "../core/cli-providers.ts";
import { initializeConfig, loadConfig } from "../core/config.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { providerFromConfig } from "../core/model-gateway.ts";
import { loadSettings } from "../core/settings.ts";
import { writeSecret } from "../core/secrets-store.ts";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "craft-cli-providers-"));
  const previous = process.env;
  process.env = {};
  t.after(() => { process.env = previous; });
  t.after(() => rm(root, { recursive: true, force: true }));
  const paths = craftPaths(root);
  const run = (...args: string[]) => providerCommand(args, paths);
  return { paths, run };
}

const add = (id = "alpha", url = "https://one.test/v1", env = "CRAFT_TEST_ALPHA") =>
  ["provider", "add", id, "--base-url", url, "--model", `family/${id}`, "--api-key-env", env];
const second = [...add("beta", "https://two.test/v1/", "CRAFT_TEST_BETA"), "--protocol", "anthropic"];

test("list and status on a fresh root do not initialize storage", async t => {
  const { paths, run } = await fixture(t);
  for (const args of [["provider", "list"], ["model", "list"], ["auth", "status"]]) {
    assert.match(await run(...args), /craft provider add/u);
  }
  assert.deepEqual(await readdir(paths.root), []);
});

test("only the first provider on an empty installation becomes the direct runtime", async t => {
  const { paths, run } = await fixture(t);
  assert.match(await run(...add()), /alpha/u);
  const initial = await loadConfig(paths);
  assert.equal(initial?.activeMode, "agent");
  assert.deepEqual(initial?.runtime, { kind: "direct-api", provider: {
    name: "alpha", model: "family/alpha", protocol: "openai-compatible", baseUrl: "https://one.test/v1", apiKeyEnv: "CRAFT_TEST_ALPHA",
  } });
  assert.match(await run(...second), /craft model use beta/u);
  assert.deepEqual(await loadConfig(paths), initial);
  assert.deepEqual((await loadSettings(paths)).models.map(model => model.id), ["alpha", "beta"]);
  const before = await readFile(paths.settingsFile, "utf8");
  assert.match(await run("provider", "list"), /^\* alpha.*openai-compatible.*\n +beta.*anthropic/u);
  assert.match(await run("model", "use", "beta"), /beta/u);
  const active = (await loadConfig(paths))!.runtime.provider!;
  const spec = providerFromConfig(active);
  assert.deepEqual([spec.provider, spec.models.standard, spec.base_url, spec.api_key_env, spec.chat_path],
    ["beta", "family/beta", "https://two.test/v1", "CRAFT_TEST_BETA", "/messages"]);
  const list = await run("model", "list");
  assert.match(list, /^\* beta.*family\/beta/mu);
  assert.doesNotMatch(list, /\n$/u);
  assert.equal(await readFile(paths.settingsFile, "utf8"), before);
  assert.deepEqual(await readdir(paths.databaseDir), []);
});

test("an existing runtime and unrelated settings survive an add and explicit selection", async t => {
  const { paths, run } = await fixture(t);
  const existing = await initializeConfig({ mode: "supervisor", supervisorHosts: ["generic-mcp"], contentLanguage: "fr-CA",
    semanticSearch: { provider: { name: "embedding", protocol: "openai-compatible", baseUrl: "https://embed.test", model: "e", apiKeyEnv: "CRAFT_TEST_EMBED" } },
  }, paths);
  const preferences = { theme: "dark", workbench: { pilotConcurrency: 6, future: "keep" }, future: true, lastProvider: "unchanged" };
  await writeFile(paths.settingsFile, JSON.stringify(preferences));
  assert.match(await run(...add()), /craft mode agent/u);
  assert.deepEqual(await loadConfig(paths), existing);
  const saved = JSON.parse(await readFile(paths.settingsFile, "utf8"));
  assert.deepEqual(saved, { ...preferences, updatedAt: saved.updatedAt, models: saved.models });
  assert.match(await run("model", "use", "alpha"), /craft mode agent/u);
  assert.match(await run("auth", "status"), /craft mode agent/u);
  const next = await loadConfig(paths);
  assert.equal(next?.runtime.provider?.name, "alpha");
  assert.deepEqual(next, { ...existing, updatedAt: next?.updatedAt, runtime: next?.runtime });
});

test("auth status reports only the selected key reference for environment or Workbench credentials", async t => {
  const { paths, run } = await fixture(t);
  const variable = `CRAFT_TEST_ONLY_${process.pid}`;
  await run(...add("alpha", "https://one.test", variable));
  assert.match(await run("auth", "status"), new RegExp(`${variable}.*未配置`, "u"));
  process.env[variable] = "fixture-environment";
  const status = await run("auth", "status");
  assert.match(status, new RegExp(`alpha.*${variable}.*已配置`, "u"));
  await run(...second);
  await run("model", "use", "beta");
  await writeSecret(paths, "CRAFT_TEST_BETA", "fixture-workbench");
  const local = await run("auth", "status");
  assert.match(local, /beta.*CRAFT_TEST_BETA.*已配置/u);
  assert.doesNotMatch(local, /alpha/u);
  assert.equal(process.env.CRAFT_TEST_BETA, undefined);
  for (const content of [status, local, await run("provider", "list"), await run("model", "list"),
    await readFile(paths.settingsFile, "utf8"), await readFile(paths.configFile, "utf8")]) {
    assert.doesNotMatch(content, /fixture-(?:environment|workbench)/u);
  }
});

function mockTerminal(t: TestContext) {
  process.env = { CRAFT_CODEX_EXECUTABLE: process.execPath, CRAFT_CLAUDE_EXECUTABLE: process.execPath, CRAFT_TEST_ALPHA: "fixture-environment" };
  for (const stream of [process.stdin, process.stdout, process.stderr]) {
    const original = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(stream, "isTTY", original);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
  const calls: Array<{ file: string; args: string[]; options: SpawnSyncOptions }> = [];
  const result: { status: number | null; error?: Error } = { status: 0 };
  const mock = t.mock.method(childProcess, "spawnSync", (file: string, args: string[], options: SpawnSyncOptions) => {
    calls.push({ file, args, options });
    return result;
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return { calls, result };
}

test("login is explicit, interactive and delegated to native CLIs with no shell or key forwarding", async t => {
  const { paths, run } = await fixture(t);
  const { calls } = mockTerminal(t);
  for (const args of [[], ["unknown"], ["codex", "--with-api-key"], ["claude", "extra"]]) {
    await assert.rejects(run("auth", "login", ...args), /codex\|claude/u);
  }
  process.stdin.isTTY = false;
  assert.match(await run("auth", "login", "codex"), /codex login/u);
  process.stdin.isTTY = true;
  process.stdout.isTTY = false;
  assert.match(await run("auth", "login", "claude"), /claude auth login/u);
  process.stdout.isTTY = true;
  process.stderr.isTTY = false;
  assert.match(await run("auth", "login", "codex"), /codex login/u);
  process.stderr.isTTY = true;
  process.env.CI = "true";
  assert.match(await run("auth", "login", "claude"), /claude auth login/u);
  delete process.env.CI;
  assert.equal(calls.length, 0);
  assert.match(await run("auth", "login", "codex"), /codex login/u);
  assert.match(await run("auth", "login", "claude"), /claude auth login/u);
  assert.deepEqual(calls.map(call => call.args), [["login"], ["auth", "login"]]);
  for (const { file, options } of calls) {
    assert.equal(file, process.execPath);
    assert.equal(options.stdio, "inherit");
    assert.equal(options.shell, false);
    assert.equal(options.env?.CRAFT_TEST_ALPHA, undefined);
    assert.equal(options.env?.DISABLE_AUTOUPDATER, "1");
  }
  assert.deepEqual(await readdir(paths.root), []);
});

test("host status and unavailable binaries give native instructions without claiming a login", async t => {
  const { paths, run } = await fixture(t);
  const { calls, result } = mockTerminal(t);
  await initializeConfig({ mode: "agent", runtimeKind: "codex-cli" }, paths);
  assert.match(await run("auth", "status"), /codex login status/u);
  const original = await initializeConfig({ mode: "agent", runtimeKind: "claude-code" }, paths);
  assert.match(await run("auth", "status"), /claude auth status/u);
  process.env.CRAFT_CLAUDE_EXECUTABLE = join(paths.root, "absent");
  assert.match(await run("auth", "login", "claude"), /claude auth login/u);
  assert.equal(calls.length, 0);
  result.status = null;
  result.error = new Error("fixture-error");
  const unavailable = await run("auth", "login", "codex");
  assert.match(unavailable, /codex login/u);
  assert.doesNotMatch(unavailable, /fixture-error/u);
  delete result.error;
  result.status = 1;
  await assert.rejects(run("auth", "login", "codex"), /未完成.*codex login/u);
  assert.deepEqual(await loadConfig(paths), original);
});

const legacy = { protocol: "openai-compatible" as const, name: "My API", baseUrl: "https://legacy.test/v1", model: "original" };
const saved = { id: "saved", name: "My choice", protocol: "openai-compatible", model: "registered", baseUrl: "https://one.test/v1", apiKeyEnv: "CRAFT_TEST_ALPHA" };

test("an init-only provider remains selectable after switching and protects its implicit key", async t => {
  const { paths, run } = await fixture(t);
  const original = await initializeConfig({ mode: "agent", runtimeKind: "direct-api", provider: legacy }, paths);
  assert.match(await run("model", "list"), /^\* my-api.*original/u);
  assert.match(await run('auth','status'),/my-api.*CRAFT_API_KEY.*未配置/u);
  assert.deepEqual(await namedProvider('my-api',paths),legacy);
  await run("model", "use", "my-api");
  assert.deepEqual(await loadConfig(paths), original);
  await assert.rejects(run(...add("my-api")), /已存在/u);
  await assert.rejects(run(...add("other", "https://two.test", "CRAFT_API_KEY")), /端点/u);
  await run(...add());
  await run("model", "use", "alpha");
  assert.match(await run("model", "list"), /my-api.*original/u);
  await run("model", "use", "my-api");
  assert.deepEqual(providerFromConfig((await loadConfig(paths))!.runtime.provider!), providerFromConfig(legacy));
});

test("init and execution enforce the same credential ownership as model selection, even for implicit keys", async t => {
  const { paths, run } = await fixture(t);
  const init = { mode: 'agent', runtimeKind: 'direct-api', provider: legacy } as const;
  const original = await initializeCliConfig(init, paths);
  const other = { ...legacy, name: 'other', baseUrl: 'https://other.test/v1' };
  await assert.rejects(initializeCliConfig({ ...init, provider: other }, paths), /端点/u);
  await assert.rejects(checkedProvider({ ...other, apiKeyEnv: 'CLAUDE_CODE_OAUTH_TOKEN' }, original, paths), /宿主/u);
  assert.deepEqual(await loadConfig(paths), original);
  await run(...add());
  await assert.rejects(initializeCliConfig({ ...init, provider: { ...other, apiKeyEnv: 'CRAFT_TEST_ALPHA' } }, paths), /端点/u);
  await assert.rejects(checkedProvider({ ...other, name: 'alpha' }, original, paths), /冲突/u);
  assert.equal((await checkedProvider(legacy, original, paths)).api_key_env, 'CRAFT_API_KEY');
  assert.equal((await initializeCliConfig({mode:'agent',runtimeKind:'codex-cli'}, paths)).runtime.kind, 'codex-cli');
});

test("Workbench models keep their complete settings and are not silently selected", async t => {
  const { paths, run } = await fixture(t);
  const item = { ...saved, supportsTools: false, custom: "unchanged" };
  assert.equal(await namedProvider('saved',paths),undefined);
  await writeFile(paths.settingsFile, `\uFEFF${JSON.stringify({ models: [item] })}`);
  await run(...second);
  assert.equal(await loadConfig(paths), null);
  assert.match(await run("auth", "status"), /craft model use/u);
  assert.deepEqual(JSON.parse(await readFile(paths.settingsFile, "utf8")).models[0], item);
  await run("model", "use", "saved");
  assert.deepEqual((await loadConfig(paths))?.runtime.provider, { name: "saved", model: "registered", baseUrl: saved.baseUrl,
    protocol: saved.protocol, apiKeyEnv: saved.apiKeyEnv });
  const once=await namedProvider('saved',paths);
  assert.deepEqual(once,(await loadConfig(paths))?.runtime.provider);
  assert.equal((await checkedProvider(once!,null,paths)).supports_tools,false);
  await assert.rejects(run("model", "use", "missing"), /craft model list/u);
});

test("a Workbench display label never replaces the selectable model ID", async t => {
  const { paths, run } = await fixture(t);
  const item = { ...saved, id: "my_model", name: "1st model on the account" };
  await writeFile(paths.settingsFile, JSON.stringify({ models: [item] }));
  await run("model", "use", item.id);
  assert.equal(await run("model", "list"), "* my_model  registered");
  assert.equal((await loadConfig(paths))?.runtime.provider?.name, item.id);
});

test("two concurrent adds cannot both claim the same ID or lose the selected provider", async t => {
  const { paths, run } = await fixture(t);
  const updates = await Promise.allSettled([run(...add()), run(...add("alpha", "https://two.test/v1", "CRAFT_TEST_OTHER"))]);
  assert.equal(updates.filter(update => update.status === "fulfilled").length, 1);
  const models = (await loadSettings(paths)).models;
  assert.equal(models.length, 1);
  assert.equal(models[0].baseUrl, (await loadConfig(paths))?.runtime.provider?.baseUrl);
  await run(...second);
  assert.equal((await loadSettings(paths)).models.length, 2);
});

test("duplicate IDs and credential reuse on different origins, paths or protocols fail without writes", async t => {
  const { paths, run } = await fixture(t);
  await run(...add());
  await run(...add("same", "https://ONE.test:443/v1/"));
  const before = await readFile(paths.settingsFile, "utf8");
  await assert.rejects(run(...add("alpha", "https://other.test", "CRAFT_TEST_NEW")), /已存在/u);
  for (const args of [add("other", "https://two.test/v1"), add("other", "https://one.test/v2"),
    [...add("other"), "--protocol", "anthropic"]]) await assert.rejects(run(...args), /端点/u);
  assert.equal(await readFile(paths.settingsFile, "utf8"), before);
  const config = await readFile(paths.configFile, "utf8");
  await writeFile(paths.settingsFile, JSON.stringify({ models: [{ ...saved, baseUrl: "https://two.test" }] }));
  await assert.rejects(run("model", "use", "saved"), /端点/u);
  await assert.rejects(run("auth", "status"), /端点/u);
  await writeFile(paths.settingsFile, JSON.stringify({ models: [saved, { ...saved, id: "unsafe", baseUrl: "https://two.test" }] }));
  await assert.rejects(run("model", "use", "unsafe"), /端点/u);
  await writeFile(paths.settingsFile, JSON.stringify({ models: [{ ...saved, id: "alpha" }] }));
  await assert.rejects(run("model", "use", "alpha"), /冲突/u);
  assert.equal(await readFile(paths.configFile, "utf8"), config);
});

test("the configured embedding credential cannot be reassigned to another endpoint", async t => {
  const { paths, run } = await fixture(t);
  await initializeConfig({ mode: "agent", semanticSearch: { provider: { ...legacy, apiKeyEnv: "CRAFT_TEST_ALPHA" } } }, paths);
  await assert.rejects(run(...add()), /端点/u);
  assert.equal((await loadConfig(paths))?.runtime.kind, "unconfigured");
});

test("invalid Workbench entries and unavailable settings never cause a partial switch", async t => {
  const { run, paths } = await fixture(t);
  const config = await initializeConfig({ mode: "agent", runtimeKind: "direct-api", provider: legacy }, paths);
  await mkdir(paths.settingsFile);
  await assert.rejects(run(...add()), /settings\.json/u);
  await rm(paths.settingsFile, { recursive: true });
  for (const entry of [{ ...saved, apiKeyEnv: "not-an-env" }, { ...saved, baseUrl: "https://u*@two.test" },
    { ...saved, apiKeyEnv: "CLAUDE_CODE_OAUTH_TOKEN" }, { ...saved, model: "bad\nline" }]) {
    const contents = JSON.stringify({ models: [entry] });
    await writeFile(paths.settingsFile, contents);
    await assert.rejects(run("model", "use", "saved"), /settings\.json|环境变量|凭据/u);
    assert.equal(await readFile(paths.settingsFile, "utf8"), contents);
    assert.deepEqual(await loadConfig(paths), config);
  }
});

test("CLI rejects unsupported arguments, unsafe labels and embedded credentials without echo or writes", async t => {
  const { paths, run } = await fixture(t);
  for (const args of [[], ["auth", "status", "fixture-marker"], ["model", "list", "unexpected"], ["model", "use"],
    ["provider", "add"], add().slice(0, -2), add().slice(0, -1), [...add(), "--api-key", "fixture-marker"],
    [...add(), "--model", "fixture-marker"], [...add(), "--protocol", "fixture-marker"], [...add(), "--protocol", "--bad"],
    add("Bad ID"), add("foo", "ftp://one.test"), add("foo", "https://one.test", "CODEX_ACCESS_TOKEN"), add("foo", "https://h*@one.test"),
    add("foo", "https://one.test?k=fixture-marker"), add("foo", "https://one.test#fixture-marker"),
    add("foo", "https://one.test", "fixture-marker"), add().map(s => s === "family/alpha" ? "a\nfixture-marker" : s),
    add().map(s => s === "family/alpha" ? "sk-fixture-marker" : s)]) {
    await assert.rejects(run(...args), (error: Error) => !error.message.includes("fixture-marker"));
  }
  assert.deepEqual(await readdir(paths.root), []);
});

test("a damaged file fails closed and malformed values never reach the terminal", async t => {
  const { paths, run } = await fixture(t);
  for (const raw of ["[fixture-marker", "[]", "null", "1", '{"models":{}}', JSON.stringify({ models: [saved, saved] })]) {
    await writeFile(paths.settingsFile, raw);
    await assert.rejects(run(...second), /settings\.json/u);
    assert.equal(await readFile(paths.settingsFile, "utf8"), raw);
  }
  await writeFile(paths.settingsFile, JSON.stringify({ models: [{ ...saved, baseUrl: "https://one.test?key=fixture-marker" }] }));
  await assert.rejects(run("model", "use", "saved"), (error: Error) => !error.message.includes("fixture-marker"));
  assert.equal(await loadConfig(paths), null);
  await initializeConfig({ mode: "agent" }, paths);
  await writeFile(paths.configFile, "[fixture-marker");
  await assert.rejects(run(...add()), (error: Error) => error.message.includes("config.json") && !error.message.includes("fixture-marker"));
});
