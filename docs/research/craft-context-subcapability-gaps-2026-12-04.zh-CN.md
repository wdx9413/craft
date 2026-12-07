# craft-context 子能力差距研究：哲学、业界、世界模型与本体论综合视角（2026-12-04）

## 结论

craft-context 离“自进化完整链路”最近、最阻断的缺失集中在 3 项 P0 工作：

1. **验证→持久化闭环不合拢**：`learning-cycle-bridge.bridgeVerifiedOutcome` 仅做价值网关判断，明确声明持久化为 owner 责任，不写任何 Experience/程序记忆表。验证通过到自动沉淀为可复用资产的最后一环缺失。
2. **可信主机端终态证据与验证桥缺失**：Codex PostToolUse 返回空字符串，无法区分成功失败；`craft-eval` 在插件外，晋升门禁没有可信报告来源校验；信任根公钥为占位符，签名验证路径无法用真实签名通过；`evidence_ref` 与持久化表缺乏绑定。
3. **本体激活指针与阶段发布缺失**：无 Ontology Activation Pointer、无 Shadow/小范围/项目/Global 阶段选择、无按 `pointer revision` 生效的撤销/回滚接口，分类读取取最新修订。

除此，P1 与 P2 层面还存在前瞻意图主机授权缺位、时间语义与跨项目身份缺失、记忆重构版本与主动推送缺失、元记忆/双飞轮缺失等结构性差距。这些缺失不构成对现有机制可用性的否定（现有主链骨架可运行），而是阻碍“任务→验证→持久化→阶段晋升→复用”闭环与自进化链路完整性的关键缺口。

区分说明：本文“机制存在”指代码层已有对应函数、表或字段；“效果证据存在”指已有可复现的端到端度量或外部评测支撑。文中大量差距属于“机制存在但效果证据缺失”或“机制本身缺失”，两者不混为一谈。

## 执行摘要

craft-context 已具备“可追溯上下文 + 受治理候选 + 外部验证入口 + 复用 receipt”的主链骨架：Codex 插件 manifest 已声明 Skill、MCP 与 hooks；Skill 要求任务开始时统一召回、任务结束时分别评估 Memory/Knowledge/Experience/Notes；项目自进化通过 Hook 的 `project_binding` 授权；核心工具面已有 record/lookup/promote/global/use/feedback/world/scenario/notes/status 等 handler；治理状态机、全局 canary/current、rollback、degraded/revoked、confirmed session count 已实现；capability 层已有 Value Gate → frozen floor → domain route → accumulation → promotion → reuse 的单链路函数；frozen floor 已有身份、读写 guardrails、scope、budget、tracing 的 deny-by-default 模型。

在此基础上，距理想态自进化完整链路仍有 43 条去重合并后的差距（G1–G43），按严重度分布为 P0 5 条、P1 23 条、P2 15 条。五视角差距矩阵覆盖验证、Context/世界模型、Memory、Experience/跨域、Knowledge 等维度。理想态链路为：真实任务→最小充分 Context 注入→脱敏观察与 Trace→Value Gate 候选识别→绑定 Evaluation Contract→独立评测→验证后自动持久化→阶段晋升（按 Ontology Activation Pointer 生效）→可回滚默认版本→能力库复用→复用 Receipt 回流→元反馈，再回到下一轮进化。

其中当前已有/partial 的环节：Context 注入、Trace 与 Evidence、Value Gate；designed-only 的环节：Evaluation Contract；缺失/P0 的环节：独立评测、验证后自动持久化、阶段晋升、可回滚；缺失/P1 的环节：复用 Receipt 回流；缺失/P1–P2 的环节：元反馈。

建议以 P0 的 1–3 项为 Reference Pilot 的纵切，验证“任务→验证→持久化→阶段晋升→复用”在插件内真正闭环，再逐层补齐 P1 与 P2。

## 五视角差距矩阵（去重合并后）

