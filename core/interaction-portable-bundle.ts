import { stableDigest } from "./digest.ts";
import type { CraftStore, JsonObject } from "./infrastructure/store.ts";
import { readInteractionCandidate, saveInteractionCandidate } from "./interaction-candidates.ts";

type Member = "memory" | "knowledge";
type Verify = (source: JsonObject, scope: string) => Promise<string>;
type Entry = { member: Member; title: string; content: string; uncertainty: string; source_ref: JsonObject };
const FORMAT = "craft.interaction-candidate-bundle.v1";

/** Hashes and project IDs are structural identifiers, not user-authored prose. */
export function interactionBundleScanText(value: unknown): string {
  const normalize = (item: unknown, path = ""): unknown => {
    const rootDigest = /^(?:bundle\.)?digest$/u.test(path), rootScope = /^(?:bundle\.)?scope$/u.test(path);
    const sourceField = /^(?:bundle\.)?entries\.\d+\.source_ref(?:\.related_sources\.\d+)?\.(source_digest|project_scope_id)$/u.test(path);
    if (typeof item === "string" && (((rootDigest || sourceField && path.endsWith("source_digest")) && /^sha256:[a-f0-9]{64}$/u.test(item))
      || ((rootScope || sourceField && path.endsWith("project_scope_id")) && /^project:[a-f0-9]{64}$/u.test(item)))) return "[structural-identifier]";
    if (Array.isArray(item)) return item.map((child, index) => normalize(child, `${path}.${index}`));
    if (!item || typeof item !== "object") return item;
    return Object.fromEntries(Object.entries(item as JsonObject).map(([name, child]) => [name, normalize(child, path ? `${path}.${name}` : name)]));
  };
  return JSON.stringify(normalize(value));
}

export async function exportInteractionBundle(scope: string, owners: Record<Member, CraftStore>, verify: Verify, epoch: () => string | null, authorize: () => void): Promise<JsonObject> {
  const entries: Entry[] = [];
  let partial = false;
  for (const member of ["memory", "knowledge"] as const) {
    const kind = `${member}_interaction_candidate`;
    const records = [...new Map([scope, `project:${scope}`].flatMap(value => owners[member].list(kind, 11, undefined, false, undefined, value)).map(record => [String(record.id), record])).values()];
    if (records.length > 10) partial = true;
    for (const record of records.slice(0, 10)) {
      if (record.lifecycle !== "candidate") continue;
      try {
        const candidate = await readInteractionCandidate(owners[member], member, scope, String(record.id), verify, epoch);
        authorize();
        const latest = owners[member].find(kind, String(record.id));
        if (!latest || latest.version !== candidate.version || !latest.source_ref || typeof latest.source_ref !== "object") throw new Error("Interaction candidate changed");
        entries.push({ member, title: String(candidate.title), content: String(candidate.content), uncertainty: String(candidate.uncertainty), source_ref: latest.source_ref as JsonObject });
      } catch { partial = true; }
    }
  }
  authorize();
  const identity = { format: FORMAT, scope, entries };
  return { bundle: { ...identity, digest: stableDigest(identity) }, partial, offline_revocations_propagated: false };
}

export async function importInteractionBundle(bundle: unknown, scope: string, owners: Record<Member, CraftStore>, verify: Verify,
  epoch: string, authorize: () => void, allows: (text: string) => boolean, allowProjectRebind = false,
  prepareMapping?: (source: JsonObject, originalScope: string) => Promise<void>): Promise<JsonObject> {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) throw new Error("Interaction bundle invalid");
  const data = bundle as JsonObject;
  if (data.format !== FORMAT || typeof data.scope !== "string" || !/^project:[a-f0-9]{64}$/u.test(data.scope)
    || data.scope !== scope && !allowProjectRebind || !Array.isArray(data.entries) || data.entries.length > 20
    || Object.keys(data).some(key => !["format", "scope", "entries", "digest"].includes(key))
    || data.digest !== stableDigest({ format: data.format, scope: data.scope, entries: data.entries })) throw new Error("Interaction bundle invalid");
  if (!allows(interactionBundleScanText(data))) throw new Error("Interaction bundle invalid");
  const entries = data.entries.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Interaction bundle invalid");
    const entry = raw as JsonObject;
    if ((entry.member !== "memory" && entry.member !== "knowledge") || Object.keys(entry).some(key => !["member", "title", "content", "uncertainty", "source_ref"].includes(key))
      || !allows(JSON.stringify({ title: entry.title, content: entry.content, uncertainty: entry.uncertainty }))) throw new Error("Interaction bundle invalid");
    return entry;
  });
  const results: JsonObject[] = [];
  for (const entry of entries) {
    const member = entry.member as Member;
    try {
      const rebindSource = (raw: unknown, related = false): JsonObject => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Interaction source unavailable");
        const source = raw as JsonObject;
        if (source.project_scope_id !== data.scope) throw new Error("Interaction source unavailable");
        if (source.related_sources !== undefined && (related || !Array.isArray(source.related_sources) || source.related_sources.length > 4)) throw new Error("Interaction source unavailable");
        return { ...source, project_scope_id: scope, ...(prepareMapping && data.scope !== scope ? { mapping_required: true } : {}),
          ...(Array.isArray(source.related_sources) ? { related_sources: source.related_sources.map(item => rebindSource(item, true)) } : {}) };
      };
      const source = rebindSource(entry.source_ref);
      if (prepareMapping && data.scope !== scope) await prepareMapping(source, data.scope as string);
      const saved = await saveInteractionCandidate(owners[member], member, { scope, source_ref: source, title: entry.title,
        content: entry.content, uncertainty: entry.uncertainty, authorization_epoch: epoch }, verify, authorize, "imported_unverified");
      authorize(); results.push({ member, status: "imported", ...saved });
    } catch (error) {
      authorize();
      results.push({ member, status: "unavailable", reason: error instanceof Error && error.name === "InteractionRevokedError" ? "revoked" : "source_or_candidate_unavailable" });
    }
  }
  return { results, confidence: "unverified", execution_authorized: false, offline_revocations_propagated: false };
}
