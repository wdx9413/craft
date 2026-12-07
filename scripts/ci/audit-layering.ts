import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { auditLayerGraph } from "./layer-graph.ts";
import { externalExportsForMissingPackages, externalSpecifiersFromSources } from "./audit-layering-entry.ts";

const root = resolve(import.meta.dirname, "../..");
const sources: Record<string, string> = {};
function walk(directory: string): void {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (["node_modules", "dist", "target", "resources", "gen"].includes(entry.name)) continue;
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.isFile() && /\.(?:ts|js|mjs)$/u.test(entry.name)) {
      sources[relative(root, path).split("\\").join("/")] = readFileSync(path, "utf8");
    }
  }
}
// The sibling `common/` and `capability/` source trees moved to their own
// repositories; scanning them here would silently audit nothing. This audit now
// covers only what this repository owns. Cross-repository boundaries are checked
// by `audit-cross-repo.ts`.
for (const directory of ["core", "adapters", "bin", "scripts/release"]) {
  const path = resolve(root, directory);
  if (!existsSync(path)) throw new Error(`layer audit: expected source directory is missing: ${directory}`);
  walk(path);
}
const packageExports: Record<string, string> = {};
// Local package sources only exist when a sibling checkout is linked in for
// development. When absent, every Craft package resolves from node_modules and
// is treated as external below.
for (const directory of ["common", "capability"]) {
  const directoryPath = resolve(root, directory);
  if (!existsSync(directoryPath)) continue;
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("craft-")) continue;
    const manifestPath = resolve(root, directory, entry.name, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      name: string; exports?: Record<string, { default?: string } | string>;
    };
    for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
      const destination = typeof value === "string" ? value : value.default;
      if (!destination?.startsWith("./dist/") || !destination.endsWith(".js")) continue;
      const source = `${directory}/${entry.name}/src/${destination.slice("./dist/".length, -".js".length)}.ts`;
      const capabilitySource = `${directory}/${entry.name}/${destination.slice("./dist/".length, -".js".length)}.ts`;
      const target = source in sources ? source : capabilitySource;
      if (!(target in sources)) throw new Error(`Package export has no source: ${manifest.name}${subpath}`);
      packageExports[subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`] = target;
    }
  }
}
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  dependencies?: Record<string, string>;
};
const externalPackageExports = new Set<string>();
const declaredCraftPackages: string[] = [];
const siblingCommonSourcesAvailable = existsSync(resolve(root, "common"));
for (const packageName of Object.keys(manifest.dependencies ?? {})) {
  if (!packageName.startsWith("craft-common-") && !packageName.startsWith("@craft/capability-")) continue;
  declaredCraftPackages.push(packageName);
  const packageManifestPath = resolve(root, "node_modules", packageName, "package.json");
  if (!existsSync(packageManifestPath)) continue;
  const packageManifest = JSON.parse(readFileSync(packageManifestPath, "utf8")) as {
    exports?: string | Record<string, unknown>;
  };
  if (typeof packageManifest.exports === "string") {
    externalPackageExports.add(packageName);
  } else {
    for (const subpath of Object.keys(packageManifest.exports ?? {})) {
      if (subpath === ".") externalPackageExports.add(packageName);
      else if (subpath.startsWith("./") && !subpath.includes("*")) externalPackageExports.add(`${packageName}/${subpath.slice(2)}`);
    }
  }
}
for (const packageName of externalExportsForMissingPackages(declaredCraftPackages, new Set(
  declaredCraftPackages.filter(name => existsSync(resolve(root, "node_modules", name, "package.json"))),
))) externalPackageExports.add(packageName);
// When the sibling source checkouts are absent, installed packages are the only
// resolution available. Treat their import specifiers as external so a version
// mismatch is not reported as an in-repository layer violation. In a full
// checkout the strict export map above stays authoritative.
if (!siblingCommonSourcesAvailable) {
  for (const specifier of externalSpecifiersFromSources(sources, new Set(Object.keys(packageExports)))) {
    externalPackageExports.add(specifier);
  }
}
const findings = auditLayerGraph(sources, packageExports, externalPackageExports);
for (const finding of findings) console.error(`layer audit: ${finding.kind}: ${finding.path.join(" -> ")}`);
console.log(`layer audit: ${Object.keys(sources).length} modules, ${findings.length} violation(s), no import exemptions`);
if (findings.length) process.exitCode = 1;
