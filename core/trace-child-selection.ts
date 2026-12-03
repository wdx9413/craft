import type { CraftStore, JsonObject } from "./infrastructure/store.ts";

export type PartialTraceCollections = { records: Record<string, JsonObject[]>; possibly_truncated: Record<string, boolean>;
  incomplete: boolean; omitted_project_count: number; omitted_projects: JsonObject[] };

/** The store pins its owner-registry selection; individual shards remain independent reads. */
export function partialTraceCollections(store: CraftStore, kinds: string[]): PartialTraceCollections | null {
  const source = store as CraftStore & { listTraceRecordsManyPartial?: (kinds: string[], limit: number) => PartialTraceCollections };
  return source.listTraceRecordsManyPartial ? source.listTraceRecordsManyPartial(kinds, 1000) : null;
}

/** Preserve bounded list ordering while reading only the requested Trace owner. */
export function recentTraceEvents(store: CraftStore, traceId: string, predicate: (event: JsonObject) => boolean = () => true): JsonObject[] {
  return store.listTraceChildren("trace_event", traceId).filter(predicate)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || String(b.id).localeCompare(String(a.id))).slice(0, 10_000);
}
