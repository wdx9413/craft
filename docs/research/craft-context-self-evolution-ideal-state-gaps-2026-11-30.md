# craft-context 距理想态自进化完整链路的差距（2026-11-30）

> 历史快照，保留当时的证据边界。部分“主要差距”已被后续代码解决（Ontology activation pointer、场景持久化、BM25/vector/RRF、Procedure Skill 导出、本地人读目录）。当前状态以 [Craft Context 自进化当前状态与文档对账](../product/craft-context-self-evolution-status.zh-CN.md) 为准。

## 结论

`craft-context` 已具备“可追溯上下文 + 受治理候选 + 外部验证入口 + 复用 receipt”的主链骨架；距离 Codex 插件上的理想态，主要不是再补几个工具，而是补齐三件事：

1. **真实 Codex Host 的端到端效果证据**：证明插件启用/关闭在配对任务上真的改善结果、成本与稳定性。
2. **面向学习/记忆质量的独立评测闭环**：从机制测试升级为流式任务、时序、冲突、失败经验、跨会话复用和应用级评测。
3. **记忆机制与技能编译的自进化**：从“内容沉淀”升级为检索/组织/遗忘策略的可评估演化，并把合格 Procedure 编译为版本化 Skill/Runbook。

## 已有基础

- Codex 插件 manifest 已声明 Skill、MCP 与 hooks：`craft/plugins/craft-context/.codex-plugin/plugin.json:1`
- Skill 要求任务开始时统一召回，任务结束时分别评估 Memory/Knowledge/Experience/Notes：`craft/plugins/craft-context/skills/craft-context/SKILL.md:14`
- 项目自进化通过当前 Hook 的 `project_binding` 授权，binding 轮换且只授权绑定项目：`craft/plugins/craft-context/skills/craft-context/SKILL.md:37`
- 核心工具面已有 record/lookup/promote/global/use/feedback/world/scenario/notes/status 等 11 个 handlers：`craft/core/self-evolution/tools.ts:93`、`craft/core/self-evolution/tools.ts:164`、`craft/core/self-evolution/tools.ts:297`
- 治理状态机、全局 canary/current、rollback、degraded/revoked、confirmed session count 已实现：`craft/core/self-evolution/governance.ts:1`、`craft/core/self-evolution/global.ts:1`
- 内容无关的 inbox/metrics/acceptance 已存在，但 acceptance 目前基于传入记录而非真实 Host 运行：`craft/core/self-evolution-inbox.ts:69`、`craft/core/self-evolution-acceptance.ts:49`
- capability 层已有 Value Gate → frozen floor → domain route → accumulation → promotion → reuse 的单链路函数：`craft-capability/capability/craft-context/self-evolution-loop.ts:41`
- frozen floor 已有身份、读写 guardrails、scope、budget、tracing 的 deny-by-default 模型：`craft-capability/capability/craft-context/permission-boundary.ts:43`、`craft-capability/capability/craft-context/permission-boundary.ts:196`

## 主要差距

### P0：真实 Host 测量底座

1. **现有验收是机制验收，不是效果验收。** `buildAcceptanceReport` 的 `real_tasks`、`two_hosts`、`warm_p95` 检查接收的是调用方提供的记录和延迟数组，不能证明真实 Codex 会话加载、调用和受益：`craft/core/self-evolution-acceptance.ts:49`、`craft/core/self-evolution-acceptance.ts:56`
2. **Codex Hook 自动注入仍偏可选。** ADR-0039 明确指出 MCP alone cannot force a turn callback，且每个 prompt 自动 resolve 并注入 receipt 是目标而非已证明事实：`craft/docs/adr/0039-craft-context-sub-capabilities-self-evolution-assessment.md:23`
3. **Hook 上下文预算与插件记忆需求冲突。** Codex 对 `additionalContext` 默认约 2500 token 上限，超限写入文件并仅给预览；这对 post-compaction memory restoration 是可靠性风险（Codex issue #22861: https://github.com/openai/codex/issues/22861）。Craft 当前约 400 token 的注入上限能避险，但不足以承载真正复利的上下文。
4. **存储作用域需统一。** 理想态 P0 要求 Context、检索、写入、读取使用同一 canonical project scope，并区分空结果与存储故障：`craft/docs/product/craft-context-codex-self-evolution-ideal-state.zh-CN.md:184`

### P1：独立评测与质量信号

1. **缺少插件级 `craft-eval` 评测层。** ADR-0039 明确说组件内部 shadow/held-out/evaluation_run 不能替代端到端插件评测：`craft/docs/adr/0039-craft-context-sub-capabilities-self-evolution-assessment.md:18`
2. **需要实际使用反馈而非“召回/写完即成功”。** 行业基准已区分 conversational recall 与 experience reuse：Evo-Memory 指出多数系统“记住说过什么，但没有从经验中改进”（https://arxiv.org/html/2511.20857v2）。
3. **评测维度要扩展。** ReasonBank 使用成功与失败轨迹蒸馏可迁移策略，报告最高约 20% 成功率提升和 16% 步数下降（https://research.google/blog/reasoningbank-enabling-agents-to-learn-from-experience/）。Craft 当前更偏 candidate/verdict/status，失败经验的“反面课程”表达仍弱。
4. **需要 capability-level 评估。** PrisMem 显示总体分数会掩盖单能力收益，按 factual/temporal/preference/multi-session/adversarial 分维评估可带来 7.83–10.54pp 提升（https://arxiv.org/html/2610.06361v1）。

