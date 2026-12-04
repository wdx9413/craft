import type { ContentRef } from "./infrastructure/content-store.ts";
import { stableDigest } from "./digest.ts";
import type { CraftStore, JsonObject } from "./infrastructure/store.ts";

type Member = "knowledge" | "memory";
type VerifySource = (source: JsonObject, scope: string) => Promise<string>;
export class InteractionRevokedError extends Error { constructor() { super("Interaction candidate revoked"); this.name = "InteractionRevokedError"; } }

function projectScope(value: unknown): string {
  if (typeof value !== "string" || !/^project:[a-f0-9]{64}$/u.test(value)) throw new Error("Interaction candidate project scope is invalid");
  return value;
}

function boundedText(value: unknown, name: string, limit: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(value)) throw new Error(`${name} is invalid`);
  return value.trim();
}

function sourceRef(value: unknown, scope: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Interaction source is invalid");
  const source = value as JsonObject;
  const keys = ["kind", "project_scope_id", "task_id", "session_id", "turn_id", "source_digest", "related_sources", "mapping_required"];
  if (Object.keys(source).some(key => !keys.includes(key)) || source.kind !== "verified_host_archive" || source.project_scope_id !== scope
    || [source.task_id, source.session_id, source.turn_id].some(value => typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,192}$/u.test(value))
    || typeof source.source_digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(source.source_digest)
    || source.mapping_required !== undefined && source.mapping_required !== true) throw new Error("Interaction source is invalid");
  if (source.related_sources !== undefined) {
    if (!Array.isArray(source.related_sources) || source.related_sources.length > 4) throw new Error("Interaction source is invalid");
    const seen = new Set([source.task_id]);
    for (const raw of source.related_sources) {
      if (raw && typeof raw === "object" && "related_sources" in raw) throw new Error("Interaction source is invalid");
      const item = sourceRef(raw, scope);
      if (item.related_sources !== undefined || seen.has(item.task_id)) throw new Error("Interaction source is invalid");
      seen.add(item.task_id);
    }
  }
  return source;
}

function kind(member: Member): string { return `${member}_interaction_candidate`; }
function relatedAssetRefs(value: unknown): JsonObject[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3) throw new Error("Interaction related assets are invalid");
  return value.map(raw => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Interaction related assets are invalid");
    const ref = raw as JsonObject;
    if (Object.keys(ref).some(key => !["member", "id", "version", "digest", "summary_digest", "scope", "status", "title"].includes(key))
      || ref.member !== "knowledge" || typeof ref.id !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/u.test(ref.id)
      || typeof ref.version !== "number" || !Number.isSafeInteger(ref.version) || ref.version < 1
      || typeof ref.digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(ref.digest)
      || typeof ref.summary_digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(ref.summary_digest)
      || (ref.scope as JsonObject | undefined)?.kind !== "project" || typeof (ref.scope as JsonObject | undefined)?.id !== "string"
      || ref.status !== "reviewed") throw new Error("Interaction related assets are invalid");
    return ref;
  });
}
function revocationAnchor(member: Member, scope: string, source: JsonObject): { kind: string; id: string; payload: JsonObject } {
  const anchorKind = `${member}_interaction_revoked_anchor`;
  const identity = { scope, task_id: source.task_id, session_id: source.session_id, turn_id: source.turn_id };
  return { kind: anchorKind, id: `${anchorKind}_${stableDigest(identity).slice(-32)}`,
    payload: { scope: { kind: "project", id: scope }, task_id: source.task_id, session_id: source.session_id, turn_id: source.turn_id, lifecycle: "revoked", content_stored: false } };
}
function assertNotRevoked(store: CraftStore, member: Member, scope: string, source: JsonObject): void {
  const related = Array.isArray(source.related_sources) ? source.related_sources as JsonObject[] : [];
  for (const item of [source, ...related]) {
    const anchor = revocationAnchor(member, scope, item);
    if (store.find(anchor.kind, anchor.id)) throw new InteractionRevokedError();
  }
}


