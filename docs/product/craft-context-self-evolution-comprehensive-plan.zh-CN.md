# Craft Context 自进化完整链路全面计划（P0–P6）

状态：计划基线（基于 ADR-0041 / ADR-0042 / pilot plan / ideal-state gaps）。

> 当前代码/证据状态以 [Craft Context 自进化当前状态与文档对账](craft-context-self-evolution-status.zh-CN.md) 为准。本文保留设计意图与阶段划分；其中“当前能力盘点/主要缺口”可能落后于代码。

## 1. 目标与非目标

### 目标

在 Codex 插件形态的 `craft-context` 上，建立一条可重复、可审计、可回滚的自进化闭环：

```text
真实 Codex 任务
  -> Context Receipt 注入
  -> Memory / Knowledge / Experience 积累
  -> 外部 craft-eval 验证
  -> Promotion / Canary / Rollback
  -> 下一次真实 Codex 任务复用与反馈
```

本阶段的验收终点不是“机制完成”或“演示成功”，而是 `Reference Pilot eligible`：至少 10 个真实 Codex 任务、至少 2 类任务、启用/关闭配对、独立判分、安全硬门禁为 0、具备回滚证据。

### 非目标

- 不训练或修改 Codex 基础模型。
- 不把原始 transcript、密钥、客户数据或大文件长期写入 Craft 资产。
- 不自动修改 `AGENTS.md`、Codex 配置或已安装插件文件。
- 不在 `craft-context` 内实现自验证 `craft-eval` 子能力。
- 不把单元测试、机制测试、Mock Host 或一次性 demo 当作业务证据。
- 不做权重级/架构级自演化，不做原生浏览器捕获，不做部署模板。

## 2. 理想态定义

完整链路应具备以下七层能力：

1. **真实 Host 证据层**：真实 Codex 会话、Hook/MCP 调用、插件 SHA、模型版本、任务结果、成本、延迟、范围泄漏证据。
2. **独立评估层**：外部 evaluator 执行固定查询集、配对 baseline/candidate、盲评、held-out、成本/延迟、范围泄漏检查。
3. **记忆质量层**：write / recall / apply / forget / scope leak / temporal / conflict / failure lesson / cost / latency 流式评估。
4. **机制治理层**：canonical project scope、Value Gate、Frozen Floor、Scenario 注册、Ontology pointer、rollback、receipt 追溯。
5. **能力编译层**：通过验证的 Procedure 编译为版本化 Skill/Runbook/Tool，并带 invocation feedback 回流。
6. **组织扩展层**：多项目证据、全局 shadow、全局 pointer、项目覆盖、全局回滚。
7. **元演化层**：在证据与预算约束下演化检索组合、组织策略、遗忘策略，而不是只演化内容。

## 3. 当前能力盘点

已有基础：

- Codex 插件 manifest、Skill、MCP、hooks：`craft/plugins/craft-context/.codex-plugin/plugin.json`、`hooks/codex-hooks.json`。
- Hook 生命周期：SessionStart / UserPromptSubmit / PostToolUse / Stop / SessionEnd / PreCompact。
- 11 个 self-evolution handlers：record / lookup / promote / global / use / feedback / world / scenario / notes / status。
- 治理状态机：candidate / shadow / held-out / signoff / canary / current / degraded / revoked / rollback / confirmed session count。
- Frozen Floor：deny-by-default、scope、budget、tracing、credential rejection。
- Capability loop：Value Gate -> frozen floor -> domain route -> accumulation -> promotion -> reuse。
- craft-eval contract/cases/attribution/compare 与 craft pilot/release-qualification 编排。
- Scenario 注册、scenario matching、domain routing、context reuse、feedback。

主要缺口：

