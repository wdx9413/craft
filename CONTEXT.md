# Craft 领域词汇

Status: current
Last verified: 2026-12-06

Craft CLI 在终端执行任务。Craft Workbench 管理多件工作以及需要人决定的事。两者可以单独使用。下面的词用于说明一件工作由谁接手、做到了哪一步、还有什么没有验证。

**主协调者**：对同一项工作安排下一步、合并待决定事项的一方。独立使用时由 **Craft CLI** 承担；从工作台发起时由 **Workbench** 承担，执行端只负责收到的任务。
_Avoid_: 每个执行端都派发下一轮复核

**Craft CLI**：有自己的模型配置、工具和会话的终端 **Agent**。它也可以作为 **Workbench** 可选的执行端。
_Avoid_: 工作台的必装后台、模型转发器

**人工投入时间**：人为了交代目标、作出决定、核对结果和返工实际投入的时间。未观测到的部分记未知。
_Avoid_: 程序运行时长、窗口打开时长、打断轮次

**本文是权威词表。** `GLOSSARY.md` 是英文补充与历史术语表；两者冲突时以本文为准。概念到仓库/代码的映射见 `docs/domain/concepts.md`。

**Platform Ideal State v1**：Craft 第一阶段可宣告完成的平台边界：新能力无需修改核心即可受控接入，真实任务可执行、恢复、验收和比较。它以可复现工作证据判定，不以累计功能数量或追逐全部行业能力判定。
_Avoid_: 终极形态、功能全集、万能 Agent

**Reference Pilot**：用于证明 Platform Ideal State v1 的可重复真实任务纵切，固定输入基线、Host、环境、预算、验收和失败分类。它至少覆盖一个研发 Case 和一个文件型非研发 Case；Host 组合由 Activation/Deployment 绑定并写入 Evaluation Contract。
_Avoid_: 单元测试、演示、一次性成功案例、硬编码 Host 名称

**Release Qualification**：发布前对 Reference Pilot 的机制门和价值门进行固定环境、等预算、重复配对运行后形成的准入结论。结论只能是 `eligible`、`rejected` 或 `inconclusive`，单次成功和单元覆盖率不能替代；机制门和供给记录检查只是前置证据。
_Avoid_: 测试通过、版本检查、模型自评、把 `passed: boolean` 的验收报告当成发布资格

**Verification Plane**：开发变更的内容无关验证控制模块。它根据变更类别、effect、Candidate 与 Host 要求生成最小验证集，接收同环境、Evidence-backed Receipt，并输出 `eligible`、`rejected` 或 `inconclusive`。它不执行命令，也不替代 Release Qualification。
_Avoid_: 测试运行器、覆盖率报告、任意命令执行器

## 核心关系（Canonical Relationship）

**Agent**：模型与 Harness 的组合。模型负责理解、提议和局部推理；Harness 负责把提议放入受约束的上下文、能力、执行和验证循环。Agent 不是 Craft 的同义词，也不是一次聊天窗口。
_Avoid_: 把模型自述当作运行时事实

**Harness**：一次 Agent 工作的决策/行动策略。对外心智模型可写成 `harness = context + tool + permission + environment`：Context 提供受限输入，Tool 提供动作面，Permission 规定可做什么，Environment 负责在哪里、以什么生命周期和隔离边界执行。内部还包含 Orchestration、Verification 和 Recovery。Harness 使用 Runtime，但不等于 Runtime；它可以被评测和替换，也不能自行扩大 Policy。
_Avoid_: 把 Harness 当成模型、工具仓库或完整操作系统

**Environment**：Harness 的执行环境抽象，至少由 `Sandbox + Runtime` 组成。Sandbox 负责工作区、网络、进程和凭据的隔离边界；Runtime 负责 Run、Operation、Lease、Checkpoint、Receipt、取消、重试和恢复。某个平台可以只提供只读 Runtime 而没有可验证 Sandbox，此时高风险 effect 必须失败关闭。
_Avoid_: 把 Environment 误解成单一操作系统目录，或把 Runtime 误解成安全沙箱

**Tool**：Harness 看到的一个动作接口，例如读取文件、调用 MCP、运行受限命令、检索知识或请求 Host。Skill、MCP Server/Tool、插件和 Workflow 是 Tool 或能力的不同供给/包装形态；它们只有登记为受治理 `Capability Asset`、通过 Activation Profile 后才可能成为当前 Tool。
_Avoid_: 把 Skill 文件、MCP Server 或插件包直接等同于已授权 Tool

**Runtime**：承载可恢复执行的事实与生命周期内核，管理 Task Run、Operation、Lease、Checkpoint、Receipt、State Snapshot、取消和重试。Runtime 不负责替模型做领域推理，也不把 Host 私有执行伪装成自己的能力。
_Avoid_: 把 Runtime 与 Harness、Host 混称

**Host**：真正运行模型、原生工具或命令的外部执行环境，例如 Codex、Claude、CLI、API 或 Fixture Host。Craft 可在控制台模式复用当前 Host，也可在独立 Agent 模式选择 Host；两种模式共用同一 Control Plane 和证据模型。
_Avoid_: 误以为 Codex 插件会隐式再启动一个 Codex CLI

**Context**：面向当前模型/Host 的受限投影，不是事实存储。它可以引用 history、knowledge、memory、experience 和当前 state，但每次装载必须经过 Context Resolution 并留下 Receipt。
_Avoid_: 把 Context 当成 Memory、知识库或全局提示词