export async function saveInteractionCandidate(store: CraftStore, member: Member, args: JsonObject, verify: VerifySource, authorize: () => void = () => {}, provenance: "model_inferred" | "imported_unverified" = "model_inferred"): Promise<JsonObject> {
  const scope = projectScope(args.scope), source = sourceRef(args.source_ref, scope);
  const title = boundedText(args.title, "title", 240), content = boundedText(args.content, "content", 4_000);
  const uncertainty = boundedText(args.uncertainty, "uncertainty", 1_000);
  const authorizationEpoch = boundedText(args.authorization_epoch, "authorization_epoch", 80);
  const topicDigest = args.topic_digest === undefined ? undefined : boundedText(args.topic_digest, "topic_digest", 71);
  if (topicDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(topicDigest)) throw new Error("topic_digest is invalid");
  const related = relatedAssetRefs(args.related_asset_refs);
  if (related.some(ref => (ref.scope as JsonObject).id !== scope)) throw new Error("Interaction related asset scope is invalid");
  if (await verify(source, scope) !== "current") throw new Error("Interaction source unavailable or changed");
  const id = `${kind(member)}_${stableDigest({ scope, source, authorizationEpoch }).slice(-32)}`;
  const body = { scope: { kind: "project", id: scope }, title, content, uncertainty, source_ref: source,
    ...(topicDigest ? { topic_digest: topicDigest } : {}), ...(related.length ? { related_asset_refs: related } : {}),
    lifecycle: "candidate", confidence: "unverified", routeable: false, execution_authorized: false, provenance, authorization_epoch: authorizationEpoch };
  authorize();
  assertNotRevoked(store, member, scope, source);
  const publish = (version: number) => {
    const relatedSection = related.length ? `\n\n## 关联正式 Knowledge\n\n${related.map(ref => `- ${String(ref.title ?? ref.id)} @ ${ref.id} v${ref.version} (${ref.digest})`).join("\n")}` : "";
    const markdown = `# ${title}\n\n${content}\n\n## 不确定性\n\n${uncertainty}${relatedSection}`;
    const contentRef = store.contentStore.writeSync({ kind: member,
      record_id: `${id}-${stableDigest(markdown).slice(-16)}`, version: version + 1, scope, title,
      status: "candidate", sensitivity: "internal", source_id: String(source.source_digest), body: markdown });
    authorize();
    return store.updateIfVersion(kind(member), id, version, { ...body, content_ref: contentRef });
  };
  const existing = store.find(kind(member), id);
  if (existing) {
    if (existing.authorization_epoch !== authorizationEpoch) throw new Error("Interaction authorization epoch changed");
    if (!["candidate", "pending_authorization"].includes(String(existing.lifecycle))) throw new InteractionRevokedError();
    if (existing.lifecycle === "candidate" && stableDigest({ title: existing.title, content: existing.content, uncertainty: existing.uncertainty, source_ref: existing.source_ref })
      !== stableDigest({ title, content, uncertainty, source_ref: source })) throw new Error("Interaction candidate conflicts with existing source");
    if (existing.lifecycle === "pending_authorization" && stableDigest(existing.source_ref) !== stableDigest(source)) throw new Error("Interaction candidate conflicts with existing source");
    if (existing.lifecycle === "pending_authorization" && ["title", "content", "uncertainty"].some(key => existing[key] !== undefined)) throw new Error("Legacy interaction intent unavailable");
    if (existing.lifecycle === "pending_authorization") {
      authorize();
      const published = publish(Number(existing.version));
      return { id, version: published.version, idempotent: false };
    }
    return { id, version: existing.version, idempotent: true };
  }
  const pending = store.create(kind(member), id, { scope: body.scope, source_ref: source, authorization_epoch: authorizationEpoch,
    lifecycle: "pending_authorization", confidence: "unverified", routeable: false, execution_authorized: false, provenance: "model_inferred" });
  authorize();
  const saved = publish(Number(pending.version));
  return { id, version: saved.version, idempotent: false };
}

export async function readInteractionCandidate(store: CraftStore, member: Member, scopeValue: string, id: string, verify: VerifySource, epoch: () => string | null, expectedVersion?: unknown): Promise<JsonObject> {
  const scope = projectScope(scopeValue);
  if (!new RegExp(`^${kind(member)}_[a-f0-9]{32}$`, "u").test(id)) throw new Error("Interaction candidate unavailable");
  const metadata = store.findMetadata(kind(member), id);
  if (!metadata || (metadata.scope as JsonObject | undefined)?.kind !== "project" || (metadata.scope as JsonObject | undefined)?.id !== scope) throw new Error("Interaction candidate scope unavailable");
  if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion !== metadata.version)) {
    throw new Error("Interaction candidate version unavailable");
  }
  const record = store.get(kind(member), id);
  if (expectedVersion !== undefined && expectedVersion !== record.version) throw new Error("Interaction candidate version unavailable");
  if (record.lifecycle !== "candidate" || (record.scope as JsonObject | undefined)?.id !== scope) throw new Error("Interaction candidate unavailable");
  if (typeof record.authorization_epoch !== "string" || record.authorization_epoch !== epoch()) throw new Error("Interaction authorization epoch changed");
  const source = sourceRef(record.source_ref, scope);
  assertNotRevoked(store, member, scope, source);
  if (await verify(source, scope) !== "current") throw new Error("Interaction source unavailable or changed");
  assertNotRevoked(store, member, scope, source);
  const latest = store.find(kind(member), id);
  if (record.authorization_epoch !== epoch() || !latest || latest.version !== record.version || latest.lifecycle !== "candidate" || (latest.scope as JsonObject | undefined)?.id !== scope) throw new Error("Interaction candidate unavailable");
  const contentRef = record.content_ref as ContentRef | undefined;
  const markdown = contentRef ? store.contentStore.readCompatSync(contentRef).body : undefined;
  return { id, version: record.version, source_ref: source,
    ...(markdown === undefined ? {} : { markdown, content_digest: contentRef!.digest }), title: record.title, content: record.content, uncertainty: record.uncertainty,
    ...(Array.isArray(record.related_asset_refs) ? { related_asset_refs: record.related_asset_refs as JsonObject[] } : {}),
    lifecycle: "candidate", confidence: "unverified", routeable: false, execution_authorized: false, provenance: record.provenance === "imported_unverified" ? "imported_unverified" : "model_inferred" };
}

