import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { stableDigest } from "../core/digest.ts";
import { authorizeImportedSourceMapping, verifyInteractionSource } from "../core/interaction-source-mapping.ts";
import { mintEvolutionProjectBinding, interactionEnrollmentEpoch } from "../core/evolution-project-binding.ts";
import { readInteractionCandidate, revokeInteractionCandidate, saveInteractionCandidate } from "../core/interaction-candidates.ts";

test("source mapping and candidate owners fail closed on malformed scope, interrupted intent, and changed versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-mapping-boundaries-")), project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"b".repeat(64)}`, foreign = `project:${"c".repeat(64)}`;
    const scopeObject = { kind: "project" as const, id: scope };
    store.create("scope_alias", "alias", { scope: scopeObject, status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project) });
    mintEvolutionProjectBinding(store, { host: "codex", session_id: "s", turn_id: "t", project_root: project, scope: scopeObject });
    store.prepareLearningEnrollmentAuthority(scope);
    const epoch = interactionEnrollmentEpoch(store, scope)!;
    const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task", session_id: "s", turn_id: "t", source_digest: `sha256:${"d".repeat(64)}` };
    const authorize = () => { if (interactionEnrollmentEpoch(store, scope) !== epoch) throw new Error("authorization changed"); };
    await assert.rejects(store.withLearningEnrollmentAuthority(scope, () => authorizeImportedSourceMapping(store, { ...source, project_scope_id: foreign }, scope, scope, process.env, epoch, authorize)), /unavailable/u);
    await assert.rejects(store.withLearningEnrollmentAuthority(scope, () => authorizeImportedSourceMapping(store, source, "invalid", scope, process.env, epoch, authorize)), /unavailable/u);
    await assert.rejects(store.withLearningEnrollmentAuthority(scope, () => authorizeImportedSourceMapping(store, { ...source, kind: "untrusted" }, scope, scope, process.env, epoch, authorize)), /unavailable/u);
    assert.equal(store.count("context_interaction_source_mapping"), 0);
    assert.equal(await verifyInteractionSource(store, { ...source, related_sources: "bad" }, scope, process.env), "unavailable");
    assert.equal(await verifyInteractionSource(store, { ...source, related_sources: [{ ...source, project_scope_id: foreign }] }, scope, process.env), "unavailable");
    const input = { scope, source_ref: source, authorization_epoch: epoch, title: "可验证候选", content: "保守处理边界", uncertainty: "待验证" };
    let checks = 0;
    await assert.rejects(saveInteractionCandidate(store, "memory", input, async () => "current", () => { if (++checks === 2) throw new Error("interrupted"); }), /interrupted/u);
    const pending = store.listScoped("memory_interaction_candidate", [scopeObject], 10)[0]!;
    assert.equal(pending.lifecycle, "pending_authorization"); assert.equal(pending.content, undefined);
    assert.throws(() => revokeInteractionCandidate(store, "memory", scope, String(pending.id), pending.version, "撤销"), /version conflict/u);
    assert.equal(store.count("memory_interaction_revoked_anchor"), 0);
    const saved = await saveInteractionCandidate(store, "memory", input, async () => "current");
    assert.throws(() => revokeInteractionCandidate(store, "memory", scope, "invalid", 1, "撤销"), /unavailable/u);
    assert.throws(() => revokeInteractionCandidate(store, "memory", foreign, String(saved.id), saved.version, "撤销"), /unavailable/u);
    assert.throws(() => revokeInteractionCandidate(store, "memory", scope, String(saved.id), Number(saved.version) + 1, "撤销"), /version conflict/u);
    const read = readInteractionCandidate(store, "memory", scope, String(saved.id), async () => {
      revokeInteractionCandidate(store, "memory", scope, String(saved.id), saved.version, "来源撤销"); return "current";
    }, () => epoch);
    await assert.rejects(read, /revoked|unavailable/u);
    await assert.rejects(saveInteractionCandidate(store, "memory", input, async () => "current"), /revoked/u);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