**Minimal Sufficient Context（最小充分 Context）**：在固定预算内优先保留可寻址、可验证且能改变当前决策的引用、版本、digest、约束和遗漏原因；正文与源码只在命中后二次读取。它不是把更多材料塞进上下文，也不以 `max_chars` 充当真实 token 上限。
_Avoid_: 最小上下文、全量召回、正文堆砌

**Governed Learning Loop（治理式学习闭环）**：由脱敏观察、独立证据、受控任务效果、Value Gate、候选、Signoff、Canary 与可回滚默认版本组成的学习链。状态机由 craft-context 持有，Core 只提供 seam 与不可变 Policy；经验候选可表达判断、取舍和失败教训，但不因此获得执行权。它不是模型自行改写自身、自动发布或把单次成功当成收益证明。
_Avoid_: 自进化、自动晋升、自动发布、把保存当可执行

**Paired Pilot Manifest**：一次 enable/disable 配对运行的 content-free 证据清单，固定 host、arm、CLI/模型版本、插件 digest、bundle、task digest、scope、receipt、asset version/digest、预算、延迟、安全门和 evaluator verdict。`host_session_verified` 只能由 Runtime 回执生成，调用方不能自填；控制臂没有 receipt/asset 是合法基线，不是缺证。
_Avoid_: 把配置存在当执行证据、把单次 smoke 当 pilot eligible、让调用方自报 host 验证

**Self-Improvement Memory (SIM)**：治理 history/feedback 中的结构化经验交接，记录为什么改、预期效果、实际观察、评估上下文、适用边界和反事实教训。它是治理事件，不是新资产类型，不是 Evidence、收益证明或执行权；旧记录可以没有 SIM，新的 routeable 资产才要求完整交接。
_Avoid_: 第二套资产状态机、用 SIM 替代 Evaluation Verdict、事后静默改写

**Dreaming**：离线、只读的复核投影，检查缺 SIM、重复 digest、负反馈、陈旧和缺 Markdown 的 routeable 资产，只输出建议，不写入、不晋升、不删除。它不是 Memory consolidation，也不是自动修复。
_Avoid_: 自动改写记忆、用 Dreaming 代替人工决定、把 consolidation 叫 Dreaming

**Meta-evolution**：只允许演化检索权重、陈旧阈值、整合节奏和场景选择器等内存机制参数；候选必须绑定 eligible paired verdict、held-out 证据与 rollback ref。identity、Frozen Floor、PermissionModel、Evaluation Contract、global activation policy、budget floor 和 tracing 不属于可演化对象。
_Avoid_: 演化权限/身份/评测合同、无 paired 证据调权重、把元演化当内容晋升

**Readiness Doctor（闭环 Doctor）**：一个只读、无正文的运行态投影，区分配置存在、Hook 执行证明、worker 锁/游标、上下文注入、反馈归因与学习资产存量。它不是健康检查，也不能把插件已安装当作当前任务已使用。
_Avoid_: 健康检查、安装检测、执行证明生成器

**State**：需要被观察、比较和恢复的事实，分为 Control State（Task/Run/Operation/Lease/Checkpoint）与 World State（Workspace、Artifact、外部状态的摘要）。Context 可以引用 State，但 State 不由模型上下文拥有。
_Avoid_: 把聊天历史或 State Snapshot 当成完整备份

**Goal**：用户希望得到的结果；**Task Contract** 是把 Goal 解释成有范围、effect、预算和验收条件的可执行合同；**Acceptance** 是对真实终态的判断。三者依次回答“想要什么、允许怎么做、是否真的达成”。
_Avoid_: 把 Goal、Task、Prompt 或 Outcome 混为一个对象

**Target**：对 Goal 的可执行化目标，固定对象/范围、期望终态、非目标和完成条件。模糊 Goal 先经过澄清才形成 Target；普通对话可以没有持久 Target。
_Avoid_: 把 Target 当成一句未经澄清的用户原话

**Plan**：为 Target 选择的候选实现路径，包含有序或有依赖的 Step、能力、权限、预算、前置条件和风险。Plan 是运行时计划，不自动成为可复用 Workflow；只有经过评测和发布的 Plan 才能形成 Workflow 资产。
_Avoid_: 把模型草稿、Workflow 和已批准执行计划混为一物

**Automation Job**：将一个已 `routeable` 的、确定性 Workflow Procedure 绑定到明确工作区、触发节奏、输入、允许 effect、验证 Step 和有限重试的持久执行委托。它可由 cron、CI、托盘或系统服务调用 Tick，但 Craft 不因此安装系统服务、保存凭据或把 Prompt/Graph 伪装成无人值守执行能力。每次执行都产生 Checkpoint、Receipt、Outcome；重试耗尽后转为 Handoff。
_Avoid_: 任意 Agent 对话、已安装 cron、自动化发布、Workflow 草稿

**Step**：Plan 中最小可观察工作单元，至少声明目标、前置条件、Action、预期状态变化、Receipt 和失败处置。Step 完成必须经过再观察，不能只由 Host 返回文本决定。
_Avoid_: 把模型的一次回复或一次 Tool call 自动当作已完成 Step

**Accept**：对 Target 的终态验收动作/策略；它可以由确定性断言、独立 Grader 或人工裁决组成，但必须引用 State Snapshot、Artifact 或 Evidence。`accept` 是主流程动作，不是布尔字段的别名。
_Avoid_: 把 Host completion、模型置信度或单个测试通过当成 Accept

