#!/usr/bin/env node

/** Load the MCP only after dependencies are available; startup never bypasses DataSec. */
async function main(): Promise<void> {
  const [http, product, lsp] = await Promise.all([
    import("../core/mcp-http.ts"), import("../core/interfaces/mcp/product-launch.ts"), import("@craft/capability-codebase/lsp-worker"),
  ]);
  const { serveMcpHttp } = http, { resolveMcpProductMode } = product, { CODEBASE_LSP_WORKER_FLAG, runCodebaseLspWorker } = lsp;
  if (process.argv[2] === CODEBASE_LSP_WORKER_FLAG && process.argv.length === 3) {
    runCodebaseLspWorker(process.stdin, line => process.stdout.write(line)).catch(() => { process.stderr.write("Craft Codebase language analysis failed.\n"); process.exitCode = 1; });
  } else {
    const port = Number(process.env.CRAFT_MCP_PORT ?? 8787);
    let mode: string;
    try { mode = resolveMcpProductMode(process.argv.slice(2), process.env); }
    catch (error) {
      process.stderr.write(`Craft MCP HTTP failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
      mode = "";
    }
    if (mode) serveMcpHttp({ mode, port }).then(({ server }) => {
      process.stderr.write(`Craft MCP HTTP listening on http://127.0.0.1:${(server.address() as { port: number }).port}/mcp\n`);
    }).catch((error) => { process.stderr.write(`Craft MCP HTTP failed to start: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
  }
}

main().catch(error => {
  const missingDataSec = error instanceof Error && /(?:ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module)/u.test(`${(error as NodeJS.ErrnoException).code ?? ""} ${error.message}`)
    && /(?:@craft\/capability-datasec|craft-datasec)/u.test(error.message);
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.name) ? error.name : "Error";
  const rawCode = error && typeof error === "object" ? (error as NodeJS.ErrnoException).code : undefined;
  const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(rawCode) ? rawCode : null;
  process.stderr.write(missingDataSec ? "Craft MCP HTTP unavailable: DataSec dependency unavailable; learning is disabled.\n"
    : `Craft MCP HTTP failed to start (${name}${code ? `, ${code}` : ""}).\n`);
  process.exitCode = 1;
});