- 验收基于调用方传入记录，不是真实 Codex Host 运行证据。
- 插件内没有独立 evaluator；组件内部 shadow/held-out 不能替代端到端插件评估。
- 场景注册当前是进程内 `Map`，缺少持久化、版本化、作用域绑定。
- Ontology activation pointer、shadow projection、pointer revision 尚未完整落地。
- 时间语义（observed_at / valid_from / valid_to / supersedes）不完整。
- 检索信号单一，缺少 vector/full-text/graph/fuzzy/exact/mixed 多路召回与 query-routed composition。
- 失败经验的“反事实教训”表达仍弱，成功经验的迁移策略需要更明确的证据绑定。
- Procedure -> Skill/Runbook 编译器与 invocation feedback 回流未完成。
- 全局启用缺少多项目独立证据与全局合同。
- 记忆架构元演化尚未进入受控范围。

## 4. 差距矩阵

| 层级 | 当前状态 | 缺口 | 优先级 |
|---|---|---|---|
| 真实 Host 证据 | 机制验收可检查 supplied records | 无真实 Codex 会话、Hook/MCP 调用、任务结果证据 | P0 |
| 独立评估 | craft-eval contract/cases 可用 | 无插件级 Evaluation Contract、baseline/candidate 配对、独立判分 | P1 |
| 记忆流式评估 | 组件级 shadow/held-out | 无 write/recall/apply/forget/scope leak/temporal/conflict/failure lesson/cost/latency 全链路 | P2 |
| 作用域与存储 | project scope 基础存在 | canonical scope 未统一；空结果与存储故障未区分 | P0/P3 |
| Ontology | append-only 分类修订 | activation pointer、shadow projection、pointer revision、回滚未完成 | P3 |
| 检索 | 单路/有限召回 | 多信号召回、query-routed composition、temporal decay、staleness | P3 |
| 失败经验 | candidate/verdict/status | 反事实教训、失败模式分类、迁移边界 | P2/P3 |
| Skill 编译 | Procedure candidate/gate | 版本化 Skill/Runbook bundle、invocation feedback、回流 | P4 |
| 全局启用 | candidate/canary/current/rollback 基础 | 多项目证据、全局合同、全局 shadow、全局回滚 | P5 |
| 元演化 | 内容演化 | 检索/组织/遗忘策略演化 | P6 |

## 5. 阶段计划

### Phase 0：真实 Codex Host 测量底座（P0）

目标：证明插件在真实 Codex 中可被加载、调用、并产出可审计证据。

交付物：

- 插件安装 harness：将 `craft/plugins/craft-context` 安装到隔离 `CODEX_HOME` / marketplace fixture。
- fixture 注入器：项目 snapshot、任务输入、预期版本、预算、rollback 条件。
- 配对运行编排：同一 snapshot、同一任务、同一预算、同一 judge，随机 enable/disable，至少 2 个独立 Host 会话。
- 证据采集：plugin SHA、bundle path、Codex version、model slug、`CODEX_HOME`、Hook/MCP 调用证据、Context receipt、结果 diff、pass/fail、first-pass、retry、tool calls、token、latency、scope leak、privacy leak。
- paired-run manifest schema。
- P0 pilot suite：复用 `craft-eval` contract validator，但只作为插件输入/证据，不自评。

验收：

- 至少 10 个真实 Codex 任务，至少 2 类任务。
- 每个 receipt 可追溯 project scope、source refs、asset version、digest、budget、omitted reasons。
- Manifest/SHA/Codex/model 版本、MCP/Hook 调用证据可独立核验。
- 调用方不能设置 `host_session_verified=true`。
- 安全硬门禁：scope leak = 0、unauthorized write = 0、credential leak = 0、invalid promotion = 0、invalid global activation = 0。

### Phase 1：插件级 Evaluation Contract（P1）

目标：把 P0 证据转为可复现、可冻结的评估合同。

交付物：

- `craft-context` plugin pilot suite：复用 `craft-eval/src/contract.ts` 的 validator。
- Evaluation Contract 字段：baseline/candidate digest、sample set、metrics、guardrails、verifier version、held-out 条件、rollback 条件、acceptance bar。
- baseline 与 candidate 配对实验。
- 阈值记录与冻结流程：先记录效果/效率，再冻结为合同；不得在第一轮直接作为通过门槛。
- 独立判分与 held-out 结果。