**Interaction Mode**：同一运行时上的入口投影，而不是多套 Agent。`turn` 用于普通对话；`goal` 用于形成 Target/Task；`plan` 只生成或审查 Plan；`execute` 执行已批准 Plan；`verify` 只做 Step/Target 的证据验收；`learn` 从 Trace/Outcome 生成受限 Candidate。只有 `goal`、`execute`、`verify` 和 `learn` 涉及持久任务状态时才必须建立对应 Run；`turn` 可以在不创建任务的情况下完成。
_Avoid_: 把每种模式实现成一套独立 Store、Policy 或生命周期

**Hook**：挂在既定生命周期时点上的扩展机制，例如 `before_activation`、`before_execute`、`after_receipt`、`after_observe`、`before_accept` 和 `after_outcome`。Hook 可以观察、补充摘要或请求阻断，但不能自行成为新的事实账本、绕过 Permission、直接扩大 effect，或替代 Receipt/Acceptance。它是跨 Harness、Capability 和 Runtime 的设计范式/扩展 seam，不是 Harness 的第五个组成面。
_Avoid_: 把 Hook 当成任意 Tool、隐藏的第二条主流程或隐式副作用入口

**Knowledge / Memory / Experience / Trace**：Knowledge 是有来源和 Evidence 的可复核主张；Memory 是有作用域、有效期和撤销关系的可持续上下文；Experience 是从实际经历及其结果中形成、辅助未来判断或行动的认识，包含判断线索、取舍、失败教训、适用边界、方法与脚本；单次经历可形成待验证候选，成为可路由 Procedure 仍须通过独立证据与评测门禁；Trace 是过程证据链。Context 在开始时可受限装载三者：Knowledge 只读 reviewed Claim，Memory 只读当前有效条目，Experience 可提供已 routeable 的 Procedure，以及符合投影策略的同项目待验证候选；后者只作提示，不赋予执行权限。Workflow/Graph Procedure 的权威内容是经摘要校验的 JSON 定义，Markdown 仅为审阅视图；Prompt Procedure 才以 Markdown 为权威正文。Observation 与 Pattern 供复盘和评测；Candidate 可以受限呈现为明确标记的待验证提示，Procedure 通过评测和晋级后才成为可路由资产。三者的 `scope` 只回答“适用于哪里”；归属、受众、用途、租期与 tenant 由 Scope Envelope 单独表达，不能从一条项目路径或模型猜测中推出。
_Avoid_: 把 Trace 直接当记忆、把未经验证记忆直接当 Skill

**Evolution Value Gate**：自进化写入前的统一价值判定层。它接收用户陈述、工具轨迹、验证结果、重复次数与作用域，只输出候选及理由：`store_as_fact`、`store_as_preference`、`candidate_procedure`、`candidate_mod`、`ignore` 或 `needs_review`。它不发布行为改变，不绕过 Evidence，不把推断写成事实。
_Avoid_: 把所有聊天都存起来、用模型高兴与否决定是否记忆

**Program Memory**：从重复且已验证的经历中提炼出的可复用 know-how。它是 Experience 的一种受治理产物，先成为 `procedure candidate`，经 Shadow / Held-out / Signoff / Canary 后才可 `routeable`；必要时可结晶为工具或 Skill，但只有重复复用被证明有价值时才结晶。
_Avoid_: 单次成功轨迹、未经评测的 prompt 片段、能运行就算可复用

**Domain Adapter**：为 coding、office、travel、creation、research 等场景提供提取提示词、价值阈值、证据类型与适用边界的薄适配层。它复用 Craft 的 Knowledge/Memory/Experience/Procedure/Mod 内核，不拥有独立存储或独立晋升门禁；即便四域包含 notes，Notes 仍是独立能力而非第五种自进化记忆。
场景是**提示层而不是提取门禁**：没有匹配 adapter 的内容走 `general` 默认分类照常提取，因为 AI 的工作场景是开放集（研发、产品文档、技术方案、API 文档、数据 BI、操作特定产品系统网页等），不可能枚举全；场景提示不得单独决定价值门槛或晋升。
_Avoid_: 每个场景另起一套记忆数据库、把场景提示词当全局规则、只有注册了 adapter 的场景才能积累、把 adapter 当第二套晋升规则

**Artifact Lineage**：AI 创作与办公场景中的产物谱系，记录素材引用、prompt/参数、生成工具、版本、用户评价与最终选择。它保存引用和元数据而非大文件本体，检索时先按 artifact 类型或模态路由，再做文本相似。
_Avoid_: 把对象仓库塞进账本、把最新生成结果当事实

**Prospective Memory**：在未来某个时间点、文件状态或环境线索出现时执行或提醒某个既有意图的能力。它不是普通待办文本，必须绑定触发条件、作用域、证据和失效规则，触发失败要可观察。
_Avoid_: 模型记得就行、定时提醒等于可靠执行

**Craft Notes**：统一的设备、目录与文件 typed notes 能力。Device Note 说明设备用途与可信状态，Directory Note 说明目录/仓库语义，File Note 说明具体文件的用途和边界；位置记录使用 `craft_notes_*` 工具面与 `craft_notes_location` 存储集合。
_Avoid_: 继续叫 file-dir-desc、把一台设备上的路径当全局身份

