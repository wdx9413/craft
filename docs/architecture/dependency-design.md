# 包级分层与存储契约：目标设计

Status: proposal（步骤 0 门禁已落地，见 ADR-0049）
Last verified: 2026-12-06

本文回答一个问题：六个仓库之间的 npm 依赖形式已经正确，为什么**包一级**的依赖图仍然是错的，目标形状是什么。

`repo-boundaries.md` 描述的是**当前**状态，包括其中已知的缺陷；本文描述**目标**状态与迁移顺序。两者冲突时，当前态以 `repo-boundaries.md` 为准，方向以本文为准。已落地的决定见 ADR：[0049](../adr/0049-package-graph-gate-is-a-baseline-ratchet.md)（门禁）、[0050](../adr/0050-package-names-follow-roles-contracts-renamed-last.md)（命名）、[0051](../adr/0051-evaluator-imports-no-subject-implementation.md)（评测解耦）。

## 一、结论

当前依赖图有三处硬伤，都不是风格问题：

| # | 缺陷 | 性质 |
|---|---|---|
| A | `craft-common-base` → `craft-common-store-local` | 契约层指向适配器，依赖方向倒置 |
| B | `craft-common-store-local` 把契约与实现焊在一个包里 | 没有 port，88 个公开方法的具体类 |
| C | `knowledge → memory` 是假边，`context → memory` 是幻影边 | 领域边界被共享工具和残留声明污染 |

外加三处需要一并治理的耦合：

| # | 现象 | 证据 |
|---|---|---|
| D | 内核直接摸能力包内部 | 48 个 `core/` 文件、62 个不同深层子路径 |
| E | 评测器依赖被测对象的实现 | 已修复：一致性套件搬入 `craft/eval-conformance/`，`craft-eval/src` 对 `@craft/capability-*` 的 import 归零 |
| F | 公共包存在运行时反向边 | `craft-common-log/src/cost-ledger.ts:3` 是 value import |

## 二、证据

### A. base 指向 adapter

`craft-common-base/src` 对 `craft-common-store-local` 共 10 处引用，全部是 `import type`，0 处 value import：

- `JsonObject` 9 处（定义在 `craft-common-store-local/src/store.ts:19`，就是 `Record<string, unknown>`）
- `ContextReadRef` 1 处（`src/capability-protocol.ts:53`，定义在 `store-local/src/context-access-guard.ts:4`，用在 `:146` 导出的 `ContextContribution.read_refs`）

`craft-common-base/package.json` 把它写在 **`dependencies`** 而不是 `devDependencies`。

类型导入运行时消失，但**声明图与构建图仍然是反向边**：`base` 的 `.d.ts` 必须解析 `store-local` 的 `.d.ts`，所以 `store-local` 必须是 `base` 的安装前提。这不是"只是类型所以无害"。

因此修正结论：**只搬 `JsonObject` 不够**，`ContextReadRef` 必须一起下沉。

### B. store-local 是契约与实现的合体

| 事实 | 数值 |
|---|---|
| `store.ts` 行数 | 4138 |
| 包内 `src` 总行数 | 6820 |
| `CraftStore` 公开方法 | 88 |
| port / interface 形式的存储契约 | 0 |
| 直接 `node:sqlite` / `node:fs` | 有 |
| 硬编码的领域 kind | `memory_ledger` `knowledge_source` `knowledge_claim` `knowledge_document` `experience_procedure` `experience_release` `scope_alias` `craft_note` `trace` |
| 领域迁移逻辑 | `migrateLegacyMemoryRecords`、`migrateLegacyExperienceRecords`、`reconcileKnowledgeStorage`、`migrateLegacyNotes` 等 |

一个第三方后端（例如腾讯知识库）要接进来，只能去实现这 88 个方法、或者直接改 `CraftStore`。这两条都不是扩展点。

### C. 假边与幻影边

**`knowledge → memory`（假边）**

- 唯一符号：`contextFeedbackWeights`，只在 `craft-knowledge/contribution.ts:19` 与 `knowledge-workbench.ts:2` 被导入。
- 函数体只读 `evidence`、`context_feedback`、`context_correction_task` 三张共享表，签名是 `(store, member, ids)`，与 memory 领域无关。
- `craft-experience` 有一份**逐字相同**的本地副本（`diff` 返回 IDENTICAL），所以这个函数实际被三个领域各用一次。
- 结论：这不是 `knowledge` 依赖 `memory`，而是一个领域中性的排序 helper 被放错了包。

**`context → memory`（幻影边）**

`craft-capability/craft-context/package.json` 声明了 `"@craft/capability-memory": "0.20.12"`，源码 0 处导入。声明一条不存在的边会让发布顺序和升级检查全部失真。

