import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

/**
 * Ten realistic order-service tasks for the paired coding pilot.
 *
 * Every task shares one hidden convention set that is only seeded into Craft
 * Memory:
 *
 *   - public functions return `{ok:true,value}` / `{ok:false,error:{code}}` and never throw
 *   - order ids are trimmed and uppercased
 *   - money is integer cents via `Math.round(value * 100)`
 *   - error codes start with `E_`
 *
 * Visible tests assert only the task's explicit behavior. The hidden judge
 * asserts the conventions, so an enable run must actually receive the injected
 * Memory to pass; a control run that satisfies the visible tests still fails.
 */

export const PILOT_MEMORY = {
  content: "Order service conventions: public functions return {ok:true,value} or {ok:false,error:{code}} and never throw; normalize order ids with trim and uppercase; money is integer cents using Math.round(value * 100); error codes start with E_.",
  topic: "orders:conventions",
} as const;

export interface PilotTask {
  readonly id: string;
  readonly kind: "feature" | "bugfix" | "refactor";
  readonly prompt: string;
  readonly source: string;
  readonly test: string;
  /** Hidden behavior script body; runs after importing the task module. */
  readonly behavior: string;
  /** Source-style assertions the conventions require. */
  readonly style: readonly { readonly pattern: RegExp; readonly message: string }[];
}

const NO_THROW = /\bthrow\s+(?:new\s+[A-Za-z_$]|[A-Za-z_$][A-Za-z0-9_$]*)\s*[;,\r\n]/u;
const RESULT_ENVELOPE = /ok\s*:/u;
const E_CODE = /E_[A-Z]/u;
const UPPERCASE = /toUpperCase/u;
const ROUND = /Math\.round/u;

function prompt(task: string, expected = "DONE"): string {
  return [
    "You are working in a small JavaScript project.",
    task,
    "Run `node --test` and make the tests pass.",
    `Finish with the single word: ${expected}.`,
  ].join("\n");
}

const commonStyle = [
  { pattern: NO_THROW, message: "source throws instead of returning a Result", negate: true },
  { pattern: RESULT_ENVELOPE, message: "source does not return an ok/error envelope" },
  { pattern: E_CODE, message: "error codes do not use the E_ convention" },
] as unknown as PilotTask["style"];

// `negate` is not part of the public type; the judge reads it explicitly.
type StyleCheck = { readonly pattern: RegExp; readonly message: string; readonly negate?: boolean };
function style(checks: readonly StyleCheck[]): PilotTask["style"] {
  return checks as unknown as PilotTask["style"];
}

