import { createHash } from "node:crypto";
import type { JsonObject } from "./infrastructure/store.ts";
import { object, text } from "./validation.ts";
import { digestJson } from "./digest.ts";
import { compact } from "./compaction.ts";
import { Sanitizer, type Json } from '@craft/capability-datasec/rules';
import { resolveDatasecPolicy } from "./datasec-policy.ts";

export { TRACE_SCHEMA, TRACE_SCHEMA_REVISION, standardizeTrace, traceCorrelation, toOtlpTrace, exportOtlp } from 'craft-common-log/otlp';
export type { OtlpFetch, OtlpFetchResponse } from 'craft-common-log/otlp';

export type ConversationRole = "system" | "user" | "assistant" | "tool";
export interface ConversationMessage {
  role: ConversationRole;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: unknown[];
}
export interface ParsedToolCall {
  id: string;
  name: string;
  arguments: JsonObject;
}
function clean(value: Json): Json {
  if (typeof value === "string") return value.replace(/(?:api[_-]?key|authorization|cookie|password|secret|token)["']?\s*[:=]\s*(?:bearer\s+)?(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}]+)/giu, "[REDACTED]");
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([key, item]) => !/(?:api[_-]?key|authorization|cookie|password|secret|token)/iu.test(key) ||
      (/^(?:tokens_used|max_tokens|input_tokens|output_tokens|cache_read_tokens|cache_write_tokens|reasoning_tokens)$/u.test(key)
       && typeof item === 'number' && Number.isSafeInteger(item) && item >= 0))
    .map(([key, item]) => [key, clean(item)]));
  return value;
}

/** Deterministically parse newline-delimited SSE data frames from a streaming provider. */
export function parseSseFrames(input: string): JsonObject[] {
  if (typeof input !== "string") throw new Error("SSE input must be a string");
  const frames: JsonObject[] = [];
  for (const line of input.split(/\r?\n/u)) {
    if (!line.startsWith("data:")) continue;
    const body = line.slice(5).trim();
    if (!body || body === "[DONE]") continue;
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { throw new Error("SSE data must be valid JSON"); }
    frames.push(object(parsed, "SSE frame"));
  }
  return frames;
}

/** Parse OpenAI-compatible and Anthropic tool blocks into one provider-neutral action list. */
export function parseToolCalls(payload: JsonObject): ParsedToolCall[] {
  const result: ParsedToolCall[] = [];
  const choices = Array.isArray(payload.choices) ? payload.choices as JsonObject[] : [];
  const calls = (choices[0]?.message as JsonObject | undefined)?.tool_calls;
  if (Array.isArray(calls)) for (const raw of calls) {
    const item = object(raw, "tool_call"); const fn = object(item.function, "tool_call.function");
    const name = text(fn.name, "tool name"); const rawArgs = fn.arguments ?? {};
    let args: unknown = rawArgs;
    if (typeof rawArgs === "string") { try { args = JSON.parse(rawArgs); } catch { throw new Error("tool arguments must be valid JSON"); } }
    result.push({ id: text(item.id ?? `tool_${result.length + 1}`, "tool call id"), name, arguments: object(args, "tool arguments") });
  }
  const blocks = Array.isArray(payload.content) ? payload.content as JsonObject[] : [];
  for (const block of blocks.filter((item) => item.type === "tool_use")) result.push({ id: text(block.id, "tool_use id"), name: text(block.name, "tool name"), arguments: object(block.input ?? {}, "tool input") });
  return result;
}

/**
 * The ceiling on one tool result in the transcript.
 *
 * A tool result is the one input a tool author does not control: a listing over a
 * large workspace or a deep trace can be arbitrarily large, and an unbounded
 * result evicts the rest of the conversation at the next compaction -- which is
 * how a single call silently destroys what the run had learned. The ceiling is
 * counted in characters so it holds without a tokenizer; the loop's own token
 * budget is a separate decision, this only stops one result from dominating it.
 */
export const MAX_TOOL_RESULT_CHARS = 8_000;

function failedToolResult(result: JsonObject): boolean {
  return Object.hasOwn(result, "error") || result.ok === false || result.success === false || result.status === "failed";
}

export function truncateToolResult(result: JsonObject, maxChars = MAX_TOOL_RESULT_CHARS): JsonObject {
  const originalChars = JSON.stringify(result).length;
  const sanitizer = new Sanitizer(resolveDatasecPolicy({ allRules: true }).rules, () => "[REDACTED]");
  const safe = clean(sanitizer.value(result as Json)) as JsonObject;
  const encoded = JSON.stringify(safe);
  if (encoded.length <= maxChars) return safe;
  // The head is kept rather than the tail: ids, names and summaries lead. What
  // was dropped is stated rather than hidden, so a model can ask for a narrower
  // view instead of guessing at content it can no longer see.
  return { truncated: true, original_chars: originalChars, kept_chars: maxChars, head: encoded.slice(0, maxChars),
    ...(failedToolResult(safe) ? { error: "truncated" } : {}) };
}

