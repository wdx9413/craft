import { createHash } from "node:crypto";
import type {
  JsonObject,
  ScopeEnvelope,
  SelfEvolutionStore,
  WorldEntity,
  WorldEntityKind,
  WorldRelation,
  WorldRelationKind,
} from "./types.ts";

const ENTITY_KIND = "self_evolution_world_entity";
const RELATION_KIND = "self_evolution_world_relation";

const ENTITY_KINDS: readonly WorldEntityKind[] = [
  "device", "device_runtime", "application", "application_instance", "system", "cluster", "cluster_node", "service_instance", "system_connection", "product",
  "surface", "page", "endpoint", "artifact", "procedure", "assertion", "evidence", "note", "unknown",
];

const RELATION_KINDS: readonly WorldRelationKind[] = [
  "runs_on", "hosts", "accesses", "realized_by", "exposes", "contains", "accessed_via",
  "applies_to", "uses", "verified_by", "evidenced_by", "about", "supersedes",
  "derived_from", "scoped_to", "same_as", "instance_of",
];

const VISIBILITIES = new Set(["device", "user", "project", "global"]);

function text(value: unknown, field: string, max = 500): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
  const result = value.trim();
  if (result.length > max) throw new Error(`${field} exceeds ${max} characters`);
  return result;
}

