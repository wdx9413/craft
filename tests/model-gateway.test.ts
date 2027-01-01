import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { beginLoop, budgetBand, chargeTurn, completeLoop, defineLoopLimits, failLoop, loopSummary, observeStep } from "../core/agent-loop.ts";
import { InternalHostDriver, parseAction } from "../core/internal-host-driver.ts";
import { estimateTokens } from "../core/token-budget.ts";
import { type ChatMessage, PROVIDER_CATALOG, buildChatRequest, credentialStatus, createFetchTransport, defineProvider, parseChatResponse, priceModelUsage,
  providerFromConfig, publicProvider, publicModel, selectModel, specFromConfig, specsFromModels, unconfiguredTransport, type ChatRequest, type ChatResult,
  type ModelProviderSpec, type ModelTransport } from "../core/model-gateway.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore, type JsonObject } from "../core/infrastructure/store.ts";

const openaiSpec = (): ModelProviderSpec => defineProvider({ provider: "demo", label: "Demo", protocol: "openai-compatible",
  base_url: "https://example.test/v1", api_key_env: "DEMO_API_KEY",
  models: { small: "demo-small", standard: "demo-std", frontier: "demo-frontier" } });
const anthropicSpec = (): ModelProviderSpec => defineProvider({ provider: "demo-anthropic", protocol: "anthropic",
  base_url: "https://example.test/v1", api_key_env: "DEMO_ANTHROPIC_KEY", models: { standard: "demo-claude" } });

test("request output caps are valid positive integers for both wire protocols", () => {
  for (const spec of [openaiSpec(), anthropicSpec()]) {
    for (const max_tokens of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => buildChatRequest(spec, { model: "m", messages: [{ role: "user", content: "go" }], max_tokens }), /max_tokens/u);
    }
    for (const max_tokens of [1, 42]) assert.equal(buildChatRequest(spec, { model: "m", messages: [{ role: "user", content: "go" }], max_tokens }).body.max_tokens, max_tokens);
  }
});

test("the provider catalog declares every requested family and no secret material", () => {
  assert.deepEqual(PROVIDER_CATALOG.map((spec) => spec.provider),
    ["codex-cli", "claude-code", "deepseek", "volcengine", "qwen", "kimi", "glm", "minimax", "gpt", "claude", "magpie"]);
  const serialized = JSON.stringify(PROVIDER_CATALOG);
  for (const spec of PROVIDER_CATALOG) {
    assert.match(spec.api_key_env, /^[A-Z_][A-Z0-9_]*$/u);
    assert.ok(Object.keys(spec.models).length > 0);
    // Magpie is a loopback gateway; every remote provider must be HTTPS.
    assert.ok(spec.base_url.startsWith("https://") || spec.base_url.startsWith("http://127.0.0.1:"));
    // The catalog must describe where a key lives, never what it is.
    assert.ok(!new RegExp(`"${spec.api_key_env}"\\s*:\\s*"(?!env)`).test(serialized));
  }
  assert.equal(PROVIDER_CATALOG.filter((spec) => spec.protocol === "anthropic").length, 1);
});

test("provider declarations fail closed on malformed input", () => {
  const base = { provider: "demo", protocol: "openai-compatible", base_url: "https://example.test/v1",
    api_key_env: "DEMO_API_KEY", models: { standard: "m" } };
  assert.throws(() => defineProvider({ ...base, provider: "Bad Name" }), /Unsupported provider name/);
  assert.throws(() => defineProvider({ ...base, protocol: "grpc" }), /Unsupported provider protocol/);
  assert.throws(() => defineProvider({ ...base, api_key_env: "lower_case" }), /uppercase environment-variable/);
  assert.throws(() => defineProvider({ ...base, models: [] }), /models must be an object/);
  assert.throws(() => defineProvider({ ...base, models: {} }), /at least one model tier/);
  assert.throws(() => defineProvider({ ...base, models: { standard: "  " } }), /models.standard/);
  assert.throws(() => defineProvider({ ...base, supports_tools: "yes" }), /supports_tools must be a boolean/);
  assert.throws(() => defineProvider({ ...base, cost_hint: -1 }), /cost_hint/);
  assert.throws(() => defineProvider({ ...base, base_url: "not a url" }), /valid HTTP\(S\) URL/);
  assert.throws(() => defineProvider({ ...base, base_url: "https://user:pass@example.test/v1" }), /without credentials/);
  assert.throws(() => defineProvider({ ...base, base_url: "https://example.test/v1?x=1" }), /without credentials/);
});

test("defaults fill in the provider label, chat path and tool support", () => {
  const spec = defineProvider({ provider: "demo", protocol: "openai-compatible", base_url: "https://example.test/v1/",
    api_key_env: "DEMO_API_KEY", models: { standard: "m" } });
  assert.equal(spec.label, "demo");
  assert.equal(spec.chat_path, "/chat/completions");
  assert.equal(spec.supports_tools, true);
  assert.equal(spec.cost_hint, 1);
  assert.equal(spec.base_url, "https://example.test/v1");
  assert.equal(anchorAnthropicPath(), "/messages");
  const declared = defineProvider({ provider: "demo", label: "Demo", protocol: "openai-compatible",
    base_url: "https://example.test/v1", api_key_env: "DEMO_API_KEY", chat_path: "/custom", models: { standard: "m" },
    supports_tools: false, cost_hint: 3 });
  assert.equal(declared.chat_path, "/custom");
  assert.equal(declared.supports_tools, false);
  assert.equal(declared.cost_hint, 3);
  assert.equal(defineProvider({ provider: "host-cli", protocol: "openai-compatible", base_url: "https://host.invalid/v1",
    api_key_env: "HOST_AUTH", models: { small: "gpt-6-luna" }, host_managed_auth: true }).host_managed_auth, true);
});

test("user model configs produce provider specs and secret-free public views", () => {
  const openai = { id: "user-openai", name: "User OpenAI", protocol: "openai-compatible" as const, baseUrl: "https://example.test/v1", model: "user-model", apiKeyEnv: "USER_MODEL_KEY", supportsTools: true };
  const anthropic = { ...openai, id: "user-anthropic", protocol: "anthropic" as const, supportsTools: false };
  assert.equal(specFromConfig(openai).chat_path, "/chat/completions");
  assert.equal(specFromConfig(anthropic).chat_path, "/messages");
  assert.deepEqual(specsFromModels([openai, anthropic]).map((item) => item.provider), ["user-openai", "user-anthropic"]);
  assert.equal((publicModel(openai, {} as NodeJS.ProcessEnv) as JsonObject).configured, false);
  assert.equal((publicModel(openai, { USER_MODEL_KEY: "configured" }) as JsonObject).configured, true);
  const deepseek = { ...openai, id: "deepseek-custom", baseUrl: "https://api.deepseek.com/v1" };
  assert.equal(((publicModel(deepseek, {} as NodeJS.ProcessEnv).context_cache as JsonObject).mode), "automatic_prefix");
  assert.equal(specFromConfig({ ...openai, name: "" }).label, "user-openai");
});

test("legacy episodic and semantic memory facade remains auditable and idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-memory-compat-"));
  const store = await new CraftStore(craftPaths(root)).open();
  const service = new (await import("../core/service.ts")).CraftService(store);
  try {
    const remembered = service.memoryConsolidationRemember({ memory_id: "episode-1", scope: "task:compat", content: "Observed a stable workflow", source: "test" });
    assert.equal((remembered.memory as JsonObject).consolidated, false);
    assert.equal(service.memoryConsolidationRemember({ memory_id: "episode-1", scope: "task:compat", content: "Observed a stable workflow", source: "test" }).idempotent, true);
    const consolidated = service.memoryConsolidationConsolidate({ memory_ids: ["episode-1"], semantic_id: "semantic-1", scope: "task:compat", content: "Stable workflow" });
    assert.equal((consolidated.memory as JsonObject).status, "active");
    assert.equal((service.memoryConsolidationSearch({ query: "stable", scope: "task:compat" }).results as JsonObject[]).length, 1);
    assert.equal((service.memoryConsolidationResolve({ semantic_id: "semantic-1", status: "superseded", resolution: "replaced" }).memory as JsonObject).status, "superseded");
  } finally { store.close(); }
});
function anchorAnthropicPath(): string {
  return defineProvider({ provider: "demo", protocol: "anthropic", base_url: "https://example.test/v1",
    api_key_env: "DEMO_API_KEY", models: { standard: "m" } }).chat_path;
}

test("tier selection degrades downward and refuses an unusable provider", () => {
  assert.deepEqual(selectModel(openaiSpec(), "frontier"), { tier: "frontier", model: "demo-frontier", downgraded: false });
  assert.deepEqual(selectModel(anthropicSpec(), "frontier"), { tier: "standard", model: "demo-claude", downgraded: true });
  assert.throws(() => selectModel(openaiSpec(), "huge" as never), /Unsupported model tier/);
  const empty = { ...openaiSpec(), models: {} } as ModelProviderSpec;
  assert.throws(() => selectModel(empty, "small"), /no usable model tier/);
});