| # | 缺失描述 | 子能力 | 严重度 | 支撑来源 |
|---|---|---|---|---|
| G1 | 验证通过不自动持久化到 Experience/程序记忆表，验证→沉淀闭环不完整 | Experience/跨域 | P0 | 本地现状；哲学（元度量缺失）；自进化架构（端到端效果证据缺失） |
| G2 | 信任根公钥占位符，签名验证无法用真实签名通过 | 验证/跨域 | P0 | 本地现状 |
| G3 | External Verifier 在 craft-context 外部，验证结果与 Host 执行证明由外部提供，craft-context 仅为只读结构证据 | 验证/跨域 | P0 | 本体与概念模型；自进化架构 |
| G4 | Ontology Activation Pointer 缺失：无阶段选择（Shadow/小范围/项目/Global），无按 pointer revision 生效的撤销/回滚接口 | Context/跨域 | P0 | 本体与概念模型（P1）；世界模型与本体论；自进化架构 |
| G5 | 无可信 Host 端终态证据与验证桥：PostToolUse 返回空字符串，无法区分成功失败；craft-eval 在插件外 | Context/验证/跨域 | P0 | 自进化架构（gap-analysis-2026-11-28）；ADR-0039/0042 |
| G6 | 前瞻意图缺主机授权：`action_authorized=false`，主机授权未实现 | Experience/跨域 | P1 | 本地现状 |
| G7 | 两套自进化实现并存且功能重复，主路径与降级层边界未明确 | Experience/跨域 | P1 | 本地现状 |
| G8 | 域适配器评估未被观测：`quotable=false`，所有 office eval case `observed=false` | Knowledge/跨域 | P1 | 本地现状 |
| G9 | 程序记忆提交门槛极高且缺实际观测流水证据 | Experience/跨域 | P1 | 本地现状 |
| G10 | 时间语义缺失：缺少 observed_at/valid_from/valid_to/supersedes 统一时间轴与过期失效机制 | WorldEntity/跨域 | P1 | 本体与概念模型；世界模型与本体论（2026-11-30 P2） |
| G11 | 跨项目身份缺失：缺少跨项目稳定身份与去标识化映射，跨项目同一性确认与身份合并路径未建模 | WorldEntity/跨域 | P1 | 本体与概念模型；热门资讯 |
| G12 | 实例注册与合并机制未实现：自动观察只写 observed，stable 需用户确认，合并未落地 | WorldEntity | P1 | 本体与概念模型 |
| G13 | 概念漂移检测与本体/实体对齐机制缺失 | Knowledge/跨域 | P1 | 世界模型与本体论；哲学（叙事身份） |
| G14 | 事件本体与时间本体缺失：无 Event/TimeInterval 与 Allen 区间代数，无法表达时间、顺序、因果 | WorldEntity/跨域 | P1 | 世界模型与本体论 |
| G15 | 因果关系建模缺失：缺少 CausalLink/leads_to/prevents 等因果谓词 | WorldEntity/跨域 | P1 | 世界模型与本体论 |
| G16 | 元记忆层与双飞轮缺失：未演化检索/组织/遗忘策略本身 | Memory/跨域 | P1 | 业界经验；热门资讯；自进化架构（MemEvolve） |
| G17 | 多路并行检索与记忆图多跳激活缺失 | Memory/Context | P1 | 业界经验；热门资讯 |
| G18 | 主动/推送式记忆注入与决策前纠偏缺失：当前为拉取式 task-start recall | Context/Memory | P1 | 业界经验；热门资讯 |
| G19 | 隐式冲突与陈事实的写时状态整合及依赖传播检索缺失 | Memory/跨域 | P1 | 业界经验（STALE）；热门资讯 |
| G20 | 删除血缘与派生副本清理、跨租户/跨用户作用域泄露检测缺失 | Memory/跨域 | P1 | 业界经验（Maximem）；热门资讯 |
| G21 | 记忆层级与来源溯源不完整：缺少五类拆分，缺 author/时间戳/置信度/TTL 元数据 | Memory | P1 | 热门资讯；哲学（记忆重构） |
| G22 | 无“梦境/离线整理”机制：缺少空闲时与已存记忆对照、纠错、合并、构建索引 | Memory | P1 | 热门资讯（Anthropic dreaming）；哲学（记忆重构） |
| G23 | 注入上下文缺乏预算与选择性注入：无 MEMORY.md 风格的 200 行/25 KB 索引层 | Context | P2 | 热门资讯 |
| G24 | 跨模型记忆桥接缺失：未建立对 Gemini Personal context、Foundry 三类记忆+TTL、Codex Skills 的可迁移层 | Memory/跨域 | P2 | 热门资讯 |
| G25 | 程序性记忆与事实记忆未解耦：缺少可独立版本、回滚、灰度的程序记忆对象与 TTL 策略 | Experience/跨域 | P2 | 热门资讯 |
| G26 | 自进化治理链不完整：缺少“失败归因→自动提议 Workflow 候选→评测门禁→生产回滚”管道，缺少应用级评估验证记忆对实际任务影响 | Experience/跨域 | P2 | 热门资讯 |
| G27 | 本地优先与远端同步冲突策略单一：缺少语义合并、时间戳冲突解决、增量 diff | Memory/跨域 | P2 | 热门资讯 |
| G28 | 身份与隐私治理薄弱：缺少跨会话/跨设备/匿名会话身份解析，无记忆删除、敏感话题默认排除、按 App 授权细粒度控制 | Memory/跨域 | P2 | 热门资讯 |
| G29 | MCP 插件形态未对齐 2026-07-28 无状态核心：可能仍依赖旧版会话/roots/sampling | Context/跨域 | P2 | 热门资讯 |
| G30 | 缺少社区级“记忆痛点”反馈闭环：未建立对记忆失败案例的收集与复现机制 | Memory/跨域 | P2 | 热门资讯 |
| G31 | 缺乏 Gettier 风险防护：知识收录未排除“幸运性真信念”与 defeater，缺乏因果适当性校验 | Knowledge | P1 | 哲学 |
| G32 | 缺乏记忆重构建模：recall 被当作静态读取，未标记重构版本，缺乏记忆漂移与幻觉的可审计版本控制 | Memory | P1 | 哲学 |
| G33 | 缺乏遗忘的功能与伦理策略：仅有 expiry/revoke，未设计“什么应被遗忘、遗忘决策如何审计” | Memory | P1 | 哲学 |
| G34 | 缺乏记忆可靠性置信度追踪：memory 条目无持续可靠性评分与衰减模型 | Memory | P1 | 哲学 |
| G35 | 缺乏扩展心智（Extended Mind）架构：外部环境仅作为被动索引，未视为记忆与认知第一类延伸锚点 | Memory/Context | P1 | 哲学 |
| G36 | 缺乏先验结构与经验的综合（康德式综合）：缺少项目协议、架构约束与经验数据的反复综合机制 | Knowledge/Experience | P1 | 哲学 |
| G37 | 缺乏 Know-how 与 phronesis 捕获：procedure/runbook 多为可陈述步骤，缺少情境化实践智慧与例外处理判断 | Experience | P1 | 哲学 |
| G38 | 缺乏叙事身份构建：缺少跨会话自我叙事、自我模型更新与身份锚点，会话断点后易出现身份断裂 | Memory/跨域 | P1 | 哲学 |
| G39 | 缺乏自进化完整链路的闭环度量：缺少对知识→记忆→经验→notes→更好知识全链路进化效果的可观测、可回滚、可审计元度量 | 经验/跨域 | P1 | 哲学 |
| G40 | Product 与 Endpoint 建模不足：未一等实体化 | WorldEntity | P2 | 本体与概念模型 |
| G41 | External Verifier 产出的 Verified Outcome 与 craft-context 只读结构证据之间缺乏双向绑定 | 验证/跨域 | P1 | 本体与概念模型 |
| G42 | Notes 不承载脚本正文：“环境说明+操作步骤”无统一承载 | Notes | P1 | 本体与概念模型 |
| G43 | 跨项目证据与脱敏管线未落实：跨项目晋级需三个独立项目配对证据、脱敏、held-out、目标合同，现状仅为规划 | Experience/跨域 | P1 | 本体与概念模型 |

