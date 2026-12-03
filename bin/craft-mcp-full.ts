#!/usr/bin/env node

/** Load the MCP only after dependencies are available; startup never bypasses DataSec. */
async function main(): Promise<void> {
  const [stdio, lsp, supervisor] = await Promise.all([
    import("../core/mcp-stdio.ts"), import("@craft/capability-codebase/lsp-worker"), import("../core/interfaces/context-supervisor.ts"),
  ]);
  const { serveMcpStdio } = stdio, { CODEBASE_LSP_WORKER_FLAG, runCodebaseLspWorker } = lsp, { startContextSupervisor } = supervisor;
  if (process.argv[2] === CODEBASE_LSP_WORKER_FLAG && process.argv.length === 3) {
    runCodebaseLspWorker(process.stdin, line => process.stdout.write(line)).catch(() => { process.stderr.write("Craft Codebase language analysis failed.\n"); process.exitCode = 1; });
  } else serveMcpStdio({ mode: "full", input: process.stdin, write: (line) => process.stdout.write(line), afterStart: async server => {
    if (!server.service) throw new Error("Craft MCP service is unavailable after startup");
    return await startContextSupervisor(server.service);
  } }).catch(() => { process.stderr.write("Craft full MCP failed to start.\n"); process.exitCode = 1; });
}

main().catch(error => {
  const missingDataSec = error instanceof Error && /(?:ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module)/u.test(`${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}`)
    && /(?:@craft\/capability-datasec|craft-datasec)/u.test(error.message);
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name) ? error.name : "Error";
  const rawCode = error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(rawCode) ? rawCode : null;
  process.stderr.write(missingDataSec ? "Craft full MCP unavailable: DataSec dependency unavailable; learning is disabled.\n"
    : `Craft full MCP failed to start (${name}${code ? `, ${code}` : ""}).\n`);
  process.exitCode = 1;
});
