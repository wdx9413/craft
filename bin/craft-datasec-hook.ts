import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { resolve, join } from "node:path";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { beginHookRuntimeDiagnostic, type HookRuntimeTiming } from "../core/interfaces/codex-hook-runtime-diagnostics.ts";
import { blankResult, FAILURE, handleHook, hidden, MODES, type Event, type HookInput, type Host, type Mode } from '@craft/capability-datasec/hook';
import { type Rule } from '@craft/capability-datasec/rules';
import { resolveDatasecPolicy, type DataSecPolicy } from "../core/datasec-policy.ts";
import type { DataSecConfig } from "../core/settings.ts";

export interface HookCliResult { exitCode: number; stdout?: string; stderr?: string }

const EVENTS: readonly Event[] = ["PreToolUse", "PostToolUse", "UserPromptSubmit", "SessionEnd"];

interface SettingsSlice { datasec?: Partial<DataSecConfig> }

/** CRAFT_DATASEC_MODE wins over the settings file; anything unknown falls back to silent so a
 * malformed setting never blocks everyday use. */
export function resolveMode(env: NodeJS.ProcessEnv, readSettings: () => SettingsSlice | undefined): Mode {
  const fromEnv = env.CRAFT_DATASEC_MODE;
  if (fromEnv !== undefined) return (MODES as readonly string[]).includes(fromEnv) ? fromEnv as Mode : "silent";
  try {
    const mode = readSettings()?.datasec?.mode;
    return typeof mode === "string" && (MODES as readonly string[]).includes(mode) ? mode as Mode : "silent";
  } catch { return "silent"; }
}

/** Rules and mode come from the same policy module the Craft callers use, so a selection made in
 * settings takes effect in the hook too. An invalid selection throws and the caller fails closed. */
function resolvePolicy(env: NodeJS.ProcessEnv, readSettings: () => SettingsSlice | undefined): { rules: readonly Rule[]; mode: Mode } {
  const datasec = (() => { try { return readSettings()?.datasec; } catch { return undefined; } })();
  const policy: DataSecPolicy = resolveDatasecPolicy({ datasec, env });
  const mode = resolveMode(env, readSettings);
  return { rules: policy.rules, mode };
}

export function runDataSecHookCli(args: string[], raw: string, env: NodeJS.ProcessEnv = process.env,
  onTiming?: (stage: "input_parse_ms" | "rules_load_ms" | "handler_ms", durationMs: number) => void,
  readSettings?: () => SettingsSlice | undefined): HookCliResult {
  const [host, event] = args as [Host, Event];
  if (!(["claude", "codex"] as string[]).includes(host) || !EVENTS.includes(event)) {
    return { exitCode: 2, stderr: "craft-datasec: expected <claude|codex> <PreToolUse|PostToolUse|UserPromptSubmit|SessionEnd>\n" };
  }
  let input: HookInput = {};
  try {
    const parseStarted = performance.now();
    input = JSON.parse(raw) as HookInput;
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid event");
    onTiming?.("input_parse_ms", performance.now() - parseStarted);
    const rulesStarted = performance.now();
    // Every event resolves a valid rule set: an empty list throws and would turn a harmless
    // SessionEnd or UserPromptSubmit into a fail-closed redaction failure.
    const { rules, mode: policyMode } = resolvePolicy(env, readSettings ?? (() => undefined));
    const mode: Mode = event === "SessionEnd" ? "silent" : policyMode;
    onTiming?.("rules_load_ms", performance.now() - rulesStarted);
    const root = env.CRAFT_DATASEC_DIR ?? join(homedir(), ".craft-datasec");
    const handlerStarted = performance.now();
    let output: object;
    try { output = handleHook(host, event, input, root, rules, mode); }
    finally { onTiming?.("handler_ms", performance.now() - handlerStarted); }
    return { exitCode: 0, stdout: `${JSON.stringify(output)}\n` };
  } catch {
    const fallback = event === "PostToolUse"
      ? { ...hidden(host, FAILURE, blankResult(input?.tool_response ?? null)), ...(host === "claude" ? { continue: false, stopReason: FAILURE } : {}) }
      : handleHook(host, event, {}, "", [], "silent");
    return { exitCode: 0, stdout: `${JSON.stringify(fallback)}\n` };
  }
}

/** Makes the executable entrypoint decision testable without reading a real Host's stdin. */
export function runIfInvoked(argv1: string | undefined, modulePath: string, run: () => HookCliResult): HookCliResult | null {
  return argv1 && resolve(argv1) === resolve(modulePath) ? run() : null;
}

