# Reference Pilot as the Self-Evolution Acceptance Bar

Reference Pilot and Release Qualification are the acceptance gate for self-evolution capabilities. They are not unit test success, mechanism loop closure, or demo success.

A self-evolution capability must pass a real, paired, reproducible Reference Pilot and receive an `eligible`, `rejected`, or `inconclusive` Release Qualification. Mechanism tests, unit tests, Mock Host runs, one-off demos, and component-internal shadow/eval evidence are prerequisite evidence only; they cannot replace the Reference Pilot.

## Why

`craft-context` already has the main Governed Learning Loop machinery: asset governance, receipts, Value Gate, Frozen Floor, and rollback. Those mechanisms prove that the system can record and govern assets. They do not prove that enabling the plugin improves Codex task outcomes.

If tests or mechanism checks alone become the acceptance bar, unverified assets, Procedures, Skills, or Mods may later be treated as effective capabilities. That would conflict with ADR-0032's immutable Core Policy, ADR-0034's "Codex is the entry; Craft is the governance kernel" positioning, and the `platform-ideal-state-v1` boundary that mechanism correctness is not business-value evidence.

## Considered options

- Option A: use unit/mechanism/component-internal shadow evidence as acceptance.
- Option B: use Reference Pilot plus Release Qualification as the only acceptance gate.

## Decision

Choose B. Unit and mechanism tests remain development gates, but Release Qualification must be based on real Host paired evidence, independent grading, safety hard gates, and rollback evidence.

## Consequences

- Every self-evolution acceptance report must distinguish `host_verified` from `business_eligible`.
- Without paired task evidence, assets remain candidate or diagnostic and cannot become routeable.
- Global capabilities require project-level paired evidence before entering global shadow.
