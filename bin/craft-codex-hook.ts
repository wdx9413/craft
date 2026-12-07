#!/usr/bin/env node
import { lstatSync } from "node:fs";
import type { CraftStore } from "../core/infrastructure/store.ts";
import { presentStorageOwners } from "../core/infrastructure/owned-catalog.ts";
import { craftPaths, sessionStorageScopeId } from "../core/infrastructure/paths.ts";
import { SupervisorClient } from "../core/infrastructure/supervisor-client.ts";
import { HookSignalSanitizer } from "../core/interfaces/codex-hook-signal-sanitizer.ts";
import { isHostTraceToolEvent } from "../core/interfaces/codex-host-trace-capture.ts";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { nativeAsyncVerificationResults, withClaudeCommandResult, withCodexCommandResult } from "../core/interfaces/codex-hook-command-result.ts";
import { beginHookRuntimeDiagnostic, hookStorageFailureDetails } from "../core/interfaces/codex-hook-runtime-diagnostics.ts";
import { createHookWatchdog, type HookWatchdogHost } from "../core/interfaces/hook-watchdog.ts";
import { formatCodexHookOutput } from "../core/interfaces/codex-hook-output.ts";
import { operationErrorCode } from 'craft-common-log/index';
import { launchMemoryArchiveWorker, MEMORY_ARCHIVE_WORKER_FLAG } from "../core/interfaces/memory-archive-launcher.ts";
import { CONTEXT_CLEANUP_WORKER_FLAG, launchContextCleanupWorker, runContextCleanupWorker } from "../core/interfaces/context-cleanup-worker.ts";

import { CONTEXT_SUPERVISOR_WORKER_FLAG, ensureHookSupervisor, runContextSupervisorWorker } from "../core/interfaces/context-supervisor-worker.ts";

type CodexHookMember = "context" | "knowledge" | "memory" | "experience";

// Hook subprocesses must return control to the Host quickly during write contention.
process.env.CRAFT_HOOK_MODE = "1";

function member(argv: readonly string[]): CodexHookMember {
  const index = argv.indexOf("--member"); const value = index < 0 ? null : argv[index + 1];
  if (value === "context" || value === "knowledge" || value === "memory" || value === "experience") return value;
  throw new Error("--member must be context, knowledge, memory, or experience");
}

