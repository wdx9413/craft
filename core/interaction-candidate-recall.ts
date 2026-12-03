import type { CraftStore, JsonObject } from "./infrastructure/store.ts";
import { interactionEnrollmentEpoch } from "./evolution-project-binding.ts";
import { listInteractionCandidates } from "./interaction-candidates.ts";
import { verifyInteractionSource } from "./interaction-source-mapping.ts";

type RecallService = { readonly storageOwner: string | undefined; readonly capabilityOwned: boolean;
  readonly ownerServices: ReadonlyMap<string, RecallService>; readonly store: CraftStore; serviceEnvironment: NodeJS.ProcessEnv };

/** Advisory recall never creates Evidence and never includes a candidate with stale provenance. */
export async function recallInteractionCandidates(service: RecallService, scope: string, query: string,
  members: readonly string[], reauthorize: () => void, timeoutMs = 1_000): Promise<{ candidates: JsonObject[]; partial: boolean }> {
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
      for (const item of items) candidates.push({ ...item, title: String(item.title).slice(0, 160),
        content: String(item.content).slice(0, 320), uncertainty: String(item.uncertainty).slice(0, 160) });
    }
    reauthorize();
    if (epoch() !== initialEpoch) throw new Error("Interaction authorization changed");
    if (Date.now() >= budget.deadline) return { candidates: [], partial: true };
    return { candidates: candidates.slice(0, 3), partial: budget.partial };
  });
}
