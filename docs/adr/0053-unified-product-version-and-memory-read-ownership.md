# ADR-0053：产品版本统一到运行时版本，Memory 读侧归 Memory 能力

状态：Accepted

## 1. 产品版本统一

架构 review 指出发布元数据有四类版本号（runtime / marketplace release / component / npm package）却没有权威关系，`check-version.ts` 只校验其中一部分，`sync-from-craft.mjs --check` 因 `release.json` 与 manifest 版本不一致而失败。决策：**从 0.24.0 起，一个产品只有一个版本号，等于运行时发布版本**。

具体后果，必须写下来，否则后来者会把 75 个文件的 `0.24.0` 读成一种已经稳定的命名空间设计：

- `releaseProductVersion()` 现在对所有产品返回 `CRAFT_RELEASE_VERSION`。`craft-context` 原 0.22.12、`craft-usage` 原 0.1.2、`craft-super-code` 原 0.4.0 这些**各自独立的产品版本被取消**，不再是独立版本号。
- 这与 P1-2 想**区分**的四类字段方向相反：区分是为了让每一类有明确的权威；统一是为了消除漂移。当前选择是"消除漂移优先"。
- **能力包仍在 registry 上按各自版本独立发布**（`@craft/capability-context` 最近发布版本 0.21.2）。产品版本与能力包版本在 0.24.0 之后不再是同一个数字。下一轮若要恢复多命名空间，需要重新引入 `component_version` 字段，而不是从本 ADR 反推。
- `release.json` 的 `source_commit` / `source_tree_digest` 仍是旧 payload 快照；`source_note` 的版本文案虽已统一为 `v0.24.0`，但它**不构成 0.24.0 的发布证明**。

## 2. Memory 读侧归属

`craft-memory` 的 `ownership.ts` 曾写明"shared read side belongs to no capability"，因此 `craft_memory_recall` 未被 `MEMORY_OWNS` 覆盖；而仓库内的测试断言 `craft_memory_recall` **必须**被拥有。实现与断言长期不一致，这正是 ADR-0016 所说"改错正则不会有人发现"的形态。决策：**`craft_memory_recall` 归 memory 能力**，`MEMORY_FAMILIES` 加入 `recall`，`ownership.ts` 的注释同步更正。

这是一条**语义变更**，不是机械修正：读侧此前有意留给共享读路径。变更理由是"拥有它的实现就在本包内"，但这需要能力包所有者确认，而不是由 core 单方面决定。`core/unowned-tool-ledger.ts` 随之把 `craft_memory_recall` 从"有意无主"清单移除——若该清单仍留着它，不变量测试会失败，这正是该测试要捕获的漂移。

## 3. 可检查后果

- `check-version.ts` 对缺失的 marketplace 清单、缺失的组件 manifest、缺失的 catalog 一律失败，不再静默跳过。
- `audit-cross-repo.ts` 对缺失仓库目录、读失败、必需清单缺失、零文件扫描一律计 violation，并在输出中报告每个仓库的实际扫描数。
- `core/unowned-tool-ledger.ts` + `tests/hook-plane.test.ts` 的不变量测试：能力家族内的无主工具必须逐名在账本中，且账本条目不得是已被拥有的工具。已反向证伪（删除 `craft_memory_remember` 条目后测试报 `must be in the ledger`）。
- `audit-monolith-budget.ts` 冻结 `craft-service.ts` / `tool-catalog.ts` / `action-handlers.ts` 的行数预算。

## 4. 未验证边界

0.24.0 的依赖树在 registry 上**当前不可解析**（本地 registry 最高只有 0.21.2，`pnpm install --lockfile-only` 报 `ERR_PNPM_NO_MATCHING_VERSION`）。manifest 与 `pnpm-workspace.yaml` 的 pin 已统一，但 **lockfile 未重建**，本轮所有 typecheck 结果都建立在"manifest + 现有 node_modules"这一不可由干净安装复现的状态上。`craft-common-base/product-descriptor` 与 memory 的 owns 变更在 `node_modules` 中是同步的构建产物，干净安装前不得视为已发布。

## 5. 同期实施：ADR-0051 的评测器解耦

一致性套件（`suite.ts`、`eval-cases.ts`、`paired-value-runs.ts`、`craft-service-shim.ts`、`craft-service-interface.ts`，共 2016 行）已从 `craft-eval` 搬入 `craft/eval-conformance/`；`craft-eval` 只保留通用引擎并通过 package `exports` 子路径暴露给 `craft`。`craft-eval/src` 对 `@craft/capability-*` 的 import 归零，其 `@craft/*` 运行时依赖清空，`craft-common-log` 与 `craft-common-ontology` 两个幻影依赖一并删除。详见 [ADR-0051](0051-evaluator-imports-no-subject-implementation.md)。
