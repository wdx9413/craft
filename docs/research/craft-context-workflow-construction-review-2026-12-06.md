# Workflow 建设深度思考：从会话提取流程 → graph 约束 → 状态记忆 → 持续迭代（2026-12-06）

状态：设计评审 + 差距清单。目标：让 craft-experience 的"经验 → 工作流"成为可从真实会话生长、可约束执行、可跨会话续跑、可自我迭代的闭环。

## 1. 问题拆解（用户提出的四个能力）

| 能力 | 一句话定义 | craft 现状等级 |
|---|---|---|
| A. 从会话提取流程 | 成功轨迹 → 可复用 Procedure/Workflow 候选 | `code`（仅 Codex trace，无真实会话证据） |
| B. graph 约束执行 | 节点/边/门控限制 agent 不偏离 | `code`（两套 graph，单测齐全，无真实执行证据） |
| C. 执行状态记忆 | 当前节点、绑定、产物、resume | `code`（invocation 内；跨会话缺） |
| D. 持续迭代优化 | 多次执行 → 反馈 → 新版本 graph | `code`+mock-smoke（真实模型闭环未验证） |

## 2. 现状盘点（代码证据）

### A. 会话提取：骨架在，入口窄

- 输入是 Codex Hook 落库的 trace_event（白名单：`host.tool.completed`、`task.terminal_verification`），不是原始会话：`core/application/use-cases/trace-distillation.ts:26-57`。
- **硬性只支持 `host === "codex"`**：`use-cases/trace-distillation.ts:277`（`throw new Error("Trace distillation currently supports Codex Hook traces only")`）。Claude 会话在 Hook 里同样落 trace（`--host claude`），但提取入口拒绝它。
- 提取由模型代提交（`workflow-evolution.ts:219-290` observe→propose→submit），observation 要求两个独立 `live_hook` 会话，候选步骤全部标 `inferred/unverified`，经 learning work item 的 shadow→held_out→signoff→canary 四阶段门。
- 缺口 1：Claude 会话不可提取（真实修复成本低：trace 已有，只是入口校验拒绝）。
- 缺口 2：host_observed 段只能照抄事件字段，模型归纳的部分没有"回到代码/测试验证"的闭环证据。
- 缺口 3：`.craft_data/experience` 目前为空——从未有真实会话跑通过提取。

### B. graph 约束：两套图，运行时约束完整

- 编译期 DAG：`core/workflow-dag.ts:23-130`（cycle/依赖校验 + lifecycle 门），checkpoint/resume 见 `workflow-dag.ts:132-144`（state_digest 漂移 → needs_replan）。
- 运行时图：`craft-experience/procedure-graph.ts:23-68`——节点限 `action/condition/human_gate/subworkflow`，副作用限 `read_only/local_write`，边限 6 种 kind，`human_gate` 必须有 `human_resume` 边，每个 subscenario 有 `max_transitions/max_visits/max_traversals` 预算。
- 执行校验：`core/application/procedure-graph-progress.ts:41-114`——边必须从 active_node 出发、边 kind 必须匹配已验证 receipt 的结果、重访必须显式 rework 边、预算超限强制 handoff。
- 偏离处理：无匹配边 → blocked（`procedure-decision.ts:65`）；resume 不允许重置，必须声明式 transition（`procedure-invocation.ts:199`）。
- 缺口：偏离只有 blocked 一态，没有"偏离检测→召回/建议修正图"的回路（业界 PEV 的 validate 节点）。

### C. 状态记忆：invocation 内持久化，跨会话缺语义

- `procedure_invocation.graph_state`（active_node/bindings/visits/traversals/segments）+ `procedure_graph_transition` 账本（`procedure-graph-progress.ts:109-110`）；绑定键落到 `durable_work_item`。
- 恢复：`procedure-invocation.ts:191-233` 按 snapshot/recovery evidence resume。
- 缺口：恢复限定同一 store/invocation；没有"下次对话自动发现未完成 workflow 并接续"的用户可见语义。MCP 2026-07 版已转向显式状态句柄（SEP-2567 方向），craft 的 invocation id 天然就是状态句柄，缺的是把它暴露进 Host 上下文注入。