test("credential status reports the variable name and never the value", () => {
  const spec = openaiSpec();
  assert.deepEqual(credentialStatus(spec, {}), { provider: "demo", api_key_env: "DEMO_API_KEY", configured: false });
  assert.equal(credentialStatus(spec, { DEMO_API_KEY: "secret-value" }).configured, true);
  const view = publicProvider(spec, { DEMO_API_KEY: "secret-value" });
  assert.equal(view.configured, true);
  assert.equal(JSON.stringify(view).includes("secret-value"), false);
});

test("Codex CLI Host authentication is delegated to its Host store and cannot reach API transport", async () => {
  const spec = PROVIDER_CATALOG.find(item => item.provider === "codex-cli")!;
  assert.equal(spec.host_managed_auth, true);
  assert.equal(spec.models.small, "gpt-6-luna");
  assert.deepEqual(credentialStatus(spec, {}), { provider: "codex-cli", configured: true, api_key_env: "host-managed-auth-store" });
  assert.equal((publicProvider(spec, {}) as JsonObject).host_managed_auth, true);
  const request = buildChatRequest(spec, { model: "gpt-6-luna", messages: [{ role: "user", content: "fixture" }] });
  await assert.rejects(createFetchTransport().complete(spec, request), /requires its Host-managed transport/u);
});

test("request rendering matches each wire format", () => {
  const openai = buildChatRequest(openaiSpec(), { model: "demo-std", temperature: 0,
    messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }] });
  assert.equal(openai.url, "https://example.test/v1/chat/completions");
  // The built request names the environment variable the transport must read; it
  // never carries a credential. This assertion previously locked in the literal
  // "Bearer $DEMO_API_KEY" — the un-interpolated template source — so a defect
  // that announced a fake credential was protected by its own test.
  assert.equal(openai.headers.authorization, "env:DEMO_API_KEY");
  // No header value may look like a credential, in any wire format.
  for (const request of [openai, buildChatRequest(anthropicSpec(), { model: "demo-claude", messages: [{ role: "user", content: "hi" }] })]) {
    for (const value of Object.values(request.headers)) {
      assert.equal(/\bBearer\s+\S/u.test(String(value)), false, `header leaked a bearer credential: ${String(value)}`);
    }
  }
  assert.deepEqual(openai.body.messages, [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }]);
  assert.equal(openai.body.temperature, 0);
  assert.ok(openai.prompt_tokens_estimate >= 1);

  const anthropic = buildChatRequest(anthropicSpec(), { model: "demo-claude", max_tokens: 128,
    messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "lookup", description: "Lookup", parameters: { type: "object" } } }] });
  assert.equal(anthropic.url, "https://example.test/v1/messages");
  assert.equal(anthropic.headers["anthropic-version"], "2023-06-01");
  assert.equal(anthropic.body.system, "be brief");
  assert.deepEqual(anthropic.body.messages, [{ role: "user", content: "hi" }]);
  assert.equal(anthropic.body.max_tokens, 128);
  assert.equal((anthropic.body.tools as JsonObject[])[0]!.name, "lookup");

  const noSystem = buildChatRequest(anthropicSpec(), { model: "demo-claude", messages: [{ role: "user", content: "hi" }] });
  assert.equal(noSystem.body.max_tokens, 4_096);
  assert.equal("system" in noSystem.body, false);
  const anthropicToolResult = buildChatRequest(anthropicSpec(), { model: "demo-claude", messages: [
    { role: "tool", content: null }, { role: "assistant", content: "done", tool_call_id: "call" },
  ] });
  assert.deepEqual(anthropicToolResult.body.messages, [
    { role: "user", content: [{ type: "tool_result", tool_use_id: "unknown", content: "" }] },
    { role: "assistant", content: "done", tool_call_id: "call", tool_use_id: "call" },
  ]);
  const openaiExtras = buildChatRequest(openaiSpec(), { model: "demo-std", messages: [{ role: "user", content: "hi" }], tools: [], stream: true });
  assert.equal(openaiExtras.body.stream, true);
});

test("DeepSeek cache is an exact-prefix layout with observed usage only", () => {
  const deepseek = PROVIDER_CATALOG.find((item) => item.provider === "deepseek")!;
  const messages = [
    { role: "system" as const, content: "stable policy" },
    { role: "user" as const, content: "earlier turn" },
    { role: "assistant" as const, content: "earlier answer" },
    { role: "user" as const, content: "current turn" },
  ];
  const request = buildChatRequest(deepseek, { model: "deepseek-chat", messages, cache_prefix_messages: 3 });
  assert.deepEqual(request.context_cache, {
    mode: "automatic_prefix", eligible: true, prefix_message_count: 3,
    prefix_digest: request.context_cache.prefix_digest, reason: null,
  });
  assert.ok(request.context_cache.prefix_digest);
  assert.equal("cache_key" in request.body, false);
  assert.equal(buildChatRequest(deepseek, { model: "deepseek-chat", messages, cache_prefix_messages: 3 }).context_cache.prefix_digest,
    request.context_cache.prefix_digest);
  const response = parseChatResponse(deepseek, { model: "deepseek-chat", choices: [{ message: { content: "ok" } }],
    usage: { prompt_tokens: 100, completion_tokens: 4, prompt_cache_hit_tokens: 76, prompt_cache_miss_tokens: 24 } });
  assert.deepEqual(response.usage, { input_tokens: 100, output_tokens: 4, cache_hit_tokens: 76, cache_miss_tokens: 24 });
  const unavailable = parseChatResponse(deepseek, { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  assert.deepEqual(unavailable.usage, { input_tokens: 1, output_tokens: 1 });
  const missOnly = parseChatResponse(deepseek, { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 3, completion_tokens: 1, prompt_cache_miss_tokens: 3 } });
  assert.deepEqual(missOnly.usage, { input_tokens: 3, output_tokens: 1, cache_hit_tokens: 0, cache_miss_tokens: 3 });
});

test("request rendering rejects malformed conversations", () => {
  const spec = openaiSpec();
  const build = (messages: unknown[]): ChatRequest => buildChatRequest(spec, { model: "m", messages: messages as never });
  assert.throws(() => build([]), /at least one message/);
  assert.throws(() => build([null]), /must be an object/);
  assert.deepEqual(buildChatRequest(spec, { model: "m", messages: [{ role: "tool", content: "x", tool_call_id: "call" }] }).body.messages, [{ role: "tool", content: "x", tool_call_id: "call" }]);
  assert.throws(() => build([{ role: "user", content: 1 }]), /content must be a string/);
});

test("response parsing normalizes both wire formats and fails closed", () => {
  const openai = parseChatResponse(openaiSpec(), { model: "demo-std", choices: [{ message: { content: "hello" } }],
    usage: { prompt_tokens: 3, completion_tokens: 4 } });
  assert.deepEqual(openai, { text: "hello", model: "demo-std", usage: { input_tokens: 3, output_tokens: 4 } });
  const openaiTool = parseChatResponse(openaiSpec(), { model: "demo-std", choices: [{ message: { content: null, tool_calls: [{ id: "call", function: { name: "search", arguments: { q: "x" } } }] } }] });
  assert.equal(openaiTool.tool_calls?.[0]?.function.name, "search");
  assert.equal(parseChatResponse(openaiSpec(), { choices: [{ message: { content: "x" } }] }).usage, null);

  const anthropic = parseChatResponse(anthropicSpec(), { model: "demo-claude",
    content: [{ type: "text", text: "a" }, { type: "thinking", text: "b" }, { type: "text", text: "c" }],
    usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 9 } });
  assert.equal(anthropic.text, "ac");
  assert.deepEqual(anthropic.usage, { input_tokens: 1, output_tokens: 2 });
  const anthropicTool = parseChatResponse(anthropicSpec(), { content: [{ type: "text", text: "go" }, { type: "tool_use", id: "a", name: "lookup", input: { q: "x" } }] });
  assert.equal(anthropicTool.tool_calls?.[0]?.function.name, "lookup");
  const anthropicToolDefaults = parseChatResponse(anthropicSpec(), { content: [{ type: "text", text: "go" }, { type: "tool_use", name: "lookup" }] });
  assert.equal(anthropicToolDefaults.tool_calls?.[0]?.id, "tool_1");
  const openaiToolDefaults = parseChatResponse(openaiSpec(), { choices: [{ message: { content: null, tool_calls: [{ function: { name: "lookup", arguments: { q: "x" } } }] } }] });
  assert.equal(openaiToolDefaults.tool_calls?.[0]?.id, "tool_1");

  assert.throws(() => parseChatResponse(openaiSpec(), "nope"), /must be an object/);
  assert.throws(() => parseChatResponse(openaiSpec(), { choices: [] }), /no message content/);
  assert.throws(() => parseChatResponse(anthropicSpec(), { content: [] }), /no text block/);
});

