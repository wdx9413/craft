import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject } from "../core/infrastructure/store.ts";
import { stableDigest } from "../core/digest.ts";
import { mintEvolutionProjectBinding, interactionEnrollmentEpoch } from "../core/evolution-project-binding.ts";
import { saveInteractionCandidate } from "../core/interaction-candidates.ts";
import { openCapabilityService } from "../core/interfaces/mcp/runtime.ts";
import { McpServer } from "../core/mcp.ts";
import { openOwnedLearningClients } from "../deploy/experience-learning/owned-client.ts";
import { loadInsightDataSecurityPolicy } from "../deploy/experience-learning/insight-data-security.ts";

test("MCP candidate tools isolate projects, reject stale sources and enforce policy changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "craft-interaction-mcp-"));
  const rules = join(root, "rules.json");
  await writeFile(rules, JSON.stringify([{ name: "marker", pattern: "RESTRICTED_MARKER" }]));
  const env = { ...process.env, CRAFT_DATA_DIR: join(root, "data"), CRAFT_DATASEC_RULES: rules };
  const context = await openCapabilityService("context", env);
  const memory = await openCapabilityService("memory", env);
  const knowledge = await openCapabilityService("knowledge", env);
  const experience = await openCapabilityService("experience", env);
  let composed: Awaited<ReturnType<typeof openCapabilityService>> | undefined;
  let clients: Awaited<ReturnType<typeof openOwnedLearningClients>> | undefined;
  try {
    const scopes = ["a", "b"].map(letter => ({ kind: "project" as const, id: `project:${letter.repeat(64)}` }));
    const bindings: string[] = [], roots: string[] = [];
    for (const [index, scope] of scopes.entries()) {
      const project = join(root, `project-${index}`); await mkdir(project); roots.push(project);
      context.store.create("scope_alias", `project-${index}`, { status: "active", alias_kind: "path", alias: project, alias_digest: stableDigest(project), scope });
      bindings.push(mintEvolutionProjectBinding(context.store, { host: "codex", session_id: `s-${index}`, turn_id: "t", project_root: project, scope }));
      context.store.prepareLearningEnrollmentAuthority(scope.id);
    }
    memory.store.setProjectAliasSource(context.store); knowledge.store.setProjectAliasSource(context.store);
    const ids: Record<string, string[]> = { memory: [], knowledge: [] };
    const versions: Record<string, number[]> = { memory: [], knowledge: [] };
    for (const member of ["memory", "knowledge"] as const) for (const [index, scope] of scopes.entries()) {
      const source = { kind: "verified_host_archive", project_scope_id: scope.id, task_id: `missing-${index}`, session_id: `s-${index}`, turn_id: "t", source_digest: `sha256:${"c".repeat(64)}` };
      const owner = member === "memory" ? memory.store : knowledge.store;
      const saved = await saveInteractionCandidate(owner, member, { scope: scope.id, source_ref: source, authorization_epoch: interactionEnrollmentEpoch(context.store, scope.id),
        title: "合成候选", content: `不应跨项目暴露${index}`, uncertainty: "待验证" }, async () => "current");
      ids[member]!.push(String(saved.id)); versions[member]!.push(Number(saved.version));
    }
    composed = await openCapabilityService("context", env);
    const server = new McpServer(composed.service, "component-context-complete");
    const call = async (name: string, args: JsonObject) => {
      const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      return (reply?.result ?? { isError: true }) as JsonObject;
    };
    const authority = await call("craft_context_interaction_authority_status", { project_binding: bindings[0] });
    assert.notEqual(authority.isError, true, JSON.stringify(authority));
    assert.equal(((authority.structuredContent as JsonObject).authority as JsonObject).status, "ready");
    assert.equal((await call("craft_context_interaction_authority_status", {})).isError, true);
    assert.equal((await call("craft_context_interaction_authority_resolve", { project_binding: bindings[0], revision: "invalid", decision: "accept_current_project_authorization" })).isError, true);
    assert.equal((await call("craft_context_interaction_authority_resolve", { project_binding: bindings[0], revision: "00000000-0000-0000-0000-000000000000", decision: "unapproved" })).isError, true);
    const interleaved = await context.store.withLearningEnrollmentAuthority(scopes[0]!.id, async () => {
      const request = { name: "craft_memory_interaction_candidate_revoke", arguments: { project_binding: bindings[0], candidate_id: ids.memory![0], expected_version: versions.memory![0], reason: "测试并发" } };
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
        import { openCapabilityService } from "./core/interfaces/mcp/runtime.ts";
        import { McpServer } from "./core/mcp.ts";
        let input = ""; for await (const chunk of process.stdin) input += chunk;
        const runtime = await openCapabilityService("context", process.env);
        try { const reply = await new McpServer(runtime.service, "component-context-complete").handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: JSON.parse(input) }); process.stdout.write(JSON.stringify(reply)); }
        finally { runtime.close(); }
      `], { cwd: process.cwd(), env, stdio: ["pipe", "pipe", "pipe"] });
      let output = "", errors = "";
      child.stdout.on("data", chunk => { output += String(chunk); }); child.stderr.on("data", chunk => { errors += String(chunk); });
      const closed = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", code => resolve(code)); });
      child.stdin.end(JSON.stringify(request));
      assert.equal(await closed, 0, errors);
      return JSON.parse(output) as JsonObject;
    });
    assert.equal((interleaved.result as JsonObject).isError, true);
    assert.equal(memory.store.get("memory_interaction_candidate", ids.memory![0]!).lifecycle, "candidate");
    for (const member of ["memory", "knowledge"] as const) {
      assert.equal((await call(`craft_${member}_interaction_candidate_get`, { candidate_id: ids[member]![0] })).isError, true);
      assert.equal((await call(`craft_${member}_interaction_candidate_get`, { candidate_id: ids[member]![1], project_binding: bindings[0] })).isError, true);
      assert.equal((await call(`craft_${member}_interaction_candidate_get`, { candidate_id: ids[member]![0], project_binding: bindings[0] })).isError, true);
      const listed = await call(`craft_${member}_interaction_candidate_list`, { project_binding: bindings[0], query: "合成候选" });
      assert.deepEqual((listed.structuredContent as JsonObject).candidates, []);
      const wrong = await call(`craft_${member}_interaction_candidate_revoke`, { project_binding: bindings[0], candidate_id: ids[member]![1], expected_version: versions[member]![1], reason: "测试" });
      assert.equal(wrong.isError, true);
      const revoked = await call(`craft_${member}_interaction_candidate_revoke`, { project_binding: bindings[0], candidate_id: ids[member]![0], expected_version: versions[member]![0], reason: "测试" });
      assert.notEqual(revoked.isError, true, JSON.stringify(revoked));
      assert.equal((await call(`craft_${member}_interaction_candidate_get`, { candidate_id: ids[member]![0], project_binding: bindings[0] })).isError, true);
    }
    const enrollment = context.store.list("context_learning_enrollment", 1, item => (item.scope as JsonObject | undefined)?.id === scopes[0]!.id)[0]!;
    const disabled = context.store.save("context_learning_enrollment", String(enrollment.id), { ...enrollment, status: "disabled" });
    for (const member of ["memory", "knowledge"] as const) {
      const unavailable = await call(`craft_${member}_interaction_candidate_list`, { project_binding: bindings[0], query: "合成候选" });
      assert.equal(unavailable.isError, true);
    }
    context.store.save("context_learning_enrollment", String(disabled.id), { ...disabled, status: "active" });
    for (const member of ["memory", "knowledge"] as const) {
      const restored = await call(`craft_${member}_interaction_candidate_list`, { project_binding: bindings[0], query: "合成候选" });
      assert.notEqual(restored.isError, true, JSON.stringify(restored));
      assert.deepEqual((restored.structuredContent as JsonObject).candidates, []);
    }
    clients = await openOwnedLearningClients(env);
    const policy = loadInsightDataSecurityPolicy(env)!;
    const generation = interactionEnrollmentEpoch(context.store, scopes[0]!.id);
    await writeFile(rules, JSON.stringify([{ name: "changed", pattern: "DIFFERENT_MARKER" }]));
    for (const member of ["memory", "knowledge"]) await assert.rejects(clients.experience.call("craft_interaction_candidate_capture_internal", { member, scope: scopes[0]!.id,
      generation, policy_digest: policy.digest, source_ref: {}, title: "title", content: "content", uncertainty: "unknown" }), /InsightDataSecPolicyUnavailable/u);
    const failedAuthority = join(roots[1]!, ".craft_data", "memory", "interaction-authority.sqlite");
    await rename(failedAuthority, `${failedAuthority}.fixture`);
    await writeFile(failedAuthority, "invalid sqlite fixture");
    const projects = await clients.experience.call("craft_experience_insight_projects_internal");
    assert.equal(projects.unavailable_projects, 1);
    assert.deepEqual((projects.scopes as JsonObject[]).map(item => item.id), [scopes[0]!.id]);
  } finally {
    clients?.close(); composed?.close(); experience.close(); knowledge.close(); memory.close(); context.close();
    await rm(root, { recursive: true, force: true });
  }
});
