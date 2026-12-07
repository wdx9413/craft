/**
 * Package-graph analysis: the pure half of `audit:package-graph`.
 *
 * The repository already has two boundary audits, and they answer different
 * questions:
 *
 *   - `audit-cross-repo` asks "does a repository reach into a sibling by
 *     filesystem?". It caught the last of those and now reports zero.
 *   - `audit-layering` asks "does a module inside `craft` point upward?".
 *
 * Neither asks the question that produced the current defects: **is the
 * *package* dependency graph a DAG whose edges point at the right kind of
 * thing?** A type-only import from a contracts package into an adapter is
 * invisible to a runtime-cycle check and legal to the compiler, yet it is still
 * a build-graph inversion: the adapter must be installed before the contracts
 * package's declarations can be read. `craft-common-base` has exactly that edge
 * today, for `JsonObject` and `ContextReadRef`.
 *
 * So this module models the graph as data and returns findings; the CLI in
 * `audit-package-graph.ts` does the I/O. Keeping the analysis pure is what makes
 * the gate falsifiable — the tests feed it small graphs and assert each rule
 * fires, the same way `layer-graph.test.ts` does.
 *
 * The rules are deliberately narrow. Each one names a defect that has actually
 * been observed here, not a style preference:
 *
 *   R1 common-imports-store-adapter   contracts/observation packages must not
 *                                     point at a concrete storage adapter.
 *   R2 common-imports-capability      infrastructure must not depend on a
 *                                     domain capability.
 *   R3 phantom-dependency             declared, imported nowhere: the edge is
 *                                     fiction and distorts publish order.
 *   R4 implicit-dependency            imported, declared nowhere: works only by
 *                                     accident of hoisting.
 *   R5 capability-reaches-store-adapter
 *                                     a capability must see a port, not the
 *                                     SQLite class and its path helpers.
 *   R6 capability-io-leak             a capability must not reach the database
 *                                     handle or the SQLite driver.
 *
 * Findings are counted, not booleans, so the baseline can ratchet: the number
 * may go down and may never go up.
 */
import ts from "typescript";

export type CraftManifest = {
  /** Repository-relative directory that owns the manifest. */
  readonly dir: string;
  readonly repo: string;
  readonly name: string;
  readonly version: string;
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
  readonly optionalDependencies: Readonly<Record<string, string>>;
};

export type ImportFact = {
  /** Repository-relative path of the importing file. */
  readonly file: string;
  /** Name of the nearest enclosing package. */
  readonly owner: string;
  /** Package name the specifier resolves to, when it is a Craft package. */
  readonly target: string;
  readonly runtime: boolean;
  readonly test: boolean;
};

export type FileFact = {
  readonly file: string;
  readonly owner: string;
  readonly test: boolean;
  /** Why the file is considered to touch storage internals. */
  readonly ioLeaks: readonly string[];
};

export type GraphModel = {
  readonly manifests: readonly CraftManifest[];
  readonly imports: readonly ImportFact[];
  readonly files: readonly FileFact[];
};

export type Finding = {
  readonly kind: string;
  /** Stable baseline key: `kind|owner|target`. */
  readonly key: string;
  readonly owner: string;
  readonly target: string;
  readonly count: number;
  readonly detail: string;
  readonly files: readonly string[];
};

export type BaselineEntry = {
  readonly count: number;
  readonly reason: string;
  /**
   * The exact files that were violating when the entry was reviewed.
   *
   * A count alone is a swap blind spot: delete one violator, add another, and
   * the number is unchanged while the debt has quietly moved somewhere nobody
   * looked. The ledger names the files so a *new* violator is a regression even
   * when the total stays flat, and a file disappearing is an improvement that
   * asks for a tighter baseline.
   *
   * Optional so an older hand-written entry still loads; an entry without it
   * falls back to the count comparison.
   */
  readonly files?: readonly string[];
};
export type Baseline = Readonly<Record<string, BaselineEntry>>;

export type BaselineComparison = {
  /** Findings whose key is absent from the baseline, or that gained a file. */
  readonly regressions: readonly Finding[];
  /** Findings that shrank but still exist; the baseline should be updated. */
  readonly improvements: readonly Finding[];
  /** Baseline keys with no finding behind them; the entry is now fiction. */
  readonly stale: readonly string[];
};

const CRAFT_PACKAGE = /^(?:craft-common-[a-z0-9-]+|@craft\/capability-[a-z0-9-]+|@craft\/craft-notes|craft-eval|craft)$/u;
const CAPABILITY = /^(?:@craft\/capability-[a-z0-9-]+|@craft\/craft-notes)$/u;
const STORE_ADAPTER = /^craft-common-store-[a-z0-9-]+$/u;
const COMMON = /^craft-common-[a-z0-9-]+$/u;