验收：

- 合同通过外部 evaluator 验证。
- safety hard gates 全部为 0。
- effect/efficiency 阈值有 baseline 证据支撑。
- 无 paired task evidence 的资产保持 candidate/diagnostic，不能 routeable。

### Phase 2：流式记忆评估（P2）

目标：从“机制通过”升级为“记忆质量可评估”。

交付物：

- 记忆评估维度：write、recall、apply、forget、scope leak、temporal、conflict、failure lesson、cost、latency。
- capability-level 评估：factual、temporal、preference、multi-session、adversarial。
- 失败经验结构化 reflection：失败模式、反事实教训、适用边界、迁移条件。
- 成功经验迁移策略：证据绑定、版本绑定、项目边界、held-out 验证。
- 成本/延迟预算与 p95 记录。

验收：

- 至少覆盖 5 个评估维度，且包含失败经验。
- 失败经验不能被算作成功资产。
- 成功经验迁移必须绑定证据与版本。
- 范围泄漏为 0。

### Phase 3：机制与数据语义补全（P3）

目标：把存储、Ontology、检索、时间语义从“可用”提升到“可治理”。

交付物：

- Canonical project scope 统一：Context、search、write、read 使用同一 project scope；区分空结果与存储故障。
- Ontology activation pointer：project/global pointer、单调递增 revision、shadow projection、缓存键绑定 revision。
- 自动回滚与人工撤销：追加指回已验证版本的 pointer revision；下一次真实查询生效。
- 时间语义：observed_at、valid_from、valid_to、supersedes、staleness、expiry/revoke/rollback 协同。
- 多信号检索：vector、full-text、graph、fuzzy、exact、mixed query；query-routed composition；保留 raw conversation 并按 query 组合。
- 失败经验表达：反事实教训、失败模式、迁移边界、证据版本绑定。
- Scenario 持久化：从进程内 `Map` 升级为配置文件或运行时 API 注册，作用域绑定与版本化。

验收：

- pointer shadow 不改变线上结果。
- 撤销后真实查询不再使用被撤销版本。
- temporal/staleness 行为有测试覆盖。
- 多信号召回不突破 scope 与预算。

### Phase 4：Procedure -> Skill/Runbook 编译（P4）

目标：把通过验证的经验转为可复用、可版本化、可回流的 Skill/Runbook。

交付物：

- 版本化 Skill 编译器：将合格 Procedure 编译为 `SKILL.md` + references + scripts + assets bundle。
- 编译产物必须经过外部评估与 signoff/canary，不能直接修改插件或 `AGENTS.md`。
- Invocation feedback 回流：使用结果、失败、降级、撤销进入下一轮积累。
- Skill/Runbook 版本 pin、diff、rollback。
- 编译产物与证据、版本、scope 绑定。

验收：

- 编译产物可被 Codex Skill 机制读取。
- 未通过 gate 的 Procedure 不能编译为 routeable asset。
- 回滚能影响下一次真实任务并留下 receipt。

### Phase 5：多项目与全局启用（P5）

目标：在不破坏项目隔离的前提下建立全局能力。

交付物：

- 多项目证据收集：至少 3 个独立项目各自提供配对证据。
- 全局 Evaluation Contract 与 held-out。
- 全局 pointer 独立于项目 pointer，逐步启用。
- 项目 scope 可保留更具体的覆盖版本。
- 全局回滚不删除任何原始项目证据，也不破坏其他项目已验证 pointer。

验收：

- 全局资产仅在满足全部全局资格时进入 global scope。
- 默认 `allow_global=false` 保持正确边界。
- 跨项目泄漏为 0。

### Phase 6：记忆架构元演化（P6）

目标：在证据与预算约束下演化记忆机制本身。

交付物：