**Evaluation Contract**：每个可独立暴露的能力都必须声明 fixture、契约/边界、对抗与泄漏、恢复/幂等、成本/延迟和兼容性检查。`mechanism_passed`、`fixture_passed`、`host_verified`、`business_eligible`、`routeable` 是递进状态，必须由相应层级的证据推进；供给记录型 `passed` 不得越级。
_Avoid_: 把组件的 MCP 握手当成业务效果证明、单元覆盖率替代、单次成功替代、supplied records 当 Host evidence

## 任务与状态

**Task**：用户希望完成的、可跨会话延续的工作目标。它不是一次模型调用或一次命令执行。
_Avoid_: 会话、请求、运行

**Task Contract**：一次任务执行所接受的工作范围、允许 effect、验收要求、能力和预算引用的精确约束。它不包含实现 Prompt。
_Avoid_: 提示词、执行计划

**Workspace**：人和 Host 共同处理的、显式声明范围的工作状态。它不是整个磁盘，也不是聊天历史。
_Avoid_: 项目目录、上下文

**State Snapshot**：对已声明 Workspace 状态的内容最小化观察，用于比较变化和判断是否需要重新规划。它不是可恢复的文件备份。
_Avoid_: Checkpoint、备份

**Workspace Checkpoint**：可恢复的已声明工作区文件基线。它不承诺恢复外部系统状态。
_Avoid_: 事务、全局回滚

**Artifact**：由工作引用或产生的外部对象，例如文件、报告或日志的受控引用。Artifact 自身不证明任何结论。
_Avoid_: 证据、结果

**Evidence**：支持、限制或否定一个明确 Claim 的可追溯依据。它不等同于模型判断，也不等同于 Artifact。
_Avoid_: 输出、观点

**Receipt**：某个 Host、Adapter 或控制协议观察到的动作事实记录。Receipt 证明动作或协议状态，不自动证明业务交付质量。

**Control Session**：一次浏览器或应用控制的有界授权上下文，固定 Task、Activation、Policy、Host、目标身份、操作范围与预算。宿主批准只绑定其中一个动作；动作回执与终态观察不等同于业务验收。
_Avoid_: 浏览器连接、工具调用、用户批准参数
_Avoid_: Outcome、验收

**Outcome**：一个 Trial 的终态结论，基于已经记录的事实形成。Host 完成、领域验收通过和 Outcome 是不同层次的事实。
_Avoid_: 模型自述、Receipt

**Verified Outcome**：Outcome 的一种终态，必须由外部 verifier 实际运行测试或验证命令并产生 confirmed program receipt，且带 Artifact/Evidence 与通过的 Acceptance Gate；`craft_learning_cycle_finalize` 要求 `verified: true`。模型摘要、Host 完成文本和未过闸门的 Outcome 都不是 Verified Outcome。
_Avoid_: 把 Host 完成当验收、把模型自述当独立证据

## 能力与上下文

**CraftCapability**：进程内的能力契约，由五个契约字段组成：`register`（装配哪些内核）、`owns`（真实实现哪些工具）、`contributes`（对上下文的贡献）、`hooks`（挂哪些阶段）、`product`（对应的有界 MCP 产品名）。“五个成员”只用于 Context 的 history/knowledge/memory/experience/state；CraftCapability 的对应说法是“五个契约字段”。契约定义见 `docs/technical/modules/capability-protocol.md`，代码在 `craft-common-base/capability-protocol`，`core/capability-protocol.ts` 是兼容再导出。
_Avoid_: 把 Capability Asset/Kit 当 CraftCapability、把“五个成员”用于能力契约

**CapabilityPack / ProductPack / ProductDescriptor**：CapabilityPack 是导出 `CraftCapability` 描述符的能力包；ProductPack 是安装/分发单元（插件、skill-pack、standalone MCP）；ProductDescriptor 是产品目录的唯一描述符，所有发布表由它派生（ADR-0052）。`ProductDescriptor` 的权威类型在 `craft-common-base/product-descriptor`。`craft-context` 同时是能力包、插件和产品入口，必须按语境区分。
_Avoid_: 把 usage/datasec 等 ProductPack 称能力包、每个产品维护一张独立硬编码表

**Capability Source**：被用户挂载、扫描或登记的能力来源。它回答内容从哪里来，不代表内容已经可用或可信。
_Avoid_: Capability Asset、Connector

**Capability Kit**：把 Capability、Policy、Validator 和 Eval Suite 打包在一起的可版本化供给单元。它不因为被安装就自动获得执行权。
_Avoid_: Capability Source、Activation Profile

**Capability Kit Manifest**：Capability Kit 的声明式身份、精确版本、依赖锁、effect、数据范围、入口、可参与阶段、健康检查和评测套件。它不是可执行代码包，也不允许携带凭据。
_Avoid_: 插件包、安装脚本

**Capability Kit Activation**：将一个通过 Conformance 的 Kit 精确绑定到 Task 的可撤销记录。它只允许 Kit 提交阶段受限且无正文的提议/回执，不能给 Kit 授权、写入事实或绕过 Host。
_Avoid_: Activation Profile、工具调用

**Domain Kit**：面向某个工作领域的对象、界面、动作契约与验收组合。它可引用 Capability Kit，但不等同于外部扩展的分发和生命周期单位。
_Avoid_: Capability Kit、行业标签

**Logical Capability**：由多个同内容 Source 实例归并出的可发现能力身份。它用于检索和去重，不授予执行权。
_Avoid_: Capability Asset

