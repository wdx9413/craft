/**
 * Read-only token-usage projection for the standalone Codebase product.
 *
 * The source of truth is the shared host-log usage pipeline. This seam only
 * projects the craft_codebase bucket so a Codebase-only install can see its own
 * measured token consumption without exposing the global/Context report.
 */

import {
  buildUsageReport,
  readHostLogs,
  resolveHostLogRoots,
  type ContextRow,
  type HostCoverage,
  type HostName,
  type MissingMetric,
  type TokenRow,
  type UnavailableReason,
  type UsageReport,
} from "@craft/capability-usage";
import type { JsonObject } from "../../infrastructure/store.ts";

const DEFAULT_TZ_OFFSET_MINUTES = new Date().getTimezoneOffset();

/** One grain (daily/hourly) of the craft-codebase bucket. */
interface CodebaseGrain {
  readonly by_model: readonly TokenRow[];
  readonly by_cost: readonly ContextRow[];
}

/**
 * Codebase-only projection returned by `craft_codebase_usage_report`. Shape
 * mirrors `UsageReport.craft_codebase` + shared coverage/unavailable metadata.
 *
 * A type alias (not an interface) so it keeps an implicit index signature and
 * stays assignable to `JsonObject` at the service/MCP seam.
 */
export type CodebaseUsageReport = {
  readonly schema: UsageReport["schema"];
  readonly host: HostName | "both";
  readonly tz_offset_minutes: number;
  readonly chars_per_token: number;
  readonly coverage: Readonly<Record<HostName, HostCoverage>>;
  readonly craft_codebase: { readonly daily: CodebaseGrain; readonly hourly: CodebaseGrain };
  readonly unavailable_metrics: readonly MissingMetric[];
  readonly unavailable_sources: readonly UnavailableReason[];
};

function isHostName(value: unknown): value is HostName {
  return value === "claude" || value === "codex";
}

function parseDate(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    throw new Error(`${field} must be an ISO timestamp`);
  }
  return value;
}

/**
 * Build the Codebase-only usage projection.
 *
 * Accepts the same bounded time-range arguments as the shared usage tools; the
 * returned object intentionally contains only `craft_codebase` plus coverage
 * metadata. Overview, craft_context and instruction costs stay in craft-usage.
 */
export async function codebaseUsageReport(
  args: JsonObject = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<CodebaseUsageReport> {
  const host = args.host ?? "both";
  if (host !== "both" && !isHostName(host)) throw new Error("host must be claude, codex or both");
  const from = parseDate(args.from, "from");
  const to = parseDate(args.to, "to");
  const tzOffsetMinutes = args.tz_offset_minutes ?? DEFAULT_TZ_OFFSET_MINUTES;
  if (typeof tzOffsetMinutes !== "number" || !Number.isFinite(tzOffsetMinutes) || Math.abs(tzOffsetMinutes) > 840) {
    throw new Error("tz_offset_minutes must be a finite minute offset within ±840");
  }
  const charsPerToken = args.chars_per_token ?? 3.5;
  if (typeof charsPerToken !== "number" || !Number.isFinite(charsPerToken) || charsPerToken <= 0) {
    throw new Error("chars_per_token must be a positive finite number");
  }

  const range = from !== undefined || to !== undefined ? { from, to } : undefined;
  const logs = await readHostLogs(resolveHostLogRoots(env), range);
  const report = buildUsageReport({ logs, tzOffsetMinutes, charsPerToken, host });
  return {
    schema: report.schema,
    host,
    tz_offset_minutes: tzOffsetMinutes,
    chars_per_token: charsPerToken,
    coverage: report.coverage,
    craft_codebase: report.craft_codebase,
    unavailable_metrics: report.unavailable_metrics,
    unavailable_sources: report.unavailable_sources,
  };
}