## 子能力边界与协作分析

**现状边界不清，存在重叠与空白：**

- **Knowledge（知识）**：有来源和 Evidence 的可复核主张，关于事实与来源可核验。现有 `claim_save`、`evidence_record`、`semantic_review`、`host_review`、`promotion` 治理流程完备，但缺少 Gettier 风险防护、defeater 监测、因果适当性校验。
- **Memory（记忆）**：有作用域、有效期和撤销关系的可持续上下文，关于当前任务/会话/主体/项目状态，可变可过期。现有 recall/capture/expiry/revoke，但缺少重构版本标记、可靠性置信度、五类层级拆分、离线整理、主动推送。
- **Experience（经验）**：从实际经历及其观测结果中形成、辅助未来判断或行动的认识，包含判断线索、取舍、失败教训、适用边界、方法与脚本；候选不等于已验证。现有 `experience_procedure` 记录 lifecycle=candidate，明确不是可执行 Procedure，提升后关联 `experience_release`。缺少从失败轨迹蒸馏的“反面课程”与负例策略。
- **Notes（笔记）**：统一的设备/目录/文件 typed notes，短环境说明，不承载操作流程、验收步骤或脚本正文。现有 `createNote/confirmNote/revokeNote/listNotes`，`subject_type` 限制 device/directory/file/device_runtime/surface/page/network，禁止携带 steps/script/decision/procedure 等过程字段，内容<=500 字。