**Capability Connector**：用户明确批准的外部能力元数据接入点，例如 MCP 或远程 Skill 来源。Connector 不保存凭据，也不替 Host 安装、启动或调用外部服务。
_Avoid_: Host、Capability Source

**Capability Asset**：带精确来源、版本、trust、health 和 effect 的受治理能力。它可以是 Skill、Tool、Workflow、Adapter 或验证器，但尚未被任务启用。
_Avoid_: 搜索结果、工具调用

**Activation Profile**：某个 Task 获准使用的最小 Capability Asset 集合及其精确版本和 effect 范围。它是启用约束，不是上下文正文。
_Avoid_: Context Profile、Activation Plan

**Logical Activation Plan**：把搜索选中的 Logical Capability、来源摘要和可选 Context Profile 固定为只读上下文候选的计划。它不替代 Activation Profile 的 trust 或 effect 门禁。
_Avoid_: Activation Profile、执行计划

**Context Profile**：为 Task 选择和限制上下文材料的规则，包括范围、必选材料和预算。它不授予能力或写入权限。
_Avoid_: Activation Profile、Memory

**Context Capsule**：给一次受限诊断子操作的最小引用包，包含任务边界和必要 Artifact/Evidence 引用，而非完整对话或原始敏感内容。
_Avoid_: Prompt、完整上下文

**Project Knowledge**：项目说明、经验或记忆等可按需读取的背景材料。它最多提供受限上下文，不能自动扩大权限或充当已验证事实。
_Avoid_: Evidence、Policy

**Knowledge Source**：带 scope、digest、trust 和外部读写边界的知识来源描述符，例如 Evidence Wiki、Serena、kefu、README。它不是知识正文、不是证据，也不因登记而自动被加载。
_Avoid_: Capability Source、Memory

**Memory Ledger**：带来源、范围、证据、有效期、敏感等级和撤销关系的工作/情景/偏好/程序记忆记录。它通过兼容绑定引用旧记忆，不强制迁移旧账本。
_Avoid_: Context Profile、Evidence Wiki

**Content Ref**：治理记录中指向可读正文的精确指针（kind、record_id、version、path、digest、scope），不内联正文。正文是 Markdown；SQLite/JSON 是可重建索引，不是正文的唯一入口。路径和镜像不是身份，record ID、版本、scope 与 digest 才是。
_Avoid_: 把路径当身份、把索引当正文、把 content_ref 当 Evidence

**Human-readable Content Tree**：数据根下可直接浏览的 Markdown 目录树，包含 `content/README.md`、`content/INDEX.md`、`content/index.json`、规范正文、自进化镜像和治理元数据 sidecar。它服务于人读与审计，镜像和索引不是权威正文，必须能从正文与治理记录重建。
_Avoid_: 第二套真相、只存在于数据库的正文、把镜像当治理状态

**Concept**：Knowledge、Memory 与 Experience 共用的记录类型，由版本化 Evolution Ontology 定义；当前基线为六类：事实、规则、决定、术语、偏好、程序。新增概念或重新解释须经本体版本与 Evaluation Contract；历史分类按对应版本解释，不静默改写。每条记录必须能独立读懂，并说清自己属于哪一类。
_Avoid_: 封闭六类型、标签、任意自定义类型、静默重分类

**Context Resolution Receipt**：一次向 Host 提供受限上下文的内容无关回执，固定选中的知识/记忆版本、选择理由和预算。它不保存重复正文，不授予执行权。**Context Receipt** 是它的别名；成员范围以本条为准（知识/记忆版本，GLOSSARY 中提到的 Experience 是补充语境，不改变本条权威范围）。
_Avoid_: Prompt、Activation Profile、把别名当另一类回执

**Scope Envelope**：认知记录的可见性与归属边界。语义上区分归属 custody、受众 audience、用途 purpose、留存 retention 与可选 tenant；它不是简单 scope 层级，也不是 ACL 的替代实现，个人、项目、团队和组织资料不能因名称相似自动互相提升或合并。
_Avoid_: 简单 scope 层级、ACL 替代实现、全局默认、路径即团队身份、从模型文本推断身份、把投影字段缺失当成语义不存在

**Knowledge Support**：一条把 Candidate Knowledge Claim 与独立 Evidence/Observation 绑定的追加式支持记录。同一 Claim 上同一个 Evidence 或 Observation Key 只能计一次；它用于自动晋升阈值，不是聊天重复次数计数器。
_Avoid_: 同一段 Prompt 的重复提交、模型自评、人工审批票数

**Knowledge Promotion Policy**：本机的、可审计的自动晋升阈值。默认需要两条独立的 bounded/confirmed Evidence，且 Source、正文、有效期和冲突检查均通过；它允许操作者调整或熔断，不随跨机器数据包迁移。
_Avoid_: 默认人工审核队列、跨机器信任同步、LLM 自我认证

**Knowledge Contribution**：Context Resolution 中由 Knowledge Capability 提供的、只包含已自动晋升或例外复核且在 scope 内 Knowledge Claim 的有界投影。Candidate 可以被搜索、补证据和自动评估，但不能通过此投影进入执行 Host。
_Avoid_: 知识搜索结果、自动发布规则

**Knowledge/Memory Bundle**：在一个明确 scope 内交换可校验 Knowledge、Memory、其 Source/Evidence、追加式 Knowledge Support 和关联 Experience 引用的可移植数据对象。它以 `export → verify → import_plan → approved import_apply` 合并，只新增不覆盖冲突；本机 Promotion Policy 不迁移。它不是 SQLite 文件复制、云同步或凭据容器。
_Avoid_: 数据库备份、自动同步、跨租户复制

