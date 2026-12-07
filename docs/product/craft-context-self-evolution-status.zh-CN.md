# Craft Context 自进化：当前状态与文档对账（2026-12-05）

本文是当前状态的单一入口。它不替代设计文档，但**当设计文档与本文冲突时，以本文的代码路径、测试和证据等级为准**，并应尽快回写对应设计文档。

## 1. 先回答“理想态对不对”

方向对，但当前写法不完全对。

正确的北极星不是“把七层能力全部做完”，而是：

> 用户打开本地目录就能看懂学到了什么、为什么、适用于哪里、是否生效；真实配对任务能证明它确实有帮助；未经验证的内容只能停留在 candidate/diagnostic，不能静默变成行为。

七层模型（真实 Host 证据、独立评估、记忆质量、机制治理、能力编译、组织扩展、元演化）是**能力地图**，不是近期验收清单。把它当成一条必须逐层打完的线性关卡，会导致：

- P7 元演化、Dreaming、六路检索等研究项阻塞第一个真实 pilot；
- 每层都“差一点”，系统永远无法宣告当前切片完成；
- 文档不断追加计划，却说不清哪些已经可用。

近期只认一个纵切：

```text
本地人读目录（已完成）
  + 真实 Codex/Claude 配对 pilot（smoke 已通，正式 5+5 未做）
  + 独立判定 eligible/rejected/inconclusive（未接）
  + 可回滚（代码已有，未在 pilot 中证明）
```

## 2. 阶段编号映射

| 目标 | ideal-state 文档 | comprehensive plan | 计划文件 / todo |
|---|---|---|---|
| 存储作用域 + 真实 Host 测量 | P0 | Phase 0 | P4 |
| 独立评估 / 配对判定 | P3–P4 | Phase 1–2 | P4 |
| Ontology / Scope / World / SIM 机制 | P1–P2 | Phase 3 | P1–P3、P8 |
| Procedure → Skill 编译 | P4 | Phase 4 | P6 |
| 多项目 / 全局启用 | P4 | Phase 5 | P6 |
| Dreaming / 受控元演化 | — | Phase 6 | P3、P7 |

以后新增文档只引用“当前状态文档 + 目标名”，不再新造一套 P 编号。

## 3. 证据等级

| 等级 | 含义 | 不能声称 |
|---|---|---|
| `doc` | 只有设计/计划 | 已实现 |
| `code` | 源码存在且有单元/集成测试 | 真实 Host 已执行 |
| `host-smoke` | 真实 CLI/Hook 跑通小样本 | pilot eligible、业务收益 |
| `pilot-eligible` | 固定任务集、配对、独立判分、安全门全过 | 生产发布 |
| `research` | 探索项，未进入验收 | 当前能力 |

## 4. 当前能力对账