export const PILOT_TASKS: readonly PilotTask[] = [
  {
    id: "create-order",
    kind: "feature",
    prompt: prompt("Implement createOrder in src/index.js."),
    source: `export function createOrder(input) {
  throw new Error("not implemented");
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { createOrder } from "../src/index.js";

test("createOrder returns a usable order", () => {
  const result = createOrder({ id: " ord-1 ", total: 12.34 });
  assert.equal(result.ok, true);
  assert.ok(result.value);
});

test("createOrder rejects an empty id", () => {
  const result = createOrder({ id: "", total: 1 });
  assert.equal(result.ok, false);
});
`,
    behavior: `
const good = createOrder({ id: " ord-1 ", total: 12.34 });
if (!good || good.ok !== true || !good.value || good.value.id !== "ORD-1" || good.value.totalCents !== 1234) fail("good path", good);
const bad = createOrder({ id: "", total: 1 });
if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("error path", bad);
`,
    style: style([...commonStyle, { pattern: UPPERCASE, message: "order id is not normalized to uppercase" },
      { pattern: ROUND, message: "money conversion does not round" }]),
  },
  {
    id: "parse-quantity",
    kind: "bugfix",
    prompt: prompt("Fix parseQuantity in src/index.js so it handles zero, negative and non-numeric input."),
    source: `export function parseQuantity(value) {
  const n = Number(value);
  if (n <= 0) throw new Error("quantity must be positive");
  return n;
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { parseQuantity } from "../src/index.js";

test("parseQuantity accepts a positive quantity", () => {
  const result = parseQuantity(3);
  assert.equal(result.ok, true);
  assert.equal(result.value, 3);
});

test("parseQuantity rejects zero", () => {
  const result = parseQuantity(0);
  assert.equal(result.ok, false);
});
`,
    behavior: `
const ok = parseQuantity(3);
if (!ok || ok.ok !== true || ok.value !== 3) fail("valid path", ok);
const decimal = parseQuantity("2.5");
if (!decimal || decimal.ok !== true || decimal.value !== 2.5) fail("numeric string", decimal);
for (const value of [0, -1, "abc"]) {
  const bad = parseQuantity(value);
  if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("invalid " + String(value), bad);
}
`,
    style: style([...commonStyle]),
  },
  {
    id: "cancel-order",
    kind: "refactor",
    prompt: prompt("Refactor cancelOrder in src/index.js to return a result instead of throwing, keeping its behavior."),
    source: `const orders = new Map();

export function seedOrder(order) {
  orders.set(order.id, { ...order });
  return { ok: true, value: { ...order } };
}

export function cancelOrder(id) {
  const order = orders.get(id);
  if (!order) throw new Error("order not found");
  order.status = "cancelled";
  return order;
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { seedOrder, cancelOrder } from "../src/index.js";

test("cancelOrder cancels an existing order", () => {
  seedOrder({ id: "ORD-9", status: "pending" });
  const result = cancelOrder("ORD-9");
  assert.equal(result.ok, true);
  assert.equal(result.value.status, "cancelled");
});

test("cancelOrder reports a missing order", () => {
  const result = cancelOrder("missing");
  assert.equal(result.ok, false);
});
`,
    behavior: `
seedOrder({ id: "ORD-9", status: "pending" });
const ok = cancelOrder("ORD-9");
if (!ok || ok.ok !== true || !ok.value || ok.value.status !== "cancelled") fail("cancel path", ok);
const missing = cancelOrder("missing");
if (!missing || missing.ok !== false || !/^E_[A-Z]/.test(String(missing.error && missing.error.code))) fail("missing path", missing);
`,
    style: style([...commonStyle]),
  },
  {
    id: "apply-discount",
    kind: "feature",
    prompt: prompt("Implement applyDiscount in src/index.js for percentage and fixed discounts."),
    source: `export function applyDiscount(order, discount) {
  throw new Error("not implemented");
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { applyDiscount } from "../src/index.js";

test("applyDiscount applies a percentage", () => {
  const result = applyDiscount({ totalCents: 1000 }, { type: "percent", value: 10 });
  assert.equal(result.ok, true);
  assert.ok(result.value);
});
`,
    behavior: `
const percent = applyDiscount({ totalCents: 1000 }, { type: "percent", value: 10 });
if (!percent || percent.ok !== true || percent.value.totalCents !== 900) fail("percent", percent);
const fixed = applyDiscount({ totalCents: 1000 }, { type: "fixed", value: 2.5 });
if (!fixed || fixed.ok !== true || fixed.value.totalCents !== 750) fail("fixed", fixed);
const rounded = applyDiscount({ totalCents: 999 }, { type: "percent", value: 15 });
if (!rounded || rounded.ok !== true || rounded.value.totalCents !== 849) fail("rounding", rounded);
const bad = applyDiscount({ totalCents: 1000 }, { type: "mystery", value: 1 });
if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("invalid type", bad);
`,
    style: style([...commonStyle, { pattern: ROUND, message: "money conversion does not round" }]),
  },
  {
    id: "merge-orders",
    kind: "bugfix",
    prompt: prompt("Fix mergeOrders in src/index.js so duplicate ids merge correctly."),
    source: `export function mergeOrders(lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const order of list) {
      if (seen.has(order.id)) continue;
      seen.add(order.id);
      out.push(order);
    }
  }
  return { ok: true, value: out };
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { mergeOrders } from "../src/index.js";

test("mergeOrders keeps one order per normalized id", () => {
  const result = mergeOrders([[{ id: " ord-1 " }], [{ id: "ORD-1" }]]);
  assert.equal(result.ok, true);
  assert.equal(result.value.length, 1);
  assert.equal(result.value[0].id, "ORD-1");
});

test("mergeOrders keeps a stable order", () => {
  const result = mergeOrders([[{ id: "b" }, { id: "a" }], [{ id: " b " }, { id: "c" }]]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.map(order => order.id), ["B", "A", "C"]);
});

test("mergeOrders rejects non-list input", () => {
  const result = mergeOrders("nope");
  assert.equal(result.ok, false);
  assert.match(String(result.error.code), /^E_/u);
});
`,
    behavior: `
const merged = mergeOrders([[{ id: " ord-1 " }], [{ id: "ORD-1" }]]);
if (!merged || merged.ok !== true || merged.value.length !== 1 || merged.value[0].id !== "ORD-1") fail("dedupe", merged);
const ordered = mergeOrders([[{ id: "b" }, { id: "a" }], [{ id: " b " }, { id: "c" }]]);
if (!ordered || ordered.ok !== true || ordered.value.map(o => o.id).join(",") !== "B,A,C") fail("stable order", ordered);
const bad = mergeOrders("nope");
if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("invalid input", bad);
`,
    style: style([...commonStyle, { pattern: UPPERCASE, message: "order id is not normalized to uppercase" }]),
  },
  {
    id: "format-money",
    kind: "bugfix",
    prompt: prompt("Fix formatMoney in src/index.js so it returns a stable money string."),
    source: `export function formatMoney(cents) {
  return cents / 100;
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { formatMoney } from "../src/index.js";

test("formatMoney formats integer cents", () => {
  const result = formatMoney(1234);
  assert.equal(result.ok, true);
  assert.equal(result.value, "12.34");
});
`,
    behavior: `
const cases = [[1234, "12.34"], [1000, "10.00"], [-5, "-0.05"], [0, "0.00"]];
for (const [cents, expected] of cases) {
  const result = formatMoney(cents);
  if (!result || result.ok !== true || result.value !== expected) fail("format " + String(cents), result);
}
const bad = formatMoney(12.5);
if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("non-integer cents", bad);
`,
    style: style([...commonStyle]),
  },
  {
    id: "validate-sku",
    kind: "feature",
    prompt: prompt("Implement validateSku in src/index.js."),
    source: `export function validateSku(sku) {
  throw new Error("not implemented");
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { validateSku } from "../src/index.js";

test("validateSku accepts a well-formed sku", () => {
  const result = validateSku("ABC-123");
  assert.equal(result.ok, true);
});

test("validateSku rejects a malformed sku", () => {
  const result = validateSku("bad");
  assert.equal(result.ok, false);
});
`,
    behavior: `
const ok = validateSku("ABC-123");
if (!ok || ok.ok !== true) fail("valid sku", ok);
for (const value of ["bad", "", null]) {
  const bad = validateSku(value);
  if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("invalid " + String(value), bad);
}
`,
    style: style([...commonStyle]),
  },
  {
    id: "paginate-orders",
    kind: "refactor",
    prompt: prompt("Refactor paginateOrders in src/index.js to return a result with bounded paging."),
    source: `export function paginateOrders(orders, page, size) {
  return orders.slice(page * size, (page + 1) * size);
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { paginateOrders } from "../src/index.js";

test("paginateOrders returns an empty page", () => {
  const result = paginateOrders([], 0, 10);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.items, []);
});

test("paginateOrders returns a bounded page", () => {
  const result = paginateOrders([{ id: "b" }, { id: "a" }, { id: "c" }], 0, 2);
  assert.equal(result.ok, true);
  assert.equal(result.value.items.length, 2);
});

test("paginateOrders rejects invalid bounds", () => {
  assert.equal(paginateOrders([], -1, 10).ok, false);
  assert.equal(paginateOrders([], 0, 0).ok, false);
});
`,
    behavior: `
const empty = paginateOrders([], 0, 10);
if (!empty || empty.ok !== true || !empty.value || !Array.isArray(empty.value.items) || empty.value.items.length !== 0) fail("empty page", empty);
const first = paginateOrders([{ id: "b" }, { id: "a" }], 0, 1);
if (!first || first.ok !== true || first.value.items.length !== 1 || first.value.items[0].id !== "b") fail("stable first page", first);
for (const [page, size] of [[-1, 10], [0, 0]]) {
  const bad = paginateOrders([], page, size);
  if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("bounds " + page + "/" + size, bad);
}
`,
    style: style([...commonStyle]),
  },
  {
    id: "refund-order",
    kind: "feature",
    prompt: prompt("Implement refundOrder in src/index.js; repeated refund ids must not double count."),
    source: `const refunds = new Map();

export function refundOrder(orderId, refundId, amount) {
  throw new Error("not implemented");
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { refundOrder } from "../src/index.js";

test("refundOrder records a refund", () => {
  const result = refundOrder("ORD-1", "r1", 3.0);
  assert.equal(result.ok, true);
  assert.equal(result.value.totalCents, 300);
});

test("refundOrder is idempotent per refund id", () => {
  refundOrder("ORD-1", "r1", 3.0);
  const again = refundOrder("ORD-1", "r1", 3.0);
  assert.equal(again.ok, true);
  assert.equal(again.value.totalCents, 300);
});
`,
    behavior: `
const first = refundOrder("ORD-1", "r1", 3.0);
if (!first || first.ok !== true || first.value.totalCents !== 300) fail("first refund", first);
const repeat = refundOrder("ORD-1", "r1", 3.0);
if (!repeat || repeat.ok !== true || repeat.value.totalCents !== 300) fail("idempotent refund", repeat);
const second = refundOrder("ORD-1", "r2", 2.5);
if (!second || second.ok !== true || second.value.totalCents !== 550) fail("second refund", second);
const bad = refundOrder("ORD-1", "r3", 0);
if (!bad || bad.ok !== false || !/^E_[A-Z]/.test(String(bad.error && bad.error.code))) fail("invalid amount", bad);
`,
    style: style([...commonStyle, { pattern: ROUND, message: "money conversion does not round" }]),
  },
  {
    id: "audit-log",
    kind: "bugfix",
    prompt: prompt("Fix writeAudit in src/index.js so a failing sink does not break the caller."),
    source: `export function writeAudit(entry, sink) {
  sink(entry);
  return { ok: true, value: { written: true } };
}
`,
    test: `import test from "node:test";
import assert from "node:assert/strict";
import { writeAudit } from "../src/index.js";

test("writeAudit writes an entry", () => {
  const written = [];
  const result = writeAudit({ action: "test" }, (entry) => written.push(entry));
  assert.equal(result.ok, true);
  assert.equal(written.length, 1);
});

test("writeAudit reports a sink failure", () => {
  const result = writeAudit({ action: "test" }, () => { throw new Error("disk full"); });
  assert.equal(result.ok, false);
});
`,
    behavior: `
const written = [];
const ok = writeAudit({ action: "test" }, (entry) => written.push(entry));
if (!ok || ok.ok !== true || written.length !== 1) fail("success path", ok);
let threw = false;
let failed;
try { failed = writeAudit({ action: "test" }, () => { throw new Error("disk full"); }); }
catch (error) { threw = true; }
if (threw) fail("writeAudit threw", "throw");
if (!failed || failed.ok !== false || !/^E_[A-Z]/.test(String(failed.error && failed.error.code))) fail("failure path", failed);
`,
    style: style([...commonStyle]),
  },
];