`craft-context → knowledge` 是真的（`self-evolution.ts:3-4`），`experience → knowledge` 也是真的（`evaluation-model-profile.ts:8`，只用了 `listKnowledgeScenarios`）。

### D. 内核直接摸能力内部

`craft/package.json` 用 npm 包名依赖 7 个能力包 + `craft-eval` + 4 个 common 包，**形式是对的**。问题在粒度：

- 48 个 `core/` 文件导入能力包，涉及 62 个不同子路径；
- 最重的两个是 `core/application/service-foundation.ts`（25 处）与 `core/application/craft-service.ts`（10 处）；
- 内核自己调用 `CraftStore` 的 38 个方法、4217 个调用点，并在 13 个文件里直接访问 `.database`。

`core/capability-catalog.ts` 已经是正确的装配点（它只命名 descriptor）。目标不是"内核零能力依赖"，而是"内核只在装配层认识能力"。

### E. 评测器依赖被测实现

**已修复**。`craft-eval/src/suite.ts:16-25` 曾直接 import `KnowledgeContribution`、`KnowledgeRelationKernel`、`ExperienceContribution`、`ExperienceLedgerKernel`、`memoryDecayWeight`、`Sanitizer`、`TokenVault`。一致性套件已搬入 `craft/eval-conformance/`（所有者持有被测实现），`craft-eval` 只保留通用引擎并通过 package `exports` 暴露给 `craft`；`craft-eval/src` 对 `@craft/capability-*` 的 import 归零。

剩余一步：把套件中直接调用能力实现的位置改为 `SubjectAdapter.observe` 注入，使"评测器不认识被测实现"在调用层面也成立。这需要 `craft` 侧先补齐 `KnowledgeRelationKernel` 的 `neighbors`/`retract` 等操作。

### F. 公共包的运行时反向边

`craft-common-log/src/cost-ledger.ts:3` 是 `import { CraftStore }`（非 type-only），`dist/cost-ledger.js` 里保留了这条 import。但 `CraftStore` 在该文件只作为类型标注使用（`readonly store: CraftStore`）。`verbatimModuleSyntax` 下这一行就是一条真实的运行时依赖，而且指向的是具体类。

## 三、目标形状

### 3.1 分层

```mermaid
flowchart TD
  subgraph L0["L0 词汇层（零依赖）"]
    ONT["craft-common-ontology<br/>六个概念分类"]
  end

  subgraph L1["L1 契约层（零 I/O）"]
    CTR["craft-common-contracts<br/>= 现 craft-common-base<br/>协议 / 校验 / digest / scope / 检索原语<br/>JsonObject · ContextReadRef"]
    STC["craft-common-store<br/>StorePort · ContentPort · StoreProvider<br/>（新包，纯契约）"]
  end

  subgraph L2["L2 观测层"]
    LOG["craft-common-log<br/>遥测 / 评测 SDK / OTLP"]
  end

  subgraph L3["L3 适配器层（唯一有 I/O 的一层）"]
    STL["craft-common-store-local<br/>SQLite · Markdown · 路径 · 迁移"]
    STX["craft-common-store-&lt;vendor&gt;<br/>未来：腾讯知识库等"]
  end

  subgraph L4["L4 能力层"]
    CAP["@craft/capability-*<br/>knowledge · memory · experience<br/>codebase · context · datasec · notes"]
  end

  subgraph L5["L5 评测层"]
    EV["craft-eval"]
  end

  subgraph L6["L6 组合根"]
    K["craft<br/>composition root + 运行时"]
  end

  subgraph L7["L7 应用与分发"]
    WB["craft-workbench"]
    MP["craft-marketplace<br/>发布物，非源码依赖"]
  end

  CTR --> ONT
  STC --> CTR
  LOG --> CTR
  LOG --> STC
  STL --> STC
  STL --> CTR
  STX --> STC
  CAP --> CTR
  CAP --> STC
  CAP --> ONT
  EV --> CTR
  EV --> STC
  K --> CAP
  K --> EV
  K --> STL
  WB --> K
  MP -.->|"打包产物"| K
```

四条硬规则：

1. **箭头只向下。** 上层可以依赖下层，下层不得 import 上层。
2. **只有 L3 有 I/O。** `node:sqlite`、`node:fs`、路径、迁移、SQL 只允许出现在适配器包。
3. **契约层零 I/O、零具体类。** `craft-common-contracts` 与 `craft-common-store` 只含 `type` / `interface` / 纯函数。
4. **能力包不 import 具体适配器。** 能力包只认识 `StorePort`，实例由组合根注入。