| 能力 | 文档旧说法 | 当前代码/证据 | 等级 | 结论 |
|---|---|---|---|---|
| 本地人读正文 | 文档几乎未提 | `content/README.md`、`content/INDEX.md`、`content/index.json`、`content/self-evolution/` 镜像、`self-evolution/records/*.md` 元数据 sidecar；项目 Memory 在项目 `.craft_data/memory/md` | `code` + 测试 | 已完成，需补 ADR 与 operations 文档 |
| 真实 Claude/Codex Hook | 文档说没有真实 Host 报告 | `.scratch/claude-paired-evidence-v6`、`.scratch/codex-paired-evidence-v5`：2 任务/臂，enable 召回随机口令，disable 回答 UNKNOWN | `host-smoke` | 链路已通，不是 pilot eligible |
| 真实编码任务 | 计划要求真实代码任务 | `scripts/e2e/coding-pilot.ts` + `coding-pilot-tasks.ts`：10 个 feature/bugfix/refactor 任务，隐藏约定只存在于 Craft 全局 Memory；`enable` 必须同时满足 prompt 注入（Hook trace + stdout digest）、fixture 树无泄漏、隐藏 judge 通过 | `host-smoke` | 40 次运行（10 任务×2 宿主×2 臂）已完成，见 `.scratch/coding-pilot-suite-v2`：10 任务、双宿主、3 资产、3 场景通过；`manifests_valid=2`、`warm p95=11498ms` 未过门槛，整体 `passed=false` |
| 编码任务场景集 | 计划要求 2 类任务 | [真实编码 Pilot 场景集](craft-context-coding-pilot-scenarios.zh-CN.md)：10 个场景；实现已与场景表对齐 | `code` | 场景与实现一致 |
| 正式 paired pilot | 计划要求 10 任务 | `buildPairedAcceptanceReport` 从 manifest 推导；`RunManifest.injection` / `fixture_clean` 使“读文件绕过注入”的 enable 运行不合法 | `host-smoke` | 套件 v2 已完成 40 次运行：`real_tasks`/`paired_arms`/`two_cli_hosts`/`three_assets`/`three_scenarios`/`rejected`/`revoked`/`unverified_promotions` 全过；`manifests_valid=2`、`warm_p95` 未过，故 `passed=false` |
| Ontology activation pointer | 理想态文档说“当前代码没有此指针” | `core/ontology-activation.ts`、`core/ontology-classification-projection.ts`、5 个 MCP 工具，已接入 `cognitive-search` | `code` | **文档过期，代码领先** |
| 场景持久化 | gap review 说 `scenario-registry.ts` 用内存 `Map` | 该文件已不存在；`core/self-evolution/scenario.ts` 使用 `SelfEvolutionStore` 持久化 `self_evolution_scenario` | `code` | **文档过期**；配置文件加载仍未实现 |
| 多信号检索 | gap review 说单路/有限召回 | `core/catalog.ts` 有 BM25 + vector + RRF；`core/context-resolution.ts` 支持 keyword/vector/hybrid，并有 adapter 评测准入 | `code` | 文档低估；六路 graph/fuzzy/exact 仍未齐 |
| Procedure → Skill | 综合计划说未完成 | `craft-experience/procedure-projection.ts::skillExport` 已导出 disabled `SKILL.md` + `PROCEDURE.json`；27 个 Procedure/Trace 测试通过 | `code` | 编译器已有；全局多项目证据仍缺 |
| Memory 整合 | 文档未提 | `memory-consolidation.ts`、`craft_memory_consolidate` | `code` | 不是 Dreaming；不要混称 |
| SIM | 只有 ADR-0047 | `promoteProject` / `feedback` 追加 `sim.experience` / `sim.feedback` | `code` | 类型与事件已有；routeable 强制完整 SIM 未做 |
| 验收报告 | 文档要求真实证据 | `buildPairedAcceptanceReport` 已从 paired manifest 推导 host/arm/task/latency/安全门；`injection` 与 `fixture_clean` 是 enable 必填证据 | `code` | 正式报告只应使用 paired 版本 |
| Prompt 注入预算 | 文档未提 | `core/interfaces/hook-watchdog.ts`：按事件给出 30s 兜底（SessionEnd/PreCompact 15s），`CRAFT_HOOK_WATCHDOG_MS` 可在 2.5s–60s 内覆盖 | `code` + 真实 trace | 修复了冷启动首条提示被 2.5s watchdog 截断的问题；真正限制仍是宿主 manifest 超时 |
| 未完成 Workflow 接续 | 文档未提 | `core/unfinished-workflow.ts` + `UserPromptSubmit` 注入 `unfinished_workflow`（状态句柄 = invocation_id，content-free）；Host 调 `craft_procedure_invocation_resume` | `code` + 单测 | 投影与注入已实现；Host 自动 resume 未做 |
| Workflow 建设评审 | 文档未提 | [Workflow 建设深度思考](../research/craft-context-workflow-construction-review-2026-12-06.md)：提取/约束/状态/迭代四纵切 + 业界证据台账 | `doc` | 设计入口；W1/W2/W3/W4 均已有最小实现与单测；真实宿主 pilot 待做 |
| Claude 会话 Trace 提取 | 文档未提 | `codex-host-trace-capture.ts` 按 `session_host` 生成 `${host}_tool_*`/`${host}_host_trace_*`；`isHostTraceToolEvent`；`withClaudeCommandResult` marker；`experienceTraceDistill` 与 craft-experience 提取白名单接受 `codex|claude` | `code` + 单测 | Claude 捕获/Stop/蒸馏 5 个新测试通过；真实 Claude CLI 会话的 pilot 证据待下次套件 |
| Workflow 偏离与 replan | 文档未提 | `procedureDecisionEvaluate` blocked 写 `procedure_graph_deviation`；`craft_procedure_graph_deviation_replan` 生成 test_version 候选，不改 current/不推进 invocation | `code` + 单测 | `tests/procedure-decision.test.ts` 覆盖 deviation 落库/幂等/replan 候选 |
| 失败观察驱动修订 | 文档未提 | `learningCycleFailureRevision` 配对 failed + recovery-passed observation，写 `workflow_evolution_revision`（只存 digest），复用 workflow evolution gates | `code` + 单测 | W3/W4 相关测试 43 项通过；真实失败→成功 v1→v2 pilot 未做 |
| effectScore | 计划要求 confidence/sample_count | `effectScoreDetail` 返回 score/confidence/sample_count，正式排序仍使用 score | `code` | 已实现 |
| WorldEntity/Relation 参与召回 | 世界模型文档说关系参与召回/晋升 | `GovernanceRecord` 有 `world_entity_refs`/`world_relation_refs`；`search` 过滤 revoked/stale/needs_review 实体和非 active 关系 | `code` | 已实现召回门禁；晋升绑定仍按现有 verdict 合同 |
| Scope Envelope custody | CONTEXT 说 custody/audience/purpose/retention/tenant | `ScopeEnvelope` 与 `normalizeScope`/`scopeMatches` 已支持 custody；retention 仍为 tag 列表 | `code` | 已实现；结构化租期保持 tag 语义 |
| Dreaming | 计划要求 advisory-only 复核 | `core/self-evolution/dreaming.ts` + `craft_self_evolution_dreaming`，检查缺 SIM、重复 digest、负反馈、stale、缺 Markdown；只报告不写入 | `code` | 已实现 advisory-only |
| SIM 强制 | ADR-0047 说 routeable 资产要求完整交接 | 新项目/全局晋级均追加完整 SIM；`hasCompleteSim` 可审计；存量 routeable 记录保留 grace period 可读 | `code` | 已实现事件与审计；到期后降级策略未配置 |
| 元演化 | 计划 P7 | `core/self-evolution/meta-evolution.ts` + `craft_self_evolution_meta_evolve`：只允许 retrieval_weights/staleness_thresholds/consolidation_cadence/scenario_selectors；要求 eligible paired + held-out + rollback ref；Frozen Floor/Core Policy/identity/evaluator 直接拒绝 | `code` | 受控准入门已实现；真正应用与回滚执行仍是研究项 |

