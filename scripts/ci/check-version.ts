import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { RELEASE_PRODUCTS, releaseProductVersion } from "../../core/release-catalog.ts";
import { skillVersionNotAhead } from "./skill-release-compatibility.ts";

/**
 * One release version, enforced.
 *
 * package.json is the source of truth; every consumer that has to agree with it
 * is checked here rather than by convention, because a manifest that silently
 * disagrees produces an adapter that installs and then reports the wrong
 * version. Adapters were previously unmanaged and drifted.
 */
const root = resolve(import.meta.dirname, "..", "..");

async function json(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(resolve(root, path), "utf8")) as Record<string, unknown>;
}

async function jsonAt(base: string, path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(resolve(base, path), "utf8")) as Record<string, unknown>;
}

const packageVersion = (await json("package.json")).version;
if (typeof packageVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(packageVersion)) {
  throw new Error("package.json must provide a semantic version as the release source of truth");
}

for (const product of RELEASE_PRODUCTS) {
  const path = `plugins/${product.name}/.codex-plugin/plugin.json`;
  const manifestVersion = (await json(path)).version;
  const expectedVersion = releaseProductVersion(product);
  if (manifestVersion !== expectedVersion) throw new Error(`${path} version ${String(manifestVersion)} differs from release product ${expectedVersion}`);
}

for (const path of [".claude-plugin/plugin.json", "adapters/workbuddy-expert/.codebuddy-plugin/plugin.json", "adapters/workbuddy-connector/connector-meta.json",
  "adapters/deepseek-harness/package.json"]) {
  const manifestVersion = (await json(path)).version;
  if (manifestVersion !== packageVersion) throw new Error(`${path} version ${String(manifestVersion)} differs from package.json ${packageVersion}`);
}

for (const product of RELEASE_PRODUCTS.filter((product) => product.hookMember)) {
  const path = `plugins/${product.name}/.claude-plugin/plugin.json`;
  const manifestVersion = (await json(path)).version;
  const expectedVersion = releaseProductVersion(product);
  if (manifestVersion !== expectedVersion) throw new Error(`${path} version ${String(manifestVersion)} differs from release product ${expectedVersion}`);
}

const versionSource = await readFile(resolve(root, "core/version.ts"), "utf8");
const match = versionSource.match(/CRAFT_RELEASE_VERSION = "([^"]+)"/u);
if (match?.[1] !== packageVersion) throw new Error(`core/version.ts CRAFT_RELEASE_VERSION differs from package.json ${packageVersion}`);

for (const path of ["adapters/deepseek-harness/package.json"]) {
  const component = await json(path);
  if (component.version !== packageVersion) throw new Error(`${path} version ${String(component.version)} differs from package.json ${packageVersion}`);
  const peers = (component.peerDependencies ?? {}) as Record<string, unknown>;
  const dependencies = (component.dependencies ?? {}) as Record<string, unknown>;
  if (peers["craft"] !== undefined || dependencies["craft"] !== undefined) throw new Error(`${path} must not depend on craft`);
  for (const [name, version] of Object.entries(dependencies)) {
    if (name.startsWith("craft-common-") && version !== packageVersion) throw new Error(`${path} ${name} dependency differs from package.json ${packageVersion}`);
  }
}

for (const path of ["README.md", "README.en.md"]) {
  const readme = await readFile(resolve(root, path), "utf8");
  const releaseLine = readme.split(/\r?\n/u).find((line) => /(?:当前(?:发布|代码)版本|Current (?:release|code version))/u.test(line));
  if (!releaseLine?.includes(`v${packageVersion}`)) {
    throw new Error(`${path} must expose the current release v${packageVersion}`);
  }
}

// An unchanged adapter Skill retains its own version; it cannot be newer than its Runtime.
for (const path of ["adapters/workbuddy-expert/skills/craft-route/SKILL.md",
  "adapters/workbuddy-connector/skills/craft-route/SKILL.md",
  "adapters/trae-work/skills/craft-route/SKILL.md"]) {
  const skill = await readFile(resolve(root, path), "utf8");
  const quoted = skill.match(/(?:\bv|version:\s*)(\d+\.\d+\.\d+)\b/u);
  if (quoted && !skillVersionNotAhead(quoted[1]!, packageVersion)) {
    throw new Error(`${path} quotes a Skill version v${quoted[1]} outside Runtime ${packageVersion}`);
  }
}