async function main(armWatchdog?: (event: string, host: HookWatchdogHost) => void, registerDiagnostic?: (recorder: ReturnType<typeof beginHookRuntimeDiagnostic>) => void): Promise<void> {
  const requestId = randomUUID();
  let raw = "";
  const inputReadStarted = performance.now();
  for await (const chunk of process.stdin) raw += String(chunk);
  const inputReadMs = performance.now() - inputReadStarted;
  const inputParseStarted = performance.now();
  let input = JSON.parse(raw);
  const hostIndex = process.argv.indexOf("--host");
  if (hostIndex >= 0) {
    const host = process.argv[hostIndex + 1];
    if (host !== "codex" && host !== "claude") throw new Error("--host must be codex or claude");
    input.session_host = host;
  } else input.session_host = "codex";
  input = withCodexCommandResult(input, process.env.CODEX_HOME || join(homedir(), ".codex"));
  input = withClaudeCommandResult(input, process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const inputParseMs = performance.now() - inputParseStarted;
  const component = member(process.argv);
  const event = typeof input.hook_event_name === "string" ? input.hook_event_name : "";
  const hookHost: HookWatchdogHost = input.session_host === "claude" ? "claude" : "codex";
  // Now that the event and Host are known, apply the real Host budget.
  armWatchdog?.(event, hookHost);
  const paths = craftPaths();
  const freshRoot = presentStorageOwners(paths.root).length === 0
    && !lstatSync(paths.databaseFile, { throwIfNoEntry: false })?.isFile()
    && !lstatSync(paths.legacyDatabaseFile, { throwIfNoEntry: false })?.isFile();
  if (freshRoot) {
    const runtime = await import("../core/interfaces/mcp/runtime.ts");
    const initialized = await runtime.openCapabilityService("runtime", { ...process.env, CRAFT_CONTEXT_MEMBERS: "" });
    initialized.close();
  }
  let diagnostic: ReturnType<typeof beginHookRuntimeDiagnostic> | undefined;
  try {
    if (["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure", "Stop", "SessionEnd", "PreCompact"].includes(event))
      diagnostic = beginHookRuntimeDiagnostic({ data_root: paths.root, request_id: requestId, member: component,
        event: event as "SessionStart" | "UserPromptSubmit" | "PostToolUse" | "Stop" | "SessionEnd" | "PreCompact",
        ...(input.session_host === "codex" || input.session_host === "claude" ? { host: input.session_host } : {}),
        ...(typeof input.session_id === "string" ? { session_id: input.session_id } : {}),
        ...(typeof input.turn_id === "string" ? { turn_id: input.turn_id }
          : typeof input.prompt_id === "string" ? { turn_id: input.prompt_id } : {}) });
  } catch { /* Diagnostics must never delay or prevent the Host Hook. */ }
  // Let the outer watchdog finalize the same record if the Host budget expires.
  if (diagnostic) registerDiagnostic?.(diagnostic);
  if (event === "SessionStart" && process.argv[1]) launchMemoryArchiveWorker(process.argv[1], paths.root);
  // SessionEnd only needs to release the session-scoped Supervisor state. That
  // is a bounded HTTP call, not a full store open, so it stays well inside the
  // Host budget. If the Supervisor is down there is nothing to purge, and the
  // cleanup worker covers it later; never block the Host on it.
  if (event === "SessionEnd" && member(process.argv) === "context") {
    let purgeUnavailable = false;
    if (typeof input.session_id === "string" && input.session_id.trim()) {
      const sessionKey = sessionStorageScopeId(input.session_host, input.session_id);
      try {
        await new SupervisorClient(paths).contextEnd({ session_key: sessionKey }, 2_000);
      } catch { purgeUnavailable = true; }
    }
    process.stdout.write(`${JSON.stringify(purgeUnavailable ? { systemMessage: "Craft Context 内存服务不可用，会话临时数据将在服务停止或过期时释放。" } : {})}\n`);
    diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, input_read_ms: inputReadMs,
      input_parse_ms: inputParseMs, store_open_ms: 0, handler_ms: 0, outcome: purgeUnavailable ? "failed" : "completed",
      ...(purgeUnavailable ? { error_code: "SUPERVISOR_UNAVAILABLE" } : {}) });
    return;
  }
  // SessionStart must ensure the durable worker before exiting, but it still
  // avoids opening SQLite and constructing the full service on this path.
  if (component === "context" && event === "SessionStart") {
    const handlerStarted = performance.now();
    let outcome: "completed" | "failed" = "completed";
    let errorCode: string | undefined;
    let contextUnavailable = false;
    if (typeof input.session_id === "string" && input.session_id.trim()
      && process.argv[1]) {
      try {
        await ensureHookSupervisor(paths, process.argv[1]);
        await new SupervisorClient(paths).contextStart({ session_key: sessionStorageScopeId(input.session_host, input.session_id) });
      } catch { contextUnavailable = true; }
    }
    try {
      const { ensureLearningWorkerLaunchAgent } = await import("../core/learning-worker-launch-agent.ts");
      ensureLearningWorkerLaunchAgent();
    } catch (error) {
      outcome = "failed";
      errorCode = operationErrorCode(error);
      process.stderr.write(`[craft-context] Learning Worker ensure failed (${errorCode})\n`);
    }
    process.stdout.write(`${JSON.stringify(contextUnavailable ? { systemMessage: "Craft Context 内存服务不可用，会话临时数据暂不可使用。" } : {})}\n`);
    diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, input_read_ms: inputReadMs,
      input_parse_ms: inputParseMs, store_open_ms: 0, handler_ms: performance.now() - handlerStarted,
      outcome, ...(errorCode ? { error_code: errorCode } : {}) });
    return;
  }
  // Codex sends every matching Bash call here, including commands that cannot
  // produce a learning signal. Classify these before opening SQLite so the
  // common no-op path pays only process startup and a content-free receipt.
  if (event === "PostToolUse" && !new HookSignalSanitizer().signal(input) && !new HookSignalSanitizer().gap(input)
    && !isHostTraceToolEvent(input)) {
    process.stdout.write("{}\n");
    diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, input_read_ms: inputReadMs,
      input_parse_ms: inputParseMs, store_open_ms: 0, handler_ms: 0, outcome: "skipped" });
    return;
  }
  const moduleLoadStarted = performance.now();
  const [{ CraftStore: Store }, { CraftService }, { CodexHookBridge }] = await Promise.all([
    import("../core/infrastructure/store.ts"), import("../core/service.ts"), import("../core/codex-hook-bridge.ts"),
  ]);
  const runtimeImportMs = performance.now() - moduleLoadStarted;
  // Migrations and content-index repair belong to long-lived CLI/MCP startup.
  // A short-lived Host Hook only needs the current schema and normal reads/writes.
  const storeOpenStarted = performance.now();
  let store: CraftStore;
  let ownedRuntime: Awaited<ReturnType<typeof import("../core/interfaces/mcp/runtime.ts").openCapabilityService>> | undefined;
  try {
    const paths = craftPaths();
    if (process.env.CRAFT_STORAGE_OWNER || presentStorageOwners(paths.root).length
      || !lstatSync(paths.databaseFile, { throwIfNoEntry: false })?.isFile() && !lstatSync(paths.legacyDatabaseFile, { throwIfNoEntry: false })?.isFile()) {
      const runtime = await import("../core/interfaces/mcp/runtime.ts");
      const journalRuntime = await runtime.openCapabilityService("runtime", { ...process.env, CRAFT_CONTEXT_MEMBERS: "" });
      journalRuntime.close();
      ownedRuntime = await runtime.openCapabilityService(component, component === "context"
        ? { ...process.env, CRAFT_CONTEXT_MEMBERS: process.env.CRAFT_CONTEXT_MEMBERS ?? runtime.DEFAULT_CONTEXT_MEMBERS } : process.env);
      store = ownedRuntime.store;
    } else store = await new Store().open({ skipLegacyPartitionMigration: true });
  }
  catch (error) {
    diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, input_read_ms: inputReadMs, input_parse_ms: inputParseMs,
      runtime_import_ms: runtimeImportMs, store_open_ms: performance.now() - storeOpenStarted, outcome: "failed", error_code: operationErrorCode(error),
      error_type: error instanceof Error ? error.name : "unknown", ...hookStorageFailureDetails(error, operationErrorCode(error)) });
    throw error;
  }
  const storeOpenMs = performance.now() - storeOpenStarted;
  let handlerMs = 0;
  let serviceOpenMs = 0;
  let outputWriteMs = 0;
  let storeCloseMs = 0;
  let errorType: string | undefined;
  let errorCode: string | undefined;
  let storageDetails: ReturnType<typeof hookStorageFailureDetails> = {};
  let outcome: "completed" | "failed" | undefined = event === "PostToolUse" ? "completed" : undefined;
  let serviceOpenStarted = 0;
  try {
    serviceOpenStarted = performance.now();
    const service = ownedRuntime?.service ?? await CraftService.open(store);
    serviceOpenMs = performance.now() - serviceOpenStarted;
    const handlerStarted = performance.now();
    if (process.argv[1] && typeof input.session_id === "string" && input.session_id.trim()) {
      // The bridge retains its event-specific degradation behavior if recovery fails.
      await ensureHookSupervisor(store.paths, process.argv[1], event === "UserPromptSubmit" ? 5_000 : 1_500).catch(() => {});
    }
    let output;
    try {
      const bridge = new CodexHookBridge(service, () => { if (process.argv[1]) launchMemoryArchiveWorker(process.argv[1], store.paths.root); }, undefined,
        (sessionKey, ownerId) => { if (process.argv[1]) launchContextCleanupWorker(process.argv[1], store.paths.root, sessionKey, ownerId); });
      if (event === "Stop" && (component === "context" || component === "experience")) {
        const home = input.session_host === "claude" ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude") : process.env.CODEX_HOME || join(homedir(), ".codex");
        const completions = nativeAsyncVerificationResults(input, home);
        for (const completion of completions) await bridge.handle(component, completion);
        for (const completion of new Map(completions.map(value => [value.turn_id, value])).values())
          await bridge.handle(component, { ...completion, hook_event_name: "Stop" });
      }
      output = await bridge.handle(component, input);
      if ((event === "Stop" || event === "PreCompact") && process.argv[1]) {
        launchMemoryArchiveWorker(process.argv[1], store.paths.root);
      }
    }
    finally { handlerMs = performance.now() - handlerStarted; }
    const outputStarted = performance.now();
    process.stdout.write(`${JSON.stringify(formatCodexHookOutput(event, output))}\n`);
    outputWriteMs = performance.now() - outputStarted;
  } catch (error) {
    if (serviceOpenStarted && serviceOpenMs === 0) serviceOpenMs = performance.now() - serviceOpenStarted;
    outcome = "failed";
    errorType = error instanceof Error ? error.name : "unknown";
    errorCode = operationErrorCode(error);
    storageDetails = hookStorageFailureDetails(error, errorCode);
    throw error;
  } finally {
    const closeStarted = performance.now();
    if (ownedRuntime) ownedRuntime.close(); else store.close();
    storeCloseMs = performance.now() - closeStarted;
    diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, input_read_ms: inputReadMs, input_parse_ms: inputParseMs,
      runtime_import_ms: runtimeImportMs, store_open_ms: storeOpenMs, service_open_ms: serviceOpenMs,
      handler_ms: handlerMs, output_write_ms: outputWriteMs, store_close_ms: storeCloseMs,
      ...(outcome ? { outcome } : {}),
      ...(errorCode ? { error_code: errorCode } : {}),
      ...(errorType ? { error_type: errorType } : {}),
      ...storageDetails });
  }
  // Host hooks are one-shot commands; the top-level completion closes the
  // process so background handles cannot delay the Host response.
}

