# Craft Learning

Status: supplementary
Last verified: 2026-12-06

**本文是英文补充与历史术语表，不是权威词表。** 权威定义在 `CONTEXT.md`；两者对同一个词给出不同措辞时，以 `CONTEXT.md` 为准。本文保留英文表述与既有锚点（`GLOSSARY.md#L7-L17` 等被 ADR/spec 引用），不要删除条目。

Craft Learning turns scoped observations and work outcomes into revisable candidates; independent support and evaluation govern their promotion. Knowledge, Memory and Experience keep separate ownership and storage while sharing stable project identity and Context receipts.

**Craft CLI**:
A terminal agent that executes one task at a time and owns its sessions. It can work independently or take a turn delegated by **Workbench**.
_Avoid_: Required desktop backend

**Workbench**:
The desktop application that coordinates work across clients and presents decisions to the user.
_Avoid_: A skin for the terminal

**Human effort**:
Time a person actively spends explaining, deciding, inspecting and reworking a task, including unsuccessful attempts.
_Avoid_: Elapsed runtime or time a window stayed open

**Knowledge**:
A revisable claim about a subject, with sources, evidence, applicability and uncertainty.
_Avoid_: Treating an unsupported inference as an established fact

**Memory**:
Information retained for future work in an applicable context, including relevant facts, preferences and constraints.
_Avoid_: Retaining every conversation or assuming a memory applies everywhere

**Experience**:
Learning drawn from an actual situation and its observed outcome that can inform future judgment or action. It includes insights, trade-offs, failure lessons and applicability limits as well as methods and scripts; an insufficiently supported insight remains provisional.
_Avoid_: Restricting experience to procedures, or treating an unverified candidate as proven

**Learning Episode**:
A connected set of situations and observations concerning an evolving problem or undertaking, from which learning may emerge; it may span conversation turns or sessions within a project.
_Avoid_: Equating an episode with a single turn or an entire session

**Cluster**:
An identifiable grouping of resources or service instances belonging to an environment or system; its complete membership may be unknown.
_Avoid_: Treating a cluster as one device or requiring every member to be known

**Trace**:
A scoped record of events and references that can support an assessment of what occurred; it does not establish the correctness or usefulness of an interpretation by itself.
_Avoid_: Treating a recorded event as a validated lesson

**Task Trace Event**:
A content-minimized event in a task Trace that records an observed action or outcome with its scope and provenance; by itself it is neither a reusable lesson nor default-retrieval context.
_Avoid_: Operation Signal

**Session Closeout**:
A user-invoked, scope-bound review of pending governance work while the current Host session is still interactive; it does not itself archive the Host session.
_Avoid_: SessionEnd Hook

**Experience Candidate**:
A scoped, revisable proposed lesson with its provenance, applicability and uncertainty; it may be derived from a single experience and is not executable by virtue of being captured.
_Avoid_: Treating a candidate as verified or as a routeable Procedure

**Verified Experience**:
A lesson supported by evidence appropriate to its claim and intended use; verification of a particular situation does not by itself establish generality, task benefit or execution authority.
_Avoid_: Treating one observed success as a universal rule

## Experience language

**Experience Procedure**:
A versioned, scope-bound method for completing a recurring task; it becomes routeable only after its independent evidence and evaluation gates pass.
_Avoid_: Runbook file, unverified instruction

**Experience Procedure Candidate**:
A non-routeable Experience Procedure version that can be recalled as clearly labeled provisional guidance.
_Avoid_: Verified procedure, executable workflow

**Experience Runbook**:
The readable view of an Experience Procedure Candidate or Procedure, focused on non-obvious pitfalls, the corrected method, verification, recovery and provenance.
_Avoid_: Project `docs/runbooks/` file, transcript

## Scenario language

**Scenario**:
A recurring situation with a recognizable goal, inputs and expected outcome. A Scenario has a stable identity within one project and one learning capability.
_Avoid_: Folder name, free-text category