### P2：记忆与内容治理

1. **场景注册是内存态，缺持久化、版本化和作用域绑定。** `scenario-registry.ts` 使用模块内 `Map`，与 ADR-0040 中“配置文件或运行时 API 注册”的理想仍有距离：`craft-capability/capability/craft-context/scenario-registry.ts:1`
2. **需要多信号检索。** Qoder 使用 vector、full-text、graph、fuzzy、exact、fixed query 六路召回，并以 meta-memory 负责生成、组织、反思：`https://www.alibabacloud.com/blog/how-we-built-a-self-evolving-memory-system-for-qoder_603368`。MAPE 发现保留 raw conversation 与 query-routed composition 可稳定提升记忆质量（https://arxiv.org/html/2611.17068v1）。
3. **需要时间语义、staleness 与矛盾消解。** Mem0 2026 报告把 temporal abstraction、cross-session structure、identity、privacy、memory staleness 列为未解难题（https://mem0.ai/blog/state-of-ai-agent-memory-2026）。Craft 有 expiry/revoke/rollback，但还没有完整的 observed_at/valid_from/valid_to/supersedes 语义。
4. **Ontology activation pointer 仍缺。** 理想态 P1 要求 project/global pointer、shadow projection、撤销/回滚按 pointer revision 生效：`craft/docs/product/craft-context-codex-self-evolution-ideal-state.zh-CN.md:191`

### P3：从经验到技能/行为

1. **完整路径应到 routeable Procedure/Skill/Tool 并回流 invocation 反馈。** ADR-0034 将 Experience 工作流状态机作为自进化主干：`craft/docs/adr/0034-codex-context-plugin-self-evolution-plan.md:1`
2. **需要版本化 Skill 编译器。** OpenAI Skills 是包含 `SKILL.md`、references、scripts、assets 的版本化 bundle；模型只根据 name/description 选择并读取 full instructions（https://developers.openai.com/api/docs/guides/tools-skills）。合格 Procedure 应能编译为审查过的版本化 bundle，而不是直接改插件或 AGENTS.md。
3. **需要记忆机制元演化。** MemEvolve 的双层循环同时演化经验库和 memory architecture，并展示跨任务/模型/框架迁移（https://arxiv.org/html/2512.18746v1）。Craft 当前主要演化“内容/候选”，尚未真正演化“检索、组织、遗忘策略”。

### P4：跨项目泛化与全局启用

1. **代码层 global candidate/canary/current/rollback 已具备，但仍需真实多项目证据。** 理想态要求至少 3 个独立项目各自提供配对证据后才进入 global shadow：`craft/docs/product/craft-context-codex-self-evolution-ideal-state.zh-CN.md:214`
2. **默认 `allow_global=false`，这是正确边界。** 后续需补齐组织 owner/source、授权、独立评估与全局回滚不破坏项目本地指针的验收。

## 建议的最小闭环路线

1. **先建真实 Host 测量底座**：同一 repo snapshot、同一任务集、随机化 on/off、独立 judge、记录 plugin SHA/Codex version/model/hook/MCP evidence。
2. **再做插件级 Evaluation Contract**：固定 baseline/candidate digest、样本、指标、可接受退化、安全硬门槛、evaluator version、held-out 与 rollback 条件。
3. **补齐流式记忆评测**：至少覆盖 write/recall/apply/forget/scope leak/temporal/conflict/failure lesson/cost/latency。
4. **统一生产入口与状态边界**：让 `craft_context_open`、Skill 结尾评估、Hook 捕获和 capability `runSelfEvolutionLoop` 使用同一 canonical scope 与同一治理状态。
5. **再上机制演化**：在受控合同下演化 scenario、retrieval composition、遗忘策略；通过后再编译 Skill/Runbook。

## 验收条件

- 至少 10 个真实 Codex 任务、两类任务，启用/关闭配对；报告 pass rate、first-pass rate、tool calls、token、latency、retry、scope leak。
- 每次 Context receipt 可追到项目 scope、source refs、asset version、budget、omitted reasons。
- Manifest/SHA、Codex/model 版本、MCP/Hook 调用证据独立可核；不允许调用方自填 `host_session_verified`。
- 独立盲评或程序化 verifier 通过；线上反馈只能触发复评，不能单独证明因果收益。
- 失败经验有结构化 reflection，成功经验有可迁移策略；两者均绑定证据与版本。
- 具备可撤销 pointer/rollback；回滚影响下一次真实任务并留下 receipt。

## 非目标

- 不训练或修改 Codex 基础模型。
- 不把原始 transcript、密钥或客户数据长期写入 Craft 资产。
- 不自动修改 `AGENTS.md`、Codex 配置或已安装插件文件。
- 不把分类置信度或“被检索次数”当成晋升依据。

## 资料来源

- 本地：ADR-0034/0039/0040、理想态规划、operations 文档、core self-evolution 与 capability craft-context 源码。
- 官方：OpenAI Codex Hooks / Plugin packaging / Skills 文档。
- 行业一手：ReasoningBank、Evo-Memory、PrisMem、MAPE、MemEvolve、Qoder memory、Mem0 2026 benchmark report。