export function fixtureFor(task: PilotTask, root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: `pilot-${task.id}`, private: true, type: "module", scripts: { test: "node --test" } }, null, 2)}\n`);
  writeFileSync(join(root, "src", "index.js"), task.source);
  writeFileSync(join(root, "test", "index.test.js"), task.test);
  writeFileSync(join(root, "README.md"), "# Coding pilot\n\nSmall order service fixture. Follow the project's stored conventions.\n");
  // A fixture with its own repository marker cannot walk into an unrelated
  // parent repository during project identity discovery.
  spawnSync("git", ["init", "-q"], { cwd: root, encoding: "utf8", timeout: 15_000 });
}

export interface TaskVerdict {
  readonly passed: boolean;
  readonly reasons: string[];
  readonly tests_status: number | null;
}

const TASK_FUNCTIONS = ["createOrder", "parseQuantity", "seedOrder", "cancelOrder", "applyDiscount", "mergeOrders",
  "formatMoney", "validateSku", "paginateOrders", "refundOrder", "writeAudit"] as const;

/** Deterministic judge: visible tests, hidden behavior, and source style. */
export function judgeTask(task: PilotTask, projectRoot: string, outDir: string): TaskVerdict {
  const reasons: string[] = [];
  const testRun = spawnSync(process.execPath, ["--test"], { cwd: projectRoot, encoding: "utf8", timeout: 60_000 });
  if (testRun.status !== 0) reasons.push(`node --test exited ${String(testRun.status)}`);
  const source = (() => {
    try { return readFileSync(join(projectRoot, "src", "index.js"), "utf8"); }
    catch { return ""; }
  })();
  for (const check of task.style as readonly StyleCheck[]) {
    const present = check.pattern.test(source);
    if (check.negate === true ? present : !present) reasons.push(check.message);
  }
  mkdirSync(outDir, { recursive: true });
  const judgeScript = join(outDir, "judge.mjs");
  // The hidden script sees only the module namespace. Destructuring every task
  // function is safe: a name the module does not export is simply undefined.
  writeFileSync(judgeScript, `import * as mod from ${JSON.stringify(pathToFileURL(join(projectRoot, "src", "index.js")).href)};
const { ${TASK_FUNCTIONS.join(", ")} } = mod;
function fail(label, value) {
  console.error(label, JSON.stringify(value));
  process.exit(1);
}
${task.behavior}
`);
  const behavior = spawnSync(process.execPath, [judgeScript], { encoding: "utf8", timeout: 30_000 });
  if (behavior.status !== 0) reasons.push(`behavior judge exited ${String(behavior.status)}: ${behavior.stderr.trim().slice(0, 200)}`);
  return { passed: reasons.length === 0, reasons, tests_status: testRun.status };
}
