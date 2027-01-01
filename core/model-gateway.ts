import type { JsonObject } from "./infrastructure/store.ts";
import type { CraftModelConfig, ModelProtocol } from "./settings.ts";
export type { ModelPricing } from "./settings.ts";
import { text } from "./validation.ts";
import { Sanitizer } from '@craft/capability-datasec/rules';
import { resolveDatasecPolicy } from "./datasec-policy.ts";
import { sanitizeModelEgressRequest } from "./model-egress-security.ts";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildChatRequest as buildSharedChatRequest,
  parseChatResponse,
  defineProvider,
  credentialStatus as sharedCredentialStatus,
  isLoopbackBaseUrl,
  selectModel,
  priceModelUsage,
  publicProvider,
  MODEL_PROVIDER_CATALOG,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type ChatToolDefinition,
  type ContextCacheSpec,
  type ModelProviderSpec,
  type ModelRedactionPort,
  type ModelTier,
  type ModelTransport,
} from "craft-common-base/model-compat";

/**
 * The model gateway.
 *
 * The wire contract, provider declarations and request/response renderers are
 * shared with craft-eval through `craft-common-base/model-compat`; this module
 * adds only what is specific to the Craft runtime: DataSec redaction on egress,
 * the network transport, and the settings-backed provider view.
 *
 * Models are user-configured (stored in settings.json). Each model has a
 * protocol (openai-compatible or anthropic), a base URL, a model name, and
 * the name of the environment variable that holds the API key. Keys are
 * never stored in settings — only the env-var name is.
 */

export type { ModelProtocol };
export type { ModelTier, ModelProviderSpec, ContextCacheSpec, ChatMessage, ChatToolCall, ChatToolDefinition, ChatRequest, ChatResult, ContextCacheLayout, ModelTransport, AttestationMode } from "craft-common-base/model-compat";
export { defineProvider, selectModel, priceModelUsage, publicProvider, parseChatResponse };

// Keep readiness and transport in sync without ever copying local credentials into the environment.
function apiKey(spec: ModelProviderSpec, env: NodeJS.ProcessEnv) {
  return env[spec.api_key_env]?.trim() || (isLoopbackBaseUrl(spec.base_url) && spec.local_api_key?.trim());
}

export function credentialStatus(spec: ModelProviderSpec, env: NodeJS.ProcessEnv = process.env) {
  const status = sharedCredentialStatus(spec, env);
  return spec.host_managed_auth ? status : { ...status, configured: !!apiKey(spec, env) };
}
export { MODEL_PROVIDER_CATALOG as PROVIDER_CATALOG };

const NO_CONTEXT_CACHE: ContextCacheSpec = { mode: "none", requires_exact_prefix: false, usage_fields: "none" };

/**
 * The Craft-side redaction port: outbound model traffic is scrubbed with the
 * full DataSec credential policy, whichever caller built the request.
 */
function datasecRedaction(): ModelRedactionPort {
  const sanitizer = new Sanitizer(resolveDatasecPolicy({ includeCredentials: true }).rules, () => "[REDACTED]");
  return { text: (value: string) => sanitizer.text(value) };
}

/**
 * Render a request for the two wire formats with Craft's DataSec policy applied.
 * The shared renderer owns the shape; this wrapper owns the local redaction.
 */
export function buildChatRequest(spec: ModelProviderSpec, options: {
  model: string; messages: ChatMessage[]; max_tokens?: number; temperature?: number;
  tools?: ChatToolDefinition[]; stream?: boolean; cache_prefix_messages?: number;
}): ChatRequest {
  return buildSharedChatRequest(spec, options, datasecRedaction());
}