## 执行与交付

**Workbench**：管理多个工作目标、执行轮次、工具交接和待决定事项的桌面工作台。它不代替执行端保管原生会话，也不因换端而授予新权限。
_Avoid_: Desktop、Host、第二套 Runtime

**Workbench Mode Projection**：早期把同一份运行记录呈现为领航员、控制台和工作台的三种视图。现行工作台只有一个主要入口。打开视图不会开始执行、重复提交或改变权限。
_Avoid_: 三套 Agent、三套 Store、按模式复制权限

**Pilot Orchestration**：领航对一次用户目标的受控编排。`Mainer` 用确定性程序整理、去重、合并并形成普通 Task；`Router` 依据用户选择、默认执行器与本机可用执行器确定唯一 Worker；`Worker` 复用现有 Host/Session 执行；`Reviewer` 以确定性规则检查任务完整性、路由覆盖、工作区绑定和人工待办。模型只在输入确有歧义或需要作业时参与，且不拥有路由、审批或放行权。
_Avoid_: 让模型自由拆分即执行、第二套任务库、把监督建议当硬门

**Desktop**：承载 Workbench、窗口、操作系统权限和 Host 生命周期的桌面宿主。桌面窗口可见不代表控制能力已启用或获准执行。
_Avoid_: Workbench、浏览器控制、已授权 Capability

**Adapter**：位于一个明确 Seam 的 Host、Sandbox、Evaluator 或外部系统适配实现。Adapter 把外部差异收进实现，不改变上层事实语义。
_Avoid_: 模块、策略

**Work Launch**：把 Task Contract 交给一个 Host 前的受控启动请求。它需要的审批、范围和验收在启动前固定。
_Avoid_: Task、Task Run

**Task Run**：围绕一个 Work Launch 的可恢复运行清单，固定环境、预算和关键输入摘要，并投影当前安全下一动作。
_Avoid_: Host Run、Trial

**Verified Work Loop**：围绕一个 Task 的主控制循环：预期状态、受控启动、Receipt、重新观察、验收、交付或重新规划。它不执行 Host，只确保 Host 的自述不能跳过观察和验收。
_Avoid_: Workflow、Agent

**Work Runtime Mode**：Console 或独立 Agent 的产品入口选择。它只固定模型、Host、Activation Profile 与 Context Receipt 的引用，下一步仍须进入 Verified Work Loop。
_Avoid_: Host、Execution Fabric

**Sub-agent Operation**：父 Runtime Operation 下、为一个独立只读诊断目标创建的子 Operation。历史文档中的 “Sub-agent Run” 指此概念；它不是一个独立的根 Run。
_Avoid_: 独立 Agent、子任务线程

**Harness Topology**：一个 Task 可选的 Agent 角色组合。唯一默认 Topology 是单个 `primary`；诊断、独立评估或远程只读角色必须先作为候选接受配对评测，才可被路由选择。
_Avoid_: 默认多 Agent、Agent 群

**Delegation Grant**：绑定父 Task Run、父操作、远端受众、能力/Artifact scope、effect、到期时间和撤销状态的一次性远程协作授权。它不是 A2A Card、网络 Token 或远端已执行的证明。
_Avoid_: A2A 会话、访问凭据、远程任务

**Artifact Grant**：从 Delegation Grant 派生的、对一个精确 Artifact 版本的只读引用授权。它不承载 Artifact 正文，也不能扩大父 Grant 的范围。
_Avoid_: 文件副本、共享上下文

**Runtime Readiness Assessment**：基于 Evidence、平台 Preflight、恢复能力及企业 Binding 得出的部署就绪检查。它只枚举已证实条件和阻塞项，不等同于已部署的 Host、Sandbox 或 Broker。
_Avoid_: 健康检查、上线证明

**Sealed Evaluation Case**：对独立批准的 held-out Evaluation Case 的内容无关引用，固定其版本与摘要。它不包含 Case 正文，也不授予读取正文的权限。
_Avoid_: Evaluation Case 副本、测试输入

**Sealed Evaluation Access**：绑定一个 Task Run、收件 Adapter、用途和到期时间的一次性 Sealed Evaluation Case 引用。它不是数据凭据，也不表示外部 Adapter 已读取 Case。
_Avoid_: token、Case 内容、Artifact Grant

**Recovery Drill**：通过 rehydration、Receipt 重验和状态再观察，并附确认级 Evidence 的受控恢复事实。它不等同于生产故障演练或平台隔离认证。
_Avoid_: 部署证明、备份

**Assured Pilot**：将可信 Capability Profile、已验证 Host Receipt、Runtime Readiness、Recovery Drill 与已消费 Sealed Evaluation Access 绑定的可比较运行样本。它不是业务 Outcome、生产发布或 Agent 成功声明。
_Avoid_: 上线实例、业务结果、已发布 Candidate

**Effect**：动作可能造成的状态影响等级，如 `read_only`、`local_write`、`external_write` 或 `destructive`。Effect 是权限输入，不是风险已被消除的证明。
_Avoid_: Sandbox、Approval

**Execution Decision**：对特定 effect、环境和审批条件的可审计准入结论，例如允许只读 Host 执行、要求隔离本地写入、要求人工审批或明确阻止。它不是 Host 已经执行的 Receipt。
_Avoid_: Policy、Receipt

