#!/usr/bin/env node

/** The bundles target Node >= 23 (`engines.node`). An older interpreter fails
 * mid-handshake with no useful signal; refuse here with one actionable line.
 * `CRAFT_NODE_BIN` names an override for hosts whose PATH picks the wrong Node. */
function assertSupportedNode(): void {
  const major = Number.parseInt(String(process.versions.node).split(".")[0]!, 10);
  if (major >= 23) return;
  const override = process.env.CRAFT_NODE_BIN;
  process.stderr.write(
    `Craft MCP requires Node >= 23, found ${process.versions.node} at ${process.execPath}.\n` +
    (override ? "" : "Set CRAFT_NODE_BIN to a Node >= 23 executable, or put one first on PATH.\n"));
  process.exit(1);
}
assertSupportedNode();

/** Load the MCP only after dependencies are available; startup never bypasses DataSec. */
async function main(): Promise<void> {
  if (process.argv[2] === "--project-insight-owner" && process.argv.length === 3) {
    const { runProjectInsightOwner } = await import("../core/interfaces/project-insight-owner-worker.ts");
    await runProjectInsightOwner();
    return;
  }
  const [stdio, product, learning, asset, retention, lsp, supervisor] = await Promise.all([
    import("../core/mcp-stdio.ts"), import("../core/interfaces/mcp/product-launch.ts"),
    import("../core/interfaces/learning-worker-supervisor.ts"), import("../core/interfaces/experience-asset-worker.ts"),
    import("../core/interfaces/trace-retention-worker.ts"), import("@craft/capability-codebase/lsp-worker"),
    import("../core/interfaces/context-supervisor.ts"),
  ]);
  const { serveMcpStdio } = stdio, { resolveMcpProductMode } = product, { startContextLearningWorker } = learning;
  const { startExperienceAssetWorker } = asset, { TRACE_RETENTION_WORKER_FLAG, runTraceRetentionMaintenance, startConfiguredTraceRetentionWorker } = retention;
  const { CODEBASE_LSP_WORKER_FLAG, runCodebaseLspWorkerSafely } = lsp, { startContextSupervisor } = supervisor;
if (process.argv[2] === CODEBASE_LSP_WORKER_FLAG && process.argv.length === 3) {
  runCodebaseLspWorkerSafely(process.stdin, line => process.stdout.write(line));
} else if (process.argv[2] === TRACE_RETENTION_WORKER_FLAG && process.argv.length === 3) {
  runTraceRetentionMaintenance().catch(() => { process.stderr.write("Craft Trace retention worker failed.\n"); process.exitCode = 1; });
} else {

// `--product` is the stable public entry point. `--surface` remains an
// intentionally explicit compatibility seam for existing integrations.
let mode: string;
try { mode = resolveMcpProductMode(process.argv.slice(2), process.env); }
catch (error) {
  process.stderr.write(`Craft MCP failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
  mode = "";
}

if (mode) serveMcpStdio({ mode, input: process.stdin, write: (line) => process.stdout.write(line), afterStart: async server => {
  const service = server.service;
  if (!service) throw new Error("Craft MCP service is unavailable after startup");
  let stopSupervisor: (() => Promise<void>) | undefined;
  if (mode === "syscall" || mode === "full" || mode.startsWith("component-context-")) {
    stopSupervisor = await startContextSupervisor(service);
  }
  try {
    const stopLearning = await startContextLearningWorker({ mode, server_entrypoint: process.argv[1], env: process.env,
      on_failure: reason => process.stderr.write(`Craft ${mode} learning worker stopped (${reason}).\n`) });
    const owned = service.capabilityOwned === true;
    const ownerServices = service.ownerServices;
    const runtimeService = owned ? ownerServices.get("runtime") ?? (service.storageOwner === "runtime" ? service : undefined) : service;
    const experienceService = owned ? ownerServices.get("experience") ?? (service.storageOwner === "experience" ? service : undefined) : service;
    const stopTraceRetention = startConfiguredTraceRetentionWorker(runtimeService,
      process.env, () => process.stderr.write(`Craft ${mode} Trace retention maintenance failed.\n`));
    try {
      const stopAssetMigration = await startExperienceAssetWorker(experienceService, { enabled: process.env.CRAFT_EXPERIENCE_ASSET_MIGRATION !== "0",
        on_failure: () => process.stderr.write(`Craft ${mode} Experience asset migration failed.\n`) });
      return async () => { await stopAssetMigration(); stopTraceRetention(); await stopLearning?.(); await stopSupervisor?.(); };
    } catch (error) { stopTraceRetention(); await stopLearning?.(); throw error; }
  } catch (error) { await stopSupervisor?.(); throw error; }
} }).catch(() => {
  process.stderr.write("Craft MCP failed to start.\n");
  process.exitCode = 1;
});
}

}

main().catch(error => {
  const missingDataSec = error instanceof Error && /(?:ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module)/u.test(`${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}`)
    && /(?:@craft\/capability-datasec|craft-datasec)/u.test(error.message);
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name) ? error.name : "Error";
  const rawCode = error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(rawCode) ? rawCode : null;
  process.stderr.write(missingDataSec ? "Craft MCP unavailable: DataSec dependency unavailable; learning is disabled.\n"
    : `Craft MCP failed to start (${name}${code ? `, ${code}` : ""}).\n`);
  process.exitCode = 1;
});