export function toolResultMessage(callId: string, result: JsonObject): ConversationMessage {
  // Redaction runs before truncation: the head a result keeps must already be
  // free of anything a tool was never allowed to echo.
  return { role: "tool", tool_call_id: text(callId, "tool_call_id"), content: JSON.stringify(truncateToolResult(result)) };
}

/** Compact old turns while preserving system instructions, the latest work, and a verifiable summary note. */
export interface CompactConversationOptions {
  /**
   * The budget the compacted result must fit. When omitted the legacy 32,000
   * *character* ceiling is used; a caller that knows its real token budget should
   * pass it so compaction is governed by the same estimate the rest of the budget
   * layer uses, not by an unrelated character count.
   */
  budget?: { estimate: (value: string) => number; maxTokens: number };
  /**
   * Stages after rule-based elision: an optional summariser turns the dropped
   * middle turns into a readable note instead of a bare digest. The loop passes a
   * deterministic fallback when no model is attached, so the decision "compact"
   * is always reproducible; only the *quality* of the note changes with a model.
   */
  summarize?: (messages: ConversationMessage[]) => string;
}

// A call id is local to one assistant turn. A later turn may legitimately reuse it.
function completeExchange(assistant: ConversationMessage, replies: ConversationMessage[]): boolean {
  const calls = assistant.tool_calls;
  if (assistant.role !== "assistant" || !Array.isArray(calls) || calls.length !== replies.length) return false;
  const pending = new Set(calls.map(call => (call as { id?: unknown } | null)?.id));
  return replies.every(reply => typeof reply.tool_call_id === "string" && reply.tool_call_id.trim() && pending.delete(reply.tool_call_id));
}

function goalExcerpt(message: ConversationMessage): string {
  const sanitizer = new Sanitizer(resolveDatasecPolicy({ allRules: true }).rules, () => "[REDACTED]");
  return String(clean(sanitizer.text(String(message.content)))).trim().split(/[\r\n]/u, 1)[0]!.slice(0, 160);
}

function omittedResult(content: string | null): string {
  // Plain text and unknown outcomes carry no assertion about success.
  let result: JsonObject | null;
  try { result = JSON.parse(String(content)); } catch { result = null; }
  return result && failedToolResult(result) ? '{"omitted":true,"error":"omitted"}' : '{"omitted":true}';
}

