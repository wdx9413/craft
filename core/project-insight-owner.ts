import { stableDigest } from "./digest.ts";
import { registeredLearningProjectScopes } from "./evolution-project-binding.ts";
import { verifyInsightArchiveSource } from "./insight-source-verification.ts";
import type { CraftStore, JsonObject } from "./infrastructure/store.ts";
import { scopeEnvelope } from "craft-common-base/scope-policy";

/** Project owner resolves its own evidence and returns only a challenge-bound status. */
export async function verifyProjectInsightOwner(challenge: JsonObject, contextStore: Pick<CraftStore, "find" | "list">, experienceStore: Pick<CraftStore, "find">,
  environment: NodeJS.ProcessEnv = process.env, verifySource = verifyInsightArchiveSource): Promise<JsonObject> {
  const answer = (status: string): JsonObject => ({ nonce: challenge.nonce, challenge_digest: stableDigest(challenge), status });
  const { project_scope_id: scope, procedure_id: id, version, digest, nonce } = challenge;
  if (typeof nonce !== "string" || typeof scope !== "string" || !/^project:[a-f0-9]{64}$/u.test(scope)
    || typeof id !== "string" || !Number.isSafeInteger(version) || typeof digest !== "string"
    || typeof challenge.requesting_scope_id !== "string" || !/^project:[a-f0-9]{64}$/u.test(challenge.requesting_scope_id)
    || typeof challenge.global_id !== "string" || !Number.isSafeInteger(challenge.global_version)
    || typeof challenge.global_digest !== "string" || typeof challenge.source_ref_digest !== "string") return answer("unavailable");
  try {
    const target = experienceStore.find("experience_procedure", challenge.global_id);
    const targetSource = target?.source_ref as JsonObject | undefined;
    if (!target || target.scope !== "global:global" || target.lifecycle !== "candidate" || target.experience_insight_candidate !== true
      || target.version !== challenge.global_version || stableDigest(target) !== challenge.global_digest
      || !targetSource || stableDigest(targetSource) !== challenge.source_ref_digest || targetSource.kind !== "project_insight_candidate"
      || targetSource.project_scope_id !== scope || targetSource.procedure_id !== id || targetSource.version !== version || targetSource.digest !== digest)
      return answer("unavailable");
    const envelope = scopeEnvelope(target.scope_envelope, { kind: "global", id: "global" });
    if (envelope.audience.mode !== "public" || envelope.tenant_id !== null) return answer("unavailable");
    const requestingScopeActive = () => contextStore.list("scope_alias", 1, alias => alias.status === "active" && alias.alias_kind === "path"
      && (alias.scope as JsonObject | undefined)?.id === challenge.requesting_scope_id
      && typeof alias.alias === "string" && alias.alias_digest === stableDigest(alias.alias), false).length > 0;
    if (!requestingScopeActive()) return answer("unavailable");
    const active = () => registeredLearningProjectScopes(contextStore).some(item => item.id === scope)
      && !contextStore.list("context_learning_enrollment", 1, item => (item.scope as JsonObject | undefined)?.id === scope
        && ["disabled", "revoked"].includes(String(item.status))).length;
    if (!active()) return answer("unavailable");
    const source = experienceStore.find("experience_procedure", id);
    if (!source) return answer("unavailable");
    const sourceEnvelope = scopeEnvelope(source.scope_envelope, { kind: "project", id: scope.slice("project:".length) });
    if (sourceEnvelope.tenant_id !== null || sourceEnvelope.audience.mode === "private" || sourceEnvelope.audience.principal_ids.length) return answer("unavailable");
    if (source.scope !== scope || source.version !== version || source.lifecycle !== "candidate" || stableDigest(source) !== digest) return answer("changed");
    const reference = source.source_ref as JsonObject | undefined;
    const status = source.provenance === "caller_declared" && reference?.kind === "caller_declared" ? "caller_declared"
      : reference ? await verifySource(reference, scope, environment) : "unavailable";
    if (!active() || !requestingScopeActive()) return answer("unavailable");
    const latestTarget = experienceStore.find("experience_procedure", challenge.global_id);
    if (!latestTarget || stableDigest(latestTarget) !== challenge.global_digest) return answer("unavailable");
    const latest = experienceStore.find("experience_procedure", id);
    if (!latest || stableDigest(latest) !== digest) return answer("changed");
    return answer(["current", "changed", "caller_declared"].includes(status) ? status : "unavailable");
  } catch { return answer("unavailable"); }
}
