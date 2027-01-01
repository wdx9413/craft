# 决策记录（ADR）

这里放**已经决定、不应被重新争论**的架构决策。每条只写决定和它的后果，不写选项对比；需要背景时在文末关联到技术文档。

**为什么要有这个索引**：这些决策此前**没有任何地方引用**——`docs/README.md` 没列，技术文档没链接。写进目录但没人索引的决策，和没写下来的决策一样会被忘掉。新增 ADR 时同时在这里加一行。

格式约定：文件名 `NNNN-短横线小写标题.md`，正文第一行是 `# 标题`，随后是**一段**密集的散文——决定是什么、为什么不可协商、以及由此产生的可检查后果。ADR 不描述实现细节，实现看 `docs/technical/modules/`。

## 目录

| # | 决策 |
| --- | --- |
| [0001](0001-codex-console-first-proof.md) | 先以 Codex 控制台模式证明平台价值 |
| [0002](0002-verified-work-loop-is-the-single-orchestration-facade.md) | Verified Work Loop 是唯一公共编排 Facade |
| [0003](0003-harness-evolution-is-bounded-by-scope.md) | Harness 演进按作用域限制自主权：只有 Session 级低风险提示可自动试用，Project/User/Global 变更必须经 Shadow、重复评测、Signoff 与 Canary，Core Policy 永不自改 |
| [0004](0004-platform-v1-requires-mechanism-and-value-evidence.md) | Platform v1 同时要求机制证据与用户价值证据 |
| [0005](0005-callers-own-work-content.md) | 调用方拥有工作正文：Craft 只持有摘要、digest、版本、Receipt、Evidence 与 Artifact 引用 |
| [0006](0006-uncertainty-policy-only-escalates-evidence.md) | Uncertainty Policy 只升级求证强度 |
| [0007](0007-markdown-content-store-source-of-truth.md) | 知识与记忆正文使用可迁移 Markdown 存储 |
| [0014](0014-context-members-have-fixed-natures.md) | 上下文五个成员的来源性质固定：`history` 宿主提供、三者累积、`state` 当前；自托管不改变这一点 |
| [0015](0015-goal-and-acceptance-are-built-in.md) | 目标与验收内置、评测方式可插拔；Host 自报完成不构成 verdict |
| [0016](0016-ownership-is-not-projection.md) | 能力的归属不是它的产品投影；产品必须暴露其能力所装配的东西 |
| [0017](0017-a-hook-belongs-to-the-flow.md) | hook 属于流程而非某次写入；只有 gating 阶段可拒绝；hook 必须带能力归属以便单点埋点 |
| [0018](0018-merge-shared-helpers-only-where-behaviour-agrees.md) | 共享助手只在行为一致处合并；摘要按语义命名；身份类合并需要金标值 |
| [0019](0019-transcript-is-not-an-external-capability.md) | transcript 不对外成为能力：自托管时 Craft 即宿主，`history` 保持 `host_provided` |
| [0020](0020-one-compaction-policy.md) | 压缩只有一套策略：`compact()` 先保留连续近期后缀再按权重竞争，保护是减法 |
| [0021](0021-agent-harness-runtime-context-boundaries.md) | Agent、Harness、Runtime、Context 与 State 分层；完整流程与单点能力共享一套事实账本 |
| [0022](0022-graph-lowers-to-verified-work-loop.md) | Graph 只编译为 Verified Work Loop Plan，不拥有第二套 Runtime 或权限 |
| [0023](0023-effect-unknown-requires-reconciliation.md) | 外部 Effect 未知时必须先对账，禁止自动重放 |
| [0024](0024-capability-supply-chain-governance.md) | 能力必须经过来源、扫描、Conformance、审批和可回滚的供应链治理 |
| [0025](0025-context-working-set-is-the-retrieval-seam.md) | Context Working Set 是可解释、可复现、可评测的检索边界 |
| [0026](0026-project-scoped-scenario-taxonomies.md) | Knowledge 与 Experience 场景分类按能力分域、按项目分层 |
| [0027](0027-expiry-advisory-revival-domain-boundary.md) | 过期不删除、弱参考默认关闭、复活重走证据、经验不跨域 |
| [0028](0028-public-web-research-is-read-only-and-source-bound.md) | 公网研究只读且每条观察绑定来源 |
| [0029](0029-one-shared-concept-taxonomy.md) | Knowledge、Memory、Experience 共用六个概念分类，写入时强校验可读性 |
| [0030](0030-concept-tags-typed-relations-and-diagnostic-consistency.md) | 概念标签落盘，关系类型约束与一致性作为诊断 |
| [0031](0031-mods-are-trusted-runtime-modules.md) | Mod 是受精确版本信任约束的可执行 Runtime 模块；自进化候选不能获得审批策略能力 |
| [0032](0032-versioned-evolution-ontology-and-immutable-core-policy.md) | 本体论可自动版本化演进；Core Policy 由 Runtime 独立执行且不可自改 |
| [0033](0033-experience-runbooks-are-governed-procedures.md) | 经验手册属于 Experience Procedure；Context 编排捕获和召回，Notes 只存位置短备注 |
| [0034](0034-codex-context-plugin-self-evolution-plan.md) | Codex 的 craft-context 是入口；Value Gate 场景无关，自进化状态机归 craft-context，内核保持薄 |
| [0035](0035-craft-context-learning-scope-and-data-boundary.md) | Craft Context 学习遵循最小持久化与作用域晋级 |
| [0036](0036-learning-worker-outlives-host.md) | 学习 Worker 生命周期独立于 Host；各子能力保留自己的晋级门槛 |
| [0037](0037-evolution-thresholds-follow-evidence-purpose.md) | 自进化门槛按证据用途分层：项目内复现、配对筛查、效果判断和跨项目 Shadow 不互相替代 |
| [0038](0038-historical-session-replay-provenance-and-cleanup.md) | 历史会话回放候选绑定批次来源；清理只撤销纯回放资产，不误删正常来源 |
| [0039](0039-craft-context-sub-capabilities-self-evolution-assessment.md) | craft-context 四个子能力作为 Codex 插件的自进化链路评估与缺项 |
| [0040](0040-craft-context-self-evolution-content-accumulation.md) | Craft Context 自进化内容积累与复用链路 |
| [0041](0041-reference-pilot-as-self-evolution-acceptance-bar.md) | Reference Pilot 自进化验收标准 |
| [0042](0042-plugin-evaluator-boundary-for-craft-context.md) | Craft Context 插件评测边界 |
| [0043](0043-experience-beyond-procedures.md) | 经验不限于流程，候选与执行权限分离 |
| [0044](0044-verified-task-observations-enter-experience-value-gate.md) | 已验证任务观察进入 Experience 价值门禁，候选保持选择性 |
| [0045](0045-codex-session-closeout-governance-review.md) | 通过 Codex 会话收尾入口运行有界治理维护 |
| [0046](0046-three-layer-self-evolution-ontology.md) | 自进化本体按对象、关系、动作三层组织 |
| [0047](0047-sim-is-governance-event.md) | SIM 是治理事件，不是新资产类型 |
| [0048](0048-human-readable-content-tree-and-index-separation.md) | 人读 Markdown 是正文源，索引与镜像可重建 |
| [0049](0049-package-graph-gate-is-a-baseline-ratchet.md) | 包级依赖图以基线棘轮门禁固化：只许下降、不许上升，按文件名单防换位 |
| [0050](0050-package-names-follow-roles-contracts-renamed-last.md) | 包名跟随角色；`craft-common-base` 的角色是 contracts，改名最后落地 |
| [0051](0051-evaluator-imports-no-subject-implementation.md) | 评测器不 import 被测实现；Craft 一致性套件搬入 `craft`，引擎保持通用 |
| [0052](0052-capability-pack-descriptor-drives-plugins.md) | 能力包是插件源的描述符，插件包是它的发行投影；产品目录从描述符推导，第三方经 `CRAFT_CAPABILITY_PACKS` 接入 |
| [0053](0053-unified-product-version-and-memory-read-ownership.md) | 产品版本统一到运行时版本，能力包仍独立发布；Memory 读侧归 Memory 能力 |
| [0054](0054-cli-and-desk.md) | CLI 与工作台独立使用，每个目标只有一个主协调者；替代 0001 的产品次序 |

