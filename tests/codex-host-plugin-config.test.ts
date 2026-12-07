import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("packaged Codex Context MCP opts into the Codex CLI Host for learning", async () => {
  const codexManifest = JSON.parse(await readFile(join(root, "plugins/craft-context/.codex-plugin/plugin.json"), "utf8")) as { mcpServers?: unknown };
  assert.equal(codexManifest.mcpServers, "./.mcp.json");
  for (const path of ["plugins/craft-context/mcp.json", "plugins/craft-context/.mcp.json"]) {
    const manifest = JSON.parse(await readFile(join(root, path), "utf8")) as { mcpServers?: Record<string, { env?: Record<string, string> }> };
    assert.equal(manifest.mcpServers?.["craft-context"]?.env?.CRAFT_LEARNING_MODEL_HOST, "codex-cli", `${path} must preserve the Host opt-in`);
  }
});

test("Codex Context Stop allows bounded completion of all three members", async () => {
  const manifest = JSON.parse(await readFile(join(root, "plugins/craft-context/hooks/codex-hooks.json"), "utf8")) as {
    hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ timeout: number }> }>>;
  };
  // Stop must outlast the measured 7s finalization; PostToolUse must fit the
  // measured 4.7s cold service open. A 3s ceiling killed legitimate signals
  // before any watchdog could finalize them.
  assert.equal(manifest.hooks.Stop?.[0]?.hooks[0]?.timeout, 10);
  assert.equal(manifest.hooks.PostToolUse?.[0]?.hooks[0]?.timeout, 10);
  assert.match(manifest.hooks.PostToolUse?.[0]?.matcher ?? "", /\^mcp__\.\*\$/u);
  assert.equal(manifest.hooks.UserPromptSubmit?.[0]?.hooks[0]?.timeout, 20);
  const experience = JSON.parse(await readFile(join(root, "plugins/craft-experience/hooks/codex-hooks.json"), "utf8")) as {
    hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ timeout: number }> }>>;
  };
  assert.match(experience.hooks.PostToolUse?.[0]?.matcher ?? "", /\^mcp__\.\*\$/u);
});

test("packaged Claude Context MCP opts into Claude Code for learning", async () => {
  const manifest = JSON.parse(await readFile(join(root, "plugins/craft-context/.claude-plugin/plugin.json"), "utf8")) as {
    mcpServers: Record<string, { env?: Record<string, string> }>;
  };
  assert.equal(manifest.mcpServers["craft-context"]?.env?.CRAFT_LEARNING_MODEL_HOST, "claude-code");
});
