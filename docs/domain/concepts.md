# 领域概念与归属

Status: current
Last verified: 2026-12-06

权威词表是仓库根的 `CONTEXT.md`。`GLOSSARY.md` 是英文补充与历史术语表，冲突时以 `CONTEXT.md` 为准。本文只做一件事：把每个概念映射到**定义位置、代码落点、归属仓库、禁用说法**，避免同一个词在不同仓库里长出不同含义。

[委托一件工作的例子](delegated-work.md)说明目标、会话、轮次与验收的关系。CLI 的 `work_session` 是接续单位，工作台的任务号用于关联多轮工作，二者不能相互替换。

## 概念矩阵

| 概念 | 定义位置 | 代码落点 | 归属仓库 | 禁用说法 |
|---|---|---|---|---|
| Capability Source / Asset / Kit / Activation | `CONTEXT.md` | `craft-common-base` 协议 + `craft` 治理 | craft-common / craft | “插件就是能力” |
| CraftCapability（五个契约字段） | `CONTEXT.md` | `craft-common-base/capability-protocol` | craft-common / craft-capability | 把“五个成员”（Context）用于能力契约 |
| CapabilityPack / ProductPack / ProductDescriptor | `CONTEXT.md`、ADR-0052 | `craft-common-base/product-descriptor` + `craft/core/release-catalog.ts` | craft-common / craft | 把 usage/datasec 称能力包、多张硬编码产品表 |
| Verified Outcome | `CONTEXT.md` | `craft` learning cycle finalize | craft | 把 Host 完成当验收 |
| Context（五成员） | `CONTEXT.md`、`docs/technical/modules/context-members.md` | `craft` context resolution | craft | “上下文就是记忆” |
| Knowledge | `CONTEXT.md` | `@craft/capability-knowledge` | craft-capability | 与 Memory/Experience 混用 |
| Memory | `CONTEXT.md` | `@craft/capability-memory` | craft-capability | 把每条对话都当记忆 |
| Experience / Procedure | `CONTEXT.md` | `@craft/capability-experience` | craft-capability | “经验就是 Skill” |
| Trace | `CONTEXT.md` | `craft-common-store-local` + `craft` | craft-common / craft | “轨迹就是记忆” |
| Evidence / Receipt / Outcome | `CONTEXT.md` | `craft-common-log` + `craft` | craft-common / craft | “回执就是验收” |
| Evaluation Contract | `CONTEXT.md` | `craft-eval` + `craft` | craft-eval / craft | “测试通过就能发布” |
| Harness / Runtime / Host / Environment | `CONTEXT.md` | `craft` core | craft | 四者混称 |
| `craft-context`（三义） | 本文 | 能力包 / 插件 / 产品入口 | craft-capability / craft-marketplace | 不限定语境直接说 |

## 两篇词表的重叠词

`CONTEXT.md` 与 `GLOSSARY.md` 有 7 个同名条目。它们不冲突到需要删除，但措辞不同，按上面的规则以 `CONTEXT.md` 为准：

`Trace`、`Minimal Sufficient Context`、`Governed Learning Loop`、`Evolution Value Gate`、`Readiness Doctor`、`Hook`、`Evaluation Contract`。

`GLOSSARY.md` 另有 39 个只出现在英文表中的词（如 `Learning Episode`、`Experience Runbook`、`Matched Task Pair`）。这些是补充，不要求在 `CONTEXT.md` 复述；但新增中文权威定义时应写进 `CONTEXT.md`。


## `craft-context` 的三个含义

这是当前最容易混淆的词，必须按语境区分：

1. **能力包** `@craft/capability-context`：`craft-capability/craft-context` 目录，提供上下文聚合能力。
2. **聚合插件** `craft-context`：`craft-marketplace/plugins/craft-context`，用户安装的发布物。
3. **产品入口名**：文档里“安装 craft-context”通常指第 2 个，不是第 1 个。

写文档时第一次出现必须写成“能力包 `@craft/capability-context`”或“插件 `craft-context`”。

## 代码侧共享分类

`craft-common-ontology` 的 `CONCEPT_KINDS` 是 Knowledge / Memory / Experience 共用的概念分类，当前六个：`fact`、`rule`、`decision`、`term`、`preference`、`procedure`。每条持久记录必须命中其中一个，并且满足该概念的一行测试（定义在 `craft-common/craft-common-ontology/src/concepts.ts`）。

本文必须覆盖全部分类。新增或改名一个概念时，两处同时更新；`scripts/ci/audit-ontology-docs.ts` 会读取安装后的 `CONCEPT_KINDS`，缺项时失败。

## 与 ADR 的关系

与本文冲突的决策以 `docs/adr/` 为准，并应在 ADR 中显式说明为什么调整了概念边界。当前相关 ADR：

- `0029-one-shared-concept-taxonomy.md`
- `0030-concept-tags-typed-relations-and-diagnostic-consistency.md`
- `0032-versioned-evolution-ontology-and-immutable-core-policy.md`
- `0046-three-layer-self-evolution-ontology.md`