## 与技术文档的关系

| 决策 | 展开在 |
| --- | --- |
| 0005、0014、0015、0019、0020 | [上下文的五个成员](../technical/modules/context-members.md) |
| 0007 | [上下文、记忆与后台整理](../technical/modules/context-memory.md) |
| 0016、0017、0018 | [Capability 扩展协议](../technical/modules/capability-protocol.md) |
| 0003、0004 | [Experience / Eval](../technical/modules/experience-eval.md)、[Workflow / Signoff](../technical/modules/workflow-signoff.md) |
| 0001、0002 | [产品路线](../product/roadmap.zh-CN.md) |
| 0006 | [Uncertainty Policy](../technical/modules/platform-ideal-state-v1.md) |
| 0021 | [架构与分层地图](../architecture/layer-map.md)、[Craft 架构](../architecture.zh-CN.md) |
| 0022、0023、0024、0025 | [v0.12.35 控制面收口](../technical/modules/v01235-control-plane.md) |
| 0026 | [Knowledge 与 Experience 场景分类契约](../technical/modules/scenario-taxonomy.md) |
| 0027 | [生命周期、弱参考与领域隔离](../technical/modules/lifecycle-domain-isolation.md) |
| 0029 | [Knowledge、Memory、Experience 共用一个概念分类](../technical/modules/scenario-taxonomy.md) |
| 0031 | [自进化 Mod 运行时模块](../technical/modules/self-evolution-mod.md) |
| 0032 | [自进化本体论与评测闭环](../technical/modules/self-evolution-ontology.md) |
| 0033 | [Experience / Eval](../technical/modules/experience-eval.md)、[Context 成员](../technical/modules/context-members.md) |
| 0034 | [通用自进化缺口分析](../research/2026-11-18-general-self-evolution-gap-analysis.md)、[自进化 Mod](../technical/modules/self-evolution-mod.md) |
| 0035 | [Codex 自进化理想态规划](../product/craft-context-codex-self-evolution-ideal-state.zh-CN.md)、[Craft Context 接入](../technical/modules/craft-context.md) |
| 0036 | [持久化自进化 Worker 设计稿](../superpowers/specs/2026-11-21-durable-learning-worker-design.md)、[Worker 部署说明](../../deploy/experience-learning/README.md) |
| 0037 | [Codex 自进化理想态规划](../product/craft-context-codex-self-evolution-ideal-state.zh-CN.md)、[自进化本体论与评测闭环](../technical/modules/self-evolution-ontology.md) |
| 0038 | [持久化自进化 Worker 设计稿](../superpowers/specs/2026-11-21-durable-learning-worker-design.md) |
| 0048 | [自进化状态与文档对账](../product/craft-context-self-evolution-status.zh-CN.md)、[使用、诊断与回滚](../product/craft-context-self-evolution-operations.zh-CN.md) |
| 0049、0050、0051 | [包级分层与存储契约：目标设计](../architecture/dependency-design.md)、[六仓库边界与依赖](../architecture/repo-boundaries.md)、[质量工具与 CI](../standards/quality-tooling.md) |
| 0052 | [能力包与插件包：边界、遗留设计与通用注册](../architecture/capability-pack-design.md) |