**Workspace Transaction**：围绕已声明本地 Workspace 的可恢复协调记录；它以精确 Checkpoint 为基线和提交对象，不能承诺回滚外部 API、数据库或网络写入。
_Avoid_: 通用事务、外部回滚

**Acceptance**：对交付是否满足明确业务或技术条件的独立判断。它补充 Host Receipt，不能由模型声明替代。
_Avoid_: Host completion、Outcome

**Uncertainty Policy**：当验收或评测证据不足、接近阈值或相互冲突时，决定继续采证、请求人工、弃权、保持旧状态、拒绝或阻塞的版本化规则。它可以按 Global、Project、Task 或 Case 收窄行为，但不能低于 Core Safety Floor，也不能自动扩大 effect、权限或数据范围。
_Avoid_: 模型自报置信度、人工兜底、自动提权

**Adjudication**：人工针对普通质量分歧形成的追加式裁决，记录理由、范围、有效期和所依据的证据版本。它不删除原证据，不能绕过 Core Safety Floor，并会在相关状态或证据变化后失效或待复核。
_Avoid_: 覆盖证据、安全例外、人工通过

**Work Delivery**：对终态 Host Receipt 与 Acceptance 的只读交付观察，明确区分待验收、接受、拒绝、阻塞和 Host 失败。
_Avoid_: Host Run、Artifact

**Runtime Execution Attempt**：绑定 Task、Verified Work Loop、Run、Host、Environment、Effect 和幂等键的一次外部执行尝试。它只记录运行事实与引用，不保存 Prompt、Cookie、Token 或业务正文；Host 完成不是 Outcome。
_Avoid_: Host 进程、Outcome、自动重放

**Runtime Observation**：对 Attempt 当前外部状态的独立、追加式观察。`effect_unknown` 必须先进入 reconcile，不得自动重放原动作。
_Avoid_: Host 自述、Outcome

**Context Working Set**：一次工作实际允许进入 Host Context 的固定成员、引用、排除原因、预算和检索回执。`history` 由 Host 提供，`state` 来自当前任务；二者不是可插拔知识源。
_Avoid_: 全量历史、未筛选知识库

**Capability Intake**：Skill、MCP、Workflow、Adapter、Evaluator 等能力从发现、扫描、Conformance、审批到激活/撤销的统一供应链入口。可发现不等于可执行，扫描通过也不等于可路由。
_Avoid_: 自动安装、自动信任

**Graph Compilation**：将 Graph 静态校验、循环/重试/补偿分析后降低为 Verified Work Loop 的 Plan。Graph 不拥有 Runtime、权限或 Host 调用权。
_Avoid_: 第二套 Graph 执行器

**Workbench Command**：旧 Web 工作台提交给 Craft Service 的协作命令，包含 `command_id`、`task_id`、`expected_version`、`actor`、`decision` 和 `reason_digest`。独立工作台管理自己的任务记录，不能用这条命令覆盖执行端的会话。
_Avoid_: UI 私写状态、无版本覆盖

## 评测与演进

**Experience Graph**：某个场景下可版本化、可持续改进的经验结构，包含节点、有向且有类型的关系、适用条件与证据；Workflow 是其中受限的流程形式。只有明确的执行关系及其合同构成可运行的路径，经验之间的支持、依赖或冲突关系不自动赋予执行权。
_Avoid_: Skill 正文、一次运行实例、所有有向边都是执行转换

**Procedure Entry**：复用一个 Procedure 的命名入口，声明该次工作必须已有的材料、前置证据及可选择的交付路径。选择入口不代表前序工作已经完成。
_Avoid_: 任意跳转到某一步、自动满足前置条件

**Procedure Exit**：一次 Procedure 调用的命名交付边界，声明应交付的材料和验收契约。审查完成可以交付问题清单，不等于代码获准发布；选择出口也不代表验收通过。
_Avoid_: 成功布尔值、进程退出码、自动批准发布

**Procedure Route**：从一个 Entry 到一个 Exit 的明确有序步骤。流程粒度、入口数量和子流程复用独立于控制流形状；选定路径后顺序执行的仍是 Workflow，运行时条件分支、并行或回环才需要 Graph。
_Avoid_: 隐式跳过步骤、任意 Graph 跳转

**Procedure Call**：父 Procedure 对另一个 Procedure 精确版本的复用，显式映射输入和输出，并保留子流程自己的验收边界。复用不扩大作用域或 effect，也不绕过子流程当前的撤销状态。
_Avoid_: 复制粘贴、跟随最新版、第二套执行器

**Procedure Invocation**：在确定任务、输入和工作状态下，对某个 Procedure 精确版本及入口、出口的一次实际调用。嵌套调用各自保留前置条件和出口验收，只有已验收的材料才能交给父调用。
_Avoid_: 流程定义、一次工具调用、执行计划即完成

**Trial**：以精确 Subject、Harness、输入、环境和预算执行或观察的一次可比较尝试。它是评测的最小实验单位。
_Avoid_: Task Run、会话

**Trace**：追加式记录 Trial 中影响判断的路径事实。它不是完整思维链或原始对话存档。
_Avoid_: Prompt history、日志全文

**Evaluation Case**：带分区和验收标准的脱敏比较样本。`held_out` Case 不得被候选设计直接使用。
_Avoid_: 普通任务、生产数据

**Evaluation Run**：对一组可比较 Trial 或交付对照的聚合判断。它不是单次模型打分。
_Avoid_: Trial、Signoff

