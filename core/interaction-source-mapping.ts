import { stableDigest } from "./digest.ts";
import type { CraftStore, JsonObject } from "./infrastructure/store.ts";
import { interactionEnrollmentEpoch } from "./evolution-project-binding.ts";
import { readCodexMappedCandidateTask } from "./codex-session-archive.ts";
import { verifyInsightArchiveSource } from "./insight-source-verification.ts";

const KIND = "context_interaction_source_mapping";
function key(scope: string, source: JsonObject): string {
  return `interaction_source_mapping_${stableDigest({ scope, task_id: source.task_id, session_id: source.session_id,
    turn_id: source.turn_id, source_digest: source.source_digest }).slice(-32)}`;
}
function fields(source: JsonObject): JsonObject {
  return { kind: source.kind, project_scope_id: source.project_scope_id, task_id: source.task_id, session_id: source.session_id,
    turn_id: source.turn_id, source_digest: source.source_digest };
}
async function mappedArchive(source: JsonObject, originalScope: string, scope: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (source.kind !== "verified_host_archive" || typeof source.task_id !== "string" || typeof source.session_id !== "string"
    || typeof source.turn_id !== "string" || typeof source.source_digest !== "string") return false;
  const result = await readCodexMappedCandidateTask(source.task_id, originalScope, scope, {}, env);
  return result.status === "ready" && result.project_scope_id === scope && result.task_id === source.task_id
    && result.session_id === source.session_id && result.turn_id === source.turn_id && result.source_ref === source.source_digest;
}

/** The caller must hold the target project's lifecycle fence and recheck authorization. */
export async function authorizeImportedSourceMapping(context: CraftStore, source: JsonObject, originalScope: string, scope: string,
  env: NodeJS.ProcessEnv, epoch: string, authorize: () => void): Promise<void> {
  if (source.project_scope_id !== scope || !/^project:[a-f0-9]{64}$/u.test(originalScope)) throw new Error("Source mapping unavailable");
  const related = Array.isArray(source.related_sources) ? source.related_sources as JsonObject[] : [];
  for (const item of [source, ...related]) {
    if (!item || item.project_scope_id !== scope || !await mappedArchive(item, originalScope, scope, env)) throw new Error("Source mapping unavailable");
    authorize();
  }
  for (const item of [source, ...related]) {
    const id = key(scope, item), prior = context.find(KIND, id);
    if (prior && (prior.lifecycle !== "active" || prior.original_scope !== originalScope)) throw new Error("Source mapping revoked or changed");
    if (prior && prior.authorization_epoch !== epoch) context.updateIfVersion(KIND, id, Number(prior.version), { ...prior, authorization_epoch: epoch });
    if (!prior) context.create(KIND, id, { scope: { kind: "project", id: scope }, source: fields(item), original_scope: originalScope,
      authorization_epoch: epoch, lifecycle: "active", provenance: "caller_declared", content_stored: false });
  }
  authorize();
}

/** Current authorized mappings only permit a second bounded read of the exact indexed source. */
export async function verifyInteractionSource(context: CraftStore, source: JsonObject, scope: string, env: NodeJS.ProcessEnv): Promise<string> {
  const related = Array.isArray(source.related_sources) ? source.related_sources as JsonObject[] : [];
  if (source.related_sources !== undefined && (!Array.isArray(source.related_sources) || related.length > 4)) return "unavailable";
  for (const item of [source, ...related]) {
    if (!item || item.project_scope_id !== scope) return "unavailable";
    const prior = context.find(KIND, key(scope, item));
    if (prior?.lifecycle === "revoked") return "unavailable";
  }
  if (![source, ...related].some(item => item?.mapping_required === true)) return verifyInsightArchiveSource(source, scope, env);
  const epoch = interactionEnrollmentEpoch(context, scope);
  if (!epoch) return "unavailable";
  for (const item of [source, ...related]) {
    if (!item || item.project_scope_id !== scope) return "unavailable";
    const mapping = context.find(KIND, key(scope, item));
    if (!mapping || (mapping.scope as JsonObject | undefined)?.kind !== "project" || (mapping.scope as JsonObject | undefined)?.id !== scope
      || mapping.lifecycle !== "active" || mapping.authorization_epoch !== epoch || typeof mapping.original_scope !== "string"
      || stableDigest(mapping.source) !== stableDigest(fields(item)) || !await mappedArchive(item, mapping.original_scope, scope, env)) return "unavailable";
    const current = context.find(KIND, String(mapping.id));
    if (!current || current.version !== mapping.version || current.lifecycle !== "active" || interactionEnrollmentEpoch(context, scope) !== epoch) return "unavailable";
  }
  return "current";
}

export function revokeImportedSourceMapping(context: CraftStore, source: JsonObject, scope: string, epoch: string): JsonObject {
  const mapping = context.find(KIND, key(scope, source));
  if (!mapping || (mapping.scope as JsonObject | undefined)?.kind !== "project" || (mapping.scope as JsonObject | undefined)?.id !== scope
    || mapping.lifecycle !== "active" || interactionEnrollmentEpoch(context, scope) !== epoch) throw new Error("Source mapping unavailable");
  const updated = context.updateIfVersion(KIND, String(mapping.id), Number(mapping.version), { ...mapping, lifecycle: "revoked" });
  return { status: "revoked", mapping_id: mapping.id, version: updated.version, content_stored: false };
}
