# ADR-0040: Craft Context 自进化内容积累与复用链路

状态: Accepted

## 问题

Craft Context 现有 `SelfEvolutionKernel` 已具备向 Program Memory candidate 写入的能力，但 `craft-eval` 作为外部验证器**不在 craft-context 插件内实现**，也不属于本 ADR 建设范围。插件只负责暴露接收外部验证结论的入口，不自行执行测试或评测。距离“完整自进化链路、有价值内容可积累可复用”仍有差距：

1. 缺少对“浏览器操作序列、部署链路、测试上线规范、模块边界、开发规范、内容长度、杂项”等通用场景的统一积累入口；
2. 内容没有按“记忆 / 知识 / 经验”三个域进行分流，导致轻量偏好、受控规范、可执行经验混在一起，写入与晋升规则不统一；
3. 场景被硬编码在代码里，新增场景（如新的页面操作类型）需要改代码；
4. 晋升依赖外部验证，但缺少与 `craft-eval` / held-out 任务 / CI 的统一门控与版本化 pin / 回滚；
5. 缺少不可被演化环路编辑的“冻结层”（身份、防护栏、作用域、预算、追踪）。

## 决策

在 `craft-capability/capability/craft-context/` 内建设通用自进化内容积累链路，不新增仓库，不做原生浏览器捕获，不做部署模板。核心决策如下：

### 1. 场景作为一等公民，可扩展注册

每个可积累的内容场景定义为 `Scenario`，包含 `key`、`domain`（memory/knowledge/experience）、`verification`、`promotion_threshold`、`reuse_form`、`applies_when`、`excludes` 等字段。

内置场景：
- `browser_ops`（经验，external 验证，阈值 2，复用为 runbook）：依次执行的浏览器页面操作，如登录、进入某页、点击发布并确认成功；
- `deployment`（经验，external 验证，阈值 2，复用为 runbook）：带阶段门禁和回滚记录的部署/上线链路，如构建、灰度、全量；
- `release_process`（经验，external 验证，阈值 2，复用为 runbook）：测试开发上线的可执行规范和流程；
- `module_boundary`（知识，shadow 验证，阈值 2，复用为 guideline）：模块之间的边界，如模块 A 不可直接依赖模块 B 的内部符号；
- `dev_standard`（知识，shadow 验证，阈值 2，复用为 guideline）：开发规范，如提交信息格式、分支策略、代码风格；
- `content_length`（知识，threshold 验证，阈值 1，复用为 guideline，建议长度 1200 字）：内容长度适宜，如每条知识条目不超过 1200 字；
- `misc`（记忆，user_confirmed 验证，阈值 1，复用为 note）：暂时无法归类的有价值内容（乱七八糟的杂项）。
- `general`（知识，shadow 验证，阈值 2，复用为 guideline）：**兜底场景**。未匹配任何特定场景的内容默认进入 `general`，不强制归入 `misc`，避免可复用知识/经验错误沉降为轻量记忆。
- `coding`（经验，external 验证，阈值 2，复用为 runbook/procedure）：通用编程操作，如调试会话、重构步骤、测试编写模式。
- `office`（经验，external 验证，阈值 2，复用为 runbook）：文档/表格/演示文稿操作，如文档排版、数据透视表、幻灯片制作。
- `creation`（知识，shadow 验证，阈值 2，复用为 guideline）：AI 创作/写作/设计，如提示词模板、风格指南、创作流程。
- `research`（知识，shadow 验证，阈值 2，复用为 guideline）：科研/调研，如文献检索路径、实验记录格式、数据分析步骤。
- `travel`（记忆，user_confirmed 验证，阈值 1，复用为 note）：行程/预订，如酒店预订偏好、签证材料清单。

场景通过配置文件（如 `.craft_data/scenarios.json`）或运行时 API `registerScenario` 注册，无需改代码即可新增场景。内容按关键词或用户指定场景自动分类，**未匹配任何特定场景的内容默认进入 `general`（知识域）**，`misc` 仅作为最后兜底。

### 2. 三域分流，各管各段

- **记忆（Memory）**：轻量、会话级、个人偏好、临时状态。写入 `craft_memory_capture_observed_fact`，kind=`preference`/`episodic`，不经过重度审核，TTL 过期或手动撤销。
- **知识（Knowledge）**：被审核的、可引用的、持久的规范/事实。写入 `craft_knowledge_claim_save` + `craft_evidence_record`，经过 `craft_knowledge_semantic_review_packet` 审核，`confidence: "confirmed"` 才晋升，持久存储于项目知识库，可被 `craft_knowledge_search` 检索。
- **经验（Experience）**：可验证的、可复用的操作知识/程序。写入 `craft_experience_observe` → `craft_learning_cycle_finalize`，需要两个独立 verified task 才激活为可复用 Procedure，存为可寻址的版本，支持 pin / 回滚。