### D. 持续迭代：门齐全，闭环靠外部模型

- 两次独立 passed 会话 → `workflow_task_promotion_receipt` → candidate 转 verified（`core/application/use-cases/learning-cycle.ts:385-470`）。
- 版本化：`craft-experience/graph-version-manifest.ts:11-33`（current/test 双版本 graph.yml）；反馈降级：`core/application/host-feedback-procedure-demotion.ts:14-60`（trusted task-effect 失败 → 撤销发布）。
- `workflow-evolution.ts` 明言 kernel "不创建、不晋升、不执行 Workflow"——闭环依赖外部 Host 调 MCP 工具提交。
- 缺口：真实模型 API 的自动迭代只有 fixture smoke；没有"执行数据 → 差距诊断 → 起草 diff → 人工审批发布"的 n8n self-healing 式通道。

### E. 治理关系：procedure 与 self-evolution 两套并存

- `procedure` 是合法 asset_kind（`self-evolution/types.ts:8,339`），但 self-evolution 目录内无任何 `experience_procedure` 引用；procedure 走自己的 release/gate 体系。两套治理未打通——这是文档/架构债，不是功能缺失。

## 3. 业界调研结论（全部有来源核验）

### 提取

- **AWM**（arXiv 2409.07429）：从成功轨迹归纳 workflow，按子任务去重合并，在线模式边做边进化，跨域泛化优于离线。→ craft 的 trace-distillation 是同型设计；差在"归纳质量验证"和"跨域去重合并"。
- **Voyager**（arXiv 2305.16291）：技能=可执行代码+嵌入描述，存库检索复用。→ craft 的 procedure 有 definition/projection，但没有"检索时注入"的机制（procedure 注入 Host 的路径存在但默认关闭）。
- **Claude Code 官方 memory**：只记偏好/决策笔记，**不能自动提取流程**。→ 这正是 craft-context 的差异化机会，也解释了为什么必须自己建。
- **TraceCompiler**（arXiv 2608.02680）：轨迹编译为近似确定性 workflow。→ 与 craft 的 distill→graph 同向。

### 状态保持

- **LangGraph**：每步 checkpoint，支持 time-travel；社区明确指出 checkpoint ≠ durable execution（崩溃重入需自建）。→ craft 的 graph_state + transition 账本对齐"快照"层；durable execution 层靠 durable_work_item，但"精确重放单次调用"没有。
- **Temporal/Restate**：每次 LLM/工具调用记 journal，崩溃后精确续跑。→ craft 的 invocation segment 已是 journal 雏形。
- **MCP SEP-2567**：sessionless + 显式状态句柄。→ craft 的 invocation id = 状态句柄；缺 Host 侧可见性。

### 迭代

- **ExpeL**（arXiv 2308.10144）：对比成败轨迹，ADD/EDIT/UP/DOWNVOTE 维护 insight，重要度归零淘汰。→ 可直接借给 procedure 条目的淘汰机制。
- **GEPA**（arXiv 2507.19457）/TextGrad：文本反馈当梯度，反思式定向改单个模块，rollout 比 RL 少 35 倍。→ 对"步骤文本改写"最合适。
- **n8n Self-healing**（2026-12-01）：失败后 Assistant 调查执行数据、起草修复 diff、**人工审核后才发布**。→ 与 craft 的 signoff 门完全同构，验证了"AI 起草 + 人工审批"是安全形态。

### 偏离防护

- **NeMo Guardrails**：Colang 程序化约束行为流。→ craft 的 graph 边约束已覆盖。
- **PEV（Plan-Execute-Validate）**：execute 后加 validate 节点核对计划再 replan。→ craft 缺的正是 validate 回路；可做成 graph 里的标准节点类型或运行时检查。
- **AFlow**（arXiv 2410.10762）：MCTS 搜索 workflow 空间，成本高，适合离线。→ 不建议现在做。

