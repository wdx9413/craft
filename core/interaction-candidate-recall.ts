import { interactionLearningIsActive } from "./interaction-learning-status.ts";
import { statSync } from "node:fs";
import type { CraftStore, JsonObject } from "./infrastructure/store.ts";
import { interactionEnrollmentEpoch } from "./evolution-project-binding.ts";
import { listInteractionCandidates } from "./interaction-candidates.ts";
import { observedWorldNotes } from "./self-evolution/notes-subject.ts";
import { FileGovernanceStore, projectGovernancePath } from "./self-evolution/storage.ts";
import { verifyInteractionSource } from "./interaction-source-mapping.ts";
import { stableDigest } from "./digest.ts";

type RecallService = { readonly storageOwner: string | undefined; readonly capabilityOwned: boolean;
  readonly ownerServices: ReadonlyMap<string, RecallService>; readonly store: CraftStore; serviceEnvironment: NodeJS.ProcessEnv };

/** Advisory recall never creates Evidence and never includes a candidate with stale provenance. */
export async function recallInteractionCandidates(service: RecallService, scope: string, query: string,
  members: readonly string[], reauthorize: () => void, timeoutMs = 1_000, projectRoot?: string): Promise<{ candidates: JsonObject[]; partial: boolean; processing?: true }> {
  if (!query.trim()) return { candidates: [], partial: false };
  const context = service.storageOwner === "context" ? service : service.ownerServices.get("context");
  if (!context || !context.store.learningEnrollmentAuthority(scope)) return { candidates: [], partial: false };
  return context.store.withLearningEnrollmentAuthority(scope, async () => {
    const epoch = () => interactionEnrollmentEpoch(context.store, scope);
    const initialEpoch = epoch();
    if (!initialEpoch) return { candidates: [], partial: false };
    const candidates: JsonObject[] = [];
    const budget = { deadline: Date.now() + timeoutMs, maxChecks: 6, checks: 0, partial: false };
    for (const member of ["memory", "knowledge"] as const) {
      if (!members.includes(member)) continue;
      const owner = service.capabilityOwned && service.storageOwner !== member ? service.ownerServices.get(member) : service;
      if (!owner) continue;
      const items = await listInteractionCandidates(owner.store, member, scope, query,
        (source, project) => verifyInteractionSource(context.store, source, project, service.serviceEnvironment), epoch, 2, budget);
      for (const { markdown: _markdown, source_ref, ...item } of items) {
        const source = source_ref as JsonObject;
        candidates.push({ ...item, source_ref: { kind: source.kind, task_id: source.task_id, source_digest: source.source_digest }, title: String(item.title).slice(0, 160),
        content: String(item.content).slice(0, 320), uncertainty: String(item.uncertainty).slice(0, 160) });
      }
    }
    if (projectRoot && members.includes("notes") && query.length <= 300) try {
      const filePath = projectGovernancePath(context.store.paths, projectRoot);
      const worldStore = () => {
        const size = statSync(filePath, { throwIfNoEntry: false })?.size ?? 0;
        if (size > 256 * 1024) throw new Error("World Note recall budget exceeded");
        return new FileGovernanceStore({ filePath });
      };
      const exactScope = { visibility: "project" as const, project_ids: [scope] };
      const notes = observedWorldNotes(worldStore(), query.trim(), exactScope);
      for (const note of notes) {
        const remaining = budget.deadline - Date.now();
        if (remaining <= 0 || budget.checks >= budget.maxChecks) { budget.partial = true; break; }
        const sources = note.source_refs;
        if (!sources.length || sources.length > 4 || sources.some(source => source.kind !== "verified_host_archive")) continue;
        budget.checks++;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const status = await Promise.race([
            Promise.all(sources.map(source => verifyInteractionSource(context.store, source, scope, service.serviceEnvironment)))
              .then(results => results.every(value => value === "current") ? "current" : "unavailable"),
            new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), remaining); }),
          ]);
          if (status === "timeout") { budget.partial = true; break; }
          if (status !== "current" || !observedWorldNotes(worldStore(), query.trim(), exactScope)
            .some(current => current.id === note.id && current.version === note.version)) continue;
          candidates.unshift({ member: "notes", id: note.id, version: note.version, subject_ref: note.subject_ref,
            content: note.text.slice(0, 320), lifecycle: "observed", confidence: "unverified", routeable: false,
            execution_authorized: false, digest: stableDigest({ id: note.id, version: note.version, text: note.text }),
            source_ref: { kind: sources[0]!.kind, task_id: sources[0]!.task_id, source_digest: sources[0]!.source_digest } });
        } finally { if (timer !== undefined) clearTimeout(timer); }
      }
    } catch { budget.partial = true; }
    const processing = service.serviceEnvironment.CRAFT_CONTINUOUS_LEARNING !== "0"
      && await interactionLearningIsActive(context.store.paths, scope, initialEpoch, query, budget.deadline - Date.now());
    reauthorize();
    if (epoch() !== initialEpoch) throw new Error("Interaction authorization changed");
    if (Date.now() >= budget.deadline) return { candidates: [], partial: true };
    return { candidates: candidates.slice(0, 3), partial: budget.partial, ...(processing ? { processing: true } : {}) };
  });
}

/** Bind the exact advisory candidate versions shown by a Host to a feedback receipt. */
export function createInteractionRecallReceipt(service: RecallService, parent: JsonObject | null, scope: string,
  candidates: readonly JsonObject[]): string | undefined {
  if (!parent || typeof parent.id !== "string" || !candidates.length) return undefined;
  const parentId = parent.id;
  const context = service.storageOwner === "context" ? service : service.ownerServices.get("context");
  if (!context) return undefined;
  const store = context.store;
  const parentRecord = store.find("context_resolution_receipt", parentId);
  if (!parentRecord || (parentRecord.scope as JsonObject | undefined)?.id !== scope) return undefined;
  const assetRefs = candidates.flatMap(item => {
    const digest = item.digest ?? item.content_digest;
    if (!(["memory", "knowledge", "notes"] as unknown[]).includes(item.member) || typeof item.id !== "string"
      || typeof item.version !== "number" || !Number.isSafeInteger(item.version) || typeof digest !== "string") return [];
    return [{ member: item.member === "notes" ? "notes" : item.member, id: item.id, version: item.version,
      digest, scope: { kind: "project", id: scope }, status: item.lifecycle ?? "candidate" }];
  });
  if (!assetRefs.length) return undefined;
  const identity = { parent_receipt_id: parentId, parent_receipt_digest: parentRecord.identity_digest ?? null,
    scope: { kind: "project", id: scope }, asset_refs: assetRefs, content_free: true };
  const identityDigest = stableDigest(identity), id = `context_interaction_receipt_${identityDigest.slice(-32)}`;
  const existing = store.find("context_interaction_receipt", id);
  if (existing) {
    if (existing.identity_digest !== identityDigest) throw new Error("Context interaction receipt idempotency conflict");
    return id;
  }
  store.transaction(() => {
    const currentParent = store.find("context_resolution_receipt", parentId);
    if (!currentParent || currentParent.identity_digest !== parentRecord.identity_digest) throw new Error("Context parent receipt changed");
    const current = store.find("context_interaction_receipt", id);
    if (current) { if (current.identity_digest !== identityDigest) throw new Error("Context interaction receipt idempotency conflict"); return; }
    store.create("context_interaction_receipt", id, { ...identity, id, members: null, identity_digest: identityDigest });
  });
  return id;
}
