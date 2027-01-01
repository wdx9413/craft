# 六仓库边界与依赖

Status: current
Last verified: 2026-12-06

本文是 Craft 六个仓库的唯一跨仓边界说明。其他仓库的 README 只保留安装、使用和一行指回本文的链接。

本文记录**当前**状态，包括其中已知的错误边。目标形状、缺陷证据与迁移顺序见 [包级分层与存储契约：目标设计](dependency-design.md)。

## 仓库职责

| 仓库 | 角色 | 拥有 | 不拥有 |
|---|---|---|---|
| `craft` | 终端 Agent 和运行时 | CLI、模型配置、工具、会话、证据、MCP 和跨仓约定 | 子能力实现、桌面交互、多项目调度 |
| `craft-common` | 叶子基础设施包 | base / log / ontology / store-local | 任何 capability、core 源码 |
| `craft-capability` | 能力包 | knowledge / memory / experience / codebase / context / datasec / notes | 内核、评测引擎、发布仓 |
| `craft-eval` | 评测执行器 | Suite/Case 执行、判分、比较、证据 | 上线决策、路由、权限 |
| `craft-workbench` | 独立工作台 | 目标台账、排队、工具接力、用户决定、桌面与页面 | 各客户端的原生会话、登录凭据、独立评测 |
| `craft-marketplace` | 发布与分发 | 插件 manifest、bundle、catalog、release provenance | 源码、测试、依赖目录 |

## 依赖图

```mermaid
flowchart TD
  subgraph dist["分发层"]
    MP["craft-marketplace<br/>只含发布物"]
  end

  subgraph app["应用/界面层"]
    WB["craft-workbench<br/>UI + Desktop"]
  end

  subgraph kernel["内核层"]
    CR["craft<br/>Core / Runtime / Control Plane"]
  end

  subgraph cap["能力层"]
    CTX["@craft/capability-context"]
    KN["@craft/capability-knowledge"]
    MEM["@craft/capability-memory"]
    EXP["@craft/capability-experience"]
    CB["@craft/capability-codebase"]
    DS["@craft/capability-datasec"]
    NOTES["@craft/craft-notes"]
  end

  subgraph ev["评测层"]
    EV["craft-eval"]
  end

  subgraph base["基础设施层"]
    CBASE["craft-common-base"]
    CLOG["craft-common-log"]
    CONT["craft-common-ontology"]
    CSTORE["craft-common-store-local"]
  end

  WB -->|"旧 Web 入口的 npm 依赖"| CR
  CR -->|"npm"| CTX
  CR --> KN
  CR --> MEM
  CR --> EXP
  CR --> CB
  CR --> DS
  CR --> NOTES
  CR -->|"npm"| EV
  CTX --> KN
  CTX --> MEM
  KN --> MEM
  EXP --> KN
  KN --> CBASE
  MEM --> CBASE
  EXP --> CBASE
  CB --> CBASE
  NOTES --> CBASE
  EV --> CBASE
  CBASE --> CSTORE
  CLOG --> CBASE
  CLOG --> CSTORE
  KN --> CONT
  MEM --> CONT
  EXP --> CONT
  MP -.->|"打包产物，不是源码依赖"| CR
  MP -.->|"打包产物"| CTX
```

## 三条不可违反的规则

1. **实线 = npm 包依赖，虚线 = 发布物消费。** 发布物消费不是源码依赖，不允许反向 import。
2. **任何仓库不得用相对路径 import 另一个仓库的源码、测试或生成物。** 包括 `new URL(...)` 形式的 loader 映射。
3. **`craft-context` 有三个含义，必须限定语境**：能力包 `@craft/capability-context`、聚合插件 `craft-context`、产品入口名。文档首次出现时必须写清是哪一个。

## 依赖方向为什么是这个形状

- `craft-common` 是叶子层，不依赖任何 Craft 包，因此可以被所有上层复用而不产生环。
- `craft-capability` 只依赖 `craft-common-*`，以及包名依赖本仓库内的其他能力；它**不依赖内核**，所以内核可以替换装配方式而不动能力源码。
- `craft` 是唯一同时依赖能力包和 `craft-eval` 的仓库；它通过 npm 包名拿到实现，不持有能力源码。
- 默认 Desk 用各客户端的进程接口，不连接其他仓库的数据库。选择 Craft 时采用[执行协议](../technical/modules/cli-exec.md)；旧 Web 入口才用已安装的 `craft` 包和本地 HTTP。工作台保留自己的任务记录。
- `craft-marketplace` 没有根 `package.json`，只保存打包产物和 provenance。