**重叠与空白：**

- Knowledge 与 Experience 边界模糊：经验经过验证后容易滑入知识，缺少明确的“可陈述事实 vs 情境化判断”分界（Know-that vs Know-how）。
- Notes 与 Memory/Experience 空白：Notes 只承载环境说明，不承载脚本正文，导致“环境说明+操作步骤”无统一承载；笔记→Candidate→Memory/Experience 的受控晋升路径未明确。
- Memory 与 Context 空白：Context 为受限投影，不是事实存储；Memory 作为持续上下文，在 Context 注入时缺少预算与选择性索引层。

**业界划分参考：**

- Claude Code：记忆按 Topic 分类条目，MEMORY.md 前 200 行/25 KB 作为索引层，按 App（首批 Claude Code）授权记忆访问并导出 ZIP。
- Microsoft Foundry：procedural、user、session 三类记忆及 TTL 控制。
- OpenAI Codex Skills / Agent Plugins v1.0.0：可复用 Markdown 工作流与跨宿主可移植格式。
- 共识：笔记应为待验证候选，不自动成为记忆或技能；需界定 Notes→Candidate→经评测晋升为 Memory/Experience/Procedure 的受控路径。

**建议边界：**

- Notes：轻量环境说明，承载“环境说明+操作步骤”的统一短文本，标记 subject_type，内容上限 500 字，作为候选入口。
- Knowledge：可复核主张，带 Evidence 与 defeater 校验，进入后只读，不可直接执行。
- Memory：有作用域、有效期、可靠性置信度的上下文条目，支持五类层级与 TTL，支持离线整理与主动推送。
- Experience：从验证后经历形成的可复用认识，带判断线索、取舍、失败教训、适用边界，可独立版本、回滚、灰度，支持 TTL。

## 概念/对象关系映射（理想态）

理想态核心对象关系，缺失边标 `[缺失]`：

```mermaid
flowchart TD
    classDef missing stroke:#ff4d4f,stroke-dasharray:5 5
    classDef present stroke:#52c41a,stroke-dasharray:0

    A[Agent] -->|拥有/触发| T[Task]
    T -->|产生| Tr[Trace]
    Tr --> O[Observation]
    O --> E1[Evidence]
    E1 -.->|缺失：时间语义 observed_at/valid_from/valid_to| O
    Tr --> S[Step]
    S --> Ar[Artifact]

    A -->|生成| C[Candidate]
    C --> E2[Evidence]
    E2 --> Ev[Evaluation]
    Ev --> V[Verdict]
    V -.->|缺失：可信 Host 端终态证据、evidence_ref 与持久化表绑定| Ev
    C --> VG[Value Gate]
    VG -->|store_as_fact / store_as_preference / candidate_procedure / candidate_mod / ignore / needs_review| VG
    C --> P[Procedure]
    P --> R[Runbook]
    R --> Sk[Skill]
    Sk --> Cap[能力库]
    C --> Prom[Promotion]
    Prom -->|Shadow → 小范围 → 项目 → Global| Prom
    Prom -.->|缺失：Ontology Activation Pointer、阶段选择、撤销/回滚| Prom

    W[WorldEntity] --> D[Device]
    D --> DR[Device Runtime]
    DR --> AI[ApplicationInstance]
    AI --> Ap[Application]
    Ap --> Sy[System]
    Sy --> AS[AccessSurface]
    AS --> PE[Page/Endpoint]
    W --> Pr[Product]
    Pr -.->|缺失：未一等实体化| Pr
    W -.->|WorldRelation| WR[WorldRelation]
    WR -.->|缺失：CausalLink/leads_to/prevents 因果谓词| WR
    WR -.->|缺失：Event/TimeInterval 事件与时间本体| WR

    A -.-> M[Memory]
    M -.->|缺失：五类层级、作者/时间戳/置信度/TTL、重构版本、离线整理、主动推送| M
    A -.-> K[Knowledge]
    K -.->|缺失：Gettier 风险防护、defeater 监测、因果适当性| K
    A -.-> Ex[Experience]
    Ex -.->|缺失：反面课程、负例策略、可独立版本/回滚/灰度的程序记忆对象| Ex
    A -.-> N[Notes]
    N -.->|缺失：承载脚本正文的统一对象、与 Knowledge/Memory/Experience 的晋升路径| N

    CR[Context Receipt]:::missing
    CR -->|固定选中版本、理由、预算| CR
    CR -.->|缺失：记录当时 Ontology 指针修订| CR

    FF[Frozen Floor]:::missing
    FF -->|身份、防护栏、作用域、预算、追踪由演化环路之外独立配置| FF
    FF -.->|缺失：不可篡改审计日志、策略自修改硬禁止证明| FF

    PI[ProspectiveIntention]:::missing
    PI -->|fire 后 awaiting_host| PI
    PI -.->|缺失：主机授权 action_authorized=true 路径| PI
```

