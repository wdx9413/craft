/** Declared Craft packages that are not installed locally must stay external to
 * the layer graph. Without this fallback they appear as unresolved imports,
 * which is an environment gap, not an architectural violation. */
export function externalExportsForMissingPackages(
  declaredDependencies: readonly string[],
  installedPackages: ReadonlySet<string>,
): string[] {
  return declaredDependencies.filter(name =>
    (name.startsWith("craft-common-") || name.startsWith("@craft/capability-")) && !installedPackages.has(name));
}

/** Craft package import specifiers that have no local source mapping. These are
 * resolved from installed packages (or are environment gaps) and must not be
 * reported as unresolved by the in-repository layer graph. */
export function externalSpecifiersFromSources(
  sources: Readonly<Record<string, string>>,
  localPackageExports: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const pattern = /from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;
  for (const source of Object.values(sources)) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier) continue;
      if (!specifier.startsWith("craft-common-") && !specifier.startsWith("@craft/capability-")) continue;
      if (localPackageExports.has(specifier)) continue;
      found.add(specifier);
    }
  }
  return [...found].sort();
}