function httpUrl(value: unknown, name: string): string {
  const raw = text(value, name); let url: URL;
  try { url = new URL(raw); } catch { throw new Error(`${name} must be a valid HTTP(S) URL`); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP(S) URL without credentials or query data`);
  }
  return raw.replace(/\/+$/u, "");
}

function cacheSpec(provider: string, baseUrl: string, value: unknown): ContextCacheSpec {
  if (value === undefined) return provider === "deepseek" || new URL(baseUrl).hostname === "api.deepseek.com"
    ? { mode: "automatic_prefix", requires_exact_prefix: true, usage_fields: "deepseek" } : NO_CONTEXT_CACHE;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("context_cache must be an object");
  const input = value as JsonObject;
  const mode = text(input.mode, "context_cache.mode");
  const usageFields = text(input.usage_fields ?? "none", "context_cache.usage_fields");
  if (mode !== "none" && mode !== "automatic_prefix") throw new Error("context_cache.mode is unsupported");
  if (usageFields !== "none" && usageFields !== "deepseek") throw new Error("context_cache.usage_fields is unsupported");
  if (typeof input.requires_exact_prefix !== "boolean") throw new Error("context_cache.requires_exact_prefix must be boolean");
  return { mode, usage_fields: usageFields, requires_exact_prefix: input.requires_exact_prefix };
}

/** Build a provider spec from a user-configured model entry. */
export function specFromConfig(model: CraftModelConfig): ModelProviderSpec {
  if (model.apiKey !== undefined && !isLoopbackBaseUrl(model.baseUrl)) throw new Error('Inline credentials require a loopback gateway');
  const chatPath = model.protocol === "anthropic" ? "/messages" : "/chat/completions";
  return {
    provider: model.id,
    label: model.name || model.id,
    protocol: model.protocol,
    base_url: model.baseUrl,
    api_key_env: model.apiKeyEnv,
    chat_path: chatPath,
    models: { standard: model.model }, cost_hint: 1,
    ...(model.pricing === undefined ? {} : { pricing: { [model.model]: model.pricing } }),
    // Only a loopback gateway may carry a literal key; normalization already
    // rejected it for any network-reachable base URL.
    ...(model.apiKey === undefined ? {} : { local_api_key: model.apiKey }),
    supports_tools: model.supportsTools, context_cache: cacheSpec(model.id, model.baseUrl, undefined),
  };
}

/** Convert an array of user models to provider specs. */
export function specsFromModels(models: CraftModelConfig[]): ModelProviderSpec[] {
  return models.map(specFromConfig);
}

/** Public, secret-free view of a model config. */
export function publicModel(model: CraftModelConfig, env: NodeJS.ProcessEnv = process.env): JsonObject {
  const { configured } = credentialStatus(specFromConfig(model), env);
  return { id: model.id, name: model.name, protocol: model.protocol,
    baseUrl: model.baseUrl, model: model.model, apiKeyEnv: model.apiKeyEnv,
    ...(model.pricing === undefined ? {} : { pricing: model.pricing as unknown as JsonObject }),
    configured, supportsTools: model.supportsTools, context_cache: cacheSpec(model.id, model.baseUrl, undefined) };
}

export interface FetchTransportOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  maxResponseBytes?: number;
}

function responseError(status: number, body: string): Error {
  const detail = body.replace(/\s+/gu, " ").trim().slice(0, 300);
  return new Error(`Model request failed with HTTP ${status}${detail ? `: ${detail}` : ""}`);
}

/** A failed turn can carry a usage receipt, never a partial answer or tool arguments. */
export class IncompleteModelResponse extends Error {
  readonly usage: ChatResult['usage'];
  constructor(message: string, usage: ChatResult['usage']) {
    super(message);
    this.usage = usage;
  }
}

async function readModelResponse(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error(`Model response exceeded ${maxBytes} bytes`);
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * The built-in network transport. It deliberately uses the platform fetch API
 * rather than adding an SDK per provider: the config already normalizes the
 * two wire formats and this keeps the code small and cross-platform.
 */
export function createFetchTransport(options: FetchTransportOptions = {}): ModelTransport {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxAttempts = options.maxAttempts ?? 3;
  const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300_000) throw new Error("timeoutMs must be between 100 and 300000");
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new Error("maxAttempts must be between 1 and 5");
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 1_024) throw new Error("maxResponseBytes must be at least 1024");
  return {
    complete: async (spec, request, signal) => {
      signal?.throwIfAborted();
      if (spec.host_managed_auth) throw new Error(`Model ${spec.provider} requires its Host-managed transport.`);
      const outbound = sanitizeModelEgressRequest(spec, request);
      // A loopback gateway may keep its sentinel in local settings; the
      // environment still wins so an operator can override it.
      const key = apiKey(spec, env);
      if (!key) throw new Error(`Model ${spec.provider} is not configured; set ${spec.api_key_env} before running Craft.`);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (spec.protocol === "anthropic") {
        headers["x-api-key"] = key;
        headers["anthropic-version"] = "2023-06-01";
      } else {
        headers.authorization = `Bearer ${key}`;
      }
      let lastError: Error | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        signal?.throwIfAborted();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        let retryable = true;
        try {
          const response = await fetchImpl(outbound.url, { method: "POST", redirect: "error", headers, body: JSON.stringify(outbound.body), signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal });
          // Once headers arrive a broken body is an unknown result, even if JSON parsing never starts.
          retryable = false;
          const body = await readModelResponse(response, maxResponseBytes);
          signal?.throwIfAborted();
          if (response.ok) {
            let parsed: { stop_reason?: string; choices?: { finish_reason?: string }[] };
            try { parsed = JSON.parse(body); } catch { throw new Error("Model response was not valid JSON"); }
            const result = parseChatResponse(spec, parsed);
            const raw = (parsed as {usage?: JsonObject}).usage;
            const fields = spec.protocol === 'anthropic' ? ['input_tokens', 'output_tokens'] : ['prompt_tokens', 'completion_tokens'];
            if (result.usage && !fields.every(k => Number.isSafeInteger(raw![k]) && Number(raw![k]) >= 0)) result.usage = null;
            const reason = spec.protocol === 'anthropic' ? parsed.stop_reason : parsed.choices?.[0]?.finish_reason;
            if (reason !== undefined && !['stop', 'end_turn', 'stop_sequence', 'tool_calls', 'tool_use'].includes(reason)) throw new IncompleteModelResponse('Model did not finish the response', result.usage);
            if ((reason === 'tool_calls' || reason === 'tool_use') && !result.tool_calls?.length) throw new IncompleteModelResponse('Incomplete model tool call', result.usage);
            return result;
          }
          lastError = responseError(response.status, body);
          if (![408, 429, 500, 502, 503, 504].includes(response.status) || attempt === maxAttempts) throw lastError;
          const retryAfter = response.headers.get("retry-after")?.trim() ?? "";
          const waitMs = /^\d+(?:\.\d+)?$/u.test(retryAfter) ? Number(retryAfter) * 1_000 : Date.parse(retryAfter) - Date.now();
          // Never shorten a server's minimum wait to fit our automatic retry budget.
          if (waitMs > 10_000) throw lastError;
          await delay(waitMs > 0 ? Math.ceil(waitMs) : attempt * 250, undefined, { signal });
        } catch (error) {
          signal?.throwIfAborted();
          if (controller.signal.aborted) throw new Error(`Model request timed out after ${timeoutMs}ms`);
          lastError = error instanceof Error ? error : new Error(String(error));
          // A lost connection can follow a completed POST. Only retry known pre-connect failures.
          const code = (lastError.cause as NodeJS.ErrnoException | undefined)?.code;
          if (!retryable || attempt === maxAttempts || !["ECONNREFUSED", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(code ?? "")) throw lastError;
          await delay(attempt * 250, undefined, { signal });
        } finally {
          clearTimeout(timer);
        }
      }
      // maxAttempts is validated as a positive integer, so every exhausted
      // loop has either captured or thrown the last transport error.
      throw lastError as Error;
    },
  };
}

/** Backward-compat alias — prefer specFromConfig. */
export function providerFromConfig(input: { protocol: ModelProtocol; name: string; baseUrl: string; model: string; apiKeyEnv?: string }): ModelProviderSpec {
  const normalized = input.name.trim().toLowerCase().replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "") || "custom";
  return defineProvider({ provider: normalized, label: input.name.trim() || normalized, protocol: input.protocol,
    base_url: input.baseUrl, api_key_env: input.apiKeyEnv || "CRAFT_API_KEY", models: { standard: input.model }, supports_tools: true, cost_hint: 1 });
}

export const unconfiguredTransport: ModelTransport = {
  complete: async (spec) => {
    throw new Error(`No model transport is installed for ${spec.provider}; set ${spec.api_key_env} and enable the internal host before running the loop.`);
  },
};