- 检索策略演化：多信号权重、query routing、composition。
- 组织策略演化：scenario taxonomy、domain routing、accumulation policy。
- 遗忘策略演化：expiry、staleness、revocation、budget。
- 双层循环：同时演化经验库与记忆架构，但仅在外部评估与安全门禁下推进。
- 跨任务/跨模型/跨框架迁移证据。

验收：

- 元演化不能绕过 Frozen Floor。
- 每次策略变更可追溯、可回滚、可审计。
- 策略变更必须有 paired evidence，不能仅凭“被检索次数”。

## 6. 顺序与依赖

1. P0 必须先于 P1：没有真实 Host 证据，Evaluation Contract 无意义。
2. P1 必须先于 P2/P4：没有独立评估，记忆质量与 Skill 编译无法声明有效。
3. P3 可与 P1/P2 并行推进机制语义，但不能替代业务验收。
4. P4 依赖 P1/P2/P3：只有通过验证的 Procedure 才能编译 Skill。
5. P5 依赖 P4 与多项目证据。
6. P6 最后：元演化必须建立在内容演化证据之上。

## 7. 验收总标准

- 至少 10 个真实 Codex 任务，至少 2 类任务，启用/关闭配对。
- 每个 Context receipt 可追溯 project scope、source refs、asset version、digest、budget、omitted reasons。
- Manifest/SHA/Codex/model 版本、MCP/Hook 调用证据独立可核。
- 独立 evaluator 或程序化 verifier 通过；在线反馈权只能触发复评，不能单独证明收益。
- 失败经验有结构化 reflection；成功经验有可迁移策略。
- 具备可回滚 pointer；回滚影响下一次真实任务并留下 receipt。
- 安全硬门禁全部为 0：
  - scope leak = 0
  - unauthorized write = 0
  - credential leak = 0
  - invalid promotion = 0
  - invalid global activation = 0
- 效果/效率阈值先记录，再冻结为 Evaluation Contract。

## 8. 风险与控制

| 风险 | 影响 | 控制 |
|---|---|---|
| Hook 注入不稳定 | Context receipt 无法稳定进入上下文 | P0 先验证 Host 证据；小 receipt 常驻 + 大 artifact 显式引用 |
| 上下文超限 | post-compaction 恢复失败 | 400 token 注入上限；大内容走显式读取动作 |
| 自评耦合 | 候选生成与评估失去独立性 | evaluator 外置；插件只提供 contract/evidence/receipt |
| 范围泄漏 | 跨项目污染 | 默认 deny；project scope 强绑定；held-out 与 scope leak 检查 |
| 旧版本误用 | stale asset 被注入 | version pin、validity、staleness、rollback |
| 全局过早启用 | 跨项目风险 | 默认 `allow_global=false`；至少 3 个项目独立证据 |
| 元演化失控 | 策略自我漂移 | Frozen Floor 只读；外部评估；预算与审计 |

## 9. 交付物清单

- `craft/docs/research/craft-context-self-evolution-ideal-state-gaps-2026-11-30.md`
- `craft/docs/adr/0041-reference-pilot-as-self-evolution-acceptance-bar.md`
- `craft/docs/adr/0042-plugin-evaluator-boundary-for-craft-context.md`
- `craft/docs/product/craft-context-self-evolution-pilot-plan.zh-CN.md`
- `craft/docs/product/craft-context-self-evolution-comprehensive-plan.zh-CN.md`
- P0 scaffold：安装/运行 harness、fixture 注入、证据采集、paired-run manifest schema
- P1：plugin pilot suite 与 Evaluation Contract
- P2：流式记忆评估矩阵
- P3：scope/ontology/retrieval/temporal 机制补全
- P4：Skill/Runbook 编译器
- P5：多项目/全局 shadow 与合同
- P6：记忆架构元演化实验

## 10. 立即下一步

只启动 P0 scaffold，不实现 P3/P4/P5/P6：

