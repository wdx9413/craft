import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { saveInteractionCandidate, readInteractionCandidate, revokeInteractionCandidate, listInteractionCandidates } from "../core/interaction-candidates.ts";

test("interrupted authorization leaves a content-free intent that can be safely resumed", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-resume-")), project = join(root, "project"); await mkdir(project);
  const paths = craftPaths(join(root, "data"));
  let store = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"a".repeat(64)}`;
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task", session_id: "session", turn_id: "turn", source_digest: `sha256:${"b".repeat(64)}` };
    for (const member of ["memory", "knowledge"] as const) {
      const input = { scope, source_ref: source, authorization_epoch: "epoch", title: "条件", content: "仅授权后保存的内容", uncertainty: "待验证" };
      let checks = 0;
      await assert.rejects(saveInteractionCandidate(store, member, input, async () => "current", () => { if (++checks === 2) throw new Error("authorization changed"); }), /authorization changed/u);
      const kind = `${member}_interaction_candidate`;
      const pending = store.listScoped(kind, [{ kind: "project", id: scope }], 10)[0]!;
      assert.equal(pending.lifecycle, "pending_authorization");
      assert.equal(pending.content, undefined); assert.equal(pending.title, undefined);
      store.close(); store = await new CraftStore(paths).open({ ownerRecords: true, fileRecords: true });
      await assert.rejects(saveInteractionCandidate(store, member, input, async () => "changed"), /source/u);
      assert.equal(store.get(kind, String(pending.id)).lifecycle, "pending_authorization");
      const resumed = await saveInteractionCandidate(store, member, input, async () => "current");
      assert.equal(resumed.id, pending.id); assert.equal(resumed.version, Number(pending.version) + 1);
      assert.equal((await readInteractionCandidate(store, member, scope, String(resumed.id), async () => "current", () => "epoch")).content, input.content);
      assert.equal((await saveInteractionCandidate(store, member, input, async () => "current")).idempotent, true);
    }
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("project-scoped Memory and Knowledge candidates remain provisional and fail closed on source drift", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"a".repeat(64)}`;
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task-a", session_id: "session-a", turn_id: "turn-a", source_digest: `sha256:${"b".repeat(64)}` };
    let status = "current";
    const verify = async () => status;
    for (const member of ["memory", "knowledge"] as const) {
      const input = { scope, authorization_epoch: "epoch-one", source_ref: source, title: "适用条件", content: "这是待验证的项目认识。", uncertainty: "尚未独立验证" };
      const saved = await saveInteractionCandidate(store, member, input, verify);
      const repeated = await saveInteractionCandidate(store, member, input, verify);
      assert.equal(repeated.id, saved.id);
      assert.equal(repeated.idempotent, true);
      const read = await readInteractionCandidate(store, member, scope, String(saved.id), verify, () => "epoch-one");
      assert.equal(read.content, input.content);
      assert.match(String(read.markdown), /# 适用条件[\s\S]*尚未独立验证/u);
      assert.match(String(read.content_digest), /^sha256:[0-9a-f]{64}$/u);
      assert.deepEqual(read.source_ref, source);
      await assert.rejects(readInteractionCandidate(store, member, `project:${"f".repeat(64)}`, String(saved.id), verify, () => "epoch-one"), /scope|unavailable/iu);
      status = "changed";
      await assert.rejects(readInteractionCandidate(store, member, scope, String(saved.id), verify, () => "epoch-one"), /source/iu);
      await assert.rejects(saveInteractionCandidate(store, member, input, verify), /source/iu);
      status = "current";
      assert.throws(() => revokeInteractionCandidate(store, member, scope, String(saved.id), Number(saved.version) + 1, "失效"), /version/iu);
      const pendingRead = readInteractionCandidate(store, member, scope, String(saved.id), async () => {
        revokeInteractionCandidate(store, member, scope, String(saved.id), saved.version, "并发撤销");
        return "current";
      }, () => "epoch-one");
      await assert.rejects(pendingRead, /revoked|unavailable/iu);
      await assert.rejects(saveInteractionCandidate(store, member, input, verify), /revoked/iu);
    }
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("Knowledge candidates retain an exact Markdown reference to one reviewed project asset", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-related-")), project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"a".repeat(64)}`;
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task", session_id: "session", turn_id: "turn", source_digest: `sha256:${"b".repeat(64)}` };
    const related = { member: "knowledge", id: "claim-reviewed", version: 4, digest: `sha256:${"c".repeat(64)}`, summary_digest: `sha256:${"d".repeat(64)}`,
      scope: { kind: "project", id: scope }, status: "reviewed", title: "依赖升级验证" };
    const saved = await saveInteractionCandidate(store, "knowledge", { scope, authorization_epoch: "epoch", source_ref: source,
      title: "依赖升级验证", content: "依赖升级后需要核对锁文件。", uncertainty: "仍需验证", related_asset_refs: [related] }, async () => "current");
    const read = await readInteractionCandidate(store, "knowledge", scope, String(saved.id), async () => "current", () => "epoch");
    assert.deepEqual(read.related_asset_refs, [related]);
    const unverified: JsonObject = { ...related }; delete unverified.summary_digest;
    await assert.rejects(saveInteractionCandidate(store, "knowledge", { scope, authorization_epoch: "epoch", source_ref: source,
      title: "缺少摘要校验", content: "候选内容。", uncertainty: "仍需验证", related_asset_refs: [unverified] }, async () => "current"), /related assets are invalid/u);
    assert.match(String(read.markdown), /## 关联正式 Knowledge[\s\S]*claim-reviewed v4/u);
    await assert.rejects(saveInteractionCandidate(store, "knowledge", { scope, authorization_epoch: "epoch", source_ref: source,
      title: "越界", content: "不应保存", uncertainty: "待验证", related_asset_refs: [{ ...related, scope: { kind: "project", id: `project:${"f".repeat(64)}` } }] }, async () => "current"), /related asset scope is invalid/u);
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});


test("timed-out source verification cannot return a provisional body", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-deadline-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"a".repeat(64)}`;
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task-a", session_id: "session-a", turn_id: "turn-a", source_digest: `sha256:${"b".repeat(64)}` };
    const saved = await saveInteractionCandidate(store, "memory", { scope, source_ref: source, authorization_epoch: "epoch", title: "查询命中", content: "不应返回的正文", uncertainty: "待验证" }, async () => "current");
    let finish!: (value: string) => void;
    const stalled = new Promise<string>(resolve => { finish = resolve; });
    const budget = { deadline: Date.now() + 30, maxChecks: 1, checks: 0, partial: false };
    const items = await listInteractionCandidates(store, "memory", scope, "查询命中", async () => stalled, () => "epoch", 1, budget);
    assert.deepEqual(items, []); assert.equal(budget.partial, true); assert.equal(budget.checks, 1);
    finish("current"); await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(items, []);
    assert.equal(store.get("memory_interaction_candidate", String(saved.id)).lifecycle, "candidate");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("candidate discovery and revocation stay within the selected project and type", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-scope-"));
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const records: Array<{ scope: string; id: string }> = [];
    for (const [index, letter] of ["a", "b"].entries()) {
      const scope = `project:${letter.repeat(64)}`, project = join(root, `project-${index}`); await mkdir(project);
      store.create("scope_alias", `project-${index}`, { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
      const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: `task-${index}`, session_id: "session", turn_id: "turn", source_digest: `sha256:${"c".repeat(64)}` };
      const saved = await saveInteractionCandidate(store, "memory", { scope, source_ref: source, authorization_epoch: "epoch", title: "共同条件", content: `项目经验${index}`, uncertainty: "待验证" }, async () => "current");
      records.push({ scope, id: String(saved.id) });
    }
    const verify = async (_source: Record<string, unknown>, actualScope: string) => { assert.equal(actualScope, records[0]!.scope); return "current"; };
    const results = await listInteractionCandidates(store, "memory", records[0]!.scope, "共同条件", verify, () => "epoch");
    assert.deepEqual(results.map(item => item.id), [records[0]!.id]);
    assert.deepEqual(await listInteractionCandidates(store, "knowledge", records[0]!.scope, "共同条件", verify, () => "epoch"), []);
    const version = Number(results[0]!.version);
    assert.throws(() => revokeInteractionCandidate(store, "memory", records[1]!.scope, records[0]!.id, version, "过期"), /unavailable/iu);
    revokeInteractionCandidate(store, "memory", records[0]!.scope, records[0]!.id, version, "过期");
    assert.deepEqual(await listInteractionCandidates(store, "memory", records[0]!.scope, "共同条件", verify, () => "epoch"), []);
    assert.equal((await readInteractionCandidate(store, "memory", records[1]!.scope, records[1]!.id, async () => "current", () => "epoch")).content, "项目经验1");
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});

test("revocation blocks the same Host turn despite changed related sources or authorization generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-revoked-anchor-"));
  const project = join(root, "project"); await mkdir(project);
  const store = await new CraftStore(craftPaths(join(root, "data"))).open({ ownerRecords: true, fileRecords: true });
  try {
    const scope = `project:${"d".repeat(64)}`;
    store.create("scope_alias", "project", { status: "active", alias_kind: "path", alias: project, scope: { kind: "project", id: scope } });
    const source = { kind: "verified_host_archive", project_scope_id: scope, task_id: "task-current", session_id: "session", turn_id: "turn-current", source_digest: `sha256:${"e".repeat(64)}` };
    const related = { ...source, task_id: "task-previous", turn_id: "turn-previous", source_digest: `sha256:${"f".repeat(64)}` };
    for (const member of ["memory", "knowledge"] as const) {
      const input = { scope, source_ref: source, authorization_epoch: "epoch-one", title: "不可恢复", content: "待验证认识", uncertainty: "待验证" };
      const saved = await saveInteractionCandidate(store, member, input, async () => "current");
      revokeInteractionCandidate(store, member, scope, String(saved.id), saved.version, "内容不合适");
      await assert.rejects(saveInteractionCandidate(store, member, { ...input, authorization_epoch: "epoch-two", source_ref: { ...source, related_sources: [related] } }, async () => "current"), /revoked/iu);
      await assert.rejects(saveInteractionCandidate(store, member, { ...input, source_ref: { ...related, related_sources: [source] } }, async () => "current"), /revoked/iu);
      const independent = await saveInteractionCandidate(store, member, { ...input, source_ref: related }, async () => "current");
      assert.notEqual(independent.id, saved.id);
    }
  } finally { store.close(); await rm(root, { recursive: true, force: true }); }
});
