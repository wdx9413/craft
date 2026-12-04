import assert from "node:assert/strict";
import test from "node:test";
import { assertUserMemoryOwnerScope, assertUserMemoryWriteAuthorized, bindUserMemoryAccess, configuredUserMemoryScope } from "../core/user-memory-scope.ts";

const ownerEnvelope = (id: string) => ({ applicability: { kind: "user", id }, custody: { kind: "user", id },
  audience: { mode: "private", principal_ids: [id] }, purpose: "preference", retention: "long_term" });

test("user Memory identity comes only from the configured local owner", () => {
  const bound = bindUserMemoryAccess({}, { scope_kind: "user", scope_id: "spoof", user_scope_id: "spoof", principal_ids: ["spoof"] });
  assert.deepEqual(bound.principal_ids, []);
  assert.equal(bound.user_scope_id, undefined);
  const projectBound = bindUserMemoryAccess({}, { scope_kind: "project", scope_id: "p", user_scope_id: "spoof" });
  assert.equal(projectBound.user_scope_id, undefined);
  assert.doesNotThrow(() => assertUserMemoryWriteAuthorized({}, { scope_kind: "project", scope_id: "p" }));
  assert.doesNotThrow(() => assertUserMemoryOwnerScope({}, { scope_kind: "project", scope_id: "p" }));
  assert.throws(() => assertUserMemoryWriteAuthorized({}, { scope_kind: "user", scope_id: "spoof", user_scope_id: "spoof" }), /configured owner scope/u);
  assert.equal(configuredUserMemoryScope({ CRAFT_USER_MEMORY_SCOPE_ID: "local-user:1" }), "local-user:1");
  assert.throws(() => configuredUserMemoryScope({ CRAFT_USER_MEMORY_SCOPE_ID: "../unsafe" }), /opaque identity/u);
});

test("user Memory accepts writes only for its private configured owner audience", () => {
  const env = { CRAFT_USER_MEMORY_SCOPE_ID: "local-user:1" };
  const bound = bindUserMemoryAccess(env, { scope_kind: "user", scope_id: "attacker", user_scope_id: "attacker" });
  assert.equal(bound.scope_id, "attacker");
  assert.equal(bound.user_scope_id, "local-user:1");
  assert.throws(() => assertUserMemoryWriteAuthorized(env, bound), /configured owner scope/u);
  const owner = { ...bound, scope_id: "local-user:1", scope_envelope: ownerEnvelope("local-user:1") };
  assert.doesNotThrow(() => assertUserMemoryWriteAuthorized(env, owner));
  assert.throws(() => assertUserMemoryWriteAuthorized(env, { ...owner, scope_envelope: {} }), /private owner audience/u);
  assert.throws(() => assertUserMemoryWriteAuthorized(env, { ...owner, scope_envelope: { ...ownerEnvelope("local-user:1"), audience: { mode: "private", principal_ids: "local-user:1" } } }), /private owner audience/u);
  assert.throws(() => assertUserMemoryWriteAuthorized(env, { ...owner, scope_envelope: { ...ownerEnvelope("local-user:1"), audience: { mode: "private", principal_ids: [] } } }), /private owner audience/u);
  assert.throws(() => assertUserMemoryWriteAuthorized(env, { ...owner, scope_envelope: { ...ownerEnvelope("local-user:1"), audience: { mode: "private", principal_ids: ["other"] } } }), /private owner audience/u);
  assert.throws(() => assertUserMemoryWriteAuthorized(env, { ...owner, scope_envelope: { ...ownerEnvelope("local-user:1"), audience: { mode: "scoped", principal_ids: [] } } }), /private owner audience/u);
  assert.throws(() => assertUserMemoryWriteAuthorized(env, { ...owner, scope_envelope: { ...ownerEnvelope("local-user:1"), audience: { mode: "private", principal_ids: ["local-user:1", "other"] } } }), /private owner audience/u);
});