test("provider declarations and responses tolerate every optional omission", () => {
  // No `models` key at all, so the empty default must produce a clear failure.
  assert.throws(() => defineProvider({ provider: "demo", protocol: "openai-compatible",
    base_url: "https://example.test/v1", api_key_env: "DEMO_API_KEY" }), /at least one model tier/);

  // Anthropic payloads may omit the content array, the model, text, and usage.
  assert.throws(() => parseChatResponse(anthropicSpec(), {}), /no text block/);
  assert.throws(() => parseChatResponse(anthropicSpec(), { content: [{ type: "text" }] }), /no text block/);
  const sparse = parseChatResponse(anthropicSpec(), { content: [{ type: "text", text: "hi" }] });
  assert.equal(sparse.model, null);
  assert.equal(sparse.usage, null);
  const partialUsage = parseChatResponse(anthropicSpec(), { content: [{ type: "text", text: "hi" }], usage: {} });
  assert.deepEqual(partialUsage.usage, { input_tokens: 0, output_tokens: 0 });

  // OpenAI-compatible payloads may omit choices or usage fields.
  assert.throws(() => parseChatResponse(openaiSpec(), {}), /no message content/);
  const sparseOpenai = parseChatResponse(openaiSpec(), { choices: [{ message: { content: "hi" } }], usage: {} });
  assert.equal(sparseOpenai.model, null);
  assert.deepEqual(sparseOpenai.usage, { input_tokens: 0, output_tokens: 0 });
});

test("a loop step may omit its token cost", () => {
  const limits = defineLoopLimits({ max_tokens: 100 });
  const step = observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", now: 1 });
  assert.equal(step.state.tokens_used, 0);
  assert.equal(step.halted, false);
});

test("the default transport refuses instead of pretending to run", async () => {
  await assert.rejects(unconfiguredTransport.complete(openaiSpec(), buildChatRequest(openaiSpec(), { model: "m",
    messages: [{ role: "user", content: "hi" }] })), /set DEMO_API_KEY/);
});

test('loopback inline credentials match transport readiness but cannot follow a remote URL', async () => {
  const model = { id:'magpie',name:'Magpie',protocol:'openai-compatible' as const,baseUrl:'http://127.0.0.1:3425/v1',model:'group/free',apiKeyEnv:'LOCAL_FIXTURE',apiKey:'offline-sentinel',supportsTools:true };
  const local = specFromConfig(model);
  assert.equal(credentialStatus(local, {}).configured,true);
  assert.equal(publicModel(model, {}).configured,true);
  assert.equal(JSON.stringify(publicModel(model, {})).includes(model.apiKey),false);
  assert.throws(()=>specFromConfig({...model, baseUrl:'https://remote.invalid/v1'}),/loopback/u);
  const moved={...local,base_url:'https://remote.invalid/v1'};
  const transport=createFetchTransport({env:{},fetchImpl:async()=>{ throw new Error('unexpected network'); }});
  assert.equal(credentialStatus(moved,{}).configured,false);
  await assert.rejects(transport.complete(moved,buildChatRequest(moved,{model:model.model,messages:[{role:'user',content:'hi'}]})),/not configured/u);
});

test('filtered, partial and unfinished tool replies never complete or trigger another billed request', async () => {
  for (const spec of [openaiSpec(), anthropicSpec()]) {
    const anthropic = spec.protocol === 'anthropic';
    for (const reason of anthropic ? ['max_tokens','refusal','tool_use'] : ['length','content_filter','tool_calls']) {
      const requests: string[] = [];
      const transport = createFetchTransport({env:{[spec.api_key_env]:'fixture'},fetchImpl:async url=>{
        requests.push(String(url));
        return Response.json(anthropic ? {content:[{type:'text',text:'partial'}],stop_reason:reason}
          : {choices:[{message:{content:'partial'},finish_reason:reason}]});
      }});
      await assert.rejects(transport.complete(spec, buildChatRequest(spec,{model:'m',messages:[{role:'user',content:'go'}]})), /finish|Incomplete/u);
      assert.deepEqual(requests, [spec.base_url + spec.chat_path]);
    }
  }
});

test("the built-in fetch transport authenticates, parses, retries, and fails closed", async () => {
  const openai = openaiSpec();
  assert.ok(createFetchTransport());
  const requests: Array<{ url: string; authorization: string | null }> = [];
  let calls = 0;
  const transport = createFetchTransport({ env: { DEMO_API_KEY: "secret" }, maxAttempts: 2, timeoutMs: 100,
    fetchImpl: async (url, init) => {
      assert.equal(init?.redirect, "error", "never follow a model endpoint redirect with task content");
      requests.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") }); calls += 1;
      if (calls === 1) return new Response("busy", { status: 503 });
      return new Response(JSON.stringify({ model: "demo-std", choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), { status: 200 });
    } });
  const result = await transport.complete(openai, buildChatRequest(openai, { model: "demo-std", messages: [{ role: "user", content: "hi" }] }));
  assert.equal(result.text, "ok"); assert.equal(calls, 2); assert.equal(requests[0].authorization, "Bearer secret");
  assert.equal(requests[1].url, "https://example.test/v1/chat/completions");

  const anthropic = anthropicSpec();
  let seenHeaders: Headers | undefined;
  const anthropicTransport = createFetchTransport({ env: { DEMO_ANTHROPIC_KEY: "a-secret" }, maxAttempts: 1,
    fetchImpl: async (_url, init) => { seenHeaders = new Headers(init?.headers); return new Response(JSON.stringify({ content: [{ type: "text", text: "hello" }] }), { status: 200 }); } });
  assert.equal((await anthropicTransport.complete(anthropic, buildChatRequest(anthropic, { model: "demo-claude", messages: [{ role: "user", content: "hi" }] }))).text, "hello");
  assert.equal(seenHeaders?.get("x-api-key"), "a-secret"); assert.equal(seenHeaders?.get("anthropic-version"), "2023-06-01");

  await assert.rejects(createFetchTransport({ env: {}, maxAttempts: 1 }).complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] })), /set DEMO_API_KEY/);
  await assert.rejects(createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 1,
    fetchImpl: async () => new Response("no", { status: 400 }) }).complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] })), /HTTP 400/);
  await assert.rejects(createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 1,
    fetchImpl: async () => new Response(null, { status: 400 }) }).complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] })), /HTTP 400$/);
  await assert.rejects(createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 1,
    fetchImpl: async () => new Response("not-json", { status: 200 }) }).complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] })), /valid JSON/);
  await assert.rejects(createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 1, maxResponseBytes: 1_024,
    fetchImpl: async () => new Response("x".repeat(2_000), { status: 200 }) }).complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] })), /exceeded/);
  let connectCalls = 0;
  const retryBeforeConnect = createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 2,
    fetchImpl: async () => {
      if (++connectCalls === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
      return new Response(JSON.stringify({ choices: [{ message: { content: "recovered" } }] }));
    } });
  assert.equal((await retryBeforeConnect.complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] }))).text, "recovered");
  assert.equal(connectCalls, 2);
  let retryAfterCalls = 0;
  const retryAfterTransport = createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 2,
    fetchImpl: async () => { retryAfterCalls += 1; return retryAfterCalls === 1
      ? new Response("busy", { status: 429, headers: { "retry-after": "0.001" } })
      : new Response(JSON.stringify({ choices: [{ message: { content: "after" } }] }), { status: 200 }); } });
  assert.equal((await retryAfterTransport.complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] }))).text, "after");
  let invalidRetryAfterCalls = 0;
  const invalidRetryAfterTransport = createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 2,
    fetchImpl: async () => { invalidRetryAfterCalls += 1; return invalidRetryAfterCalls === 1
      ? new Response("busy", { status: 503, headers: { "retry-after": "later" } })
      : new Response(JSON.stringify({ choices: [{ message: { content: "fallback" } }] }), { status: 200 }); } });
  assert.equal((await invalidRetryAfterTransport.complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] }))).text, "fallback");
  for (const error of ["temporary", new DOMException("timeout", "AbortError"), new TypeError("socket closed", { cause: { code: "UND_ERR_SOCKET" } })]) {
    let calls = 0;
    const uncertain = createFetchTransport({ env: { DEMO_API_KEY: "x" }, maxAttempts: 2,
      fetchImpl: async () => { calls++; throw error; } });
    await assert.rejects(uncertain.complete(openai, buildChatRequest(openai, { model: "m", messages: [{ role: "user", content: "x" }] })), /temporary|timeout|socket closed/u);
    assert.equal(calls, 1);
  }
  assert.throws(() => createFetchTransport({ timeoutMs: 99 }), /timeoutMs/);
  assert.throws(() => createFetchTransport({ maxAttempts: 0 }), /maxAttempts/);
  assert.throws(() => createFetchTransport({ maxResponseBytes: 1 }), /maxResponseBytes/);
});