export function compactConversation(
  messages: ConversationMessage[],
  maxCharsOrOptions: number | CompactConversationOptions = 32_000,
): { messages: ConversationMessage[]; compacted: boolean; omitted: number; summary_digest: string } {
  const options: CompactConversationOptions = typeof maxCharsOrOptions === "number"
    ? { budget: { estimate: (value) => value.length, maxTokens: Math.floor(maxCharsOrOptions) } }
    : maxCharsOrOptions;
  const estimate = options.budget?.estimate ?? ((value: string) => value.length);
  const budget = options.budget?.maxTokens ?? 32_000;
  if (!Array.isArray(messages) || !messages.length) throw new Error("messages must contain at least one item");
  if (!Number.isInteger(budget) || budget < 256) throw new Error("the compaction budget must be at least 256 tokens");
  // Tool declarations can carry large arguments even when the assistant's content is null.
  const hasTools = messages.some(m => m.role === "tool" || m.tool_calls?.length);
  const cost = (m: ConversationMessage) => estimate(hasTools ? `${JSON.stringify(m)},` : String(m.content ?? ""));
  const capacity = budget - (hasTools ? estimate("[") : 0);
  const costs = messages.map(cost);
  const turns = [];
  for (let start = 0; start < messages.length;) {
    const first = messages[start]!;
    let end = start + 1;
    if (first.role === "assistant") while (messages[end]?.role === "tool") end++;
    const items = messages.slice(start, end);
    const exchange = first.role === "tool" || !!first.tool_calls?.length || items.length > 1;
    const valid = !exchange || completeExchange(first, items.slice(1));
    const tokens = items.reduce((sum, _, i) => sum + costs[start + i]!, 0);
    turns.push({ id: String(start), content: "", start, items, valid, tokens });
    start = end;
  }
  if (turns.every(turn => turn.valid) && turns.reduce((sum, turn) => sum + turn.tokens, 0) <= capacity) {
    return { messages, compacted: false, omitted: 0, summary_digest: digestJson(messages) };
  }

  // Protected messages still cost tokens. Keep the current goal in its original position.
  const system = messages[0]!.role === "system" ? turns[0] : undefined;
  const goal = turns.findLast(turn => turn.items[0]!.role === "user");
  const pinned = new Set(system ? [system] : []);
  const brief = hasTools ? "History omitted. Do not assume tool outcomes or replay calls." : "Compacted";
  const note: ConversationMessage = { role: "system", content: "Omitted" };
  const minimum = cost(note);
  let available = capacity - (system?.tokens ?? 0);
  if (available < minimum) throw new Error("Context budget cannot fit protected messages and an omission notice");
  if (goal && goal.tokens + minimum <= available) { pinned.add(goal); available -= goal.tokens; }
  if (cost({ ...note, content: brief }) <= available) note.content = brief;
  // Reserve space for a readable note, except when in-place markers alone can explain the loss.
  const latest = turns.at(-1)!;
  const onlyExchange = turns.length === pinned.size + 1 && latest.valid && latest.items.length > 1;
  const oversizedGoal = goal && !pinned.has(goal);
  let room = available - cost(note);
  if (oversizedGoal) room = 0;
  else if (onlyExchange) room = available;
  else if (!hasTools) room = Math.min(room, Math.floor(available * 0.65));

  // Give the latest exchange a chance to fit as a whole. Replace only the largest
  // payloads, never invent replies or copy result text into a higher-trust message.
  const shortened: ConversationMessage[] = [];
  if (room > 0 && latest.valid && latest.items.length > 1 && latest.tokens > room) {
    const replies = latest.items.slice(1).map((item, index) => ({ item, index: index + 1, tokens: costs[latest.start + index + 1]! }));
    for (const { item, index, tokens } of replies.sort((a, b) => b.tokens - a.tokens)) {
      const marker = { ...item, content: omittedResult(item.content) };
      const saved = tokens - cost(marker);
      if (saved <= 0) continue;
      latest.items[index] = marker;
      shortened.push(item);
      latest.tokens -= saved;
      if (latest.tokens <= room) break;
    }
  }

  const candidates = turns.filter(turn => turn.valid && !pinned.has(turn));
  const outcome = room > 0 ? compact({ segments: candidates, max_tokens: room, tail_share: 0.65 }) : { kept: [], tokens: 0 };
  const kept = new Set(outcome.kept);
  const retained: ConversationMessage[] = [];
  const dropped: ConversationMessage[] = [];
  for (const turn of turns) {
    if (pinned.has(turn) || kept.has(turn.id)) retained.push(...turn.items);
    else dropped.push(...messages.slice(turn.start, turn.start + turn.items.length));
  }
  const omittedResults = kept.has(latest.id) ? shortened : [];
  const omitted = dropped.length + omittedResults.length;
  let evidence: string | ConversationMessage[] = dropped;
  if (dropped.length) {
    if (oversizedGoal) {
      // Even a summary that fits must not replace the only user message with a system instruction.
      note.role = "user";
      let excerpt = goalExcerpt(goal.items[0]!);
      while (excerpt && cost({ ...note, content: `${excerpt}… [omitted]` }) > available) {
        excerpt = excerpt.slice(0, Math.floor(excerpt.length / 2));
      }
      if (!excerpt) throw new Error("Context budget cannot fit the current goal");
      const detail = `Compacted ${dropped.length} turn(s); asked: ${excerpt}… [omitted]; digest ${digestJson(dropped)}`;
      note.content = cost({ ...note, content: detail }) <= available ? detail : `${excerpt}… [omitted]`;
    } else {
      const summary = options.summarize ? options.summarize(dropped) : `Compacted ${dropped.length} earlier turns; digest ${digestJson(dropped)}`;
      const content = hasTools ? `${brief} ${summary}` : summary;
      if (options.summarize && dropped.some(m => m.role === 'user')) note.role = 'user';
      if (cost({ ...note, content }) <= available - outcome.tokens) {
        note.content = content;
        evidence = content;
      }
    }
    retained.splice(system ? 1 : 0, 0, note);
  }
  return { messages: retained, compacted: true, omitted,
    summary_digest: digestJson(omittedResults.length ? [...dropped, ...omittedResults] : evidence) };
}

/**
 * A deterministic condensation of the turns a compaction dropped.
 *
 * A bare digest tells a model nothing it can act on, and spending a second model
 * call to summarise would double the price of every compaction. So the note is
 * built from facts already present in the transcript -- what the turns asked for,
 * which actions were proposed -- and carries the digest alongside, so the elided text stays
 * exactly referenceable even though it is out of the window.
 */
export function summarizeConversation(messages: ConversationMessage[]): string {
  const asked = messages
    .filter((message) => message.role === "user" && typeof message.content === "string" && message.content.trim())
    .slice(-2)
    .map(goalExcerpt);
  const actions = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls as Array<{ function?: { name?: unknown } }>) {
      const name = call?.function?.name;
      if (typeof name === "string" && /^[\w.-]+$/u.test(name)) actions.add(name);
    }
  }
  const parts: string[] = [];
  if (asked.length) parts.push(`asked: ${asked.join(" | ")}`);
  if (actions.size) parts.push(`proposed actions: ${[...actions].sort().join(", ")}`);
  parts.push(`digest ${digestJson(messages)}`);
  return `Compacted ${messages.length} earlier turn(s); ${parts.join("; ")}`;
}

export function createWorkNote(args: { goal: string; decisions?: string[]; constraints?: string[]; open_questions?: string[]; artifacts?: string[] }): JsonObject {
  const goal = text(args.goal, "goal");
  const list = (value: string[] | undefined, name: string) => (value ?? []).map((item) => text(item, name));
  const note = { goal, decisions: list(args.decisions, "decisions"), constraints: list(args.constraints, "constraints"), open_questions: list(args.open_questions, "open_questions"), artifacts: list(args.artifacts, "artifacts") };
  return { ...note, digest: digestJson(note), raw_content: false };
}
