# Plugin-Level Evaluator Boundary for craft-context

Evaluation of the whole Codex `craft-context` plugin should be performed by an independent evaluator or Workbench. The plugin should provide Evaluation Contracts, candidates, receipts, evidence, and scope bindings.

`craft-context` should not implement a self-verifying `craft-eval` sub-capability. It should continue exposing governance tools such as Context Resolution, Capture, Promotion, Lookup, Feedback, Scenario, World Model, and Notes. The external evaluator should run fixed query sets, paired baseline/candidate comparisons, blind grading, held-out tests, cost/latency checks, and scope-leak checks.

## Why

ADR-0039 already states that the plugin package does not contain a complete `craft-eval` sub-capability, and component-internal shadow/held-out/evaluation_run checks cannot replace end-to-end plugin evaluation. If the plugin evaluates itself, candidate generation and evaluation become coupled.

## Considered options

- Option A: implement `craft-eval` inside `craft-context`.
- Option B: external evaluator/Workbench executes evaluation; plugin provides contract and evidence.
- Option C: fully manual evaluation.

## Decision

Choose B. `craft-eval` provides contract, suite, case, attribution, and comparison. `craft-context` provides auditable inputs and evidence. Codex self-evaluation may be diagnostic only; it cannot be held-out, signoff, or Release Qualification evidence.

## Consequences

- `craft-context` acceptance reports must declare `evidence_source` and `host_verified`; supplied records are not Host evidence.
- The plugin must not allow callers to set `host_session_verified=true`.
- Every candidate to reusable promotion still requires an external verdict and Evaluation Contract.