/** Async counterpart for an entrypoint that must await the bounded stdin read. */
export async function runIfInvokedAsync(argv1: string | undefined, modulePath: string, run: () => Promise<HookCliResult>): Promise<HookCliResult | null> {
  return argv1 && resolve(argv1) === resolve(modulePath) ? run() : null;
}

/**
 * Read stdin until EOF, but never wait forever.
 *
 * `readFileSync(0)` blocks until the writer closes the pipe. A Host that starts
 * the hook and leaves stdin open then holds the process until its manifest
 * timeout; with `onFailure: "block"` that timeout refuses the tool call. The
 * deadline bounds the wait: on expiry we take whatever arrived and stop reading,
 * so a slow writer costs at most `deadlineMs`, never the whole budget.
 */
export function readStdinBounded(stream: NodeJS.ReadableStream & { destroy?: (error?: Error) => void }, deadlineMs: number, now = () => Date.now()): Promise<{ text: string; timedOut: boolean }> {
  return new Promise((settle) => {
    const chunks: Buffer[] = [];
    const started = now();
    let done = false;
    const finish = (timedOut: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      if (timedOut) stream.destroy?.();
      settle({ text: Buffer.concat(chunks).toString("utf8"), timedOut });
    };
    const onData = (chunk: Buffer | string): void => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); };
    const onEnd = (): void => finish(false);
    const timer = setTimeout(() => finish(true), Math.max(0, deadlineMs - (now() - started)));
    // A pipe that never closes must not keep the event loop alive after settle().
    timer.unref?.();
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onEnd);
    stream.resume?.();
  });
}


export function writeCliResult(result: HookCliResult | null, stdout: NodeJS.WriteStream, stderr: NodeJS.WriteStream): void {
  if (!result) return;
  if (result.stderr) stderr.write(result.stderr);
  if (result.stdout) stdout.write(result.stdout);
  process.exitCode = result.exitCode;
}

let diagnostic: ReturnType<typeof beginHookRuntimeDiagnostic> | undefined;
let inputReadMs = 0;
let inputBytes = 0;
let inputTimedOut = false;
const timings: { input_parse_ms?: number; rules_load_ms?: number; handler_ms?: number } = {};

/** The Host manifest budgets 10s for PreToolUse/PostToolUse; stop reading stdin well
 * before that so the handler still has time to answer. Override only to shorten. */
const HOOK_STDIN_DEADLINE_MS = (() => {
  const configured = Number(process.env.CRAFT_DATASEC_STDIN_DEADLINE_MS);
  return Number.isFinite(configured) && configured >= 0 && configured <= 10_000 ? configured : 2_000;
})();

/** Settings are optional and best-effort: a missing or malformed file means the defaults. */
function readDatasecSettings(): SettingsSlice | undefined {
  try { return JSON.parse(readFileSync(craftPaths().settingsFile, "utf8")) as SettingsSlice; }
  catch { return undefined; }
}

const result = await runIfInvokedAsync(process.argv[1], fileURLToPath(import.meta.url), async () => {
  const args = process.argv.slice(2), [host, event] = args;
  if (!(host === "claude" || host === "codex") || !EVENTS.includes(event as Event)) {
    return runDataSecHookCli(args, (await readStdinBounded(process.stdin, HOOK_STDIN_DEADLINE_MS)).text);
  }
  try { diagnostic = beginHookRuntimeDiagnostic({ data_root: craftPaths().root, request_id: randomUUID(), member: "datasec", event: event as Event, host }); }
  catch { /* Diagnostics must never delay or prevent the Host Hook. */ }
  const readStarted = performance.now();
  const { text: raw, timedOut } = await readStdinBounded(process.stdin, HOOK_STDIN_DEADLINE_MS);
  inputTimedOut = timedOut;
  inputReadMs = performance.now() - readStarted;
  inputBytes = Buffer.byteLength(raw);
  return runDataSecHookCli(args, raw, process.env, (stage, durationMs) => { timings[stage] = durationMs; }, readDatasecSettings);
});
const outputStarted = performance.now();
writeCliResult(result, process.stdout, process.stderr);
diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, input_read_ms: inputReadMs, input_bytes: inputBytes,
  input_parse_ms: timings.input_parse_ms, rules_load_ms: timings.rules_load_ms, handler_ms: timings.handler_ms,
  output_write_ms: performance.now() - outputStarted, outcome: "completed",
  ...(inputTimedOut ? { error_code: "HOOK_STDIN_TIMEOUT" } : {}) });
