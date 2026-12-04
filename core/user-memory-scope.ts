import type { JsonObject } from "./infrastructure/store.ts";

const USER_SCOPE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

/** A configured local owner scope is the opt-in and identity boundary for user Memory. */
export function configuredUserMemoryScope(env: NodeJS.ProcessEnv): string | undefined {
  const value = env.CRAFT_USER_MEMORY_SCOPE_ID?.trim();
  if (!value) return undefined;
  if (!USER_SCOPE_ID.test(value)) throw new Error("CRAFT_USER_MEMORY_SCOPE_ID must be a bounded opaque identity");
  return value;
}

/** Replace model supplied principal fields with the locally configured owner identity. */
export function bindUserMemoryAccess(env: NodeJS.ProcessEnv, args: JsonObject): JsonObject {
  const scope = configuredUserMemoryScope(env);
  if (!scope) {
    const { user_scope_id: _untrustedUserScope, ...unbound } = args;
    return args.scope_kind === "user"
      ? { ...unbound, principal_id: undefined, principal_ids: [] }
      : unbound;
  }
  return { ...args, user_scope_id: scope, principal_id: scope, principal_ids: [scope] };
}

/** User-scope writes are accepted only for the configured owner and private audience. */
export function assertUserMemoryWriteAuthorized(env: NodeJS.ProcessEnv, args: JsonObject): void {
  if (args.scope_kind !== "user") return;
  assertUserMemoryOwnerScope(env, args);
  const scope = configuredUserMemoryScope(env)!;
  const envelope = args.scope_envelope as JsonObject | undefined;
  const audience = envelope?.audience as JsonObject | undefined;
  if (audience?.mode !== "private" || !Array.isArray(audience.principal_ids)
    || audience.principal_ids.length !== 1 || audience.principal_ids[0] !== scope) {
    throw new Error("User Memory requires a private owner audience");
  }
}

export function assertUserMemoryOwnerScope(env: NodeJS.ProcessEnv, args: JsonObject): void {
  if (args.scope_kind !== "user") return;
  const scope = configuredUserMemoryScope(env);
  if (!scope || args.scope_id !== scope || args.user_scope_id !== scope) {
    throw new Error("User Memory requires the configured owner scope and explicit local opt-in");
  }
}