/**
 * The Marketplace and Craft Runtime have separate release cadences. Validate
 * the Marketplace's own manifests against its release record without forcing
 * its extension version to equal the npm Runtime package version.
 */
const marketplaceRoot = resolve(root, "..", "craft-marketplace");
const marketplaceReleasePath = resolve(marketplaceRoot, "release.json");
if (!existsSync(marketplaceRoot)) {
  throw new Error("craft-marketplace repository is missing; a skipped version check is not a clean audit");
}
if (!existsSync(marketplaceReleasePath)) {
  throw new Error("craft-marketplace/release.json is missing; a skipped version check is not a clean audit");
}
{
  const marketplaceVersion = (await jsonAt(marketplaceRoot, "release.json")).version;
  if (typeof marketplaceVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(marketplaceVersion)) {
    throw new Error("craft-marketplace/release.json must provide a semantic Marketplace version");
  }

  const componentReleases = (await jsonAt(marketplaceRoot, "release.json")).component_releases as Record<string, { version?: unknown }> | undefined;
  const marketplaceComponents = (await jsonAt(marketplaceRoot, "release.json")).components;
  if (!Array.isArray(marketplaceComponents) || marketplaceComponents.some((name) => typeof name !== "string")) {
    throw new Error("craft-marketplace/release.json components must be a list of component names");
  }
  for (const componentName of marketplaceComponents as string[]) {
    const paths = [`plugins/${componentName}/.codex-plugin/plugin.json`, `plugins/${componentName}/.claude-plugin/plugin.json`];
    const componentVersion = componentReleases?.[componentName]?.version;
    if (typeof componentVersion !== "string" || !/^\d+\.\d+\.\d+$/u.test(componentVersion)) {
      throw new Error(`craft-marketplace/release.json component_releases.${componentName}.version must be a semantic component version`);
    }
    let checkedManifest = false;
    for (const path of paths) {
      if (!existsSync(resolve(marketplaceRoot, path))) continue;
      checkedManifest = true;
      const manifestVersion = (await jsonAt(marketplaceRoot, path)).version;
      if (manifestVersion !== componentVersion) {
        throw new Error(`craft-marketplace/${path} version ${String(manifestVersion)} differs from component release ${componentVersion}`);
      }
    }
    if (!checkedManifest) {
      throw new Error(`craft-marketplace/release.json lists component ${componentName}, but no component manifest exists to verify`);
    }
  }

  const catalogPath = ".claude-plugin/marketplace.json";
  if (!existsSync(resolve(marketplaceRoot, catalogPath))) {
    throw new Error(`craft-marketplace/${catalogPath} is missing; a skipped catalog version check is not a clean audit`);
  }
  {
    const catalogVersion = (await jsonAt(marketplaceRoot, catalogPath)).version;
    const marketplaceReadme = await readFile(resolve(marketplaceRoot, "README.md"), "utf8");
    const craftVersionLine = marketplaceReadme.split(/\r?\n/u).find((line) => /^- Craft version/u.test(line));
    if (!craftVersionLine?.includes(`\`${packageVersion}\``) || catalogVersion !== packageVersion) {
      throw new Error(`craft-marketplace/${catalogPath} version must match the Craft distribution version ${packageVersion}`);
    }
  }
}

/**
 * The release version must not appear in a source path.
 *
 * Every check above pins a *version literal*; this one pins the shape of the
 * file tree, because the previous convention encoded the release batch in the
 * filename (`v01236-verification.ts`, `test:v01236`). That made the file list a
 * second changelog: names recorded which release added a module rather than what
 * the module does, and the batch number became permanent identity even after the
 * release shipped. Renaming to the feature name is the fix; this guard is what
 * keeps it fixed instead of relying on the next author to remember.
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

const versionedSources = walk(resolve(root, "core"))
  .map((file) => relative(root, file).split("\\").join("/"))
  .filter((path) => /(^|\/)v\d{4,}[-.]/u.test(path));

if (versionedSources.length) {
  throw new Error(
    `source paths must not carry a release version; name the module after what it does:\n  ${versionedSources.join("\n  ")}`,
  );
}