当前缺失的边（虚线/空白）：Ontology Activation Pointer→Context Receipt；Event/TimeInterval→Trace；CausalLink→WorldRelation；Verification Bridge→Experience/程序记忆表持久化；复用 Receipt→craft_context_open 注入回流；删除血缘→派生副本清理；跨项目身份映射→WorldEntity 合并。

## 理想态自进化完整链路

```text
真实任务(Host/Codex)
     │
     ▼
Task 启动：注入最小充分 Context（Context Receipt 固定版本、理由、预算）      [已有：ContextProjection/Receipt，partial]
     │
     ▼
执行与观察：脱敏观察、Trace 记录、Evidence 绑定                          [部分：task-trace 归一化，partial；缺事件/时间本体]
     │
     ▼
任务结束识别候选：Evolution Value Gate 输出 store_as_fact/preference/candidate_procedure/candidate_mod/ignore/needs_review
                                                                                [部分：verdictFromRunReport/bridgeVerifiedOutcome，partial]
     │
     ▼
绑定 Evaluation Contract（冻结评测案例、环境、目标指标、回退容忍、硬安全断言）
                                                                                [缺失：候选生成者不可改动合同，designed-only]
     │
     ▼
独立评测（External Verifier 产出 Verified Outcome，held-out，独立于候选方）
                                                                                [缺失：可信 Host 端终态证据、craft-eval 插件内接入，P0]
     │
     ▼
验证通过后自动持久化：写入 Experience/程序记忆表，生成 Receipt 与 evidence_ref 绑定
                                                                                [缺失：bridgeVerifiedOutcome 不持久化，P0]
     │
     ▼
阶段晋升：Shadow → 小范围 Canary → 项目 → Global（按 Ontology Activation Pointer 生效）
                                                                                [缺失：Activation Pointer、阶段选择、撤销/回滚，P0]
     │
     ▼
可回滚默认版本：撤销/回滚为追加新指针，历史不删除                         [缺失，P0]
     │
     ▼
能力库复用：Procedure/Runbook/Skill 进入可检索、可版本、可灰度的能力库
                                                                                [部分：domain adapter，partial；缺自动归纳编译 ARISE/SKILL-DISCO]
     │
     ▼
复用 Receipt 回流到 craft_context_open 与 UserPromptSubmit，后续任务感知
                                                                                [缺失，P1]
     │
     ▼
元反馈：效果监控、置信度衰减、隐式冲突检测、离线整理、梦境校验        [缺失，P1–P2]
     │
     └─ 回到知识→记忆→经验→notes 的下一轮进化
```

每个环节当前状态：Context 注入（已有/partial）；Trace 与 Evidence（部分）；Value Gate（partial）；Evaluation Contract（designed-only）；独立评测（缺失/P0）；验证后自动持久化（缺失/P0）；阶段晋升（缺失/P0）；可回滚（缺失/P0）；能力库复用（partial）；复用 Receipt 回流（缺失/P1）；元反馈（缺失/P1–P2）。

## 优先行动建议

**P0（阻断理想态，最小充分实现，按顺序）：**

