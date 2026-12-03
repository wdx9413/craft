import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureGlobalInsight, correctGlobalInsight } from "../../craft-capability/capability/craft-experience/global-insight.ts";
import { craftPaths } from "../core/infrastructure/paths.ts";
import { CraftStore } from "../core/infrastructure/store.ts";
import { CraftService } from "../core/service.ts";
import { McpServer } from "../core/mcp.ts";

const initial = { decision: "capture_global_insight", scope: "global:global", title: "Review timeout", applies_when: "Debugging timeout", insight: "Compare request timing first", uncertainty: "Depends on deployment", source_description: "User provided general experience" };

test("global insight enforces access, idempotency and version conflict", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-global-insight-check-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    assert.throws(() => captureGlobalInsight(store, { ...initial, title: "" }), /missing/u);
    const scoped = { ...initial, scope_envelope: { audience: { mode: "private", principal_ids: ["owner"] } } };
    assert.throws(() => captureGlobalInsight(store, scoped), /denied/u);
    const candidate = captureGlobalInsight(store, { ...scoped, principal_id: "owner" }).candidate as Record<string, unknown>;
    assert.equal(captureGlobalInsight(store, { ...scoped, principal_id: "owner" }).idempotent, true);
    const corrected = correctGlobalInsight(store, { ...initial, decision: "correct_global_insight", procedure_id: candidate.id, expected_version: candidate.version, principal_id: "owner" });
    assert.equal(corrected.corrected, true);
    assert.throws(() => captureGlobalInsight(store, { ...scoped, principal_id: "owner" }), /conflicts/u);
    const correction = { ...initial, decision: "correct_global_insight", procedure_id: candidate.id, expected_version: candidate.version };
    assert.throws(() => correctGlobalInsight(store, correction), /denied/u);
    assert.throws(() => correctGlobalInsight(store, { ...correction, principal_id: "owner", expected_version: 99 }), /stale/u);
    store.create("experience_procedure", "not-insight", { scope: "global:global", lifecycle: "candidate", routeable: false });
    assert.throws(() => correctGlobalInsight(store, { ...correction, principal_id: "owner", procedure_id: "not-insight" }), /Only an active/u);
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("global insight MCP capture correction revocation requires explicit scope", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-global-insight-mcp-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const service = await CraftService.open(store); const server = new McpServer(service, "component-experience");
    const call = async (name: string, args: Record<string, unknown>, error = false) => {
      const reply = await server.handle({ jsonrpc: "2.0", id: "test", method: "tools/call", params: { name, arguments: args } });
      const result = reply?.result as Record<string, unknown>; assert.equal(result.isError, error, JSON.stringify(reply));
      return result.structuredContent as Record<string, unknown>;
    };
    await call("craft_experience_runbook_capture", { ...initial, scope: "project:wrong" }, true);
    const candidate = (await call("craft_experience_runbook_capture", initial)).candidate as Record<string, unknown>;
    assert.equal(candidate.routeable, false); assert.equal(candidate.scope, "global:global");
    const corrected = (await call("craft_experience_insight_correct", { ...initial, decision: "correct_global_insight", procedure_id: candidate.id, expected_version: candidate.version })).candidate as Record<string, unknown>;
    await call("craft_experience_runbook_revoke", { procedure_id: candidate.id, expected_version: corrected.version, reason: "incorrect" }, true);
    await call("craft_experience_runbook_revoke", { decision: "revoke_global_insight", scope: "global:global", procedure_id: candidate.id, expected_version: corrected.version, reason: "incorrect" });
    assert.equal(store.get("experience_procedure", String(candidate.id)).lifecycle, "rolled_back");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test("global insight MCP rejects sensitive phone text without writing", async () => {
  const root = mkdtempSync(join(tmpdir(), "craft-global-sensitive-"));
  const store = await new CraftStore(craftPaths(root)).open();
  try {
    const service = await CraftService.open(store), server = new McpServer(service, "component-experience");
    const call = async (name: string, args: Record<string, unknown>, error: boolean) => {
      const reply = await server.handle({ jsonrpc: "2.0", id: "test", method: "tools/call", params: { name, arguments: args } });
      const result = reply?.result as Record<string, unknown>; assert.equal(result.isError, error); return result.structuredContent as Record<string, unknown>;
    };
    const sensitive = ["138", "0013", "8000"].join("");
    await call("craft_experience_runbook_capture", { ...initial, insight: sensitive }, true);
    assert.equal(store.list("experience_procedure", 10).length, 0);
    const candidate = (await call("craft_experience_runbook_capture", { ...initial, insight: "On 2026-11-28 compare 987654321 timing" }, false)).candidate as Record<string, unknown>;
    await call("craft_experience_insight_correct", { ...initial, decision: "correct_global_insight", procedure_id: candidate.id, expected_version: candidate.version, insight: sensitive }, true);
    assert.equal(store.get("experience_procedure", String(candidate.id)).version, candidate.version);
    const updated = (await call("craft_experience_insight_correct", { ...initial, decision: "correct_global_insight", procedure_id: candidate.id, expected_version: candidate.version }, false)).candidate as Record<string, unknown>;
    assert.equal(updated.correction_source, "caller_declared");
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