- 路由决策：Value Gate 先判定“是否值得沉淀”（store_as_fact / store_as_preference / candidate_procedure / candidate_mod / ignore / needs_review），场景注册再决定内容归属哪个 domain。两者串行，Value Gate 通过后按场景 `domain` 字段写入对应账本；未匹配任何特定场景的内容进入 `general`（知识域）。

### 2a. 注册接口与冻结层

`registerScenario` 最小 TypeScript 接口：

```ts
export interface Scenario {
  /** 唯一标识，注册后不可变 */
  key: string;
  /** 内容归属域：memory / knowledge / experience */
  domain: 'memory' | 'knowledge' | 'experience';
  /** 验证模式：user_confirmed / shadow / external / threshold */
  verification: 'user_confirmed' | 'shadow' | 'external' | 'threshold';
  /** 晋升所需 verified 次数，>=1 */
  promotion_threshold: number;
  /** 晋升后的复用形态：note / guideline / runbook / procedure */
  reuse_form: 'note' | 'guideline' | 'runbook' | 'procedure';
  /** 可选：CEL 或简单谓词表达式，命中时自动归入本场景 */
  applies_when?: string;
  /** 互斥场景 key 列表，命中本场景的内容不再进入列表中的场景 */
  excludes?: string[];
}

export function registerScenario(scenario: Scenario): { ok: boolean; reason?: string };
```

`frozen_floor_rules`（扩展 `permission-boundary.ts`，由演化环路之外的独立配置维护，演化环路只读不可改）：

```ts
export interface FrozenFloorRules {
  /** 插件/宿主身份标识，不可被演化环路篡改 */
  identity: { pluginId: string; host: 'codex' | 'craft' };
  /** 读写路径白名单，演化环路只读，不得新增写入路径 */
  guardrails: { read: string[]; write: string[] };
  /** 内容作用域边界，如 project / user / global */
  scope: string[];
  /** token/成本预算，演化环路不得自行提升 */
  budget: { maxTokensPerTurn?: number; maxCostUsd?: number };
  /** 审计日志开关，默认 true，不可关闭 */
  tracing: { enabled: boolean };
}

declare const frozenFloorRules: FrozenFloorRules;
```

冻结层在插件启动时加载，演化环路的一切写入操作在落盘前先对 `frozenFloorRules` 做只读校验，违反直接拒绝并保留审计痕迹。

### 3. 自进化闭环五阶段（通用，不分场景）

积累 → 验证 → 晋升 → 复用 → 反馈 → 回到积累。

- 积累：任务完成后识别有价值内容，按场景分类写入 candidate，不需要专门捕获工具；
- 验证：外部验证器打分，hard gates `scope_leak_count = 0`、`unsupported_claim_rate_max = 0`，未通过的保留为 `diagnostic`，不晋升；
- 晋升：candidate → current，版本 pin，保留历史与差分，支持回滚；
- 复用：后续任务 `craft_context_open` 按项目作用域 + 场景检索 current 内容并注入上下文；
- 反馈：使用结果标记 `confirmed` / `degraded` / `revoked`，degraded 触发再验证，revoked 撤销并保留审计痕迹。

### 4. 冻结层，不可被演化环路编辑

扩展现有 `permission-boundary.ts`，新增 `frozen_floor_rules`（详见 2a），由演化环路之外的独立配置维护，演化环路只读不可改：身份、防护栏、作用域、预算、追踪。

### 5. 验收条件

- 统一内容记录入口：任务完成后可将有价值内容按场景记录为 candidate，无需专门模板；
- 三域分流生效：记忆 / 知识 / 经验各自有独立写入、验证、晋升规则；
- 场景可扩展：新增场景无需改代码，通过场景注册即可生效；
- 外部验证门控：晋升必须依赖 craft-eval / 独立 held-out / CI，未验证内容不进入 current；
- 版本化与回滚：每条晋升内容有可寻址版本，支持 pin 和回滚；
- 复用可检索：后续任务可按项目作用域 + 场景检索并应用当前有效内容；
- 冻结层守门：守则、作用域、预算等不可被演化环路编辑；
- 测试全绿：`registerScenario`、`frozen_floor_rules`、三域路由、晋升门控的单元测试 100% 通过，覆盖率达标。

## 不做

- 不改动权限 / 认证边界、资金行为、密钥保护或隐私用途；
- 不覆盖 `craft-capability` 本地已保留的 self-evolution 提交 `b25946c`；
- 不引入权重级 / 架构级自演化（业界也将其列为研究级，企业级少用）；
- 不做原生浏览器捕获、不做部署模板。

## 相关 ADR

- ADR-0039：craft-context 针 Codex 插件的自进化验证与积累评估；
- ADR-0033：经验 Runbook 是受管程序；
- ADR-0032：版本化演化本体与不可变核心策略；
- ADR-0034：Codex 的 craft-context 是入口；Value Gate 场景无关，自进化状态机归 craft-context，内核保持薄。

2026-11-28 撰写