## 4. 建设计划（四个纵切，按优先级）

### W1：把 Claude 会话纳入提取（已完成）

**实测结论：这不是放开一个 `if`。** trace 捕获层在 `core/interfaces/codex-host-trace-capture.ts` 有约 30 处 Codex 硬编码：

- `traceIdentity` 把 `session_host`、trace id 前缀 `codex_host_trace_`、task id 前缀 `codex_hook_turn_` 写死（:34-37）；
- 所有 `traceStart` 都传 `host: "codex"`（:270,:303），事件 `source: "codex"`（:313,:327）；
- terminal 校验按 `operation_id === "codex_task_terminal_verification"` 和 `source === "codex"` 匹配（:362-393）；
- 提取侧同样按 `codex_tool_*` operation id 白名单（`craft-experience/trace-distillation.ts:16`）和 `host !== "codex"` 拒绝（`use-cases/trace-distillation.ts:277`、`trace-distillation.ts:85,101,151`）。

Claude 的 PostToolUse payload 与 Codex 不同（实测：`tool_response` 是 `{type,filePath,content,...}` 对象而非 exit_code；无 `turn_id`，只有 `prompt_id`）。W1 的实现（已完成）：

1. host 作为参数贯穿 `traceIdentity`/`traceStart`/事件 source/terminal 校验，operation id 改为 `${host}_tool_*`（`claude_tool_*`），trace/task id 前缀也按 host 生成；
2. Claude 的 `prompt_id` 由既有 `correlateTurn` 映射为 `turn_id`；`withClaudeCommandResult` 已把原生完成归一为 `{status:"passed"|"failed"}`，`normalizedToolResult` 同时接受 `exit_code` 与 `status`；未被 marker 标记的 caller-supplied `status` 仍是 `unknown`（fail-closed）；
3. 提取侧（craft core 与 craft-experience 两处）白名单改为按 `tool_category` + `${host}_tool_*` 组合，`host` 接受 `codex|claude`；
4. 新增 Claude trace 捕获、Claude 原生完成、Claude Stop terminal、Claude 蒸馏、跨 host 前缀拒绝共 5 个测试；全部 Codex trace 测试保持通过。

验收证据：`tests/codex-host-trace-capture.test.ts` 新增 3 个 Claude 测试；`tests/experience-trace-distillation.test.ts` 新增 2 个 Claude 测试（含 MCP 公共工具端到端 `captured`）；`craft-capability/capability/craft-experience/tests/trace-distillation.test.ts` 27/27 通过。未做：Claude 真实 CLI 会话的 pilot 级证据（复用 coding-pilot fixture 的下一次套件运行）。

实现要点：
- `core/interfaces/codex-host-trace-capture.ts`：`hostOf`/`toolDefinition(host, ...)`/`traceIdentity(..., host)`；`isCodexHostTraceToolEvent` 推广为 `isHostTraceToolEvent`；`queueStopIntent` 把 `session_host` 写入 stop intent，旧记录回退 Codex；`queueTerminalRetry` 允许 pending retry 接受首个已验证 Observation（Claude 原生完成晚到场景）。
- `core/interfaces/codex-hook-command-result.ts`：新增 `verifiedClaudeCompletions` WeakSet 与 `isVerifiedClaudeCommandCompletion`/`carryVerifiedClaudeCommandCompletion`；`nativeAsyncVerificationResults` 的完成也带 marker。
- `core/interfaces/codex-hook-bridge.ts`：`tool()` 对两宿主捕获；Claude 原生完成在 turn 已关闭时仍写入 journal（`traceTerminal` 分支），否则原始 receipt 无法 finalize。
- `core/application/use-cases/trace-distillation.ts`：`experienceTraceDistill` 接受 `codex|claude`；事件白名单按 host 前缀；Observation source 校验 `host:${host}`。
- `craft-capability/capability/craft-experience/trace-distillation.ts`：`normalizeSources` 接受两宿主，MCP/verification operation 前缀按 host 校验；已重建 dist 并同步到本机安装（registry 下线，无法正式发布）。