export function revokeInteractionCandidate(store: CraftStore, member: Member, scopeValue: string, id: string, version: unknown, reason: unknown): JsonObject {
  const scope = projectScope(scopeValue);
  if (!new RegExp(`^${kind(member)}_[a-f0-9]{32}$`, "u").test(id) || !Number.isSafeInteger(version) || Number(version) < 1) throw new Error("Interaction candidate unavailable");
  const metadata = store.findMetadata(kind(member), id);
  if (!metadata || (metadata.scope as JsonObject | undefined)?.id !== scope || (metadata.scope as JsonObject | undefined)?.kind !== "project") throw new Error("Interaction candidate unavailable");
  const record = store.get(kind(member), id);
  if (record.lifecycle !== "candidate" || record.version !== version || (record.scope as JsonObject | undefined)?.id !== scope) throw new Error("Interaction candidate version conflict");
  const safeReason = boundedText(reason, "reason", 1000);
  const source = sourceRef(record.source_ref, scope);
  const anchor = revocationAnchor(member, scope, source);
  if (!store.find(anchor.kind, anchor.id)) {
    try { store.create(anchor.kind, anchor.id, anchor.payload); }
    catch (error) { if (!store.find(anchor.kind, anchor.id)) throw error; }
  }
  const updated = store.updateIfVersion(kind(member), id, Number(version), { ...record, lifecycle: "revoked", revocation_reason_digest: stableDigest(safeReason) });
  return { id, version: updated.version, lifecycle: "revoked" };
}

export type InteractionRecallBudget = { deadline: number; maxChecks: number; checks: number; partial: boolean };

/** Enumerate only the exact project partition; each returned candidate is revalidated. */
export async function listInteractionCandidates(store: CraftStore, member: Member, scopeValue: string, query: string,
  verify: VerifySource, epoch: () => string | null, limit = 3, budget: InteractionRecallBudget = { deadline: Date.now() + 1_000, maxChecks: 8, checks: 0, partial: false }): Promise<JsonObject[]> {
  const scope = projectScope(scopeValue);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10 || typeof query !== "string" || query.length > 4_000) throw new Error("Interaction candidate query is invalid");
  const words = [...new Set((query.toLocaleLowerCase().match(/[a-z0-9_]{2,}|[\u3400-\u9fff]{2,}/gu) ?? []).flatMap(word =>
    /^[\u3400-\u9fff]+$/u.test(word) && word.length > 2 ? [...Array(word.length - 1)].map((_item, i) => word.slice(i, i + 2)) : [word]))].slice(0, 80);
  const records = [...new Map([scope, `project:${scope}`].flatMap(value => store.list(kind(member), 40, undefined, false, undefined, value))
    .map(record => [String(record.id), record])).values()];
  const ranked = records.filter(record => record.lifecycle === "candidate" && typeof record.id === "string").map(record => {
    const text = `${String(record.title ?? "")} ${String(record.content ?? "")}`.toLocaleLowerCase();
    return { record, score: words.length ? words.filter(word => text.includes(word)).length : 1 };
  }).filter(value => value.score > 0).sort((a, b) => b.score - a.score);
  const results: JsonObject[] = [];
  for (const { record } of ranked) {
    if (results.length >= limit) break;
    const remaining = budget.deadline - Date.now();
    if (budget.checks >= budget.maxChecks || remaining <= 0) { budget.partial = true; break; }
    budget.checks++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        readInteractionCandidate(store, member, scope, String(record.id), verify, epoch).then(item => ({ item, timedOut: false })),
        new Promise<{ item: null; timedOut: true }>(resolve => { timer = setTimeout(() => resolve({ item: null, timedOut: true }), remaining); }),
      ]);
      if (result.timedOut) { budget.partial = true; break; }
      results.push({ ...result.item, candidate_id: result.item.id, member, scope: { kind: "project", id: scope } });
    } catch { /* Invalid or stale sources cannot be recalled. */ }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
  return results;
}