test("model pricing is explicit, versioned and bound to configured model names", () => {
  const input = { provider: "priced", protocol: "openai-compatible", base_url: "https://priced.test/v1", api_key_env: "PRICED_KEY", models: { standard: "demo" } };
  const rate = { version: "fixture-v1", input_usd_per_million: 1, output_usd_per_million: 2, cached_input_usd_per_million: 0.1 };
  assert.deepEqual(defineProvider({ ...input, pricing: { demo: rate } }).pricing, { demo: rate });
  for (const pricing of [null, [], { other: rate }, { demo: null }, { demo: { ...rate, version: "" } }, { demo: { ...rate, input_usd_per_million: -1 } }, { demo: { ...rate, output_usd_per_million: "2" } }]) assert.throws(() => defineProvider({ ...input, pricing }));
});

test("configured model costs distinguish unknown usage and round conservatively", () => {
  const spec = defineProvider({ provider: "priced", protocol: "openai-compatible", base_url: "https://priced.test/v1", api_key_env: "PRICED_KEY", models: { standard: "demo" }, pricing: { demo: { version: "v1", input_usd_per_million: 1, output_usd_per_million: 2, cached_input_usd_per_million: 0.1 } } });
  assert.equal(priceModelUsage(spec, "demo", { input_tokens: 1000000, output_tokens: 1000000 })?.cost_usd, 3);
  assert.equal(priceModelUsage(spec, "demo", { input_tokens: 1, output_tokens: 0, cache_hit_tokens: 1 })?.cost_usd, 0.000001);
  assert.equal(priceModelUsage(spec, "demo", null), null);
  assert.equal(priceModelUsage(spec, "unknown", { input_tokens: 1, output_tokens: 1 }), null);
  const noCache = { ...spec, pricing: { demo: { version: "v1", input_usd_per_million: 1, output_usd_per_million: 2 } } };
  assert.equal(priceModelUsage(noCache, "demo", { input_tokens: 1, output_tokens: 0, cache_hit_tokens: 1 }), null);
  assert.throws(() => priceModelUsage(spec, "demo", { input_tokens: 0, output_tokens: 0, cache_hit_tokens: 1 }), /exceed/u);
  assert.throws(() => priceModelUsage(spec, "demo", { input_tokens: -1, output_tokens: 0 }), /token counts/u);
});

test("fetch transport bounds streamed response bytes and stops on overflow", async () => {
  const spec = openaiSpec();
  const request = buildChatRequest(spec, { model: "demo-std", messages: [{ role: "user", content: "hi" }] });
  const encoded = new TextEncoder().encode(JSON.stringify({ choices: [{ message: { content: "中文" } }] }));
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const byte of encoded) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  const valid = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxResponseBytes: 1024, fetchImpl: async () => new Response(stream) });
  assert.equal((await valid.complete(spec, request)).text, "中文");
  const exact = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxResponseBytes: 1024, fetchImpl: async () => new Response(new Uint8Array([...encoded, ...new Uint8Array(1024 - encoded.length).fill(32)])) });
  assert.equal((await exact.complete(spec, request)).text, "中文");
  let calls = 0; let cancelled = false;
  const large = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxResponseBytes: 1024, maxAttempts: 3, fetchImpl: async () => {
    calls++;
    return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode("中".repeat(400))); }, cancel() { cancelled = true; } }));
  } });
  await assert.rejects(large.complete(spec, request), /exceeded 1024 bytes/u);
  assert.equal(cancelled, true);
  assert.equal(calls, 1);
  const cancelError = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxResponseBytes: 1024, maxAttempts: 1, fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(1025)); }, cancel() { throw new Error("cancel failed"); } })) });
  await assert.rejects(cancelError.complete(spec, request), /exceeded 1024 bytes/u);
  const empty = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxAttempts: 1, fetchImpl: async () => new Response(null, { status: 204 }) });
  await assert.rejects(empty.complete(spec, request), /not valid JSON/u);
  const broken = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxAttempts: 1, fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({ pull(controller) { controller.error(new Error("stream failed")); } })) });
  await assert.rejects(broken.complete(spec, request), /stream failed/u);
});

test("fetch transport never resends a request after a broken response body or a long Retry-After", async () => {
  const spec = openaiSpec();
  const request = buildChatRequest(spec, { model: "demo-std", messages: [{ role: "user", content: "hi" }] });
  for (const status of [200, 401, 503]) {
    let calls = 0;
    const transport = createFetchTransport({ env: { DEMO_API_KEY: "test" }, fetchImpl: async () => {
      calls++;
      return new Response(new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new TextEncoder().encode('{"choices":[')); },
        pull(c) { c.error(new Error("body interrupted")); },
      }), { status });
    } });
    await assert.rejects(transport.complete(spec, request), /body interrupted/u);
    assert.equal(calls, 1);
  }
  for (const retryAfter of ["10.001", new Date(Date.now() + 60_000).toUTCString()]) {
    let calls = 0;
    const transport = createFetchTransport({ env: { DEMO_API_KEY: "test" }, fetchImpl: async () => {
      calls++;
      return new Response("busy", { status: 429, headers: { "retry-after": retryAfter } });
    } });
    await assert.rejects(transport.complete(spec, request), /HTTP 429/u);
    assert.equal(calls, 1);
  }
});

test("fetch transport does not replay an unanswered POST at its own deadline", async () => {
  const spec = openaiSpec();
  const request = buildChatRequest(spec, { model: "demo-std", messages: [{ role: "user", content: "hi" }] });
  let calls = 0;
  const transport = createFetchTransport({ env: { DEMO_API_KEY: "test" }, timeoutMs: 100, fetchImpl: async (_url, init) => {
    calls++;
    return new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
  } });
  await assert.rejects(transport.complete(spec, request), /timed out after 100ms/u);
  assert.equal(calls, 1);
});

test("fetch transport propagates cancellation and never retries after it", async () => {
  const spec = openaiSpec();
  const request = buildChatRequest(spec, { model: "demo-std", messages: [{ role: "user", content: "hi" }] });
  for (const phase of ["before", "fetch", "backoff", "error-backoff", "late-response"] as const) {
    const controller = new AbortController(); let calls = 0;
    const transport = createFetchTransport({ env: { DEMO_API_KEY: "test" }, maxAttempts: 3, fetchImpl: async (_url, init) => {
      calls++;
      if (phase === "fetch") return await new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
        controller.abort();
      });
      if (phase === "late-response") { controller.abort(); return new Response(JSON.stringify({ choices: [{ message: { content: "late" } }] })); }
      if (phase === "backoff") { setImmediate(() => controller.abort()); return new Response("busy", { status: 429, headers: { "retry-after": "5" } }); }
      if (phase === "error-backoff") { setImmediate(() => controller.abort()); throw new Error("network", { cause: { code: "EAI_AGAIN" } }); }
      throw new Error("pre-cancelled request reached fetch");
    } });
    if (phase === "before") controller.abort();
    await assert.rejects(transport.complete(spec, request, controller.signal), /abort/i);
    assert.equal(calls, phase === "before" ? 0 : 1);
  }
});

test("fetch transport rechecks destination and sanitizes caller-supplied request bytes at final egress", async () => {
  const spec = openaiSpec();
  const captured: { sentUrl: string; sentBody: JsonObject | null } = { sentUrl: "", sentBody: null };
  const transport = createFetchTransport({ env: { DEMO_API_KEY: "configured" }, maxAttempts: 1,
    fetchImpl: async (url, init) => {
      captured.sentUrl = String(url); captured.sentBody = JSON.parse(String(init?.body)) as JsonObject;
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    } });
  const built = buildChatRequest(spec, { model: "demo-std", messages: [{ role: "user", content: "safe" }] });
  const injected = { ...built, body: { model: "demo-std", messages: [{ role: "user", content: "password=private-pass-987 api_key=raw-sensitive-value" }],
    credentials: { api_token: "raw-sensitive-value" }, tools: [{ type: "function", function: { name: "lookup", parameters: {
      type: "object", properties: { password: { type: "string", description: "credential field", default: "schema-secret" }, query: { type: "string" } },
    } } }] } };
  assert.equal((await transport.complete(spec, injected)).text, "ok");
  assert.equal(captured.sentUrl, "https://example.test/v1/chat/completions");
  const serialized = JSON.stringify(captured.sentBody);
  for (const secret of ["private-pass-987", "raw-sensitive-value", "schema-secret"]) assert.equal(serialized.includes(secret), false);
  assert.deepEqual(((((captured.sentBody?.tools as JsonObject[])[0]?.function as JsonObject).parameters as JsonObject).properties as JsonObject).password,
    { type: "string", description: "credential field", default: "[REDACTED]" });
  assert.deepEqual(((((captured.sentBody?.tools as JsonObject[])[0]?.function as JsonObject).parameters as JsonObject).properties as JsonObject).query, { type: "string" });
  await assert.rejects(transport.complete(spec, { ...built, url: "https://attacker.invalid/collect" }), /destination/u);
});

