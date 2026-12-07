import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { buildUsageReport, readHostLogs, resolveHostLogRoots, USAGE_REPORT_SCHEMA } from "@craft/capability-usage";
import type { HostName } from "@craft/capability-usage";
import { CRAFT_RELEASE_VERSION } from "../core/version.ts";

const SERVER_NAME = "craft-usage";
// The version a Host records for this MCP server must be the release the
// payload was built from; a literal here silently drifts from the manifest.
const SERVER_VERSION = CRAFT_RELEASE_VERSION;
const TOOL_NAMES = new Set(["craft_usage_host_report", "craft_usage_host_plugin", "craft_usage_host_instructions"]);

interface ReportArgs {
  readonly from?: string;
  readonly to?: string;
  readonly host: HostName | "both";
  readonly tz_offset_minutes: number;
  readonly chars_per_token: number;
}

function isHostName(value: string): value is HostName | "both" {
  return value === "claude" || value === "codex" || value === "both";
}

function parseError(message: string): { isError: true; content: [{ type: "text"; text: string }] } {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** Validate the shared tool arguments; returns a typed value or an error result. */
export function validateArgs(name: string, raw: unknown): ReportArgs | { error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { error: `${name}: arguments must be an object` };
  const args = raw as Record<string, unknown>;
  for (const key of ["from", "to"] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return { error: `${name}: ${key} must be an ISO timestamp, got ${JSON.stringify(value)}` };
  }
  const host = args.host ?? "both";
  if (typeof host !== "string" || !isHostName(host)) return { error: `${name}: host must be "claude" | "codex" | "both"` };
  const tz = args.tz_offset_minutes ?? new Date().getTimezoneOffset();
  if (typeof tz !== "number" || !Number.isFinite(tz) || Math.abs(tz) > 840) return { error: `${name}: tz_offset_minutes must be a finite minute offset within ±840` };
  const charsPerToken = args.chars_per_token ?? 3.5;
  if (typeof charsPerToken !== "number" || !Number.isFinite(charsPerToken) || charsPerToken <= 0) return { error: `${name}: chars_per_token must be a positive finite number` };
  const from = args.from === undefined ? undefined : (args.from as string);
  const to = args.to === undefined ? undefined : (args.to as string);
  return { from, to, host, tz_offset_minutes: tz, chars_per_token: charsPerToken };
}

function textResult(report: object): { content: [{ type: "text"; text: string }]; structuredContent: object; isError: false } {
  return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }], structuredContent: report, isError: false };
}

/**
 * Each tool exposes only its own category (plus coverage metadata); returning
 * the full report from every tool would waste the very tokens being measured.
 */
export function projectReport(name: string, report: Record<string, unknown>): Record<string, unknown> {
  if (name === "craft_usage_host_report") return report;
  const common = {
    schema: report.schema,
    tz_offset_minutes: report.tz_offset_minutes,
    chars_per_token: report.chars_per_token,
    coverage: report.coverage,
    unavailable_metrics: report.unavailable_metrics,
    unavailable_sources: report.unavailable_sources,
  };
  if (name === "craft_usage_host_plugin") return { ...common, craft_context: report.craft_context };
  return { ...common, instructions: report.instructions };
}

/** Build the three read-only tools over the shared report pipeline. */
export function createUsageServer(options?: { env?: Record<string, string | undefined> }): Server {
  const env = options?.env ?? process.env;
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "craft_usage_host_report",
        description: `Read-only token usage overview for Claude Code and Codex from local host logs. Returns ${USAGE_REPORT_SCHEMA}: totals and per-model rows for day and local-hour buckets. Token counts only — no dollar cost is produced. Missing metrics are null, never zero.`,
        inputSchema: {
          type: "object",
          properties: {
            from: { type: "string", description: "inclusive lower bound, ISO UTC" },
            to: { type: "string", description: "inclusive upper bound, ISO UTC" },
            host: { type: "string", enum: ["claude", "codex", "both"] },
            tz_offset_minutes: { type: "number", description: "JS convention: UTC+8 → -480; defaults to the machine offset" },
            chars_per_token: { type: "number", description: "chars→token estimate ratio for instruction files and craft-context injections, default 3.5" },
          },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "craft_usage_host_plugin",
        description: "craft-context plugin cost. Two dimensions: (A) response tokens attributed to craft-context, (B/C) injection and tool-result characters estimated via chars_per_token. Distinct semantics: attribution ≠ injection cost ≠ tool-result cost.",
        inputSchema: {
          type: "object",
          properties: {
            from: { type: "string" }, to: { type: "string" },
            host: { type: "string", enum: ["claude", "codex", "both"] },
            tz_offset_minutes: { type: "number" }, chars_per_token: { type: "number" },
          },
        },
        annotations: { readOnlyHint: true },
      },
      {
        name: "craft_usage_host_instructions",
        description: "Instruction-file injection cost (AGENTS.md / CLAUDE.md / MEMORY.md / base_instructions / skills) per file, kind, day and local hour. This is injection cost, not net model cost; tokens are estimated from characters.",
        inputSchema: {
          type: "object",
          properties: {
            from: { type: "string" }, to: { type: "string" },
            host: { type: "string", enum: ["claude", "codex", "both"] },
            tz_offset_minutes: { type: "number" }, chars_per_token: { type: "number" },
          },
        },
        annotations: { readOnlyHint: true },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!TOOL_NAMES.has(name)) return parseError(`${name}: unknown craft-usage tool`);
    const args = validateArgs(name, request.params.arguments);
    if ("error" in args) return parseError(args.error);
    const range = args.from !== undefined || args.to !== undefined ? { from: args.from, to: args.to } : undefined;
    const logs = await readHostLogs(resolveHostLogRoots(env), range);
    const report = buildUsageReport({
      logs,
      tzOffsetMinutes: args.tz_offset_minutes,
      charsPerToken: args.chars_per_token,
      host: args.host,
    });
    return textResult(projectReport(name, report as unknown as Record<string, unknown>));
  });

  return server;
}

/** Serve one stdio session; resolves when the transport closes. */
export async function serveUsageStdio(server: Server = createUsageServer()): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

/**
 * Makes the executable entrypoint decision testable without grabbing stdio in
 * tests — mirrors `bin/craft-datasec-hook.ts`'s `runIfInvokedAsync`.
 */
export async function runIfInvokedAsync(
  argv1: string | undefined,
  modulePath: string,
  run: () => Promise<void>,
): Promise<void | null> {
  return argv1 && resolve(argv1) === resolve(modulePath) ? run() : null;
}

/** Entrypoint wrapper: surface a startup failure on stderr without a stack dump. */
function writeStartupError(message: string): void {
  process.stderr.write(message);
}

export async function bootstrap(
  argv1: string | undefined,
  modulePath: string,
  serve: () => Promise<void> = serveUsageStdio,
  writeError: (message: string) => void = writeStartupError,
): Promise<void> {
  try {
    await runIfInvokedAsync(argv1, modulePath, serve);
  } catch (error) {
    writeError(`craft-usage: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

void bootstrap(process.argv[1], fileURLToPath(import.meta.url));