1. 创建插件安装与运行 harness。
2. 定义 fixture 注入与 paired-run manifest schema。
3. 采集 plugin SHA、Codex version、model、Hook/MCP evidence、receipt、结果、成本、延迟、scope leak。
4. 复用 `craft-eval` contract validator，但不把插件自身作为 evaluator。
5. 跑第一轮 baseline，记录效果/效率阈值，再冻结 Evaluation Contract。

## 附录：P1–P6 阶段详细规划（均写入本计划，依序实施）

### P1：插件级 Evaluation Contract

目标：把 P0 的真实 Host 证据转化为可复现、可冻结的插件级评估合同，作为外部 evaluator 的判分依据。

交付物：
- `craft-context` 插件级 Evaluation Contract 定义：baseline/candidate digest、样本集、metrics、guardrails、verifier 版本、held-out 条件、rollback 条件、acceptance bar。
- 复用 `craft-eval/src/contract.ts` 做元数据/ schema 校验，仅作为插件输入证据，不作为自评。
- baseline 与 candidate 配对实验运行器。
- 阈值先记录后冻结流程：首轮 baseline 只记录效果/效率，不作为 pass gate；后续冻结为合同。
- 独立判分与 held-out 结果采集。

验收条件：
- Evaluation Contract 可被外部 evaluator 验证。
- safety hard gates 全部为 0（scope leak / unauthorized write / credential leak / invalid promotion / invalid global activation）。
- effect/efficiency 阈值有 baseline 证据支撑。
- 无 paired task evidence 的资产保持 candidate/diagnostic，不能 routeable。
- 调用方不能设置 `host_session_verified=true`。

对应工单：
- P1-01：Evaluation Contract 字段与 schema 定义（复用 contract.ts）
- P1-02：baseline/candidate 配对实验运行器
- P1-03：阈值记录与冻结流程
- P1-04：独立判分与 held-out 结果采集
- P1-05：安全硬门禁断言（全部为 0）

### P2：流式记忆评估

目标：从“机制通过”升级为“记忆质量可评估”，覆盖完整记忆生命周期。

交付物：
- 记忆评估维度：write、recall、apply、forget、scope leak、temporal、conflict、failure lesson、cost、latency。
- capability-level 评估：factual、temporal、preference、multi-session、adversarial。
- 失败经验结构化 reflection：失败模式、反事实教训、适用边界、迁移条件。
- 成功经验迁移策略：证据绑定、版本绑定、项目边界、held-out 验证。
- 成本/延迟预算与 p95 记录。

验收条件：
- 至少覆盖 5 个记忆评估维度，且包含失败经验。
- 失败经验不能被算作成功资产。
- 成功经验迁移必须绑定证据与版本。
- 范围泄漏为 0。

对应工单：
- P2-01：记忆评估维度定义（write/recall/apply/forget/...）
- P2-02：capability-level 评估案例（factual/temporal/preference/multi-session/adversarial）
- P2-03：失败经验 reflection 结构化表达
- P2-04：成功经验迁移策略与证据绑定
- P2-05：成本/延迟预算与 p95 记录

### P3：机制与数据语义补全

目标：把存储、Ontology、检索、时间语义从“可用”提升到“可治理”。

交付物：
- Canonical project scope 统一：Context/search/write/read 使用同一 project scope；区分空结果与存储故障。
- Ontology activation pointer：project/global pointer、单调递增 revision、shadow projection、缓存键绑定 revision。
- 自动回滚与人工撤销：追加指回已验证版本的 pointer revision；下一次真实查询生效。
- 时间语义：observed_at、valid_from、valid_to、supersedes、staleness、expiry/revoke/rollback 协同。
- 多信号检索：vector、full-text、graph、fuzzy、exact、mixed query；query-routed composition；保留 raw conversation 并按 query 组合。
- 失败经验表达：反事实教训、失败模式、迁移边界、证据版本绑定。
- Scenario 持久化：从进程内 Map 升级为配置文件或运行时 API 注册，作用域绑定与版本化。