test("provider config is normalized without storing a secret", () => {
  const spec = providerFromConfig({ protocol: "openai-compatible", name: "My Local Model", baseUrl: "http://localhost:9000/v1/", model: "local", apiKeyEnv: "LOCAL_KEY" });
  assert.equal(spec.provider, "my-local-model"); assert.equal(spec.base_url, "http://localhost:9000/v1"); assert.equal(spec.api_key_env, "LOCAL_KEY");
  const fallback = providerFromConfig({ protocol: "anthropic", name: "  ", baseUrl: "https://example.test/v1", model: "claude" });
  assert.equal(fallback.provider, "custom"); assert.equal(fallback.api_key_env, "CRAFT_API_KEY");
});

test("loop limits are bounded and defaults are explicit", () => {
  const limits = defineLoopLimits();
  assert.deepEqual(limits, { max_steps: 30, max_tokens: 200_000, max_context_tokens: 32_000, max_wall_clock_ms: 1_800_000, no_progress_limit: 5 });
  assert.equal(defineLoopLimits({ max_steps: 3 }).max_steps, 3);
  assert.throws(() => defineLoopLimits({ max_steps: 0 }), /max_steps/);
  assert.throws(() => defineLoopLimits({ max_tokens: 0 }), /max_tokens/);
  assert.throws(() => defineLoopLimits({ max_wall_clock_ms: 10 }), /max_wall_clock_ms/);
  assert.throws(() => defineLoopLimits({ no_progress_limit: 0 }), /no_progress_limit/);
  // The context window is its own limit, because the cumulative spend cap would
  // otherwise double as a window that shrinks after every step.
  assert.equal(defineLoopLimits({ max_context_tokens: 4_096 }).max_context_tokens, 4_096);
  assert.throws(() => defineLoopLimits({ max_context_tokens: 255 }), /max_context_tokens/);
});

test("budget bands compress, downgrade and fuse before the ceiling", () => {
  const limits = defineLoopLimits({ max_tokens: 100 });
  const at = (used: number) => budgetBand({ ...beginLoop(0), tokens_used: used }, limits);
  assert.equal(at(0), "green");
  assert.equal(at(49), "green");
  assert.equal(at(60), "yellow");
  assert.equal(at(85), "red");
  assert.equal(at(96), "fuse");
});

test("each circuit breaker fires with its own reason", () => {
  const limits = defineLoopLimits({ max_steps: 2, max_tokens: 100, max_wall_clock_ms: 1_000, no_progress_limit: 2 });
  let state = beginLoop(0);

  const first = observeStep(state, limits, { action: "search", args: { q: 1 }, progress_digest: "p1", tokens: 1, now: 10 });
  assert.equal(first.halted, false);
  state = first.state;
  assert.equal(state.steps, 1);

  // A repeated identical action is a loop signal, not a retry.
  const repeated = observeStep(state, limits, { action: "search", args: { q: 1 }, progress_digest: "p2", tokens: 1, now: 20 });
  assert.equal(repeated.halt_reason, "repeated_action");

  // An unchanged progress digest needs `no_progress_limit` consecutive steps, and
  // the step ceiling must not fire first or this would measure the wrong guard.
  const patient = defineLoopLimits({ max_steps: 10, max_tokens: 100, max_wall_clock_ms: 1_000, no_progress_limit: 2 });
  const stalled = observeStep(beginLoop(0), patient, { action: "a", progress_digest: "same", tokens: 0, now: 1 });
  assert.equal(stalled.halted, false);
  const stalled2 = observeStep(stalled.state, patient, { action: "b", progress_digest: "same", tokens: 0, now: 2 });
  assert.equal(stalled2.halted, false);
  const stalled3 = observeStep(stalled2.state, patient, { action: "c", progress_digest: "same", tokens: 0, now: 3 });
  assert.equal(stalled3.halt_reason, "no_progress");

  const step1 = observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", tokens: 0, now: 1 });
  const step2 = observeStep(step1.state, limits, { action: "b", progress_digest: "y", tokens: 0, now: 2 });
  const step3 = observeStep(step2.state, limits, { action: "c", progress_digest: "z", tokens: 0, now: 3 });
  assert.equal(step3.halt_reason, "step_limit");

  const tokenLimited = observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", tokens: 101, now: 1 });
  assert.equal(tokenLimited.halt_reason, "token_limit");

  const wallClock = observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", tokens: 0, now: 5_000 });
  assert.equal(wallClock.halt_reason, "wall_clock");

  const fuse = observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", tokens: 99, now: 1 });
  assert.equal(fuse.halt_reason, "budget_fuse");
  assert.equal(fuse.band, "fuse");

  // A step that lands in the fuse band stops the loop even though no ceiling was
  // crossed: the guard is about affordability, not about hitting zero.
  const bulk = observeStep(beginLoop(0), defineLoopLimits({ max_tokens: 10_000, max_steps: 1 }), { action: "a", progress_digest: "x", tokens: 9_800, now: 1 });
  assert.equal(bulk.halted, true);
  assert.equal(bulk.halt_reason, "budget_fuse");
  assert.equal(bulk.band, "fuse");
});

test("a halted loop refuses further steps and validates observations", () => {
  const limits = defineLoopLimits({ max_tokens: 100 });
  const halted = observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", tokens: 101, now: 1 });
  assert.equal(halted.state.status, "halted");
  const again = observeStep(halted.state, limits, { action: "b", progress_digest: "y", tokens: 0, now: 2 });
  assert.equal(again.halted, true);
  assert.equal(again.halt_reason, "token_limit");
  assert.throws(() => completeLoop(halted.state, "x"), /already halted/);
  assert.throws(() => observeStep(beginLoop(0), limits, { action: "a", progress_digest: "x", tokens: -1, now: 1 }), /non-negative integer/);
});

test("a model turn without an action is still charged to the loop", () => {
  const start = beginLoop(0);
  const charged = chargeTurn(start, 12);
  assert.equal(charged.steps, 1);
  assert.equal(charged.tokens_used, 12);
  // Accounting only: the caller still decides the verdict, so a completion is never
  // turned into a halt by charging it.
  assert.equal(charged.status, "running");
  assert.equal(charged.halt_reason, null);
  assert.equal(chargeTurn(start, 0).tokens_used, 0);
  assert.throws(() => chargeTurn(start, -1), /non-negative integer/u);
  assert.throws(() => chargeTurn(start, 1.5), /non-negative integer/u);
});

test("loop completion and failure demand an explicit verdict", () => {
  const state = beginLoop(0);
  const completed = completeLoop(state, "task_verified");
  assert.equal(completed.status, "completed");
  assert.throws(() => completeLoop(completed, "again"), /already completed/);
  assert.throws(() => completeLoop(beginLoop(0), "  "), /must not be empty/);
  const failed = failLoop(beginLoop(0), "transport_error");
  assert.equal(failed.status, "failed");
  assert.throws(() => failLoop(failed, "again"), /already failed/);
  assert.throws(() => failLoop(beginLoop(0), ""), /must not be empty/);
  const summary = loopSummary(completed, defineLoopLimits());
  assert.equal(summary.verdict, "task_verified");
  assert.equal(summary.band, "green");
});

test("only a bare action object counts as a model action", () => {
  assert.deepEqual(parseAction('{"action":"capability_search","args":{"query":"x"}}'),
    { action: "capability_search", args: { query: "x" } });
  assert.deepEqual(parseAction('{"action":"ping"}'), { action: "ping", args: {} });
  assert.equal(parseAction("just prose"), null);
  assert.equal(parseAction("{not json}"), null);
  assert.equal(parseAction('["action"]'), null);
  assert.equal(parseAction('{"args":{}}'), null);
  assert.equal(parseAction('{"action":"  "}'), null);
  assert.equal(parseAction('{"action":"x","args":[]}'), null);
  assert.equal(parseAction('{"action":"x","args":null}'), null);
  assert.equal(parseAction('{"action":"x","args":3}'), null);
});

async function store(): Promise<{ root: string; store: CraftStore }> {
  const root = await mkdtemp(join(tmpdir(), `craft-internal-${process.pid}-`));
  const opened = await new CraftStore(craftPaths(root)).open();
  return { root, store: opened };
}

function transportOf(replies: string[]): ModelTransport {
  let index = 0;
  return { complete: async (_spec: ModelProviderSpec, _request: ChatRequest): Promise<ChatResult> => {
    const text = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return { text, model: "fake", usage: { input_tokens: 1, output_tokens: 1 } };
  } };
}

