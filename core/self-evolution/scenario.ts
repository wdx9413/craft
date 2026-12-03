import { createHash } from "node:crypto";
import type {
  AssetDomain,
  AssetKind,
  JsonObject,
  ScenarioDescriptor,
  ScenarioSelectors,
  ScopeEnvelope,
  SelfEvolutionStore,
  TaskTrace,
} from "./types.ts";
import { isAssetKind } from "./types.ts";
import { normalizeScope, scopesCompatible } from "./world-model.ts";
import { traceFeatures } from "./task-trace.ts";

const SCENARIO_KIND = "self_evolution_scenario";
const KEYS = new Set([
  "source_kind", "asset_kind", "tool_family", "command_kind", "artifact_kind",
  "ui_action", "file_glob", "test_outcome", "runtime_kind",
]);

export interface ScenarioRecord extends ScenarioDescriptor {
  readonly scope_envelope: ScopeEnvelope;
}

export interface RegisterScenarioInput {
  readonly key: string;
  readonly domain_hint: AssetDomain;
  readonly selectors: ScenarioSelectors;
  readonly applies_when: string;
  readonly excludes: string;
  readonly reuse_form: ScenarioDescriptor["reuse_form"];
  readonly verification: ScenarioDescriptor["verification"];
  readonly scope_envelope: ScopeEnvelope;
  readonly version?: number;
  readonly status?: ScenarioDescriptor["status"];
  readonly parent_key?: string;
}

export type BuiltinScenarioSeed = Omit<RegisterScenarioInput, "scope_envelope" | "status">;


export const BUILTIN_SCENARIO_SEEDS: readonly BuiltinScenarioSeed[] = [
  {
    key: "browser_operation",
    domain_hint: "experience",
    selectors: { asset_kind: ["procedure"], source_kind: ["tool_trace"] },
    applies_when: "A browser task has an observed UI action sequence and a reusable operation shape.",
    excludes: "A page description without an operation sequence.",
    reuse_form: "runbook",
    verification: "external",
  },
  {
    key: "acceptance",
    domain_hint: "experience",
    selectors: { asset_kind: ["acceptance"] },
    applies_when: "A task has an independent page or product assertion and a reproducible acceptance check.",
    excludes: "An unverified screenshot or a single happy-path click.",
    reuse_form: "procedure",
    verification: "external",
  },
  {
    key: "diagnostic",
    domain_hint: "experience",
    selectors: { asset_kind: ["diagnostic"] },
    applies_when: "A failure is attributed to a reproducible environment, machine or system condition.",
    excludes: "An unexplained error without evidence or a recovery path.",
    reuse_form: "runbook",
    verification: "external",
  },
  {
    key: "product_decision",
    domain_hint: "knowledge",
    selectors: { asset_kind: ["decision"] },
    applies_when: "A product or project decision has an owner, source and effective scope.",
    excludes: "An unapproved proposal or a model-only recommendation.",
    reuse_form: "guideline",
    verification: "user_confirmed",
  },
];

export function ensureBuiltinScenarios(store: SelfEvolutionStore, scope: ScopeEnvelope): ScenarioRecord[] {
  return BUILTIN_SCENARIO_SEEDS.map((seed) => registerScenario(store, {
    ...seed,
    status: "candidate",
    scope_envelope: scope,
  }));
}

export type ScenarioMatch =
  | { readonly status: "matched"; readonly scenario: ScenarioRecord; readonly score: number }
  | { readonly status: "ambiguous"; readonly candidates: readonly ScenarioRecord[] }
  | { readonly status: "unclassified"; readonly candidates: readonly [] };

function text(value: unknown, field: string, max = 1_000): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  const result = value.trim();
  if (result.length > max) throw new Error(`${field} exceeds ${max} characters`);
  return result;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
}

function digest(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function keyOf(key: string, scope: ScopeEnvelope): string {
  return `scenario:${digest({ key, scope }).slice(0, 24)}`;
}

function asRecord(value: JsonObject): ScenarioRecord {
  return {
    key: String(value.key),
    domain_hint: value.domain_hint as AssetDomain,
    selectors: value.selectors as ScenarioSelectors,
    applies_when: String(value.applies_when),
    excludes: String(value.excludes),
    reuse_form: value.reuse_form as ScenarioDescriptor["reuse_form"],
    verification: value.verification as ScenarioDescriptor["verification"],
    version: Number(value.version ?? 1),
    status: value.status as ScenarioDescriptor["status"],
    ...(value.parent_key === undefined ? {} : { parent_key: String(value.parent_key) }),
    scope_envelope: normalizeScope(value.scope_envelope),
  };
}

function selectorValues(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length === 0) throw new Error(`selectors.${field} must be a non-empty array`);
  return value.map((item, index) => text(item, `selectors.${field}[${index}]`, 300));
}

function normalizeSelectors(value: unknown): ScenarioSelectors {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("selectors must be an object");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !KEYS.has(key))) throw new Error("selectors contains an unsupported field");
  const selectors: Record<string, string[]> = {};
  for (const key of KEYS) {
    const values = selectorValues(input[key], key);
    if (values.length) selectors[key] = values;
  }
  if (Object.keys(selectors).length === 0) throw new Error("selectors must contain at least one structured selector");
  for (const value of selectors.asset_kind ?? []) {
    if (!isAssetKind(value)) throw new Error(`unsupported asset kind selector: ${value}`);
  }
  for (const value of selectors.artifact_kind ?? []) {
    if (!["script", "screenshot", "dom", "diff", "test_report", "document"].includes(value)) {
      throw new Error(`unsupported artifact kind selector: ${value}`);
    }
  }
  return selectors as ScenarioSelectors;
}

