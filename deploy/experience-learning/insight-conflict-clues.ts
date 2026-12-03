import { scopeAllows, scopeEnvelope } from "craft-common-base/scope-policy";
import { stableDigest } from "../../core/digest.ts";
import type { CraftStore, JsonObject } from "../../core/infrastructure/store.ts";

const validScope = (scope: string) => /^project:[a-f0-9]{64}$/u.test(scope);
async function verifyBefore(verify: (source: JsonObject, scope: string) => Promise<string>, source: JsonObject, scope: string, deadline: number): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("ConflictSourceTimeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([verify(source, scope), new Promise<string>((_, reject) => { timer = setTimeout(() => reject(new Error("ConflictSourceTimeout")), remaining); })]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
function accessible(record: JsonObject, scope: string): boolean {
  if (!validScope(scope) || record.scope !== scope || record.experience_insight_candidate !== true
    || record.lifecycle !== "candidate" || record.routeable !== false || !record.source_ref || typeof record.source_ref !== "object") return false;
  try { return scopeAllows(scopeEnvelope(record.scope_envelope, { kind: "project", id: scope.slice(8) }), {}); } catch { return false; }
}
export async function listConflictCandidates(store: CraftStore, scope: string, verify: (source: JsonObject, scope: string) => Promise<string>): Promise<JsonObject[]> {
  if (!validScope(scope)) throw new Error("ConflictProjectInvalid");
  const deadline = Date.now() + 1_000;
  const page = store.listProjectMetadata("experience_procedure", scope, 100);
  const result: JsonObject[] = [];
  for (const metadata of page) {
    try { if (!scopeAllows(scopeEnvelope(metadata.scope_envelope, { kind: "project", id: scope.slice(8) }), {})) continue; } catch { continue; }
    const record = store.get("experience_procedure", String(metadata.id));
    if (record.version !== metadata.version || !accessible(record, scope)) continue;
    if (await verifyBefore(verify, record.source_ref as JsonObject, scope, deadline) !== "current") continue;
    result.push({ id: record.id, version: record.version, title: record.title, applies_when: record.applies_when, insight: record.insight, uncertainty: record.uncertainty });
    if (result.length === 8) break;
  }
  return result;
}
export async function saveConflictClue(store: CraftStore, scope: string, proposal: JsonObject, allowed: JsonObject[], verify: (source: JsonObject, scope: string) => Promise<string>, authorize: () => void): Promise<JsonObject> {
  if (!validScope(scope) || proposal.relation !== "possible_conflict" || typeof proposal.left_id !== "string" || typeof proposal.right_id !== "string" || proposal.left_id === proposal.right_id
    || typeof proposal.applies_when !== "string" || !proposal.applies_when.trim() || proposal.applies_when.length > 500
    || typeof proposal.reason !== "string" || !proposal.reason.trim() || proposal.reason.length > 500) throw new Error("ConflictClueInvalid");
  const appliesWhen = proposal.applies_when.trim(), reason = proposal.reason.trim();
  const refs = [proposal.left_id, proposal.right_id].map(id => allowed.find(item => item.id === id));
  if (refs.some(item => !item || !Number.isSafeInteger(item.version))) throw new Error("ConflictClueUnknownReference");
  const deadline = Date.now() + 1_000;
  for (const item of refs) {
    const record = store.get("experience_procedure", String(item!.id));
    if (!accessible(record, scope) || record.version !== item!.version || await verifyBefore(verify, record.source_ref as JsonObject, scope, deadline) !== "current") throw new Error("ConflictClueSourceChanged");
  }
  authorize();
  const sorted = refs.map(item => ({ id: String(item!.id), version: Number(item!.version) })).sort((a, b) => a.id.localeCompare(b.id));
  const id = `experience_insight_conflict_${stableDigest({ scope, refs: sorted, provenance: "model_inferred" }).slice(-24)}`;
  return store.transaction(() => {
    for (const ref of sorted) { const current = store.get("experience_procedure", ref.id); if (!accessible(current, scope) || current.version !== ref.version) throw new Error("ConflictClueSourceChanged"); }
    const prior = store.find("experience_procedure", id);
    if (prior) return { conflict_id: id, conflict_version: prior.version, idempotent: true };
    store.create("experience_procedure", id, { scope, insight_conflict: true, lifecycle: "unresolved", routeable: false, publication_allowed: false,
      execution_visible: false, refs: sorted, provenance: "model_inferred", confidence: "unverified", applies_when: appliesWhen, reason });
    return { conflict_id: id, conflict_version: 1, idempotent: false };
  });
}