### W1.5：先修 hook 预算（已完成）

排查 W1 时发现一个真实缺陷：Hook 的 watchdog 曾被设为 2.5s（PostToolUse），会打断需要约 8s 的 trace 写入，导致 trace 缺失、提取无源。现已改为 30s 兜底（`core/interfaces/hook-watchdog.ts`），宿主自身的 manifest 超时仍是真正限制。这解释了 pilot 中"注入未完成"的部分失败。

### W2：workflow 状态句柄进入 Host 上下文（跨会话接续）— 最小切片已实现

已实现 `core/unfinished-workflow.ts` + 单测 `tests/unfinished-workflow.test.ts`：

- `unfinishedWorkflowHints(records, scope)`：从 `procedure_invocation` 选出 `lifecycle ∈ {active,blocked,failed,inconclusive}` 且未到 exit（`graph_state.active_node !== null`）的记录，按 scope 过滤，最多 5 条。
- `unfinishedWorkflowContext(...)`：输出 content-free 的 `craft.unfinished_workflow.v1` 载荷，只含 `invocation_id`（状态句柄）、`procedure_id/version`、`active_node`、`lifecycle`、`recovery_action`；不含 bindings/artifacts/正文。
- 接入 `codex-hook-bridge` 的 `UserPromptSubmit`：作为 `additional_workflow` 字段加入注入上下文，并在"空响应"判定里计入，使仅有待续任务时也会注入。

后续（未做）：
- Host 侧"继续"意图识别并自动调用 `craft_procedure_invocation_resume`；
- 跨会话把 invocation 与用户可见任务名绑定；
- 验收：两个真实会话，第一个中断于 human_gate，第二个收到"停在节点 Y"并成功 resume。

### W2.1：修复上一个会话遗留的记忆捕获回归（已修）

排查 W2 时发现 `codex-hook-bridge` 里上一会话未提交的 `routeValueGateDecision` 门把 memory 分支的 `store_as_fact` 判为 "scenario domain mismatch"（事实默认路由到 knowledge），导致自动记忆捕获被静默丢弃，`tests/codex-hook-bridge.test.ts` 17 项回归。修法：memory 分支只做 `decideFrozenFloorWrite` 写路径检查，domain 路由仅用于 knowledge 分支。另回退了 SessionEnd 的 fire-and-forget 改动——它使 Supervisor 失败不再产生 systemMessage，破坏可观测性。

### W3：偏离检测的 validate 回路（已完成最小切片）

- `procedureDecisionEvaluate` 的三类 blocked（unknown guard、无唯一匹配边、unsafe rework）现在写入 `procedure_graph_deviation`：记录 invocation/node/receipt/snapshot/expected_edges/fact digest，content-free，`host_execution_authority: false`；不创建 `procedure_host_decision` 或 `procedure_graph_transition`，不改 invocation lifecycle。
- 新增 `craft_procedure_graph_deviation_replan` / `service.procedureGraphDeviationReplan`：从指定 deviation + `candidate_patch` 生成新的不可immutable procedure candidate，调用现有 `procedureConfigurationSave` + `syncGraphVersionManifest`，让 `test_version` 指向候选；`current_version` 不变，invocation 不推进，candidate 保持 `routeable: false`。
- 验收证据：`tests/procedure-decision.test.ts` 扩展 blocked deviation 落库/幂等断言，并新增 replan 用例断言 test candidate、current 不变、无 transition；另新增只读节点 `local_write` + `allowed_effects:["read_only"]` 候选被 graph control 拒绝的用例。现有 `procedure-runtime-graph`、`graph-version-manifest`、`procedure-invocation` 测试保持通过。
- 说明：“只读节点尝试 local_write”的验收口径是候选图保存/编译阶段被既有 graph control 校验拒绝，而不是旧 invocation 的 dispatch 阶段自动产生偏离。

