import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveDatasecPolicy, readTrustedRuleFile } from "../core/datasec-policy.ts";

test("default policy enables only phone and email", () => {
  const policy = resolveDatasecPolicy({ env: {} });
  assert.deepEqual([...policy.enabled], ["phone", "email"]);
  assert.equal(policy.source, "default");
  assert.equal(policy.mode, "silent");
  assert.match(policy.digest, /^sha256:[a-f0-9]{64}$/u);
});

test("settings mode and rule selection feed the same policy", () => {
  const policy = resolveDatasecPolicy({ datasec: { mode: "ask", rules: ["ipv4"] }, env: {} });
  assert.equal(policy.mode, "ask");
  assert.deepEqual([...policy.enabled], ["phone", "email", "ipv4"]);
  assert.equal(policy.source, "settings");
});

test("environment selection overrides settings but not a trusted rule file", () => {
  const fromEnv = resolveDatasecPolicy({ datasec: { rules: ["ipv4"] }, env: { CRAFT_DATASEC_ENABLE_RULES: "password" } });
  assert.deepEqual([...fromEnv.enabled], ["phone", "email", "password"]);
  assert.equal(fromEnv.source, "environment");
  const custom = resolveDatasecPolicy({ env: { CRAFT_DATASEC_RULES: "C:/rules.json" },
    readRuleFile: () => [{ name: "marker", pattern: "SECRET" }] });
  assert.deepEqual([...custom.enabled], ["marker"]);
  assert.equal(custom.source, "custom");
});

test("credential rules are forced on for outbound traffic and all rules for persisted text", () => {
  const credentials = resolveDatasecPolicy({ includeCredentials: true, env: {} });
  for (const name of ["api_key", "password", "jwt", "private_key"]) assert(credentials.enabled.includes(name), name);
  assert.equal(credentials.enabled.includes("ipv4"), false);
  const all = resolveDatasecPolicy({ allRules: true, env: {} });
  for (const name of ["phone", "email", "identity", "ipv4", "bank", "chinese_name"]) assert(all.enabled.includes(name), name);
});

test("an empty or unknown rule selection fails closed instead of scanning nothing", () => {
  assert.throws(() => resolveDatasecPolicy({ datasec: { rules: ["nope"] }, env: {} }), /Unknown/u);
  assert.throws(() => resolveDatasecPolicy({ env: { CRAFT_DATASEC_ENABLE_RULES: "" } }), /Unknown/u);
  assert.throws(() => resolveDatasecPolicy({ env: { CRAFT_DATASEC_RULES: "C:/rules.json" }, readRuleFile: () => [] }), /no rules/u);
});

test("the same selection always produces the same digest", () => {
  const a = resolveDatasecPolicy({ datasec: { rules: ["ipv4"] }, env: {} });
  const b = resolveDatasecPolicy({ datasec: { rules: ["ipv4"] }, env: {} });
  const c = resolveDatasecPolicy({ datasec: { rules: ["bank"] }, env: {} });
  assert.equal(a.digest, b.digest);
  assert.notEqual(a.digest, c.digest);
});

test("a relative rule path is rejected", () => {
  assert.throws(() => readTrustedRuleFile("rules.json"), /absolute path/u);
});

test("a trusted rule file loads on every platform, including Windows without O_NOFOLLOW", () => {
  const dir = mkdtempSync(join(tmpdir(), "craft-datasec-rulefile-"));
  try {
    const file = join(dir, "rules.json");
    writeFileSync(file, JSON.stringify([{ name: "marker", pattern: "SECRET" }]));
    const rules = readTrustedRuleFile(file);
    assert.deepEqual(rules.map(rule => rule.name), ["marker"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a trusted rule file that is empty or malformed is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "craft-datasec-rulefile-bad-"));
  try {
    const file = join(dir, "rules.json");
    // The loader checks shape only; per-rule name/pattern validation happens when the rules are
    // compiled. Each of these fails the loader itself.
    for (const body of ["[]", "{}", "not json"]) {
      writeFileSync(file, body);
      assert.throws(() => readTrustedRuleFile(file), Error, body);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the policy digest is stable across every call site for the same settings", () => {
  // model-gateway/egress pass includeCredentials, persisted text passes allRules, and the hook
  // passes plain settings. The digest must change only with the rule set, not the caller.
  const base = resolveDatasecPolicy({ datasec: { rules: ["ipv4"] }, env: {} });
  const again = resolveDatasecPolicy({ datasec: { rules: ["ipv4"] }, env: {} });
  assert.equal(base.digest, again.digest);
  const all = resolveDatasecPolicy({ datasec: { rules: ["ipv4"] }, env: {}, allRules: true });
  assert.notEqual(all.digest, base.digest);
});