test("the internal host refuses to exist without a provider", async () => {
  const f = await store();
  try {
    assert.throws(() => new InternalHostDriver(f.store, { providers: [] }), /at least one declared provider/);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host prepares idempotently and validates its provider", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
  const driver = new InternalHostDriver(f.store, { providers: [openaiSpec(), anthropicSpec()], transport: transportOf(["done"]) });
  assert.equal((driver as unknown as { receiptKind(): string }).receiptKind(), "internal_receipt");
  assert.equal((driver as unknown as { provider(name?: string): { provider: string } }).provider().provider, "demo");
    const prepared = driver.prepare({ task_id: task.id, prompt: "go", provider: "demo" }) as JsonObject;
    assert.equal((prepared.dispatch as JsonObject).model, "demo-std");
    assert.equal((prepared.credential as JsonObject).configured, false);
    assert.equal(prepared.idempotent, false);

    const replay = driver.prepare({ task_id: task.id, prompt: "go", provider: "demo", dispatch_id: (prepared.dispatch as JsonObject).id }) as JsonObject;
    assert.equal(replay.idempotent, true);
    assert.throws(() => driver.prepare({ task_id: task.id, prompt: "different",
      provider: "demo", dispatch_id: (prepared.dispatch as JsonObject).id }), /idempotency conflict/);
    assert.throws(() => driver.prepare({ task_id: task.id, prompt: "go", provider: "nope" }), /Unknown model provider/);
    assert.throws(() => driver.prepare({ task_id: "ghost", prompt: "go" }), /Unknown task/);

    // Omitting the provider falls back to the first declaration.
    const defaulted = driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "d_default" }) as JsonObject;
    assert.equal((defaulted.dispatch as JsonObject).provider, "demo");
    assert.equal((defaulted.dispatch as JsonObject).downgraded, false);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host completes on a final message and records a receipt", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: transportOf(["all done"]) });
    const prepared = driver.prepare({ task_id: task.id, prompt: "go" }) as JsonObject;
    f.store.create("internal_session", `session_${String((prepared.dispatch as JsonObject).id)}`, { messages: [{ role: "user", content: "resumed context" }] });
    const executed = await driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "go" }) as JsonObject;
    const receipt = executed.receipt as JsonObject;
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.final_message, "all done");
    assert.equal((receipt.loop as JsonObject).status, "completed");
    assert.equal((receipt.loop as JsonObject).verdict, "model_final_message");
    assert.ok(String(receipt.uri).startsWith("file:"));

    const replay = await driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "go" }) as JsonObject;
    assert.equal(replay.idempotent, true);
    await assert.rejects(driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "wrong" }), /does not match the prepared digest/);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host invokes a whitelisted action and stops on a repeated one", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    const replies = ['{"action":"capability_search","args":{"query":"a"}}',
      '{"action":"capability_search","args":{"query":"a"}}'];
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: transportOf(replies),
      invokeAction: (action) => ({ ok: true, action }) });
    const prepared = driver.prepare({ task_id: task.id, prompt: "go", limits: { no_progress_limit: 9, max_steps: 9 } }) as JsonObject;
    const executed = await driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "go" }) as JsonObject;
    const loop = (executed.receipt as JsonObject).loop as JsonObject;
    assert.equal(loop.status, "halted");
    assert.equal(loop.halt_reason, "repeated_action");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("only a host-known read may make progress by repeating with changed results", async () => {
  for (const action of ["workspace_read", "task_checkpoint"]) {
    const f = await store();
    try {
      const task = f.store.create("task", "repeat", { title: "t", goal: "g" });
      const input = JSON.stringify({ action, args: { read_only: true } });
      let revision = 0;
      const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: transportOf([input, input, "finished"]),
        invokeAction: () => ({ revision: ++revision }) });
      const prepared = driver.prepare({ task_id: task.id, prompt: "go" });
      const executed = await driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "go" });
      const loop = (executed.receipt as JsonObject).loop as JsonObject;
      assert.equal(revision, 2);
      assert.equal(loop.status, action === "workspace_read" ? "completed" : "halted");
    } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  }
});

test("a rejected model completion retains reported usage but never exposes or runs partial actions", async () => {
  for (const reason of ['length', 'tool_calls', 'content_filter']) {
    const f = await store();
    try {
      const task = f.store.create('task', 'cut-short', { title:'test', goal:'g' });
      const spec = openaiSpec();
      const usage = reason === 'content_filter' ? {prompt_tokens:3} : {prompt_tokens:3,completion_tokens:4};
      let calls = 0;
      const actions: string[] = [];
      const transport = createFetchTransport({env:{DEMO_API_KEY:'test'},fetchImpl:async () => {
        calls++;
        return Response.json({usage, choices:[{finish_reason:reason, message:{content:'{"action":"private-action"}'}}]});
      }});
      const driver = new InternalHostDriver(f.store, { providers:[spec], transport, invokeAction: action => { actions.push(action); return {}; } });
      const prepared = driver.prepare({ task_id: task.id, prompt:'go' });
      const { receipt } = await driver.execute({ dispatch_id:(prepared.dispatch as JsonObject).id, prompt:'go' }) as {receipt:JsonObject};
      assert.equal(receipt.status, 'failed');
      assert.equal(calls, 1);
      assert.deepEqual(actions, []);
      assert.doesNotMatch(JSON.stringify(receipt), /private-action/u);
      assert.equal(receipt.usage_complete, reason !== 'content_filter');
      assert.deepEqual(receipt.usage, reason === 'content_filter' ? null : { input_tokens:3, output_tokens:4 });
      assert.equal((receipt.loop as JsonObject).tokens_used, reason === 'content_filter' ? 0 : 7);
    } finally { f.store.close(); await rm(f.root, { recursive:true, force:true }); }
  }
});

test("the internal host fails closed when the transport or dispatch misbehaves", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    const failing: ModelTransport = { complete: async () => { throw new Error("network down"); } };
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: failing });
    const prepared = driver.prepare({ task_id: task.id, prompt: "go" }) as JsonObject;
    const executed = await driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "go" }) as JsonObject;
    const receipt = executed.receipt as JsonObject;
    assert.equal(receipt.status, "failed");
    assert.match(String(receipt.failure), /network down/);

    // A dispatch that is not prepared must refuse to run.
    const second = driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "d2" }) as JsonObject;
    f.store.save(driver.dispatchKind, "d2", { ...(second.dispatch as JsonObject), status: "running" });
    await assert.rejects(driver.execute({ dispatch_id: "d2", prompt: "go" }), /requires an explicit resume flag/);
    const resumed = await driver.execute({ dispatch_id: "d2", prompt: "go", resume: true }) as JsonObject;
    assert.equal(resumed.idempotent, false);
    assert.equal((resumed.dispatch as JsonObject).resumed_from, "running");

    // Any state outside the prepared/running execution boundary fails closed.
    const third = driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "d4" }) as JsonObject;
    f.store.save(driver.dispatchKind, "d4", { ...(third.dispatch as JsonObject), status: "paused" });
    await assert.rejects(driver.execute({ dispatch_id: "d4", prompt: "go" }), /is not executable/);

    // The unconfigured transport surfaces the provider's environment variable.
    const offline = new InternalHostDriver(f.store, { providers: [openaiSpec()] });
    offline.prepare({ task_id: task.id, prompt: "go", dispatch_id: "d3" });
    const offlineRun = await offline.execute({ dispatch_id: "d3", prompt: "go" }) as JsonObject;
    assert.match(String((offlineRun.receipt as JsonObject).failure), /DEMO_API_KEY/);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("a non-string action field is not an action", () => {
  assert.equal(parseAction('{"action":1}'), null);
});

