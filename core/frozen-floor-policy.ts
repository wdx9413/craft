import { isAbsolute, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type { FrozenFloorRules } from "@craft/capability-context";
import type { CraftPaths } from "./infrastructure/paths.ts";

/**
 * Resolve the Runtime-owned frozen floor for self-evolution writes.
 *
 * This is Core Policy, not an evolution asset: paths come only from CraftPaths /
 * operator settings, never from prompt text, Host hooks, MCP args or governance
 * records. The returned object is frozen so no handler can mutate it in memory.
 */
export function resolveFrozenFloorForProject(paths: CraftPaths, scopeId: string): FrozenFloorRules {
  const scope = scopeId.startsWith("project:") ? scopeId.slice("project:".length) : scopeId;
  if (!scope) throw new Error("canonical project scope is required for frozen floor resolution");

  let configured: unknown;
  try {
    configured = existsSync(paths.settingsFile)
      ? (JSON.parse(readFileSync(paths.settingsFile, "utf8").replace(/^﻿/u, "")) as Record<string, unknown>).frozenFloor
      : undefined;
  } catch { configured = undefined; }
  const parsed = configured && typeof configured === "object" && !Array.isArray(configured)
    ? configured as Record<string, unknown> : {};

  const readRoots = trustedPaths(parsed.readRoots, paths);
  const writeRoots = trustedPaths(parsed.writeRoots, paths, [paths.root]);
  const tracingEnabled = parsed.tracing === undefined ? true : parsed.tracing === true;
  if (parsed.tracing !== undefined && typeof parsed.tracing !== "boolean") {
    throw new Error("frozen floor tracing must be a boolean");
  }

  const budget = normalizeBudget(parsed.budget);
  return Object.freeze({
    identity: Object.freeze({ pluginId: "craft-context", host: "codex" as const }),
    guardrails: Object.freeze({ read: Object.freeze(readRoots), write: Object.freeze(writeRoots) }),
    scope: Object.freeze([scope]),
    budget: Object.freeze(budget),
    tracing: Object.freeze({ enabled: tracingEnabled }),
  }) as FrozenFloorRules;
}

function trustedPaths(value: unknown, paths: CraftPaths, fallback: readonly string[] = []): readonly string[] {
  if (value === undefined) return Object.freeze([...fallback].map(canonical));
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !item.trim())) {
    throw new Error("frozen floor path allowlist must be a list of non-empty paths");
  }
  const roots = value.map(item => canonical(item));
  if (!roots.length) throw new Error("frozen floor path allowlist must not be empty");
  return Object.freeze(roots);
}

function canonical(value: string): string {
  if (!isAbsolute(value)) throw new Error("frozen floor paths must be absolute");
  return resolve(value);
}

function normalizeBudget(value: unknown): FrozenFloorRules["budget"] {
  if (value === undefined) return Object.freeze({}) as FrozenFloorRules["budget"];
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("frozen floor budget must be an object");
  const raw = value as Record<string, unknown>;
  const budget: { maxTokensPerTurn?: number; maxCostUsd?: number } = {};
  for (const key of ["maxTokensPerTurn", "maxCostUsd"] as const) {
    const item = raw[key];
    if (item === undefined) continue;
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0) throw new Error(`frozen floor ${key} must be a non-negative finite number`);
    budget[key] = item;
  }
  return Object.freeze(budget) as FrozenFloorRules["budget"];
}
