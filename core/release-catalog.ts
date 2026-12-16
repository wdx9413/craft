import type { ProductDescriptor } from "craft-common-base/product-descriptor";
import { CRAFT_RELEASE_VERSION } from "./version.ts";

/**
 * Craft's product catalog, derived from one PRODUCTS table.
 *
 * The ProductDescriptor type has one canonical copy in craft-common-base; this
 * module only supplies Craft's concrete product instances. All tables below
 * are derived from PRODUCTS so a new product cannot be added in one place and
 * forgotten in another (the root cause ADR-0052 names).
 */
export type { ProductDescriptor } from "craft-common-base/product-descriptor";

const PRODUCT_NAMES = [
  "craft", "craft-context", "craft-datasec", "craft-usage", "craft-super-code",
  "craft-knowledge", "craft-memory", "craft-experience", "craft-codebase", "craft-notes",
  "craft-eval", "craft-runtime",
] as const;
export type ProductName = (typeof PRODUCT_NAMES)[number];

const PRODUCTS: readonly ProductDescriptor[] = [
  { name: "craft", surface: "full", category: "Productivity", external_marketplace: false },
  { name: "craft-context", surface: "component-context-agent", hookMember: "context", category: "Developer Tools", external_marketplace: true },
  { name: "craft-datasec", surface: "standalone-hooks", category: "Developer Tools", external_marketplace: true },
  { name: "craft-usage", surface: "standalone-mcp", category: "Developer Tools", external_marketplace: true },
  { name: "craft-super-code", surface: "skill-pack", category: "Developer Tools", external_marketplace: true, source_only: true },
  { name: "craft-knowledge", surface: "component-knowledge-daily", hookMember: "knowledge", category: "Developer Tools", external_marketplace: false },
  { name: "craft-memory", surface: "component-memory-daily", hookMember: "memory", category: "Developer Tools", external_marketplace: false },
  { name: "craft-experience", surface: "component-experience-daily", hookMember: "experience", category: "Developer Tools", external_marketplace: false },
  { name: "craft-codebase", surface: "component-codebase", category: "Developer Tools", external_marketplace: false },
  { name: "craft-notes", surface: "component-notes-owned", category: "Productivity", external_marketplace: false },
  { name: "craft-eval", surface: "component-eval-owned", category: "Developer Tools", external_marketplace: false },
  { name: "craft-runtime", surface: "component-runtime-owned", category: "Developer Tools", external_marketplace: false },
] ;

export type ReleaseProduct = ProductDescriptor;

/** All products, in dependency order. Every other table below is derived from this one. */
export function allReleaseProducts(): readonly ProductDescriptor[] { return PRODUCTS; }

export const RELEASE_PRODUCTS: readonly ProductDescriptor[] = PRODUCTS.filter(
  (product) => product.surface !== "standalone-hooks" && product.surface !== "standalone-mcp" && !product.source_only,
);
export const INDEPENDENT_HOOK_PRODUCTS: readonly ProductDescriptor[] = PRODUCTS.filter((product) => product.surface === "standalone-hooks");
export const INDEPENDENT_MCP_PRODUCTS: readonly ProductDescriptor[] = PRODUCTS.filter((product) => product.surface === "standalone-mcp");
export const SOURCE_ONLY_PRODUCTS: readonly ProductDescriptor[] = PRODUCTS.filter((product) => product.source_only === true);

/** Compatibility data may be migrated once, but is never an installable product. */
export const RETIRED_PUBLIC_PRODUCTS = ["craft-quality", "craft-capability", "craft-skill-quality"] as const;
export const RETIRED_MCP_PREFIXES = ["craft_workflow_evolution_", "craft_workflow_dag_"] as const;

export function releaseProduct(name: string): ProductDescriptor | undefined {
  return PRODUCTS.find((product) => product.name === name);
}

export function releaseProductNames(): string[] { return PRODUCTS.map((product) => product.name); }
export function externalMarketplaceProducts(): readonly ProductDescriptor[] { return PRODUCTS.filter((product) => product.external_marketplace); }
export function externalDistributionContract(): { version: string; products: Array<Record<string, unknown>> } {
  return { version: CRAFT_RELEASE_VERSION, products: externalMarketplaceProducts().map((product) => ({ name: product.name, surface: product.surface, hook_member: product.hookMember ?? null, category: product.category, ...(product.version ? { version: product.version } : {}), ...(product.source_only ? { source_only: true } : {}) })) };
}

/** Every release product version is the single runtime release version. */
export function releaseProductVersion(_product: ProductDescriptor): string { return CRAFT_RELEASE_VERSION; }

export function releaseManifest(): { version: string; plugins: Array<Record<string, unknown>> } {
  return {
    version: CRAFT_RELEASE_VERSION,
    plugins: PRODUCTS.map((product) => ({
      name: product.name,
      source: { source: "local", path: `./plugins/${product.name}` },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: product.category,
    })),
  };
}