if (process.argv[2] === CONTEXT_SUPERVISOR_WORKER_FLAG) {
  process.env.CRAFT_HOOK_MODE = "0";
  runContextSupervisorWorker().catch(() => { process.exitCode = 1; });
} else if (process.argv[2] === CONTEXT_CLEANUP_WORKER_FLAG) {
  runContextCleanupWorker().catch(() => { process.exitCode = 1; });
} else if (process.argv[2] === MEMORY_ARCHIVE_WORKER_FLAG) {
  process.env.CRAFT_HOOK_MODE = "0";
  import("../core/interfaces/memory-archive-worker.ts").then(module => module.runMemoryArchiveWorker()).catch(() => { process.exitCode = 1; });
} else {
  // Host budget guard: the manifest declares a per-event timeout and the Host
  // kills the child at that deadline. The watchdog must fire *before* it, so a
  // timeout still leaves a `finished` diagnostic instead of only `started`.
  // An explicit CRAFT_HOOK_WATCHDOG_MS may shorten the budget but is clamped
  // below the Host timeout; it can never disable the guard.
  let diagnostic: ReturnType<typeof beginHookRuntimeDiagnostic> | undefined;
  const watchdog = createHookWatchdog({
    onTimeout: (budget) => {
      if (process.env.CRAFT_HOOK_DEBUG) {
        try {
          const { appendFileSync, mkdirSync } = require("node:fs");
          const dir = join(process.env.CRAFT_DATA_DIR ?? "", "logs");
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          appendFileSync(join(dir, "hook-debug.log"), `${new Date().toISOString()} watchdog fired after ${budget}ms\n`, { encoding: "utf8" });
        } catch { /* Diagnostics must never break the watchdog. */ }
      }
      try {
        diagnostic?.finish({ process_elapsed_ms: process.uptime() * 1_000, outcome: "failed", error_code: "HOOK_WATCHDOG_TIMEOUT" });
      } catch { /* A partially written diagnostic must not change the Host response. */ }
      process.stdout.write("{}\n");
      process.exit(0);
    },
  });
  watchdog.armPreRead();
  main((event, host) => watchdog.arm(event, host), recorder => { diagnostic = recorder; })
    .then(() => { watchdog.cancel(); process.exit(0); })
    .catch(() => { watchdog.cancel(); process.stdout.write("{}\n"); process.exit(0); });
}