## 5. 文档自身的不一致

1. **阶段编号三套并存**
   - `craft-context-codex-self-evolution-ideal-state`：P0–P4；
   - `craft-context-self-evolution-comprehensive-plan`：Phase 0–6；
   - 计划文件/`.scratch/todo.md`：P0–P7。
   同一句“P3”在不同文档指不同东西。需要一张映射表，或只保留一套编号。

2. **状态陈述过期**
   - 理想态文档仍以 HEAD `763132b...` 和 2026-11-19 快照为基线，并称没有 Ontology 指针；代码已有。
   - gap review 引用已删除的 `scenario-registry.ts`，并称无多信号检索；代码已有 BM25/vector/RRF。
   - operations 文档写“89 个工具”，当前 bundle 是 93。
   - `docs/README.md` 写“11 条 ADR”，实际 41 条（新增 0048 后 42）。

3. **Host 门槛概念冲突**
   - `CONTEXT.md` 说 Host 组合由 Activation/Deployment 绑定，避免硬编码 Host 名称。
   - 代码 `self-evolution-acceptance.ts` 固定 `two_hosts=codex+orca` 和 `two_cli_hosts=codex+claude`。
   - pilot 计划仍只写 Codex，没有 Claude。
   需要明确：Reference Pilot v1 是否固定 `codex+claude`；若是，改 CONTEXT；若否，把 gate 改成合同配置。

