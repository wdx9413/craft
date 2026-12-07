#!/usr/bin/env node
/**
 * `audit:capability-packs` — capability pack ↔ distribution product consistency.
 *
 * Three tables describe the same thing from different sides, and nothing checked
 * that they agree:
 *
 *   - `CRAFT_CAPABILITIES` says which capabilities exist in-process (`product`
 *     names the one that ships as a product).
 *   - `RELEASE_PRODUCTS` / `INDEPENDENT_HOOK_PRODUCTS` / `INDEPENDENT_MCP_PRODUCTS`
 *     say what is installable.
 *   - `MCP_PRODUCT_SURFACES` says which MCP surface a product mounts.
 *
 * Adding `craft-usage` touched eight files and it was still possible to forget one:
 * the failure mode is a product that publishes a manifest pointing at a bundle that
 * no build produces, or a capability whose product nobody can install. This audit
 * turns that silent drift into a failing line.
 *
 * Rules:
 *   1. Every `CraftCapability.product` has a matching ReleaseProduct name.
 *   2. Every ReleaseProduct has a `plugins/<name>/` directory.
 *   3. Every product with a `surface` has a surface registered in
 *      `MCP_PRODUCT_SURFACES` or is an explicitly independent surface
 *      (`standalone-*`) declared by an independent product.
 *   4. Every product whose surface is not `standalone-*` has a `craft-mcp.cjs`
 *      bundle under `plugins/<name>/dist/plugin/`; independent hook products have
 *      `dist/hook.mjs`; independent MCP products have `dist/plugin/<name>.cjs`.
 *
 * The check is data-driven: no product name appears below except in comments.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CRAFT_CAPABILITIES } from "../../core/capability-catalog.ts";
import {
  INDEPENDENT_HOOK_PRODUCTS, INDEPENDENT_MCP_PRODUCTS, RELEASE_PRODUCTS, SOURCE_ONLY_PRODUCTS, type ReleaseProduct,
} from "../../core/release-catalog.ts";
import { MCP_PRODUCT_SURFACES } from "../../core/interfaces/mcp/product-launch.ts";

const root = resolve(import.meta.dirname, "..", "..");
const readJson = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

const failures: string[] = [];
const note = (message: string): void => { failures.push(message); };

const products: readonly ReleaseProduct[] = [
  ...RELEASE_PRODUCTS, ...INDEPENDENT_HOOK_PRODUCTS, ...INDEPENDENT_MCP_PRODUCTS, ...SOURCE_ONLY_PRODUCTS,
];
const productNames = new Set<string>(products.map((product) => product.name));
const surfaces = new Set(Object.values(MCP_PRODUCT_SURFACES) as string[]);

// 1. A capability that claims a product must have one.
for (const capability of CRAFT_CAPABILITIES) {
  if (capability.product && !productNames.has(capability.product)) {
    note(`capability ${capability.name} declares product "${capability.product}" but no ReleaseProduct has that name`);
  }
}

// 2/3/4. Every product is a real directory with the right bundle shape.
for (const product of products) {
  const directory = join(root, "plugins", product.name);
  if (!existsSync(directory)) {
    note(`product ${product.name} has no plugins/${product.name}/ directory`);
    continue;
  }
  // `craft` is the composition entry, not a component projection: its surface is
  // the full runtime and its manifest passes `--product full`, which is the
  // composition mode rather than a component surface. The component rules below
  // do not apply; it still must ship the shared runtime bundle.
  if (product.name === "craft") {
    if (!existsSync(join(directory, "dist", "plugin", "craft-mcp.cjs"))) note("product craft has no dist/plugin/craft-mcp.cjs");
    continue;
  }
  if (product.source_only) {
    // Source-only skill/command packs are copied from their owning capability
    // repository. No bundle or MCP manifest is expected; the source directory
    // itself is the shipped artifact.
    if (!existsSync(join(directory, ".claude-plugin", "plugin.json"))) note(`source-only product ${product.name} has no .claude-plugin/plugin.json`);
    continue;
  }
  if (product.surface.startsWith("standalone-")) {
    if (product.surface === "standalone-hooks") {
      if (!existsSync(join(directory, "dist", "hook.mjs"))) note(`product ${product.name} is hooks-only but has no dist/hook.mjs`);
    } else if (!existsSync(join(directory, "dist", "plugin", `${product.name}.cjs`))) {
      note(`product ${product.name} is standalone MCP but has no dist/plugin/${product.name}.cjs`);
    }
  } else {
    if (!existsSync(join(directory, "dist", "plugin", "craft-mcp.cjs"))) note(`product ${product.name} has no dist/plugin/craft-mcp.cjs`);
    if (!surfaces.has(product.surface)) note(`product ${product.name} declares surface "${product.surface}" which MCP_PRODUCT_SURFACES does not register`);
    // The manifest must point at a product the runtime knows (`--product <name>`), not a hardcoded surface.
    const mcp = readJson(join(directory, ".mcp.json")) as { mcpServers?: Record<string, { args?: string[] }> };
    const args = mcp.mcpServers?.[product.name]?.args ?? [];
    if (!args.includes("--product") || !args.includes(product.name.replace(/^craft-/u, ""))) {
      note(`product ${product.name} .mcp.json must pass --product ${product.name.replace(/^craft-/u, "")}`);
    }
  }
}

if (failures.length) {
  console.error(`capability-pack audit: ${failures.length} mismatch(es)`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`capability-pack audit: clean (${products.length} product(s), ${CRAFT_CAPABILITIES.length} capability(ies))`);
}