export function registerScenario(store: SelfEvolutionStore, input: RegisterScenarioInput): ScenarioRecord {
  const key = text(input.key, "key", 128);
  if (!/^[a-z][a-z0-9._:-]{0,127}$/u.test(key)) throw new Error("scenario key must be lowercase and stable");
  const domain = text(input.domain_hint, "domain_hint", 30) as AssetDomain;
  if (!["knowledge", "memory", "experience", "notes"].includes(domain)) throw new Error("unsupported scenario domain");
  const scope = normalizeScope(input.scope_envelope);
  const id = keyOf(key, scope);
  const prior = store.find(SCENARIO_KIND, id);
  if (prior) return asRecord(prior);
  const version = input.version ?? 1;
  if (!Number.isSafeInteger(version) || version < 1) throw new Error("scenario version must be a positive integer");
  const status = input.status ?? "candidate";
  if (!["candidate", "active", "retired"].includes(status)) throw new Error("unsupported scenario status");
  if (!["note", "guideline", "runbook", "procedure"].includes(input.reuse_form)) throw new Error("unsupported scenario reuse_form");
  if (!["external", "shadow", "threshold", "user_confirmed"].includes(input.verification)) throw new Error("unsupported scenario verification");
  const record: ScenarioRecord = {
    key,
    domain_hint: domain,
    selectors: normalizeSelectors(input.selectors),
    applies_when: text(input.applies_when, "applies_when", 500),
    excludes: text(input.excludes, "excludes", 500),
    reuse_form: input.reuse_form,
    verification: input.verification,
    version,
    status,
    ...(input.parent_key === undefined ? {} : { parent_key: text(input.parent_key, "parent_key", 128) }),
    scope_envelope: scope,
  };
  return asRecord(store.create(SCENARIO_KIND, id, record as unknown as JsonObject));
}

export function listScenarios(
  store: SelfEvolutionStore,
  scope?: ScopeEnvelope,
  status?: ScenarioDescriptor["status"],
): ScenarioRecord[] {
  const normalizedScope = scope === undefined ? undefined : normalizeScope(scope);
  return store.list(SCENARIO_KIND, 10_000, (row) => {
    const record = asRecord(row);
    if (status !== undefined && record.status !== status) return false;
    return normalizedScope === undefined || (normalizedScope.visibility === "global"
      ? record.scope_envelope.visibility === "global"
      : scopesCompatible(normalizedScope, record.scope_envelope));
  }, false).map(asRecord);
}

export function activateScenario(store: SelfEvolutionStore, key: string, scope: ScopeEnvelope): ScenarioRecord {
  const record = findScenario(store, key, scope);
  if (record.status === "retired") throw new Error("retired scenario cannot be activated");
  return asRecord(store.save(SCENARIO_KIND, keyOf(record.key, record.scope_envelope), {
    ...record, status: "active", version: record.version + 1,
  }, record.version));
}

export function retireScenario(store: SelfEvolutionStore, key: string, scope: ScopeEnvelope): ScenarioRecord {
  const record = findScenario(store, key, scope);
  return asRecord(store.save(SCENARIO_KIND, keyOf(record.key, record.scope_envelope), {
    ...record, status: "retired", version: record.version + 1,
  }, record.version));
}

export function findScenario(store: SelfEvolutionStore, key: string, scope: ScopeEnvelope): ScenarioRecord {
  const normalizedScope = normalizeScope(scope);
  const record = listScenarios(store, normalizedScope).find((item) => item.key === text(key, "key", 128));
  if (!record) throw new Error(`scenario not found: ${key}`);
  return record;
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replaceAll("*", ".*");
  return new RegExp(`^${escaped}$`, "iu").test(value);
}

function selectorMatches(selector: string, expected: string, actual: readonly string[]): boolean {
  if (selector === "file_glob") return actual.some((value) => globMatches(expected, value));
  return actual.includes(expected);
}

function scoreScenario(scenario: ScenarioRecord, trace: TaskTrace): number {
  const features = traceFeatures(trace);
  const entries = Object.entries(scenario.selectors as Record<string, readonly string[] | undefined>)
    .filter((entry): entry is [string, readonly string[]] => entry[1] !== undefined);
  if (entries.length === 0) return 0;
  for (const [key, values] of entries) {
    const actual = features[key] ?? [];
    if (!values!.some((value) => selectorMatches(key, value, actual))) return 0;
  }
  return entries.length;
}

export function matchScenario(
  store: SelfEvolutionStore,
  trace: TaskTrace,
  scope: ScopeEnvelope,
): ScenarioMatch {
  const normalizedScope = normalizeScope(scope);
  const candidates = listScenarios(store, normalizedScope, "active")
    .filter((scenario) => scopesCompatible(normalizedScope, scenario.scope_envelope))
    .map((scenario) => ({ scenario, score: scoreScenario(scenario, trace) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || left.scenario.key.localeCompare(right.scenario.key));
  if (candidates.length === 0) return { status: "unclassified", candidates: [] };
  const best = candidates[0]!;
  const tied = candidates.filter((item) => item.score === best.score);
  if (tied.length > 1) return { status: "ambiguous", candidates: tied.map((item) => item.scenario) };
  return { status: "matched", scenario: best.scenario, score: best.score };
}

