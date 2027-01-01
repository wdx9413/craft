import { stripTypeScriptTypes } from "node:module";
import ts from "typescript";

// Daily thresholds follow Super Code. The release manifest's whole-file thresholds stay separate.
const thresholds = {
  low: [85, 75], normal: [90, 85], high: [95, 90], critical: [100, 100],
} as const;
type Risk = keyof typeof thresholds;
export type DailyRules = Record<string, { risk?: Risk; tests?: string[] }>;
export type Changes = Map<string, Set<number>>;

const critical = /\b(?:auth(?:n|z|entication|ori[sz](?:e[rd]?|ation))?|oauth2?|login|permissions?|rbac|acl|access control|grants?|approvals?|credentials?|secrets?|tokens?|api keys?|passwords?|tenants?|isolat(?:e[ds]?|ion)|sandbox|rls|billing|payments?|pay|refunds?|wallets?|money|funds?|transfers?|ledger|payouts?|withdrawals?|balances?|delet(?:e|ion)s?|purge|erase|drop|truncate|outbound|egress|webhooks?|exports?|pii|exfiltration)\b|授权|鉴权|权限|凭据|密钥|租户|隔离|支付|退款|资金|转账|删除|外发|导出/iu;
const high = /\b(?:state machine|workflow|migrations?|schema|contracts?|security|guard|polic(?:y|ies))\b|状态机|迁移|核心契约/iu;

export function riskFor(file: string, declared?: Risk): Risk {
  if (declared !== undefined && (typeof declared !== "string" || !Object.hasOwn(thresholds, declared))) throw new Error(`Invalid risk for ${file}`);
  const words = file.replace(/([A-Z])([A-Z][a-z])/gu, "$1 $2").replace(/([a-z\d])([A-Z])/gu, "$1 $2").replace(/[-_]/gu, " ");
  if (critical.test(words) || declared === "critical") return "critical";
  if (high.test(words)) return "high";
  return declared ?? "normal";
}

// V8 also reports hits for blank lines and erased types. Keep original line numbers when stripping them.
export function executableLines(file: string, source: string, diff?: string): Set<number> {
  const added = new Set<number>();
  for (const match of diff?.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gmu) ?? []) {
    for (let i = 0; i < Number(match[2] ?? 1); i++) added.add(Number(match[1]) + i);
  }
  const code = /\.[cm]?ts$/u.test(file) ? stripTypeScriptTypes(source) : source;
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const lines = new Set<number>();
  function visit(node: ts.Node) {
    if (!ts.isToken(node)) return node.getChildren(tree).forEach(visit);
    if (node.kind === ts.SyntaxKind.EndOfFileToken || /^[{}()[\];,]$/u.test(node.getText(tree))) return;
    const start = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    const end = tree.getLineAndCharacterOfPosition(node.end - 1).line + 1;
    for (let line = start; line <= end; line++) {
      if (diff === undefined || added.has(line)) lines.add(line);
    }
  }
  visit(tree);
  return lines;
}

export interface FileCoverage {
  statementMap: Record<string, { start: { line: number } }>;
  s: Record<string, number>;
  branchMap: Record<string, { loc: { start: { line: number } } }>;
  b: Record<string, number[]>;
}

export function assessCoverage(changes: Changes, rules: DailyRules, report: Record<string, FileCoverage>) {
  const groups = new Map<Risk, { lines: number; branches: number; missedLines: string[]; missedBranches: string[]; files: string[] }>();
  for (const [file, changed] of changes) {
    const risk = riskFor(file, rules[file]?.risk);
    const group = groups.get(risk) ?? { lines: 0, branches: 0, missedLines: [], missedBranches: [], files: [] };
    const record = report[file];
    if (!record?.statementMap || !record.s || !record.branchMap || !record.b) throw new Error(`Missing c8 coverage for ${file}`);
    const hits = new Map<number, number>();
    for (const [id, { start }] of Object.entries(record.statementMap)) {
      if (!changed.has(start.line)) continue;
      const count = record.s[id];
      if (!Number.isSafeInteger(count) || count < 0) throw new Error(`Missing line data for ${file}:${start.line}`);
      hits.set(start.line, Math.max(hits.get(start.line) ?? 0, count));
    }
    for (const line of changed) {
      const count = hits.get(line);
      if (count === undefined) throw new Error(`Missing line data for ${file}:${line}`);
      if (!count) group.missedLines.push(`${file}:${line}`);
      group.lines++;
    }
    for (const [id, { loc }] of Object.entries(record.branchMap)) {
      const line = loc.start.line;
      if (!changed.has(line)) continue;
      const arms = record.b[id];
      if (!arms?.length || !arms.every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error(`Missing branch data for ${file}:${line}`);
      arms.forEach((count, arm) => {
        if (!count) group.missedBranches.push(`${file}:${line}#${id}.${arm}`);
        group.branches++;
      });
    }
    group.files.push(file);
    groups.set(risk, group);
  }
  return Array.from(groups, ([risk, group]) => {
    const [lineThreshold, branchThreshold] = thresholds[risk];
    const lines = group.lines - group.missedLines.length;
    const branches = group.branches - group.missedBranches.length;
    return { ...group, risk, lineThreshold, branchThreshold, coveredLines: lines, coveredBranches: branches,
      ok: lines * 100 >= group.lines * lineThreshold && branches * 100 >= group.branches * branchThreshold };
  });
}