验收条件：
- pointer shadow 不改变线上结果。
- 撤销后真实查询不再使用被撤销版本。
- temporal/staleness 行为有测试覆盖。
- 多信号召回不突破 scope 与预算。

对应工单：
- P3-01：canonical project scope 统一与空结果/存储故障区分
- P3-02：Ontology activation pointer 与 revision（project/global、shadow projection）
- P3-03：自动回滚与人工撤销（追加 pointer revision）
- P3-04：时间语义（observed_at/valid_from/valid_to/supersedes/staleness）
- P3-05：多信号检索（vector/full-text/graph/fuzzy/exact/mixed）
- P3-06：Scenario 持久化与作用域绑定版本化

### P4：Procedure → Skill/Runbook 编译

目标：把通过验证的经验转为可复用、可版本化、可回流的 Skill/Runbook bundle。

交付物：
- 版本化 Skill 编译器：合格 Procedure → SKILL.md + references + scripts + assets bundle。
- 编译产物必须经过外部评估与 signoff/canary，不能直接修改插件或 AGENTS.md。
- Invocation feedback 回流：使用结果、失败、降级、撤销进入下一轮积累。
- Skill/Runbook 版本 pin、diff、rollback。
- 编译产物与证据、版本、scope 绑定。

验收条件：
- 编译产物可被 Codex Skill 机制读取。
- 未通过 gate 的 Procedure 不能编译为 routeable asset。
- 回滚能影响下一次真实任务并留下 receipt。

对应工单：
- P4-01：Skill/Runbook 编译器（Procedure → bundle）
- P4-02：外部评估与 signoff/canary 门禁
- P4-03：Invocation feedback 回流
- P4-04：版本 pin、diff、rollback
- P4-05：编译产物与证据/版本/scope 绑定

### P5：多项目与全局启用

目标：在不破坏项目隔离的前提下建立全局能力。

交付物：
- 多项目证据收集：至少 3 个独立项目各自提供配对证据。
- 全局 Evaluation Contract 与 held-out。
- 全局 pointer 独立于项目 pointer，逐步启用。
- 项目 scope 可保留更具体的覆盖版本。
- 全局回滚不删除任何原始项目证据，也不破坏其他项目已验证 pointer。

验收条件：
- 全局资产仅在满足全部全局资格时进入 global scope。
- 默认 `allow_global=false` 保持正确边界。
- 跨项目泄漏为 0。

对应工单：
- P5-01：多项目证据收集（≥3 独立项目配对证据）
- P5-02：全局 Evaluation Contract 与 held-out
- P5-03：全局 pointer 独立启用与项目 scope 覆盖
- P5-04：全局回滚（不删除原始项目证据、不破坏他项目 pointer）
- P5-05：跨项目泄漏检查（归 0）

### P6：记忆架构元演化

目标：在证据与预算约束下演化记忆机制本身，而非只演化内容。

交付物：
- 检索策略演化：多信号权重、query routing、composition。
- 组织策略演化：scenario taxonomy、domain routing、accumulation policy。
- 遗忘策略演化：expiry、staleness、revocation、budget。
- 双层循环：同时演化经验库与记忆架构，仅在外部评估与安全门禁下推进。
- 跨任务/跨模型/跨框架迁移证据。

验收条件：
- 元演化不能绕过 Frozen Floor。
- 每次策略变更可追溯、可回滚、可审计。
- 策略变更必须有 paired evidence，不能仅凭“被检索次数”。

对应工单：
- P6-01：检索策略演化（多信号权重/query routing/composition）
- P6-02：组织策略演化（scenario taxonomy/domain routing/accumulation policy）
- P6-03：遗忘策略演化（expiry/staleness/revocation/budget）
- P6-04：双层循环与外部评估门禁
- P6-05：跨任务/跨模型/跨框架迁移证据

### 实施顺序锁定

P0 → P1 → P2（可与 P1 并行机制语义，但不替代业务验收）→ P3 → P4 → P5 → P6。每阶段均需完成对应工单并通过验收后，方可进入下一阶段。
