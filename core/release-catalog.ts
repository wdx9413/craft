import { CRAFT_RELEASE_VERSION } from "./version.ts";

/**
 * The only release-time description of an installable Craft product.
 *
 * Runtime capabilities are deliberately not listed here: a product is a
 * distribution projection, while a Capability becomes a Tool only after it
 * passes activation and Policy.  Keeping the two catalogs separate prevents a
 * new internal kernel from accidentally becoming a public install surface.
 */
export type ReleaseProduct = {
  readonly name: "craft" | "craft-context" | "craft-datasec" | "craft-usage" | "craft-super-code" | "craft-knowledge" | "craft-memory" | "craft-experience" | "craft-codebase" | "craft-notes" | "craft-eval" | "craft-runtime";
  readonly surface: "full" | "component-context-complete" | "component-context-agent" | "standalone-hooks" | "standalone-mcp" | "skill-pack" | "component-knowledge-daily" | "component-memory-daily" | "component-experience-daily" | "component-codebase" | "component-notes-owned" | "component-eval-owned" | "component-runtime-owned";
  readonly version?: string;
  readonly hookMember?: "context" | "knowledge" | "memory" | "experience";
  readonly category: "Productivity" | "Developer Tools";
  readonly external_marketplace: boolean;
  /** Source-only products have no compiled bundle or component build-input metadata. */
  readonly source_only?: boolean;
};

export const RELEASE_PRODUCTS: readonly ReleaseProduct[] = [
  { name: "craft", surface: "full", category: "Productivity", external_marketplace: false },
  { name: "craft-context", version: "0.22.12", surface: "component-context-agent", hookMember: "context", category: "Developer Tools", external_marketplace: true },
  { name: "craft-knowledge", version: "0.13.1", surface: "component-knowledge-daily", hookMember: "knowledge", category: "Developer Tools", external_marketplace: false },
  { name: "craft-memory", version: "0.13.1", surface: "component-memory-daily", hookMember: "memory", category: "Developer Tools", external_marketplace: false },
  { name: "craft-experience", version: "0.13.1", surface: "component-experience-daily", hookMember: "experience", category: "Developer Tools", external_marketplace: false },
  { name: "craft-codebase", version: "0.13.1", surface: "component-codebase", category: "Developer Tools", external_marketplace: false },
  { name: "craft-notes", version: "0.1.1", surface: "component-notes-owned", category: "Productivity", external_marketplace: false },
  { name: "craft-eval", version: "0.1.1", surface: "component-eval-owned", category: "Developer Tools", external_marketplace: false },
  { name: "craft-runtime", version: "0.1.1", surface: "component-runtime-owned", category: "Developer Tools", external_marketplace: false },
];

/** Independent hook-only products never enter the MCP/Context packer or runtime. */
export const INDEPENDENT_HOOK_PRODUCTS: readonly ReleaseProduct[] = [
  { name: "craft-datasec", surface: "standalone-hooks", version: "0.2.3", category: "Developer Tools", external_marketplace: true },
];

/**
 * Independent MCP-only products ship their own stdio MCP server bundle instead
 * of the shared `craft-mcp.cjs` runtime: they never open the Craft store.
 */
export const INDEPENDENT_MCP_PRODUCTS: readonly ReleaseProduct[] = [
  { name: "craft-usage", surface: "standalone-mcp", version: "0.1.2", category: "Developer Tools", external_marketplace: true },
];

/**
 * Source-only products are skill/command packs copied from their owning
 * repository. They have no compiled bundle, so they are not part of
 * `RELEASE_PRODUCTS` (the MCP packer) and carry no build-input metadata.
 */
export const SOURCE_ONLY_PRODUCTS: readonly ReleaseProduct[] = [
  { name: "craft-super-code", surface: "skill-pack", version: "0.4.0", category: "Developer Tools", external_marketplace: true, source_only: true },
];
export function allReleaseProducts(): readonly ReleaseProduct[] { return [...RELEASE_PRODUCTS, ...INDEPENDENT_HOOK_PRODUCTS, ...INDEPENDENT_MCP_PRODUCTS, ...SOURCE_ONLY_PRODUCTS]; }

/** Compatibility data may be migrated once, but is never an installable product. */
export const RETIRED_PUBLIC_PRODUCTS = ["craft-quality", "craft-capability", "craft-skill-quality"] as const;
export const RETIRED_MCP_PREFIXES = ["craft_workflow_evolution_", "craft_workflow_dag_"] as const;

export function releaseProduct(name: string): ReleaseProduct | undefined {
  return allReleaseProducts().find((product) => product.name === name);
}

export function releaseProductNames(): string[] { return allReleaseProducts().map((product) => product.name); }
export function externalMarketplaceProducts(): readonly ReleaseProduct[] { return allReleaseProducts().filter((product) => product.external_marketplace); }
export function externalDistributionContract(): { version: string; products: Array<Record<string, unknown>> } {
  return { version: CRAFT_RELEASE_VERSION, products: externalMarketplaceProducts().map((product) => ({ name: product.name, surface: product.surface, hook_member: product.hookMember ?? null, category: product.category, ...(product.version ? { version: product.version } : {}), ...(product.source_only ? { source_only: true } : {}) })) };
}

export function releaseProductVersion(product: ReleaseProduct): string { return product.version ?? CRAFT_RELEASE_VERSION; }

export function releaseManifest(): { version: string; plugins: Array<Record<string, unknown>> } {
  return {
    version: CRAFT_RELEASE_VERSION,
    plugins: allReleaseProducts().map((product) => ({
      name: product.name,
      source: { source: "local", path: `./plugins/${product.name}` },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: product.category,
    })),
  };
}