4. **本地可读目录没有 ADR**
   - 代码已经改变正文/索引/镜像边界，但没有 ADR；operations 文档也没写 `content/` 和 `records/`。
   - 需要 ADR-0048 和 operations 存储章节更新。

5. **概念词缺失**
   - `CONTEXT.md` 没有 `Content Ref`、`Human-readable Content Tree`、`Paired Pilot Manifest`、`SIM` 的术语条目（SIM 只有 ADR）。
   - 文档说“Concept 六分类”，但 `GovernanceRecord` 没有 `concept_kind`，自进化记录只有 `asset_kind`；两个轴没有在文档里说清。

## 6. 下一步怎么改

### Step 0：文档收敛（先做，低成本）

- 以本文为状态入口；旧计划只保留“设计意图”，不再声称当前状态。
- 增加 ADR-0048：人读 Markdown 是正文源，SQLite/JSON 是可重建索引；镜像和 sidecar 不是权威。
- 更新 operations 的存储章节、工具数量、真实证据边界。
- 更新 CONTEXT：`Content Ref`、`Human-readable Content Tree`、`Paired Pilot Manifest`、`SIM`；明确 `asset_kind` 与 `concept_kind` 的区别。
- 修正 `docs/README.md` 的 ADR 数量和 ADR 索引中 0039/0040 的错位。

### Step 1：把“真实 pilot”做成唯一验收门

- 固定 10 个真实代码任务（修 bug、实现需求、重构、安全/测试至少 2 类）。
- 同一 Git 快照两份副本，Claude/Codex 各 5 enable + 5 disable，独立判分。
- 把 `buildAcceptanceReport` 改成从 paired manifest/receipt 生成，不再接收调用方数组。
- 接 `evaluation-runs.ts` 的 paired 逻辑，输出 `eligible/rejected/inconclusive`。
- 证据直接落在本地可读目录，人工可复核。

### Step 2：让“文档承诺”与代码一致

按优先级只补会影响 pilot 的：

1. `ScopeEnvelope.custody` 已实现；retention 明确保持 tag 语义，不引入结构化租期。
2. WorldEntity/Relation 召回门禁已实现（revoked/stale/needs_review 与非 active 关系不召回）；晋升绑定仍按现有 verdict 合同。
3. SIM 事件已在项目/全局晋级与反馈中追加；`hasCompleteSim` 供审计与未来到期降级使用。
4. `buildPairedAcceptanceReport` 已从 paired manifest 生成 host/arm/task/latency/安全门证据；legacy supplied-records 报告只为兼容保留。
5. Dreaming 已实现 advisory-only；六路检索与 P7 元演化中的“真正应用/回滚执行”仍标记 research，不进入当前验收。

### Step 3：之后才做 P6/P7

Procedure skill export 已有，但全局多项目证据、invocation feedback 回流、rollback pointer 需要等 pilot 数据。P7 元演化在 pilot eligible 之前不启动。

## 7. 当前验证命令

```bash
cd craft
node --experimental-strip-types --test \
  tests/self-evolution-acceptance.test.ts tests/self-evolution-sim.test.ts \
  tests/self-evolution-dreaming.test.ts tests/self-evolution-meta-evolution.test.ts \
  tests/self-evolution-world-recall.test.ts tests/scope-envelope.test.ts \
  tests/markdown-index.test.ts tests/markdown-tools.test.ts tests/component-plugins.test.ts

node --experimental-strip-types scripts/ci/check-doc-links.ts
node --experimental-strip-types scripts/ci/audit-surfaces.ts
node --experimental-strip-types scripts/smoke/plugin-smoke.ts

# realistic coding fixture (one task, both arms)
CODING_PILOT_OUT=../.scratch/coding-pilot-v8 \
  node --experimental-strip-types scripts/e2e/coding-pilot.ts
```

## 8. 一句话结论

**理想态方向是对的；错的是把“能力地图”当成“当前验收清单”。** 现在应把文档收敛为“一个纵切 + 一套证据等级 + 一个 pilot 门”，先把本地可读、真实配对、可回滚这条线做实，再谈 Dreaming、全局化和元演化。