### 3.2 为什么端口可以很窄（实证）

这不是理论推演，是代码现状：

| 事实 | 数值 |
|---|---|
| 能力包生产代码实际调用的 `CraftStore` 方法 | **28 / 88** |
| 调用点总数 | 910 |
| 其中 `transaction()` | 51 处，几乎全部是 `transaction(() => …)`，**不接收 database 参数** |
| 生产代码访问 `store.database` 的文件 | **2 个**：`memory-capture.ts:395`、`memory-governance.ts:48` |

（`craft-datasec/vault.ts` 也 import 了 `node:sqlite`，但那是它自己的加密 vault 文件，不是 `CraftStore` 的库，不算越界。）

也就是说：**88 个 `CraftStore` 方法里有 60 个能力包根本不用（68%）**，`transaction` 的 SQL 句柄几乎从不外泄。窄端口是可行的，不是理想主义。

项目里已经有这个模式的两个先例，直接照抄：

- `craft-common-base/src/retrieval-port.ts`：`RetrievalPort` 接口 + `KeywordRetrievalPort` + `OpenAiCompatibleEmbeddingRetrievalPort` 两个实现。
- `craft-common-log/src/evaluation-contract.ts:94`：`export type EvaluationReadStore = Pick<CraftStore, "get" | "list">` —— 一个用 `Pick` 从具体类上切出来的迷你端口。

### 3.3 契约包内容

```text
craft-common-store
├── record-port.ts      RecordReader / RecordWriter / TransactionRunner / EventLog
├── content-port.ts     ContentPort（Markdown 正文的读写与校验）
├── session-port.ts     SessionScopePort（会话存储作用域解析）
├── project-port.ts     ProjectCatalogPort
├── query-port.ts       受限的聚合查询入口（给那 2 个文件用）
├── provider.ts         StoreProvider + 能力协商
└── errors.ts           ContextAccessChangedError 等共享错误
```

按角色切分而不是按"一个大接口"切分，原因是能力包用法差异很大（`craft-knowledge` 用 8 个方法，`craft-memory` 用 18 个）。每个能力只声明自己需要的角色端口。

`StoreProvider` 形状：

```ts
export interface StoreCapabilities {
  readonly transactions: boolean;
  readonly rawQuery: boolean;
  readonly vectorSearch: boolean;
  readonly markdownContent: boolean;
}

export interface StoreProvider {
  readonly id: string;            // "local" | "tencent-kb" | …
  readonly version: string;
  readonly capabilities: StoreCapabilities;
  open(config: StoreConfig): Promise<StorePort>;
}
```

第三方后端只实现 `StoreProvider`，注册到组合根即可，**不修改任何能力包**。不支持的能力用 `capabilities` 如实声明，而不是假装支持后抛异常。

### 3.4 三个必须搬走的东西

| 符号 | 现在在哪 | 应该在哪 | 为什么 |
|---|---|---|---|
| `JsonObject` | `store-local/src/store.ts:19` | `craft-common-contracts` | 9 个 `base` 文件用它，是跨能力词汇 |
| `ContextReadRef` | `store-local/src/context-access-guard.ts:4` | `craft-common-contracts` | 出现在 `base` 导出的 `ContextContribution` 上 |
| `contextFeedbackWeights` | `craft-memory/context-feedback-weight.ts` | `craft-common-contracts`（或 `craft-common-ontology`） | 领域中性，三个能力各用一次，`experience` 已复制一份 |

`ContextReadGuard` 本身**不能原样搬进契约包**：它的实现直接读 `store.database`。正确做法是 guard 留在适配器包、只把它的**接口**（`ContextReadGuardPort`）与 `ContextReadRef` 放进契约包，或者把 guard 依赖收敛为端口上的一个方法。

## 四、命名（已决定，见 [ADR-0050](../adr/0050-package-names-follow-roles-contracts-renamed-last.md)）

用户提出的疑问成立：`craft-common-base` 这个名字说明不了它是什么。它在依赖图上确实与 `craft-common-log` / `craft-common-store` 平级（都是 L1/L2 的兄弟包），但 "base" 是位置隐喻，不是角色。

命名规则：`craft-common-<角色>`，角色从固定集合里选。

| 角色 | 含义 | 现有包 |
|---|---|---|
| `ontology` | 领域词汇与分类 | `craft-common-ontology` |
| `contracts` | 契约、校验、确定性原语，零 I/O | `craft-common-base`（角色是 contracts） |
| `store` | 存储契约与 SPI | 新增 |
| `store-<backend>` | 存储适配器 | `craft-common-store-local` |
| `log` | 观测与评测 SDK | `craft-common-log` |

