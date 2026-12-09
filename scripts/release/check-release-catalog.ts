import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RELEASE_PRODUCTS, INDEPENDENT_HOOK_PRODUCTS, INDEPENDENT_MCP_PRODUCTS, RETIRED_MCP_PREFIXES, RETIRED_PUBLIC_PRODUCTS, allReleaseProducts, externalDistributionContract, externalMarketplaceProducts, releaseManifest, releaseProductVersion } from "../../core/release-catalog.ts";
import { CRAFT_RELEASE_VERSION } from "../../core/version.ts";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
assert.deepEqual(JSON.parse(await readFile(join(root, "distribution-contract.json"), "utf8")), externalDistributionContract(), "distribution contract must be generated from ReleaseCatalog");
assert.deepEqual(externalMarketplaceProducts().map(product => product.name), ["craft-context", "craft-datasec", "craft-usage", "craft-super-code", "craft-codebase"], "external products include independent Datasec hooks, Usage MCP, the Super Code skill pack, and the standalone Codebase SPA");
for (const path of ["marketplace.json", ".agents/plugins/marketplace.json"]) {
  const actual = JSON.parse(await readFile(join(root, path), "utf8")) as { version?: string; plugins?: Array<{ name?: string; source?: { path?: string } }> };
  assert.equal(actual.version, CRAFT_RELEASE_VERSION, `${path} release mismatch`);
  assert.deepEqual(actual.plugins, releaseManifest().plugins, `${path} must be generated from ReleaseCatalog`);
}
for (const product of RELEASE_PRODUCTS) {
  const rootPath = join(root, "plugins", product.name);
  const codex = JSON.parse(await readFile(join(rootPath, ".codex-plugin", "plugin.json"), "utf8")) as { name?: string; version?: string; hooks?: string };
  assert.equal(codex.name, product.name); assert.equal(codex.version, releaseProductVersion(product));
  await access(join(rootPath, ".mcp.json")); await access(join(rootPath, "dist", "plugin", "craft-mcp.cjs"));
  if (product.hookMember) assert.equal(codex.hooks, "./hooks/codex-hooks.json", `${product.name} must retain its Codex Hook bridge`);
  if (product.name !== "craft") {
    const claude = JSON.parse(await readFile(join(rootPath, ".claude-plugin", "plugin.json"), "utf8")) as { name?: string; version?: string; hooks?: string };
    assert.equal(claude.name, product.name); assert.equal(claude.version, releaseProductVersion(product));
    if (product.hookMember) assert.equal(claude.hooks, "./hooks/hooks.json");
    else assert.equal(claude.hooks, undefined, `${product.name} must not install an automatic Hook`);
  }
}
const claudeMarket = JSON.parse(await readFile(join(root, ".claude-plugin", "marketplace.json"), "utf8"));
assert.deepEqual(claudeMarket.plugins.map((item: { name: string }) => item.name), allReleaseProducts().map(product => product.name), "Claude marketplace must match ReleaseCatalog");
for (const product of INDEPENDENT_HOOK_PRODUCTS) {
  for (const host of ["claude", "codex"]) {
    const path = join(root, "plugins", product.name);
    const manifest = JSON.parse(await readFile(join(path, `.${host}-plugin/plugin.json`), "utf8"));
    assert.equal(manifest.version, releaseProductVersion(product));
    assert.equal(manifest.mcpServers, undefined, "Datasec must not load an MCP runtime");
    await access(join(path, manifest.hooks));
    await access(join(path, "dist/hook.mjs"));
  }
}
for (const product of INDEPENDENT_MCP_PRODUCTS) {
  const path = join(root, "plugins", product.name);
  for (const host of ["claude", "codex"]) {
    const manifest = JSON.parse(await readFile(join(path, `.${host}-plugin/plugin.json`), "utf8")) as { name?: string; version?: string; hooks?: string };
    assert.equal(manifest.name, product.name);
    assert.equal(manifest.version, releaseProductVersion(product));
    assert.equal(manifest.hooks, undefined, `${product.name} is MCP-only and must not install hooks`);
  }
  await access(join(path, ".mcp.json"));
  await access(join(path, "dist", "plugin", `${product.name}.cjs`));
}
const server = await readFile(join(root, "core", "interfaces", "mcp-server.ts"), "utf8");
for (const prefix of RETIRED_MCP_PREFIXES) assert(!server.includes(`tool("${prefix}`), `${prefix} must not be public`);
for (const product of RETIRED_PUBLIC_PRODUCTS) {
  const marketplace = JSON.stringify(releaseManifest());
  assert(!marketplace.includes(`\"${product}\"`), `${product} must not be released as a public product`);
}
process.stdout.write(`Release catalog is aligned at ${CRAFT_RELEASE_VERSION}.\n`);