function object(value: unknown, field: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`);
  return value as JsonObject;
}

function strings(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((item, index) => text(item, `${field}[${index}]`, 500));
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

function now(): string {
  return new Date().toISOString();
}

function assertVisibility(value: unknown): ScopeEnvelope["visibility"] {
  if (typeof value !== "string" || !VISIBILITIES.has(value)) {
    throw new Error("scope_envelope.visibility must be device, user, project or global");
  }
  return value as ScopeEnvelope["visibility"];
}

export function normalizeScope(value: unknown): ScopeEnvelope {
  const input = object(value, "scope_envelope");
  const visibility = assertVisibility(input.visibility);
  const projectIds = strings(input.project_ids, "scope_envelope.project_ids");
  const deviceIds = strings(input.device_ids, "scope_envelope.device_ids");
  const userId = input.user_id === undefined ? undefined : text(input.user_id, "scope_envelope.user_id", 300);
  const tenantId = input.tenant_id === undefined ? undefined : text(input.tenant_id, "scope_envelope.tenant_id", 300);
  const custody = input.custody === undefined ? undefined : text(input.custody, "scope_envelope.custody", 300);
  const audience = strings(input.audience, "scope_envelope.audience");
  const purpose = strings(input.purpose, "scope_envelope.purpose");
  const retention = strings(input.retention, "scope_envelope.retention");
  if (visibility === "project" && projectIds.length === 0) throw new Error("project scope requires project_ids");
  if (visibility === "device" && deviceIds.length === 0) throw new Error("device scope requires device_ids");
  if (visibility === "user" && !userId) throw new Error("user scope requires user_id");
  return {
    visibility,
    ...(projectIds.length ? { project_ids: projectIds } : {}),
    ...(deviceIds.length ? { device_ids: deviceIds } : {}),
    ...(userId ? { user_id: userId } : {}),
    ...(tenantId ? { tenant_id: tenantId } : {}),
    ...(custody ? { custody } : {}),
    ...(audience.length ? { audience } : {}),
    ...(purpose.length ? { purpose } : {}),
    ...(retention.length ? { retention } : {}),
  };
}

export function scopesCompatible(left: ScopeEnvelope, right: ScopeEnvelope): boolean {
  if (left.visibility === "global" || right.visibility === "global") return true;
  if (left.visibility === "project" && right.visibility === "project") {
    return (left.project_ids ?? []).some((id) => (right.project_ids ?? []).includes(id));
  }
  if (left.visibility === "device" && right.visibility === "device") {
    return (left.device_ids ?? []).some((id) => (right.device_ids ?? []).includes(id));
  }
  if (left.visibility === "user" && right.visibility === "user") return left.user_id === right.user_id;
  return false;
}

export function worldEntityId(kind: WorldEntityKind, identity: JsonObject): string {
  return `${kind}:${digest({ kind, identity }).slice(0, 24)}`;
}

export function relationId(from: string, kind: WorldRelationKind, to: string, scope: ScopeEnvelope): string {
  return `relation:${digest({ from, kind, to, scope }).slice(0, 24)}`;
}

function assertEntityKind(value: unknown): WorldEntityKind {
  if (typeof value !== "string" || !(ENTITY_KINDS as readonly string[]).includes(value)) {
    throw new Error("unsupported World entity kind");
  }
  return value as WorldEntityKind;
}

const SECRET_IDENTITY_KEY = /^(?:api[_-]?key|authorization|cookie|password|passwd|pwd|secret|token|credential|private[_-]?key)$/iu;
const SECRET_IDENTITY_VALUE = /(?:\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|\b(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]\s*\S{4,})/iu;
const CANONICAL_IDENTITY_FIELDS: Partial<Record<WorldEntityKind, readonly string[]>> = {
  device_runtime: ["device_id"],
  application_instance: ["application_id", "runtime_id", "profile"],
  surface: ["system_id", "protocol", "origin_group", "route_family", "endpoint_family"],
  page: ["surface_id", "route_pattern", "tenant", "role", "view_state", "app_version"],
  endpoint: ["surface_id", "path", "endpoint_family", "method"],
  system_connection: ["system_id", "tenant_id", "project_scope_id"],
};

function canonicalIdentityFor(kind: WorldEntityKind, identity: JsonObject, attributes: JsonObject): JsonObject {
  const fallback = Object.fromEntries((CANONICAL_IDENTITY_FIELDS[kind] ?? [])
    .filter(key => identity[key] === undefined && attributes[key] !== undefined)
    .map(key => [key, attributes[key]]));
  return { ...fallback, ...identity };
}

function hasText(identity: JsonObject, key: string): boolean {
  const value = identity[key];
  return typeof value === "string" ? value.trim().length > 0
    : typeof value === "number" ? Number.isFinite(value) : false;
}

function assertIdentityShape(kind: WorldEntityKind, identity: JsonObject, scope: ScopeEnvelope): void {
  for (const [key, value] of Object.entries(identity)) {
    if (SECRET_IDENTITY_KEY.test(key) || typeof value === "string" && SECRET_IDENTITY_VALUE.test(value)) {
      throw new Error("World identity must not contain credentials");
    }
  }
  if (kind === "device_runtime" && !hasText(identity, "device_id")) throw new Error("device_runtime identity requires device_id");
  if (kind === "application_instance" && (!hasText(identity, "application_id") || !hasText(identity, "runtime_id"))) {
    throw new Error("application_instance identity requires application_id and runtime_id");
  }
  if (kind === "surface") {
    if (!hasText(identity, "system_id") || !hasText(identity, "protocol")) throw new Error("surface identity requires system_id and protocol");
    if (!hasText(identity, "origin_group") && !hasText(identity, "route_family") && !hasText(identity, "endpoint_family")) {
      throw new Error("surface identity requires an origin, route or endpoint family");
    }
  }
  if (kind === "page" && ["surface_id", "route_pattern", "tenant", "role", "view_state"].some(key => !hasText(identity, key))) {
    throw new Error("page identity requires surface_id, route_pattern, tenant, role and view_state");
  }
  if (kind === "endpoint" && (!hasText(identity, "surface_id") || (!hasText(identity, "path") && !hasText(identity, "endpoint_family")))) {
    throw new Error("endpoint identity requires surface_id and a path or endpoint_family");
  }
  if (kind === "system_connection") {
    if (!hasText(identity, "system_id") || (!hasText(identity, "tenant_id") && !hasText(identity, "project_scope_id"))) {
      throw new Error("system_connection identity requires system_id and a tenant or project scope");
    }
    if (scope.visibility === "global") throw new Error("system_connection must not use global scope");
  }
}

function assertRelationKind(value: unknown): WorldRelationKind {
  if (typeof value !== "string" || !(RELATION_KINDS as readonly string[]).includes(value)) {
    throw new Error("unsupported World relation kind");
  }
  return value as WorldRelationKind;
}

function asEntity(value: JsonObject): WorldEntity {
  return {
    id: String(value.id),
    kind: value.kind as WorldEntityKind,
    name: String(value.name),
    scope_envelope: normalizeScope(value.scope_envelope),
    status: value.status as WorldEntity["status"],
    version: Number(value.version ?? 1),
    aliases: strings(value.aliases, "aliases"),
    attributes: object(value.attributes, "attributes"),
    history: Array.isArray(value.history)
      ? value.history.filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item)).map(item => ({ ...item }))
      : [],
    created_at: String(value.created_at),
    updated_at: String(value.updated_at),
  };
}

function asRelation(value: JsonObject): WorldRelation {
  return {
    id: String(value.id),
    from: String(value.from),
    to: String(value.to),
    kind: value.kind as WorldRelationKind,
    scope_envelope: normalizeScope(value.scope_envelope),
    evidence_refs: strings(value.evidence_refs, "evidence_refs"),
    status: value.status === "revoked" ? "revoked" : "active",
    version: Number(value.version ?? 1),
    history: Array.isArray(value.history)
      ? value.history.filter((item): item is JsonObject => Boolean(item) && typeof item === "object" && !Array.isArray(item)).map(item => ({ ...item }))
      : [],
    created_at: String(value.created_at),
  };
}

function loadEntity(store: SelfEvolutionStore, id: string): WorldEntity {
  const row = store.find(ENTITY_KIND, id);
  if (!row) throw new Error(`World entity not found: ${id}`);
  return asEntity(row);
}

function saveEntity(store: SelfEvolutionStore, entity: WorldEntity): WorldEntity {
  const version = entity.version + 1;
  const snapshot = {
    type: "world_entity_version", version, status: entity.status, name: entity.name,
    aliases: [...entity.aliases], attributes: { ...entity.attributes }, at: now(),
  };
  return asEntity(store.save(ENTITY_KIND, entity.id, {
    ...entity, version, history: [...entity.history, snapshot],
  }, version));
}

export interface RegisterWorldEntityInput {
  readonly id?: string;
  readonly kind: WorldEntityKind;
  readonly name: string;
  readonly scope_envelope: ScopeEnvelope;
  readonly identity?: JsonObject;
  readonly aliases?: readonly string[];
  readonly attributes?: JsonObject;
  readonly status?: "observed" | "candidate" | "needs_review";
}

export function registerWorldEntity(store: SelfEvolutionStore, input: RegisterWorldEntityInput): WorldEntity {
  const kind = assertEntityKind(input.kind);
  const name = text(input.name, "name");
  const scope = normalizeScope(input.scope_envelope);
  const identity = input.identity === undefined ? { name, scope } : object(input.identity, "identity");
  const attributes = input.attributes === undefined ? {} : object(input.attributes, "attributes");
  const canonicalIdentity = canonicalIdentityFor(kind, identity, attributes);
  assertIdentityShape(kind, canonicalIdentity, scope);
  let identityKey = canonicalIdentity;
  const resource = kind === "cluster" || kind === "cluster_node" || kind === "service_instance";
  const stableResource = resource && hasText(canonicalIdentity, "source_platform") && hasText(canonicalIdentity, "resource_id");
  if (resource) {
    if (stableResource) identityKey = { source_platform: canonicalIdentity.source_platform, resource_id: canonicalIdentity.resource_id };
    else {
      if (!hasText(canonicalIdentity, "source_ref")) throw new Error("World resource candidate requires a source reference");
      identityKey = { name, source_ref: canonicalIdentity.source_ref, environment: canonicalIdentity.environment ?? null };
    }
    if (input.id !== undefined) throw new Error("World resource IDs are derived from identity");
  }
  // A stable platform resource keeps the same reference in each independently
  // authorized project store. Scope remains on every record and relation, so
  // a deterministic identity does not grant cross-project visibility.
  const sharedResourceIdentity = resource && stableResource;
  const id = input.id === undefined ? worldEntityId(kind, sharedResourceIdentity
    ? { identity: identityKey } : { identity: identityKey, scope }) : text(input.id, "id", 300);
  const prior = store.find(ENTITY_KIND, id);
  if (prior) return asEntity(prior);
  const status = kind === "unknown" ? "needs_review" : resource && !stableResource ? "candidate" : input.status ?? "observed";
  if (status !== "observed" && status !== "candidate" && status !== "needs_review") {
    throw new Error("new World entities must start observed, candidate or needs_review");
  }
  if (kind !== "unknown" && status === "needs_review") throw new Error("only unknown World entities may start needs_review");
  const details = { ...canonicalIdentity };
  if (kind === "system") {
    if (attributes.summary !== undefined) details.summary = text(attributes.summary, "summary", 500);
    if (attributes.knowledge_ref !== undefined) details.knowledge_ref = text(attributes.knowledge_ref, "knowledge_ref", 300);
  }
  if (kind === "cluster") details.membership = "unknown";
  const at = now();
  const entity: WorldEntity = {
    id, kind, name, scope_envelope: scope, status, version: 1,
    aliases: (input.aliases ?? []).map((alias) => text(alias, "alias", 300)),
    attributes: details,
    history: [{ type: "world_entity_version", version: 1, status, name, aliases: [...(input.aliases ?? [])], attributes: details, at }],
    created_at: at, updated_at: at,
  };
  return asEntity(store.create(ENTITY_KIND, id, entity as unknown as JsonObject));
}

export function getWorldEntity(store: SelfEvolutionStore, id: string): WorldEntity | null {
  const row = store.find(ENTITY_KIND, id);
  return row ? asEntity(row) : null;
}

export function confirmWorldEntity(
  store: SelfEvolutionStore,
  id: string,
  evidenceRefs: readonly string[],
  activate = false,
): WorldEntity {
  const entity = loadEntity(store, id);
  if (entity.status === "revoked" || entity.status === "merged") throw new Error("revoked or merged entity cannot be confirmed");
  if (evidenceRefs.length === 0) throw new Error("World entity confirmation requires evidence");
  return saveEntity(store, {
    ...entity,
    status: activate ? "active" : "confirmed",
    updated_at: now(),
  });
}

export function activateWorldEntity(store: SelfEvolutionStore, id: string, evidenceRefs: readonly string[]): WorldEntity {
  const entity = loadEntity(store, id);
  if (entity.status !== "confirmed" && entity.status !== "active") throw new Error("only confirmed or active entities can be activated");
  if (evidenceRefs.length === 0) throw new Error("World entity activation requires evidence");
  return saveEntity(store, { ...entity, status: "active", updated_at: now() });
}

export function revokeWorldEntity(store: SelfEvolutionStore, id: string, evidenceRefs: readonly string[], reason: string): WorldEntity {
  const entity = loadEntity(store, id);
  if (entity.status === "revoked") return entity;
  if (evidenceRefs.length === 0) throw new Error("World entity revocation requires evidence");
  const at = now();
  return saveEntity(store, {
    ...entity, status: "revoked", updated_at: at,
    history: [...entity.history, {
      type: "world_entity_revoke", at, reason: text(reason, "reason", 300), evidence_refs: [...evidenceRefs],
    }],
  });
}

export function rollbackWorldEntity(
  store: SelfEvolutionStore,
  id: string,
  targetVersion: number,
  evidenceRefs: readonly string[],
): WorldEntity {
  const entity = loadEntity(store, id);
  if (!Number.isSafeInteger(targetVersion) || targetVersion < 1 || targetVersion >= entity.version) {
    throw new Error("World entity rollback target must be an earlier version");
  }
  if (evidenceRefs.length === 0) throw new Error("World entity rollback requires evidence");
  const snapshot = entity.history.find(item => Number(item.version) === targetVersion);
  if (!snapshot) throw new Error("World entity rollback snapshot is unavailable");
  const status = snapshot.status as WorldEntity["status"];
  return saveEntity(store, {
    ...entity,
    name: String(snapshot.name),
    status,
    aliases: strings(snapshot.aliases, "aliases"),
    attributes: object(snapshot.attributes, "attributes"),
    updated_at: now(),
    history: [...entity.history, {
      type: "world_entity_rollback", at: now(), target_version: targetVersion, evidence_refs: [...evidenceRefs],
    }],
  });
}

export function linkWorldEntities(
  store: SelfEvolutionStore,
  input: { readonly from: string; readonly to: string; readonly kind: WorldRelationKind; readonly scope_envelope: ScopeEnvelope; readonly evidence_refs?: readonly string[] },
): WorldRelation {
  const from = loadEntity(store, text(input.from, "from"));
  const to = loadEntity(store, text(input.to, "to"));
  const kind = assertRelationKind(input.kind);
  const scope = normalizeScope(input.scope_envelope);
  const evidenceRefs = input.evidence_refs ?? [];
  if (!scopesCompatible(from.scope_envelope, to.scope_envelope) || !scopesCompatible(scope, from.scope_envelope) || !scopesCompatible(scope, to.scope_envelope)) {
    throw new Error("World relation crosses incompatible scopes");
  }
  if (kind === "instance_of" && (from.kind !== "application_instance" || to.kind !== "application")) {
    throw new Error("instance_of requires an ApplicationInstance source and Application target");
  }
  if (kind === "same_as" && evidenceRefs.length === 0) throw new Error("same_as relation requires evidence");
  const id = relationId(from.id, kind, to.id, scope);
  const prior = store.find(RELATION_KIND, id);
  if (prior) return asRelation(prior);
  const at = now();
  const relation: WorldRelation = { id, from: from.id, to: to.id, kind, scope_envelope: scope,
    evidence_refs: evidenceRefs.map((ref) => text(ref, "evidence_ref", 500)),
    status: "active", version: 1,
    history: [{ type: "world_relation_version", version: 1, status: "active", at }],
    created_at: at };
  return asRelation(store.create(RELATION_KIND, id, relation as unknown as JsonObject));
}

export function revokeWorldRelation(
  store: SelfEvolutionStore,
  id: string,
  evidenceRefs: readonly string[],
  reason: string,
): WorldRelation {
  const relation = store.find(RELATION_KIND, text(id, "id", 300));
  if (!relation) throw new Error(`World relation not found: ${id}`);
  const current = asRelation(relation);
  if (current.status === "revoked") return current;
  if (evidenceRefs.length === 0) throw new Error("World relation revocation requires evidence");
  const at = now();
  const version = current.version + 1;
  return asRelation(store.save(RELATION_KIND, current.id, {
    ...current, status: "revoked", version,
    evidence_refs: [...new Set([...current.evidence_refs, ...evidenceRefs])],
    history: [...current.history, { type: "world_relation_revoke", at, version, reason: text(reason, "reason", 300), evidence_refs: [...evidenceRefs] }],
  }, version));
}

export function restoreWorldRelation(
  store: SelfEvolutionStore,
  id: string,
  evidenceRefs: readonly string[],
): WorldRelation {
  const relation = store.find(RELATION_KIND, text(id, "id", 300));
  if (!relation) throw new Error(`World relation not found: ${id}`);
  const current = asRelation(relation);
  if (current.status === "active") return current;
  if (evidenceRefs.length === 0) throw new Error("World relation restore requires evidence");
  const at = now();
  const version = current.version + 1;
  return asRelation(store.save(RELATION_KIND, current.id, {
    ...current, status: "active", version,
    evidence_refs: [...new Set([...current.evidence_refs, ...evidenceRefs])],
    history: [...current.history, { type: "world_relation_restore", at, version, evidence_refs: [...evidenceRefs] }],
  }, version));
}

export function mergeWorldEntities(
  store: SelfEvolutionStore,
  fromId: string,
  intoId: string,
  evidenceRefs: readonly string[],
): { readonly source: WorldEntity; readonly target: WorldEntity; readonly relation: WorldRelation } {
  if (fromId === intoId) throw new Error("cannot merge an entity into itself");
  const source = loadEntity(store, fromId);
  const target = loadEntity(store, intoId);
  if (source.status === "revoked" || target.status === "revoked") throw new Error("revoked entities cannot be merged");
  if (evidenceRefs.length === 0) throw new Error("World entity merge requires evidence");
  const relation = linkWorldEntities(store, {
    from: source.id, to: target.id, kind: "same_as", scope_envelope: target.scope_envelope, evidence_refs: evidenceRefs,
  });
  const merged = saveEntity(store, {
    ...source, status: "merged", attributes: { ...source.attributes, merged_into: target.id }, updated_at: now(),
  });
  const aliases = [...new Set([...target.aliases, source.name, ...source.aliases])];
  const updatedTarget = saveEntity(store, { ...target, aliases, updated_at: now() });
  return { source: merged, target: updatedTarget, relation };
}

export function resolveWorldEntity(store: SelfEvolutionStore, query: string, scope?: ScopeEnvelope): WorldEntity | null {
  const value = text(query, "query", 300);
  const all = listWorldEntities(store, scope).filter(entity => entity.status !== "revoked" && entity.status !== "merged");
  const exact = all.find(entity => entity.id === value);
  if (exact) return exact;
  const matches = all.filter(entity => entity.name === value || entity.aliases.includes(value));
  return matches.length === 1 ? matches[0]! : null;
}

export function listWorldEntities(
  store: SelfEvolutionStore,
  scope?: ScopeEnvelope,
  kind?: WorldEntityKind,
  status?: WorldEntity["status"],
): WorldEntity[] {
  const normalizedScope = scope === undefined ? undefined : normalizeScope(scope);
  const entityKind = kind === undefined ? undefined : assertEntityKind(kind);
  return store.list(ENTITY_KIND, 10_000, (row) => {
    const entity = asEntity(row);
    if (entityKind !== undefined && entity.kind !== entityKind) return false;
    if (status !== undefined && entity.status !== status) return false;
    return normalizedScope === undefined || scopesCompatible(normalizedScope, entity.scope_envelope);
  }, false).map(asEntity);
}

export function listWorldRelations(store: SelfEvolutionStore, entityId?: string, includeRevoked = false): WorldRelation[] {
  const id = entityId === undefined ? null : text(entityId, "entityId", 300);
  return store.list(RELATION_KIND, 10_000, (row) => {
    const relation = asRelation(row);
    return (includeRevoked || relation.status === "active") && (id === null || relation.from === id || relation.to === id);
  }, false).map(asRelation);
}