**Coarse Scenario**:
A parent grouping for related Scenarios that share a goal or acceptance boundary but differ in their specific task or verifier.
_Avoid_: Catch-all category

**Fine Scenario**:
A repeatable task with sufficiently specific inputs, outcome and verification evidence to compare independent runs.
_Avoid_: One-off task, command-only bucket

**Scenario Catalog**:
A versioned, project-scoped map of proposed and active Coarse and Fine Scenarios, their aliases, evidence and parent relationships.
_Avoid_: Global taxonomy, directory tree

**Scenario Proposal**:
A model-suggested change to a catalog, backed by source or outcome references and awaiting its evidence threshold.
_Avoid_: Active Scenario

**Project-scoped correction**:
An explicit user correction that immediately applies to relevant work in one project, can be inspected and revoked, and does not silently become a global preference.
_Avoid_: Global personalization

**Minimal Sufficient Context**:
A bounded projection that preserves verifiable references, versions, digests, constraints and omission reasons first, then expands source bodies on demand.
_Avoid_: Full-text recall, global prompt, maximal context

**Governed Learning Loop**:
The evidence-gated chain from scoped, sanitized observations to independently evaluated task effects under a pre-bound Evaluation Contract, staged activation, automatic rollback and user revocation.
_Avoid_: Self-modifying Agent, automatic publication

**Learning Work Item**:
A durable reference to one capability-owned candidate and its pending assessment progress; it preserves that capability's evidence, evaluation and activation rules.
_Avoid_: Shared promotion verdict, executable candidate

**Historical Replay Run**:
A bounded replay over explicitly authorized historical session references; generated candidates retain the replay batch and source references and can be cleaned up independently.
_Avoid_: Live capture, raw session archive

**Historical Replay Candidate**:
A capability-owned candidate with `historical_replay` lineage; cleanup removes replay-only candidates and descendants while preserving assets that also have normal live provenance.
_Avoid_: Normal Hook candidate, verified production asset

**Evolution Value Gate**:
A versioned decision step that routes a task observation to a durable asset candidate, review, or discard with an auditable reason; it does not verify truth or grant authority.
_Avoid_: Truth validator, scenario allowlist

**Cross-project generalization**:
Promotion of a project-scoped candidate into user-level reuse after de-identification, independent evidence from multiple projects and evaluation under a pre-bound contract.
_Avoid_: Global tag, automatic sharing

**Readiness Doctor**:
A content-free readiness projection that separates configured state from observed Host execution, worker state, Context usage and learning outcomes.
_Avoid_: Health check, installation proof

**Verification Receipt**:
A recognized test or verification command paired with its explicit terminal result after the latest edit; it supports a Host outcome observation but does not itself promote an Experience asset.
_Avoid_: Test command alone, promotion proof

**Verification Gap**:
A Hook state in which an edit was observed but no supported verification receipt was recognized; this does not mean prior Knowledge or Memory was lost, nor that an unverified Experience observation was stored.
_Avoid_: Runtime error, unverified observation

## Extension language

**Mod**:
A versioned executable runtime module that registers Hooks, commands, or interface contributions at Craft extension points.
_Avoid_: Rule, prompt overlay, Hook

**Hook**:
A handler registered by a Mod for a named runtime event, with a declared input, permitted result, ordering, scope, and failure policy.
_Avoid_: Mod, settings file

**Rule**:
A textual instruction that shapes Agent reasoning without executing code or registering runtime event handlers.
_Avoid_: Mod, runtime module

**Mod trust**:
User authorization for an exact Mod code and permission version to run; a changed code or permission declaration requires renewed review.
_Avoid_: Package installation, permanent blanket trust

## Self-evolution language

**Evolution Ontology**:
A versioned semantic model that defines Craft concepts, typed relationships, evidence provenance and the interpretation of durable records across Craft capabilities.
_Avoid_: Knowledge graph, closed list of record tags

**Core Policy**:
The non-self-modifiable rules for approval, trust, permissions, privacy and safety that the Runtime enforces independently of evolving semantic models.
_Avoid_: Ontology, candidate policy