/** `@scope/name/sub/path` -> `@scope/name`; `name/sub` -> `name`. */
export function packageNameOf(specifier: string): string | null {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return null;
  const segments = specifier.split("/");
  const name = specifier.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0]!;
  return name || null;
}

export function isCraftPackage(name: string): boolean {
  return CRAFT_PACKAGE.test(name);
}

/**
 * Every module specifier in one source file, with whether the edge survives
 * erasure.
 *
 * `import type { X } from "adapter"` is the edge this audit exists for: it costs
 * nothing at runtime and everything in the declaration graph, so a check that
 * only looks at value imports would miss the defect it was written for.
 */
export function extractImports(fileName: string, text: string): Array<{ specifier: string; runtime: boolean }> {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: Array<{ specifier: string; runtime: boolean }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const runtime = clause === undefined
        ? true // side-effect import
        : clause.isTypeOnly
          ? false
          : clause.name !== undefined
            || named === undefined
            || !ts.isNamedImports(named)
            || named.elements.some((element) => !element.isTypeOnly);
      found.push({ specifier: node.moduleSpecifier.text, runtime });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const runtime = node.isTypeOnly
        ? false
        : clause === undefined
          || !ts.isNamedExports(clause)
          || clause.elements.some((element) => !element.isTypeOnly);
      found.push({ specifier: node.moduleSpecifier.text, runtime });
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      const first = node.arguments[0];
      if (first && ts.isStringLiteral(first)) found.push({ specifier: first.text, runtime: true });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Text-level signals that a module has reached past the storage port. */
export function detectStorageInternals(text: string): string[] {
  const leaks: string[] = [];
  if (/(?:from\s*|require\s*\(\s*)["']node:sqlite["']/u.test(text)) leaks.push("imports node:sqlite");
  if (/\bnew\s+CraftStore\s*\(/u.test(text)) leaks.push("constructs CraftStore");
  if (/\.database\b/u.test(text)) leaks.push("reads .database");
  return leaks;
}

const declaredEverywhere = (manifest: CraftManifest): Set<string> => new Set([
  ...Object.keys(manifest.dependencies),
  ...Object.keys(manifest.devDependencies),
  ...Object.keys(manifest.peerDependencies),
  ...Object.keys(manifest.optionalDependencies),
]);

const declaredForRuntime = (manifest: CraftManifest): Set<string> => new Set([
  ...Object.keys(manifest.dependencies),
  ...Object.keys(manifest.peerDependencies),
  ...Object.keys(manifest.optionalDependencies),
]);

function groupByFile(imports: readonly ImportFact[], predicate: (fact: ImportFact) => boolean): Map<string, ImportFact[]> {
  const groups = new Map<string, ImportFact[]>();
  for (const fact of imports) {
    if (!predicate(fact)) continue;
    const key = `${fact.owner}\u0000${fact.target}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(fact);
    else groups.set(key, [fact]);
  }
  return groups;
}

function finding(kind: string, owner: string, target: string, facts: readonly ImportFact[], detail: string): Finding {
  const files = [...new Set(facts.map((fact) => fact.file))].sort();
  // A type-only edge is invisible at runtime but still a build-graph edge. The
  // count alone cannot show which is which, so name it: the migration order in
  // `dependency-design.md` differs for the two (`import type` can move with a
  // re-export shim, a value import needs the module boundary to change first).
  const runtime = facts.filter((fact) => fact.runtime).length;
  const suffix = runtime === facts.length
    ? "all runtime"
    : runtime === 0 ? "type-only" : `${runtime}/${facts.length} runtime`;
  return { kind, key: `${kind}|${owner}|${target}`, owner, target, count: files.length, detail: `${detail} [${suffix}]`, files };
}

/**
 * The rule set. Pure: same model in, same findings out, no filesystem.
 *
 * `craft-common-store-local` is the one package allowed to hold the adapter; a
 * second adapter (`craft-common-store-tencent-kb`) is expected to appear, so the
 * rules key on the `craft-common-store-` prefix rather than on the current name.
 */
export function analyzePackageGraph(model: GraphModel): Finding[] {
  const findings: Finding[] = [];
  const names = new Set(model.manifests.map((manifest) => manifest.name));

  // R1/R2: an infrastructure package pointing at an adapter or a capability.
  //
  // Production code only. A test in `craft-common-log` that constructs a
  // `CraftStore` to exercise the sink is doing its job; the boundary that
  // matters is the one shipped consumers compile against.
  for (const [key, facts] of groupByFile(model.imports, (fact) =>
    COMMON.test(fact.owner) && !STORE_ADAPTER.test(fact.owner) && !fact.test && names.has(fact.target))) {
    const [owner, target] = key.split("\u0000") as [string, string];
    if (STORE_ADAPTER.test(target)) {
      findings.push(finding("common-imports-store-adapter", owner, target, facts,
        `${owner} is a contract/observation package but reads the concrete adapter ${target}`));
    } else if (CAPABILITY.test(target)) {
      findings.push(finding("common-imports-capability", owner, target, facts,
        `${owner} is infrastructure but depends on the domain capability ${target}`));
    }
  }

  // R3: declared, imported nowhere.
  for (const manifest of model.manifests) {
    const imported = new Set(model.imports.filter((fact) => fact.owner === manifest.name).map((fact) => fact.target));
    for (const target of [...declaredForRuntime(manifest)].sort()) {
      if (!names.has(target) || imported.has(target)) continue;
      findings.push({
        kind: "phantom-dependency", key: `phantom-dependency|${manifest.name}|${target}`,
        owner: manifest.name, target, count: 1,
        detail: `${manifest.name} declares ${target} in its runtime dependencies but no source file imports it`,
        files: [],
      });
    }
  }

  // R4: imported, declared nowhere.
  //
  // A package importing its own name is legal (Node self-reference through the
  // `exports` map) and does not distort publish order, so it is not debt.
  for (const [key, facts] of groupByFile(model.imports, (fact) =>
    names.has(fact.target) && fact.owner !== fact.target)) {
    const [owner, target] = key.split("\u0000") as [string, string];
    const manifest = model.manifests.find((candidate) => candidate.name === owner);
    if (!manifest || declaredEverywhere(manifest).has(target)) continue;
    findings.push(finding("implicit-dependency", owner, target, facts,
      `${owner} imports ${target} without declaring it`));
  }

  // R5/R6: a capability must see a port, never the adapter or its database.
  for (const [key, facts] of groupByFile(model.imports, (fact) =>
    CAPABILITY.test(fact.owner) && STORE_ADAPTER.test(fact.target) && !fact.test)) {
    const [owner, target] = key.split("\u0000") as [string, string];
    findings.push(finding("capability-reaches-store-adapter", owner, target, facts,
      `${owner} imports the storage adapter ${target} from production code`));
  }
  for (const fact of model.files) {
    if (fact.test || !CAPABILITY.test(fact.owner) || !fact.ioLeaks.length) continue;
    findings.push({
      kind: "capability-io-leak", key: `capability-io-leak|${fact.owner}|${fact.file}`,
      owner: fact.owner, target: fact.file, count: 1,
      detail: `${fact.file} reaches storage internals (${fact.ioLeaks.join(", ")})`,
      files: [fact.file],
    });
  }

  return findings.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Baseline ratchet.
 *
 * The gate is "no new debt", not "no debt": the current defects are real and
 * fixing them is a migration, not a commit. Every baseline entry therefore
 * carries a written reason, and the comparison fails in three directions —
 * unknown key, a file the entry does not list, and a stale entry whose finding
 * is gone (an entry that no longer describes reality is how a baseline quietly
 * becomes a lie).
 */
export function compareBaseline(findings: readonly Finding[], baseline: Baseline): BaselineComparison {
  const regressions: Finding[] = [];
  const improvements: Finding[] = [];
  const seen = new Set<string>();
  for (const item of findings) {
    const allowed = baseline[item.key];
    seen.add(item.key);
    if (!allowed) {
      regressions.push(item);
      continue;
    }
    if (allowed.files) {
      // Name-based comparison: a file that is not in the reviewed set is new
      // debt even if it replaced another one one-for-one.
      const reviewed = new Set(allowed.files);
      const unlisted = item.files.filter((file) => !reviewed.has(file));
      const removed = allowed.files.filter((file) => !item.files.includes(file));
      if (unlisted.length) regressions.push({ ...item, detail: `${item.detail} — new file(s): ${unlisted.join(", ")}` });
      if (removed.length) improvements.push({ ...item, detail: `${item.detail} — file(s) no longer violating: ${removed.join(", ")}` });
    } else if (item.count > allowed.count) {
      regressions.push(item);
    } else if (item.count < allowed.count) {
      improvements.push(item);
    }
  }
  const stale = Object.keys(baseline).filter((key) => !seen.has(key)).sort();
  return { regressions, improvements, stale };
}