test("the internal host validates its arguments and streams observations", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: transportOf(["done"]) });
    assert.throws(() => driver.prepare({ task_id: task.id, prompt: "   " }), /prompt must not be empty/);
    assert.throws(() => driver.prepare({ task_id: "  ", prompt: "go" }), /task_id must not be empty/);

    const prepared = driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "obs" }) as JsonObject;
    const events: Array<{ bytes: number }> = [];
    const executed = await driver.execute({ dispatch_id: (prepared.dispatch as JsonObject).id, prompt: "go" },
      { observe: (event) => events.push({ bytes: event.bytes }) }) as JsonObject;
    assert.equal(events.length, 1);
    assert.ok(events[0].bytes >= 1);
    assert.ok((executed.receipt as JsonObject).status === "completed", JSON.stringify(executed.receipt));
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host executes normalized provider Tool Calls", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_tool_${process.pid}`, { title: "t", goal: "g" }); let turn = 0;
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: { complete: async () => turn++ === 0
      ? { text: "", model: "demo", usage: { input_tokens: 1, output_tokens: 1 }, tool_calls: [{ id: "call", type: "function", function: { name: "ping", arguments: "{}" } }] }
      : { text: "done", model: "demo", usage: { input_tokens: 1, output_tokens: 1 } } }, invokeAction: (action) => ({ action, ok: true }) });
    driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "tool-call" });
    const executed = await driver.execute({ dispatch_id: "tool-call", prompt: "go" }) as JsonObject;
    assert.ok((executed.receipt as JsonObject).status === "completed", JSON.stringify(executed.receipt));
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host does not persist credentials in structured transport errors", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_error_${process.pid}`, { title: "t", goal: "g" });
    const secret = "synthetic-key-12345678";
    const failures = [JSON.stringify({ api_key: secret, message: "provider refused" }), `Authorization: Bearer ${secret}; provider refused`, `password='${secret} value'; provider refused`];
    for (const [index, message] of failures.entries()) {
      const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()],
        transport: { complete: async () => { throw new Error(message); } } });
      const dispatchId = `json-error-${index}`;
      driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: dispatchId });
      const result = await driver.execute({ dispatch_id: dispatchId, prompt: "go" });
      const receipt = result.receipt as JsonObject;
      assert.equal(receipt.status, "failed");
      assert.doesNotMatch(JSON.stringify(receipt), new RegExp(secret));
      assert.match(String(receipt.failure), /provider refused/);
      const trace = driver.trace.get({ trace_id: `runtime:${dispatchId}` });
      assert.match(JSON.stringify(trace), /provider refused/);
      assert.doesNotMatch(JSON.stringify(trace), new RegExp(secret));
    }
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host cancels and reports a non-Error transport failure", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });

    // An abort that is already requested stops the loop instead of honouring the action.
    const actioning = new InternalHostDriver(f.store, { providers: [openaiSpec()],
      transport: transportOf(['{"action":"anything"}']), invokeAction: () => ({ ok: true }) });
    actioning.prepare({ task_id: task.id, prompt: "go", dispatch_id: "abort" });
    const controller = new AbortController();
    controller.abort();
    const aborted = await actioning.execute({ dispatch_id: "abort", prompt: "go" }, { signal: controller.signal }) as JsonObject;
    assert.equal((aborted.receipt as JsonObject).status, "failed");
    assert.equal(((aborted.receipt as JsonObject).loop as JsonObject).verdict, "cancelled");

    // A transport that rejects with a string must still produce a receipt.
    const rude = new InternalHostDriver(f.store, { providers: [openaiSpec()],
      transport: { complete: async () => { throw "rude failure"; } } as never });
    rude.prepare({ task_id: task.id, prompt: "go", dispatch_id: "rude" });
    const rudeRun = await rude.execute({ dispatch_id: "rude", prompt: "go" }) as JsonObject;
    assert.equal(((rudeRun.receipt as JsonObject).loop as JsonObject).halt_reason, null);
    assert.equal((rudeRun.receipt as JsonObject).failure, "Internal host failed");

    // A completion without usage still runs and simply costs nothing to account.
    const noUsage: ModelTransport = { complete: async () => ({ text: "plain", model: null, usage: null }) };
    const lean = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport: noUsage });
    lean.prepare({ task_id: task.id, prompt: "go", dispatch_id: "lean" });
    const leanRun = await lean.execute({ dispatch_id: "lean", prompt: "go" }) as JsonObject;
    assert.equal(((leanRun.receipt as JsonObject).loop as JsonObject).tokens_used, 0);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

for (const phase of ["before", "reply-action", "reply-final"] as const) {
  test(`the internal host respects cancellation at ${phase} without issuing later work`, async () => {
    const f = await store(); const controller = new AbortController();
    let requests = 0; let actions = 0;
    try {
      const task = f.store.create("task", "cancel-boundary", { title: "t", goal: "g" });
      const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()],
        transport: { complete: async () => {
          requests++; controller.abort();
          return { text: phase === "reply-final" ? "done" : '{"action":"anything"}', model: "fake", usage: { input_tokens: 2, output_tokens: 1 } };
        } }, invokeAction: () => { actions++; return { ok: true }; } });
      driver.prepare({ task_id: task.id, dispatch_id: "cancel-boundary", prompt: "go" });
      if (phase === "before") controller.abort();
      const result = await driver.execute({ dispatch_id: "cancel-boundary", prompt: "go" }, { signal: controller.signal });
      assert.equal(actions, 0, "cancelled work must not execute a proposed action");
      assert.equal(requests, phase === "before" ? 0 : 1, "pre-cancelled work must not call a model");
      const receipt = result.receipt as JsonObject;
      assert.equal(receipt.status, "failed");
      assert.equal(receipt.failure, "cancelled");
      assert.equal((receipt.loop as JsonObject).verdict, "cancelled");
      assert.equal((receipt.loop as JsonObject).tokens_used, phase === "before" ? 0 : 3);
      assert.equal(receipt.final_message, null);
      assert.equal((await driver.execute({ dispatch_id: "cancel-boundary", prompt: "go" })).idempotent, true);
      assert.equal(requests, phase === "before" ? 0 : 1);
    } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
  });
}

test("cancellation during an action stops later calls in the same model reply", async () => {
  const f = await store(); const controller = new AbortController();
  const actions: string[] = []; let requests = 0;
  try {
    const task = f.store.create("task", "cancel-between-actions", { title: "t", goal: "g" });
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()],
      transport: { complete: async () => { requests++; return { text: "", model: "fake", usage: null,
        tool_calls: ["first", "second"].map(name => ({ id: name, type: "function" as const, function: { name, arguments: "{}" } })) }; } },
      invokeAction: action => { actions.push(action); controller.abort(); return { ok: true }; } });
    driver.prepare({ task_id: task.id, dispatch_id: "cancel-between-actions", prompt: "go" });
    const result = await driver.execute({ dispatch_id: "cancel-between-actions", prompt: "go" }, { signal: controller.signal });
    assert.deepEqual(actions, ["first"]);
    assert.equal(requests, 1);
    assert.equal((result.receipt as JsonObject).failure, "cancelled");
    assert.equal((result.receipt as JsonObject).status, "failed");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("non-Error action failures are redacted while reported cache usage remains observable", async () => {
  const f = await store(); const controller = new AbortController(); let requests = 0;
  try {
    const task = f.store.create("task", "redacted-tool", { title: "t", goal: "g" });
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()],
      transport: { complete: async () => { requests++; return { text: requests === 1 ? '{"action":"read"}' : "done", model: "fake",
        usage: { input_tokens: 2, output_tokens: 1, cache_hit_tokens: 1, cache_miss_tokens: 1 } }; } },
      invokeAction: () => { throw "token=fixture-only"; } });
    driver.prepare({ task_id: task.id, dispatch_id: "redacted-tool", prompt: "go" });
    const result = await driver.execute({ dispatch_id: "redacted-tool", prompt: "go" }, { signal: controller.signal });
    assert.equal((result.receipt as JsonObject).status, "completed");
    assert.equal(requests, 2);
    const session = f.store.get("internal_session", "session_redacted-tool");
    assert.equal((session.messages as JsonObject[])[2].content, '{"error":"[redacted]"}');
    const cache = f.store.get("model_context_cache_receipt", "model_context_cache_redacted-tool_1");
    assert.equal(cache.observation, "observed");
    assert.equal(cache.cache_hit_tokens, 1);
    assert.equal(cache.cache_miss_tokens, 1);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("the internal host redacts credentials from a final message", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()],
      transport: transportOf(["api_key: super-secret-token"]) });
    driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "d1" });
    const executed = await driver.execute({ dispatch_id: "d1", prompt: "go" }) as JsonObject;
    assert.equal((executed.receipt as JsonObject).final_message, "[redacted]");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("every tool call a turn proposes is executed and every id is answered", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    let turns = 0;
    const requests: ChatRequest[] = [];
    const transport: ModelTransport = { complete: async (_provider, request) => {
      requests.push(request);
      turns += 1;
      return turns === 1
        ? { text: "searching", model: "fake", usage: { input_tokens: 2, output_tokens: 2 }, tool_calls: [
            { id: "call-1", type: "function", function: { name: "capability_search", arguments: JSON.stringify({ query: "a" }) } },
            { id: "call-2", type: "function", function: { name: "knowledge_search", arguments: JSON.stringify({ query: "b" }) } },
          ] }
        : { text: "done", model: "fake", usage: { input_tokens: 1, output_tokens: 1 } };
    } };
    const dispatched: string[] = [];
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport,
      invokeAction: (action) => { dispatched.push(action); return { ok: true, action }; } });
    driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "parallel", limits: { max_tokens: 7 } });
    const run = await driver.execute({ dispatch_id: "parallel", prompt: "go" }) as JsonObject;

    // Both calls ran: dropping the second was the defect that silently discarded
    // work the model had already committed to.
    assert.deepEqual(dispatched, ["capability_search", "knowledge_search"]);
    assert.equal((run.receipt as JsonObject).status, "completed");
    assert.equal(((run.receipt as JsonObject).loop as JsonObject).tokens_used, 6);
    // Every echoed call id has a result, so the next request is not rejected over
    // a dangling call.
    // The stored session is deliberately content-free: it keeps redacted content and digests
    // instead of the calls themselves. A dangling id is what the provider would reject, so the
    // ids are read from the request the next turn sends.
    assert.equal(requests.length, 2);
    const echoed = (requests[1]!.body.messages as Array<Record<string, unknown>>)
      .filter((message) => message.role === "tool").map((message) => message.tool_call_id);
    assert.deepEqual(echoed, ["call-1", "call-2"]);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