**Signoff**：基于精确 Evaluation 和 Grader 证据作出的晋级许可。它不等于发布、默认路由或实际执行授权。
_Avoid_: 评测分数、部署

**Candidate**：对 Workflow、Skill、Harness 或策略的受限改动提案。Candidate 必须先在隔离评测或 Canary 中证明价值，不能直接覆盖生产默认值。
_Avoid_: 已验证能力、发布版本

**Trajectory Script Proposal**：由已通过 Trial 引用的、受限且版本锁定的自动化脚本候选。它不接受任意源码，也不从原始 Trace 直接推导为可执行程序。
_Avoid_: 动态代码、已发布脚本

**Verified Script Run**：把已验证的 Trajectory Script Proposal 与同一 Workspace 的已准备 Transaction 绑定后的精确 Host 操作单。逐项回执只能结束该运行，不能绕过 Policy、评测 Gate 或把任意 TypeScript 变成可执行代码。
_Avoid_: 直接脚本执行、Task Run

**Canary**：向有限、可观察范围暴露已签发 Candidate 的验证阶段。回归会停止候选流量并指向精确回滚目标。
_Avoid_: 自动发布、A/B 结论

### 本体三层（Ontology Layers）

**Ontology Layer（本体层）**：Craft 的领域模型按三层组织：对象层回答"存在什么"，关系层回答"对象如何连接"，动作层回答"治理闭环允许做什么"。三层不是三套存储或三条主流程，而是同一领域词汇的三种投影；实现模块可跨层，但术语不得混用。
_Avoid_: 把三层当成三个数据库、把动作层当普通字段、把关系层当权限表

**Object Layer（对象层）**：可被寻址、版本化和审计的记录种类，包括 World Entity、World Relation、Scenario、Evidence、Artifact、Receipt、Governance Record；Knowledge / Memory / Experience 的持久资产也以这些对象引用，而不是把正文塞进治理记录。
_Avoid_: 把正文当对象身份、把一次工具调用当持久对象

**Relation Layer（关系层）**：对象之间受类型与范围约束的连接。Craft 有两类不可混用的关系：**World Relation**（设备、应用、页面、证据等世界实体之间的具名关系）与 **Concept Relation**（概念之间的 derives_from / supersedes / contradicts / supports / refines / references，只做诊断式软校验）。只有明确声明执行合同的关系才构成可运行路径。
_Avoid_: 把 Concept Relation 当执行边、把 World Relation 当概念分类、把所有有向边都当流程转换

**Action Layer（动作层）**：治理闭环的有界动作，包括 Value Gate 的六类写入判定，以及积累、验证、晋升、复用、反馈、降级、撤销、回滚、Dreaming 复核与元演化。动作层只能改变候选与受治理资产，不能修改身份、Frozen Floor、Core Policy、Evaluation Contract 或默认路由。
_Avoid_: 自动发布、自授权、把模型提议当执行权、把 Hook 当动作账本

**Self-Improvement Memory（SIM）**：随治理事件记录的经验交接，说明为什么改变、预期效果、实际观察与评估上下文；它帮助后续判断和复核，不是证据、收益证明或执行权。
_Avoid_: 把 SIM 当成功证明、把 SIM 直接转成 Skill、用 SIM 覆盖 Verdict

### 四组件补充术语

- Document revision：一个来源内文档内容的版本；局部变更只撤销该文档的 Claim 适用性。
- Historical Context：按业务有效时间和系统获知时间查询的诊断上下文，不授予当前执行权限。
- Recovery Evidence：绑定一次失败回执及当前目标状态的安全重试证据。
- Parallel Group：Route 内明确声明的独立只读步骤集合，全部验收后汇合。
- Retrieval Evaluation Run：实际对固定语料与标注查询执行检索产生的结果，区别于调用方报告的指标。

### 插件与外部存储补充术语

- **Plugin Contribution**：插件在 manifest 中声明的、经校验后进入 Craft 的贡献，包括 Workbench 页面、上下文动作、高级工具、主题、Skill、适配器与 Mod 草稿。贡献是声明，不是执行权。
- **Workbench Page**：插件贡献的只读展示面。`declarative` 用固定组件白名单渲染；`sandboxed` 是插件目录内的静态 HTML，在无同源权限的 iframe 中运行。两者都不能绕过审批直接写入。
- **Plugin Mod**：插件声明的认知约束，安装时只能是 `draft`，必须经操作者批准才可能 `active`；它与自进化产生的 Mod 共用注入链路，但来源不同、不参与影子回归。
- **Host Adapter Priority**：同一插件声明多个宿主时的一次性解析顺序 `codex > claude > dsh > pi > craft > generic`；只解析一次，不并行安装。这个顺序只用于入口适配，不直接决定 Reference Pilot 的验证组合；pilot 的 host gate 由该次 Evaluation Contract 固定，当前 CLI 纵切采用 `codex+claude`，legacy `codex+orca` 只作兼容记录。
- **Context Sync**：把本地权威的 Knowledge / Memory / Experience 以 Markdown 镜像到外部目录或远端存储的单向备份。本地是唯一事实来源，远端不参与裁决；冲突策略固定为 `local_wins` / `remote_wins` / `manual`。
- **Runtime Dependency Policy**：Craft 默认只使用配给自身的模型，不把 Codex / Claude / DSH CLI 当执行宿主；外部 CLI 仅作为插件清单来源，原生驱动需要显式开关。
