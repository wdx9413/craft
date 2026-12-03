import type {
  GovernanceRecord,
  ScopeEnvelope,
  SelfEvolutionReceipt,
  SelfEvolutionStatus,
} from "./types.ts";

const PROJECT_REUSABLE: ReadonlySet<SelfEvolutionStatus> = new Set([
  "project_current",
  "project_confirmed",
]);
const GLOBAL_REUSABLE: ReadonlySet<SelfEvolutionStatus> = new Set([
  "global_current",
]);

export interface SelfEvolutionContextInput {
  readonly scope: ScopeEnvelope;
  readonly scenario_key: string;
  readonly include_global: boolean;
  readonly limit?: number;
}


export function buildSelfEvolutionReceipt(
  records: readonly GovernanceRecord[],
  input: SelfEvolutionContextInput,
): SelfEvolutionReceipt {
  const limit = Math.max(0, Math.min(50, Math.floor(input.limit ?? 10)));
  const projectIds = new Set(input.scope.project_ids ?? []);
  const seen = new Set<string>();
  const entries: SelfEvolutionReceipt["entries"][number][] = [];

  for (const record of records) {
    if (entries.length >= limit) break;
    if (record.scenario_key !== input.scenario_key) continue;
    if (!reusableInScope(record, projectIds, input.include_global)) continue;
    if (seen.has(record.content_digest)) continue;
    seen.add(record.content_digest);
    entries.push({
      id: record.id,
      asset_ref: record.asset_ref,
      digest: record.content_digest,
      version: record.version,
      asset_kind: record.asset_kind,
      scenario_key: record.scenario_key,
      status: record.status,
      scope: record.scope_envelope,
    });
  }

  return {
    scope: input.scope,
    scenario_key: input.scenario_key,
    entries,
  };
}


export function selectReusableRecords(
  records: readonly GovernanceRecord[],
  input: SelfEvolutionContextInput,
): GovernanceRecord[] {
  const limit = Math.max(0, Math.min(50, Math.floor(input.limit ?? 10)));
  const projectIds = new Set(input.scope.project_ids ?? []);
  const seen = new Set<string>();
  const selected: GovernanceRecord[] = [];
  for (const record of records) {
    if (selected.length >= limit) break;
    if (record.scenario_key !== input.scenario_key) continue;
    if (!reusableInScope(record, projectIds, input.include_global)) continue;
    if (seen.has(record.content_digest)) continue;
    seen.add(record.content_digest);
    selected.push(record);
  }
  return selected;
}

function reusableInScope(
  record: GovernanceRecord,
  projectIds: ReadonlySet<string>,
  includeGlobal: boolean,
): boolean {
  if (PROJECT_REUSABLE.has(record.status)) {
    const ids = record.scope_envelope.project_ids ?? [];
    return record.scope_envelope.visibility === "project"
      && ids.some((id) => projectIds.has(id));
  }
  if (!includeGlobal) return false;
  if (GLOBAL_REUSABLE.has(record.status)) {
    return record.scope_envelope.visibility === "global";
  }
  if (record.status === "global_canary") {
    const ids = record.scope_envelope.project_ids ?? [];
    return record.scope_envelope.visibility === "global"
      && ids.some((id) => projectIds.has(id));
  }
  return false;
}