1. **打通验证→持久化闭环**：在 `learning-cycle-bridge` 中实现 `bridgeVerifiedOutcome` 通过后自动写入 Experience/程序记忆表，绑定 `evidence_ref` 与 Receipt；补齐信任根公钥，使签名验证路径可用真实签名通过。先做内存表持久化 + 签名填充，再做持久层接入。
2. **接入可信 Host 端终态证据与 craft-eval**：在插件内打通 PostToolUse 成功/失败区分，让 `craft-eval` 报告可被 `evidence_ref` 校验，作为晋升门禁的可信来源。先做插件内评测桥接，再做 Held-out 独立 judge。
3. **实现 Ontology Activation Pointer 与阶段发布**：引入按 `pointer revision` 生效的 Shadow/小范围/项目/Global 指针，追加式撤销/回滚（不删除历史），缓存键含指针修订。先做指针数据结构 + 项目指针优先于全局，再做阶段选择与回滚接口。

**P1（重要，紧随其后）：**

4. **前瞻意图主机授权**：实现 `fireProspectiveIntention` 后的 `action_authorized=true` 主机授权路径，使意图可真正落地执行。
5. **统一两套自进化实现**：明确 `context-self-evolution-loop` 轻量版与 `governance.ts`/`global.ts` 完整版的主路径与降级层边界，避免功能重复。
6. **端到端集成测试与 held-out 评测**：补 capture→submit→promote→verdict→global 全链路集成测试；引入 LoCoMo/LongMemEval/STALE 风格的 held-out 查询集与独立 judge。
7. **时间语义与跨项目身份**：为 WorldEntity/资产/Evidence/Decision 补 `observed_at/valid_from/valid_to/supersedes`；实现跨项目稳定身份与去标识化映射、same_as 合并路径。

**P2（增强，后续迭代）：**

8. 元记忆层与双飞轮（检索/组织/遗忘策略的可评估元演化）；
9. 多路并行检索与记忆图多跳激活；
10. 主动/推送式记忆注入与决策前纠偏；
11. 删除血缘与派生副本清理、跨租户/跨用户泄露检测；
12. Gettier 风险防护、defeater 监测、因果适当性校验；
13. 记忆重构版本标记与可靠性置信度追踪；
14. 遗忘的功能与伦理策略（什么该保留/让渡、遗忘决策可审计）；
15. Notes 与 Knowledge/Memory/Experience 的晋升路径，承载“环境说明+操作步骤”；
16. 事件本体与时间本体（Event/TimeInterval、Allen 区间代数）、因果关系建模（CausalLink）；
17. MCP 插件形态对齐 2026-07-28 无状态核心；跨模型记忆桥接（Gemini Foundry 三类记忆+TTL、Codex Skills）；
18. 闭环元度量（知识→记忆→经验→notes→更好知识的可观测、可回滚、可审计度量）。

建议先以 P0 的 1–3 项为 Reference Pilot 的纵切，验证“任务→验证→持久化→阶段晋升→复用”在插件内真正闭环，再逐层补齐 P1 与 P2。

## 资料来源

- 本地：craft-context 插件 manifest `.codex-plugin/plugin.json`；SKILL.md；`craft/core/self-evolution/tools.ts`、`governance.ts`、`global.ts`；`craft/core/self-evolution-inbox.ts`、`craft/core/self-evolution-acceptance.ts`；`craft-capability/capability/craft-context/scenario-registry.ts`；ADR-0034/0039；理想态产品规划 `craft/docs/product/craft-context-codex-self-evolution-ideal-state.zh-CN.md`；本研究文档所基于的综合报告“Craft Context 子能力跨视角差距分析报告”。
- 外部/行业一手（术语与参考，未在本文作为效果证据使用）：ReasoningBank、Evo-Memory、PrisMem、MAPE、MemEvolve、Qoder memory、Mem0 2026 benchmark report；OpenAI Codex Skills / Agent Plugins；Claude Code MEMORY.md；Microsoft Foundry 三类记忆+TTL；LoCoMo、LongMemEval、STALE；Anthropic dreaming；MCP 2026-07-28 无状态核心。

**客观性声明**：本文明确区分“机制存在”（代码层已有对应函数、表或字段）与“效果证据存在”（已有可复现的端到端度量或外部评测支撑）。文中大量差距属于“机制存在但效果证据缺失”或“机制本身缺失”，两者不混为一谈；未夸大结论，未将规划或意图当作已实现能力。