**决定**：角色定为 **contracts**，目标包名 `craft-common-contracts`，但**改名最后落地**。原因是今天的 `craft-common-base` 还不是零 I/O——它含 `workflow.ts`（`spawnSync`/`node:fs`/`node:path`）和 `embedding-retrieval.ts`（`node:sqlite` + `fetch`），且有 9 个文件 `import type` 自 `store-local`（8 个只为 `JsonObject`，`capability-protocol.ts` 另取 `ContextReadRef`）。先改名等于发布一个名字说谎的包，还要为一个零行为变化付六仓重发的代价。

改名的两个触发条件：① `JsonObject`/`ContextReadRef` 下沉到契约/存储端口叶子，消除 `base → store-local` 类型边；② `workflow.ts`、`embedding-retrieval.ts` 移出到允许 I/O 的包。过渡期硬规则：`description` 与 README 固定角色为 contracts，不再向 `base` 增加任何 I/O。

## 五、迁移顺序

每一步都能独立验证，且不要求全量测试转绿。

### 步骤 0：门禁先行 —— 已完成（[ADR-0049](../adr/0049-package-graph-gate-is-a-baseline-ratchet.md)）

`audit:package-graph`（`craft/scripts/ci/audit-package-graph.ts` + 纯函数 `package-graph.ts`）扫描六仓 `package.json` 声明与实际 import，规则：

1. `craft-common-base` / `craft-common-store` → 任何 `store-*` 适配器（R1）；
2. `craft-common-*` → 任何 `@craft/capability-*`（R2）；
3. 声明了但 0 处导入（R3 幻影依赖）；
4. 导入了但未声明（R4 隐式依赖）；
5. 能力包生产代码 import `craft-common-store-local`（R5）；
6. 能力包生产代码出现 `node:sqlite`、`.database`、`new CraftStore(`（R6）。

扫描排除 `dist/`、`node_modules/`、`.craft_data/`、codebase snapshot，否则统计失真（`craft-capability/.craft_data/codebase/snapshots/` 里有整份旧源码副本）。判定是**基线棘轮**：现有违规带 `reason` 与文件名单入基线，只许下降不许上升；按文件名单比对以防"删一个加一个、总数不变"的换位。

**当前基线数字**：21 个包、2053 个源文件、14 条发现，对基线干净。分布：`capability-io-leak` 3、`capability-reaches-store-adapter` 6、`common-imports-store-adapter` 2、`implicit-dependency` 1、`phantom-dependency` 2。已双向证伪：注入违规文件触发回归（退出码 1），伪造幽灵基线键报 STALE BASELINE（退出码 1），均已还原。后续每一步都应让这个数字下降。

### 步骤 1：类型下沉

1. `JsonObject`、`ContextReadRef` 移到 `craft-common-contracts`（`craft-common-base`）。
2. `store-local` 从 `craft-common-base` 反向 re-export 这两个符号，保持兼容（`export type { JsonObject } from "craft-common-base"`）。
3. `craft-common-base/package.json` 删掉 `craft-common-store-local` 依赖。
4. `craft-common-log/src/cost-ledger.ts:3` 改成 `import type`，并改为从契约包取类型。

验证：`craft-common-base` 的 `tsc --noEmit` 通过；`audit:package-graph` 的规则 1 归零；`dist/cost-ledger.js` 不再出现 `craft-common-store-local`。

### 步骤 2：建 `craft-common-store`（纯契约）

只放接口与类型，不放实现、不放 `node:*`。`CraftStore` 在 `store-local` 里 `implements` 它。

验证：新包 `tsc --noEmit` 通过；包内 `grep -r "node:"` 为空。

### 步骤 3：适配器对齐

1. `CraftStore implements StorePort`；
2. `ContextReadGuard` 改为只依赖端口方法，不读 `.database`；
3. `paths.ts` 的导出按"适配器内部"与"组合根需要"分开，能力包不再 import `paths`（当前 5 个能力包、12 处 import 了 `craftPaths` / `projectStorageDirectory` / `ensureProjectStorageDirectory` 等）。

第 3 点是容易被忽略的一处：**能力包在替适配器算路径**，这本身就是 B 缺陷的症状。

### 步骤 4：能力包迁移

按"方法数少 → 多"的顺序，每个包独立提交：

`notes`（6 方法）→ `codebase`（9）→ `context`（7）→ `knowledge`（8）→ `experience`（15）→ `memory`（18）

（`craft-datasec` 不用 `CraftStore`，不需要迁移。）