**Evaluation Contract**:
A versioned, predeclared acceptance definition binding a candidate family to frozen evaluation cases and environment, target metrics, regression tolerances and hard safety assertions.
_Avoid_: Candidate-authored benchmark, generic pass score

**Matched Task Pair**:
One baseline result and one candidate result for the same frozen task under matched environment, model and budget; one pair is not two independent pairs.
_Avoid_: Two evaluation arms, two unrelated runs

**Usage Evidence**:
Evidence that a specific asset was injected and used in distinct sessions; it supports recurrence and scope decisions but does not establish task benefit.
_Avoid_: Effect evidence, promotion proof

**Semantic Reclassification**:
An append-only, versioned change to a record's concept assignment that preserves its stable identity, original statement and evidence provenance.
_Avoid_: Rewriting a fact, silent migration

**Ontology Activation Pointer**:
The scope-bound decision that selects which Ontology version and classification projection currently applies to a request.
_Avoid_: Latest classification, Ontology candidate

**Coding Constraint Knowledge**:
A source-backed, scope-bound claim about a project's or organization's technology, architecture, development or security requirements; it guides interpretation but does not itself enforce code changes.
_Avoid_: Prompt rule, executable policy

**Unresolved Classification**:
A classification result whose evidence is insufficient or ambiguous; it is retained pending stronger evidence and does not change the record's retrieval or promotion behavior.
_Avoid_: Best-guess fact, forced label

**craft-eval**:
The standalone evaluation layer for Craft capabilities, separate from the shadow/held-out/signoff/canary gates inside craft-experience or the `evaluation_run` inside craft-knowledge. It runs fixed query sets over relevant, stale, conflicting, and cross-project controls, measuring evidence coverage, wrong-scope leakage, freshness, recall, latency, and cost, with and without a Context Receipt. craft-context 0.20.4 does not ship a `craft-eval` sub-capability.
_Avoid_: craft-experience internal gates, component-internal validation, unit coverage

**Context Receipt**:
A content-independent receipt issued by Context Resolution, fixing the selected Knowledge/Memory/Experience versions, selection reason, and budget. It does not preserve repeated body text or grant execution authority; it is historical evidence, not permanent access permission. Alias of `Context Resolution Receipt`; `CONTEXT.md` is authoritative for the member scope.
_Avoid_: Prompt, Activation Profile, full context

**Verified Outcome**:
The terminal result of a task, established by an external verifier actually running tests or verification commands and producing a confirmed program receipt. `craft_learning_cycle_finalize` requires `verified: true`; a model summary or Host completion text is not a Verified Outcome. `CONTEXT.md` is authoritative; this English entry is a historical anchor.
_Avoid_: Host completion, model confidence, test command alone

**External Verifier**:
The component outside craft-context that executes code, runs tests, and issues the verified result needed to close the self-evolution loop. craft-context sub-capabilities are read-only structural evidence and do not execute tests or produce verified results themselves.
_Avoid_: craft-codebase, craft-experience, craft-knowledge, craft-memory

## 中英术语对照 / Bilingual Terminology

| 中文 | English |
|---|---|
| 治理式学习闭环 | Governed Learning Loop |
| 最小充分 Context | Minimal Sufficient Context |
| 演化价值门禁 | Evolution Value Gate |
| 程序记忆 | Program Memory |
| 验证平面 | Verification Plane |
| 作用域信封 | Scope Envelope |
| 闭环医生 | Readiness Doctor |
| 经验过程 | Experience Procedure |
| 任务轨迹事件 | Task Trace Event |
| 会话收尾维护 | Session Closeout |
| 治理记录投影 | Governance Record Projection |
| Inbox 投影 | Inbox Projection |
| 治理指标投影 | Governance Metrics Projection |
| 验收报告 | Acceptance Report |
| 模块 / 接口 / 接缝 / 适配器 | Module / Interface / Seam / Adapter |
| 深度 / 杠杆 / 局部性 | Depth / Leverage / Locality |
| 删除测试 | Deletion Test |