## 已知的错误边

上图是当前事实，不是目标。以下四条已经用代码证据确认，修正方案见 [dependency-design.md](dependency-design.md)：

| 边 | 问题 |
|---|---|
| `craft-common-base → craft-common-store-local` | 契约层指向适配器。9 个文件全是 `import type`，但声明图仍是反向依赖；8 个只为 `JsonObject`，`capability-protocol.ts` 另取 `ContextReadRef` |
| `craft-common-log → craft-common-store-local` | `cost-ledger.ts:3` 是 value import，`dist` 里保留了运行时依赖，实际只当类型用 |
| `@craft/capability-knowledge → @craft/capability-memory` | 假边。唯一符号 `contextFeedbackWeights` 读的是共享表，`experience` 还复制了一份 |
| `@craft/capability-context → @craft/capability-memory` | 幻影边。`package.json` 有声明，源码 0 处导入 |

`craft-common-store-local` 本身同时是契约与实现：`CraftStore` 是 88 个公开方法的具体类，直接依赖 `node:sqlite`，并硬编码了各领域的 kind 与迁移逻辑。因此"能力包依赖 `craft-common-*`"这句话目前是**形式正确、粒度错误**。

## 合法的能力间依赖

不是所有能力间依赖都是问题。以下三条是领域组合，不是工具借用：

- `context → knowledge`（`self-evolution.ts`）：Context 编排 Knowledge。
- `experience → knowledge`（`evaluation-model-profile.ts`，只用 `listKnowledgeScenarios`）：评测需要知识场景目录。
- `knowledge → memory`（**不合法**）：见上表，应改为共享 helper 上移。

判断标准：导入的是对方**领域概念**（合法），还是对方恰好放着的**通用工具**（不合法）。

## 评测器与被测对象的边界

`craft-eval` 是**评测引擎**，不是 Craft 的一致性套件宿主。规则：评测引擎不得 import 任何 `@craft/capability-*` 的具体实现；被测对象由它的所有者（`craft`）以 npm 包装配，作为 subject/端口交给引擎。这条规则曾被 `craft-eval/src/suite.ts:16-25` 破坏——它直接 import 九个能力实现符号，使"独立评测"在结构上不成立。**已修复**：一致性套件搬入 `craft/eval-conformance/`，`craft-eval/src` 对 `@craft/capability-*` 的 import 归零，`craft-eval` 的 `@craft/*` 运行时依赖已清空。

修法与顺序见 [ADR-0051](../adr/0051-evaluator-imports-no-subject-implementation.md)：把 Craft 专属套件（`suite.ts`、`eval-cases.ts`、`craft-service-shim.ts`、`craft-service-interface.ts`）搬进 `craft` 作为 conformance pack，`craft-eval` 只留通用引擎。可检查后果：`craft-eval/src` 不再出现 `@craft/capability-*`，`audit:package-graph` 对 `craft-eval` 的能力依赖边归零；幻影依赖 `craft-common-log`（声明了但 0 处导入）一并删除。

## 版本与发布顺序

按实际依赖发布，不把六仓绑成一场发布。基础包先于消费它的能力包。更新 CLI 所依赖的包后再构建 CLI；工作台只在改变执行协议时做兼容联测。插件在 `craft-capability` 维护，由 `craft-marketplace` 分发。核对市场记录的源码提交、载荷摘要和三端安装状态，不能从 CLI 版本推断插件已经升级。

`linkWorkspacePackages: false` 是刻意设置：仓库内不自动 link 兄弟 checkout，所有跨仓依赖都走 registry。本地联调时用本地 Verdaccio，而不是 junction。

## 如何验证边界

```bash
# craft：分层 + 文档 + 一致性
pnpm run audit:layering
pnpm run audit:docs
pnpm run audit:consistency

# 跨仓相对路径扫描（见 scripts/ci/audit-cross-repo.ts）
node --experimental-strip-types scripts/ci/audit-cross-repo.ts
```

`audit:layering` 只检查仓库内分层。跨仓边界由 `audit-cross-repo` 单独检查，两者不能互相替代。