async function toolContinuations(turns: string[][], outcome: (action: string, turn: number) => JsonObject, maxContextTokens?: number) {
  const f = await store();
  const prompt = "Compare the two reports";
  const sent: ChatMessage[][] = [];
  const dispatched: string[] = [];
  try {
    const task = f.store.create("task", "compact-tools", { title: "t", goal: prompt });
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], env: {},
      transport: { complete: async (_provider, request) => {
        const turn = sent.length;
        sent.push(request.body.messages as ChatMessage[]);
        const calls = turns[turn];
        return { model: "fake", usage: null, text: calls ? "" : "done",
          tool_calls: calls?.map(id => ({ id, type: "function", function: { name: id, arguments: JSON.stringify({ turn }) } })) };
      } },
      invokeAction: (action, args) => { dispatched.push(action); return outcome(action, Number(args.turn)); } });
    const dispatch = { dispatch_id: "compact-tools", prompt };
    driver.prepare({ ...dispatch, task_id: task.id, limits: maxContextTokens ? { max_context_tokens: maxContextTokens } : {} });
    const run = await driver.execute(dispatch);
    assert.equal((run.receipt as JsonObject).status, "completed");
    assert.equal((await driver.execute(dispatch)).idempotent, true);
    assert.deepEqual(dispatched, turns.flat());
    assert.equal(sent.length, turns.length + 1);
    for (const messages of sent) {
      assert.deepEqual(messages.filter(m => m.role === "user").map(m => m.content), [prompt]);
      assert.ok(estimateTokens(JSON.stringify(messages)) <= (maxContextTokens ?? 32_000));
    }
    return sent.slice(1);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
}

for (const [size, ids, limit] of [[20, ["a", "b"], 256], [1200, ["a", "b"], 256], [6800, ["a", "b", "c", "d", "e"], undefined]] as const) {
  test(`tool continuation preserves all replies with ${size} characters per large result`, async () => {
    const [messages] = await toolContinuations([[...ids]], action => ({ action, token: "private-result",
      value: limit && action === "b" ? "small" : (limit ? "x" : "字").repeat(size) }), limit);
    const group = messages.filter(m => m.role !== "system" && m.role !== "user");
    assert.deepEqual(group[0]?.tool_calls?.map(call => call.id), ids);
    assert.deepEqual(group.slice(1).map(m => m.tool_call_id), ids);
    const results = group.slice(1).map(m => JSON.parse(m.content!));
    assert.equal(results.filter(r => r.omitted === true).length, size === 20 ? 0 : 1);
    for (const [i, result] of results.entries()) {
      if (result.omitted) assert.deepEqual(result, { omitted: true });
      else assert.deepEqual(result, { action: ids[i], value: limit && i === 1 ? "small" : (limit ? "x" : "字").repeat(size) });
    }
    assert.doesNotMatch(JSON.stringify(messages), /private-result/u);
  });
}

test("tool continuation keeps errors and matches reused ids only within their own turn", async () => {
  const [first, second] = await toolContinuations([["a", "b"], ["a", "b"]], (action, turn) => {
    if (turn === 0 && action === "a") throw new Error(`denied ${"x".repeat(1200)} token=private-error`);
    if (turn === 1 && action === "b") throw new Error("refused token=private-error");
    return { turn, value: "z".repeat(turn ? 260 : 400) };
  }, 256);
  const failure = JSON.parse(first.find(m => m.tool_call_id === "a")!.content!);
  assert.equal(failure.omitted, true);
  assert.ok(failure.error);
  assert.equal(failure.ok, undefined);
  assert.deepEqual(second.flatMap(m => m.tool_calls ?? []).map(c => JSON.parse(c.function.arguments).turn), [1, 1]);
  assert.deepEqual(second.filter(m => m.role === "tool").map(m => m.tool_call_id), ["a", "b"]);
  assert.equal(JSON.parse(second.find(m => m.tool_call_id === "a")!.content!).turn, 1);
  assert.match(second.find(m => m.tool_call_id === "b")!.content!, /refused/u);
  assert.doesNotMatch(JSON.stringify([first, second]), /private-error/u);
});

test("tool continuation retains the failure of a result already truncated by the host", async () => {
  const [messages] = await toolContinuations([["read"]], () => { throw new Error("denied " + "x".repeat(9000)); }, 256);
  const reply = messages.find(m => m.tool_call_id === "read")!;
  assert.deepEqual(JSON.parse(reply.content!), { omitted: true, error: "omitted" });
});

test("tool continuation on resume drops history stripped of call ids without replaying it", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", "resume-tools", { title: "t", goal: "compare" });
    const dispatch = { dispatch_id: "resume-tools", prompt: "compare" };
    const sent: ChatMessage[][] = [];
    const actions: string[] = [];
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], env: {},
      transport: { complete: async (_spec, request) => {
        sent.push(request.body.messages as ChatMessage[]);
        return { text: "done", model: "fake", usage: null };
      } }, invokeAction: action => { actions.push(action); return {}; } });
    const prepared = driver.prepare({ ...dispatch, task_id: task.id });
    f.store.save(driver.dispatchKind, dispatch.dispatch_id, { ...(prepared.dispatch as JsonObject), status: "running" });
    f.store.create("internal_session", "session_resume-tools", { messages: [
      { role: "user", content: dispatch.prompt }, { role: "assistant", content: "", tool_calls_digest: "digest-only" },
      { role: "tool", content: '{"ok":true,"value":"unpaired-output"}' },
    ] });
    const run = await driver.execute({ ...dispatch, resume: true });
    assert.equal((run.receipt as JsonObject).status, "completed");
    assert.deepEqual(actions, []);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].map(m => m.role), ["system", "user"]);
    assert.match(sent[0][0].content!, /omitted/iu);
    assert.equal(sent[0][1].content, dispatch.prompt);
    assert.doesNotMatch(JSON.stringify(sent), /unpaired-output/u);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("tool continuation omits an entire exchange when even the declarations cannot fit", async () => {
  const ids = Array.from({ length: 14 }, (_, i) => `search_${i}`);
  const [messages] = await toolContinuations([ids], action => ({ action, value: "x".repeat(200) }), 256);
  assert.deepEqual(messages.filter(m => m.tool_calls || m.role === "tool"), []);
  assert.match(messages.find(m => m.role === "system")!.content!, /omitted/iu);
});

test("a refused action is answered to the model instead of ending the run", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    let turns = 0;
    const transport: ModelTransport = { complete: async () => {
      turns += 1;
      return turns === 1
        ? { text: "", model: "fake", usage: { input_tokens: 1, output_tokens: 1 }, tool_calls: [
            { id: "call-1", type: "function", function: { name: "contract_publish", arguments: "{}" } },
          ] }
        : { text: "recovered after the refusal", model: "fake", usage: { input_tokens: 1, output_tokens: 1 } };
    } };
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport,
      invokeAction: async () => { throw new Error("Internal host action is not permitted: contract_publish (tier governed)"); } });
    driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "refusal" });
    const run = await driver.execute({ dispatch_id: "refusal", prompt: "go" }) as JsonObject;
    const receipt = run.receipt as JsonObject;
    // The refusal reached the model as a tool result, so the loop could repair and
    // finish rather than dying on its first mistake.
    assert.equal(receipt.status, "completed");
    assert.equal(receipt.final_message, "recovered after the refusal");
    const session = f.store.get("internal_session", "session_refusal") as JsonObject;
    const toolMessage = (session.messages as Array<Record<string, unknown>>)
      .find((message) => message.role === "tool") as Record<string, unknown>;
    assert.match(String(toolMessage.content), /not permitted/u);
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});

test("a dispatcher that answers with nothing still yields an object result", async () => {
  const f = await store();
  try {
    const task = f.store.create("task", `task_${process.pid}`, { title: "t", goal: "g" });
    let turns = 0;
    const transport: ModelTransport = { complete: async () => {
      turns += 1;
      return turns === 1
        ? { text: "", model: "fake", usage: null, tool_calls: [
            { id: "call-1", type: "function", function: { name: "anything", arguments: "" } },
          ] }
        : { text: "settled", model: "fake", usage: null };
    } };
    // A misbehaving dispatcher returning nothing must not put a malformed message
    // in the transcript; the loop normalises it to an empty object.
    const driver = new InternalHostDriver(f.store, { providers: [openaiSpec()], transport,
      invokeAction: (() => undefined) as never });
    driver.prepare({ task_id: task.id, prompt: "go", dispatch_id: "empty" });
    const run = await driver.execute({ dispatch_id: "empty", prompt: "go" }) as JsonObject;
    assert.equal((run.receipt as JsonObject).status, "completed");
    const session = f.store.get("internal_session", "session_empty") as JsonObject;
    const toolMessage = (session.messages as Array<Record<string, unknown>>)
      .find((message) => message.role === "tool") as Record<string, unknown>;
    assert.equal(toolMessage.content, "{}");
  } finally { f.store.close(); await rm(f.root, { recursive: true, force: true }); }
});