注意：transition 层的 fail-closed throw（snapshot drift、budget、edge mismatch 等）仍未逐条写 deviation；本轮覆盖的是决策层 blocked 与显式 replan 候选，不把诊断当授权事实。W3 replan 调用 `procedureConfigurationSave`，候选图必须通过既有 graph control 校验；无效 effect/subscenario 组合会被拒绝，不会产生 test 候选。

### W4：执行数据驱动的迭代（最小切片）

- 失败路径已经被 learning-cycle 写成 `outcome: failed` observation（调研修正了文档中“当前只收成功”的旧说法）。本轮新增 `learningCycleFailureRevision` / `craft_learning_cycle_failure_revision`：要求一条 failed observation + 一条独立 recovery-passed observation，绑定同一 scenario signature、不同 source/session，并校验 base procedure version/content digest 与 target step/node digest。
- 修订记录 `workflow_evolution_revision` 只保存 `revised_text_digest` / `counterfactual_lesson_digest`，不存正文；复用 `workflowEvolutionPropose` 产生 `workflow_evolution_request`，再进入现有 shadow→held_out→signoff→canary 门；`host_execution_authority: false`，不新造 terminal observation。
- 验收证据：新增 `tests/learning-cycle-failure-revision.test.ts`（3/3）覆盖 failed+recovery-passed 生成 revision/request、重复调用幂等、原文不落库（仅 digest/pointer）、同 session/同 source id/错 outcome/错 scenario/unsafe prose/stale base 拒绝；`tests/procedure-decision.test.ts` 覆盖 W3 replan 与非法 effect；`tests/learning-cycle-evaluation-binding.test.ts`、`tests/historical-learning-replay-lineage.test.ts`、`tests/experience-trace-distillation.test.ts` 相关测试通过。完整“同一任务失败→新版本成功→v1→v2 graph 演进”的真实会话 pilot 仍未做。

### 非目标（现在不做）

- MCTS/全局 workflow 搜索（AFlow 类，成本高无真实证据需求）。
- 权重级自演化；LangGraph 式通用 checkpoint 产品化（craft 已有 invocation 级）。
- 把两套治理立即合并（先文档说明边界，等 W1-W4 有真实证据后再统一）。

## 5. 与 self-evolution 的关系

procedure 的 learning work item 四阶段门（shadow→held_out→signoff→canary）与 self-evolution 的 candidate→project_current→canary→global 状态机同构。短期不合并代码，但验收报告应把 procedure 晋升计数纳入 `buildPairedAcceptanceReport` 的资产统计，使"提取到的工作流被复用"成为 pilot 证据的一部分。

## 6. 证据台账（外部来源）

| 来源 | 核验状态 | 对本计划的作用 |
|---|---|---|
| AWM arXiv 2409.07429 / github.com/zorazrw/agent-workflow-memory | 搜索确认 | W1 提取设计参照 |
| Voyager arXiv 2305.16291 | 搜索确认 | 技能检索注入参照 |
| TraceCompiler arXiv 2608.02680 | 搜索确认 | distill→graph 同向佐证 |
| LangGraph persistence docs | 搜索确认 | checkpoint vs durable 区分 |
| Temporal/Restate durable agents docs | 搜索确认 | journal 粒度参照 |
| MCP SEP-2567（sessionless + state handles） | 搜索确认 | 状态句柄语义对齐 |
| ExpeL arXiv 2308.10144 | exa 核实 | 条目淘汰机制 |
| GEPA arXiv 2507.19457 / TextGrad arXiv 2406.07496 | exa 核实 | W4 步骤文本优化 |
| n8n Self-healing workflows 2026-12-01 | exa 核实 | W4 人工审批形态 |
| NeMo Guardrails | 搜索确认 | 偏离约束参照 |
| PEV（LangChain plan-and-execute） | 搜索确认 | W3 validate 回路 |
