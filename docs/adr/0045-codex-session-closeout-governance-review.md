# ADR-0045: 通过 Codex 会话收尾入口运行有界治理维护

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-02 |
| **Deciders** | Craft Context owner |

## Context

候选冲突、过期、资格核验和评测分散在 Knowledge、Memory、Experience、Notes 各自的维护流程中。Codex 用户希望在会话结束并归档前主动运行一次检查和维护。

Codex `SessionEnd` Hook 在会话结束阶段执行，不能提供归档前的交互选择。现有 Hook 可以排入轻量后台维护。各子能力的确认、晋级和撤销语义不同，Experience Procedure 还要求独立证据、评测、签核和发布门槛。

## Decision

提供一个在 Codex 执行期间显式调用的 Session Closeout Skill/命令。默认处理当前会话绑定的项目和适用的用户级资产；其他项目只报告待处理数量，用户指定项目后才读取或维护其资产。

入口汇总 Memory、Knowledge、Experience 和 Notes 的冲突、过期、待确认、资格核验及评测状态。它可自动执行可重复、可恢复且无需人工语义判断的检查，并可沿各子能力的现有流程启动获准的资格核验。遇到需要选择冲突版本、证据不足、用户确认、签核或发布的步骤时暂停并给出原因及可选动作。入口不得直接修改晋级状态或绕过所属子能力的治理门槛。Experience 收尾当前只列出已存在的评测 dispatch；创建新 dispatch 仍由具备真实 worker 身份的 Experience Worker 负责。Notes 当前没有可靠的 user scope 归属写入契约，因此该范围只报告未运行，不将无归属记录推断为当前用户数据。

Codex `SessionEnd` Hook 继续负责幂等地排入轻量后台维护并启动既有 Worker。它不尝试交互确认、候选选择或会话归档前审批。若 Host 将来提供真实的归档前按钮，该按钮可以调用同一 Session Closeout 入口。

收尾结果需区分已检查、已自动处理、已排队评测、等待用户决策、失败及无事可做，并提供可恢复状态引用。重复调用不得重复创建候选、评测任务或晋级记录。

## Consequences

**Positive:** 用户可以在归档前主动核对多个能力的治理状态。自动处理复用各子能力已有规则，人工判断仍留给用户或配置的签核者。

**Negative:** Skill 需要适配多个工具面并维护统一结果摘要。跨组件失败、部分完成与重试状态增加实现和验收成本。用户还需处理被明确暂停的冲突和签核项。

**Neutral:** 后台 Worker 与交互式收尾入口职责分开。Notes、Memory、Knowledge 与 Experience 继续使用各自的存储和晋级规则。

## Alternatives considered

**只依赖 `SessionEnd` Hook。** For: 无需用户记得运行命令，并可自动接入后台 Worker。Against: Hook 在会话结束时触发，不能承担归档前交互，也不适合要求用户判断的冲突。Why not chosen: 用户需要可主动调用并能暂停等待选择的收尾入口。

**一个命令直接晋级所有符合表面条件的候选。** For: 操作最少。Against: 各能力的证据、确认、签核和发布门槛不同，统一晋级会绕过治理。Why not chosen: 命令只调用原有治理流程，不直接设置晋级状态。

**每次遍历并维护所有项目。** For: 一次处理全局积压。Against: 会越过当前任务范围并扩大数据访问和写入范围。Why not chosen: 默认限制在当前项目和用户级资产，其他项目须显式指定。

## References

- [学习 Worker 生命周期独立于 Host](0036-learning-worker-outlives-host.md)
- [本地维护 Worker](../technical/modules/local-maintenance-worker.md)
- [会话收尾维护设计](../superpowers/specs/2026-12-02-codex-session-closeout-maintenance-design.md)
- [Craft Notes 沉淀与召回核对](../research/craft-notes-capture-and-retrieval-audit-2026-12-02.md)