每个包的验收：生产代码 0 处 import `craft-common-store-local`；构造函数接收端口而非 `CraftStore`；该包测试通过。

2 个直接访问 `.database` 的文件单独处理，优先改写成端口方法（分页游标、聚合计数），确实不适合的走 `query-port`。

### 步骤 5：清假边与幻影边

1. `contextFeedbackWeights` 上移到契约包，三个能力改 import，删 `knowledge → memory` 依赖与 `experience` 的本地副本；
2. 删 `craft-context/package.json` 里的 `@craft/capability-memory`；
3. `experience → knowledge` 只用了 `listKnowledgeScenarios`：要么在 knowledge 上暴露一个窄的 `scenario-catalog` 契约（现状已如此），要么把它也上移。保持现状可以，但要在 `repo-boundaries.md` 里写明这是**合法的领域组合**，不是工具借用。

验证：`audit:package-graph` 规则 2、3 归零。

### 步骤 6：收窄内核与评测器

1. `core/` 对能力包的 62 个深层子路径，收敛到 descriptor + 少量 facade；`capability-catalog.ts` 保持为唯一装配点。
2. `craft-eval` 解耦（[ADR-0051](../adr/0051-evaluator-imports-no-subject-implementation.md)）：把 Craft 专属的一致性套件——`suite.ts`（940 行）、`eval-cases.ts`（755 行）、`craft-service-shim.ts`、`craft-service-interface.ts` 及 Craft 专属用例——搬进 `craft` 作为 conformance pack，由现有 `eval:*` 脚本调用；`craft-eval` 只保留通用引擎。`craft-eval/src` 不再出现 `@craft/capability-*`；`DEFAULT_RULES`/`Sanitizer` 两个 datasec 用例单独判定，不为两个调用点新造共享包；删幻影依赖 `craft-common-log`。搬移同批需改 `craft/scripts/dev/load-env.ts:12` 与 `eval:*` 脚本里的旧路径。

这一步工作量最大、收益最慢，放在最后，且可以分批。

## 六、这套设计对应哪些业界范式

| 范式 | 在本文的落点 |
|---|---|
| Hexagonal / Ports & Adapters | `craft-common-store` 是 port 侧，`craft-common-store-local` 是 driven adapter |
| Clean Architecture 依赖规则 | 依赖只向内：能力包是策略，适配器是细节 |
| 依赖倒置（DIP） | 端口由调用方（能力包）需要而定义，不由数据库定义 |
| Repository 模式 | 每个能力在自己的包里定义自己的仓储接口 |
| SPI + Provider Registry | `StoreProvider` + 能力协商，第三方后端零改核心 |
| Composition Root | `craft` 内核是唯一认识全部具体实现的地方 |
| 无环依赖原则（ADP） | 目标图是 DAG；当前 3 条边破坏它 |
| Shared Kernel | `craft-common-contracts` 是高门槛共享词汇，不是杂物包 |
| Published Language | 包边界交换 `ContentRef` / `record` / `digest` 等显式契约，不交换 SQL 行 |
| Anti-Corruption Layer | SQL 行、schema 版本、路径布局不得泄漏到能力包 |

判断"是否符合业界理想态"的诚实回答：**顶层形状是对的，存储这一层是错的**。六仓库划分、npm-only 边界、composition root 都符合主流实践；唯一系统性倒置的地方就是 `store-local` 同时扮演契约与实现，而契约层反过来依赖它。

## 七、不做什么

- 不改任何现有 npm 包名（改名单独立项）。
- 不在本轮改代码、改目录、删文件。
- 不因为"能跑"就认为边界正确：本地 Verdaccio + junction + 版本漂移下，`pnpm test` 本来就不是绿的（见 `.scratch/craft-structure-review/issues/01-test-suite-baseline.md`）。
- 不把 `craft-common-base` 扩成杂物包；新增共享代码必须先过"2 个以上能力使用 + 稳定 + 技术中立"三条。

## 八、风险

1. **`craft-common-store` 是新包**，需要走一次发布顺序：contracts → store → store-local/log → capabilities → eval/craft → workbench/marketplace。
2. **`ContextReadGuard` 依赖 `.database`**，步骤 3 需要真正改实现，不是搬文件。
3. **2 个文件的聚合 SQL** 可能不适合任何通用端口方法；先按用例命名端口方法（例如 `listMemoryCandidatesPage`），不要开一个万能 `query(sql)`。
4. **内核 4217 个 `CraftStore` 调用点**不在步骤 4 范围内；内核作为组合根，继续持有具体适配器是允许的，但要收窄到装配层。
5. 当前 `craft` 仓库有 110 项未提交改动；任何结构调整前先隔离。
