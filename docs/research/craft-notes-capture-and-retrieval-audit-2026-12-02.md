# Craft Notes 沉淀与召回现状核对（2026-12-02）

## 结论

Craft Notes 的设备、目录和文件笔记能力已存在，支持任务使用证据、异步资格核验、人工确认和受作用域限制的召回。此次检查的全局 Craft 与 `eval-all` 本地存储未发现 Notes 记录，因此当前没有证据证明真实任务正在持续沉淀 Notes。

主要待核实点是 Host/Skill 是否实际调用 Notes 观察入口，以及资格核验和人工确认队列是否被运行。设计稿仍写“待用户批准”，与当前已有的 Notes 接口和实现不一致，需要由维护者更新设计状态和实现证据。

## 已核实的实现

| 环节 | 代码证据 | 当前行为 |
|---|---|---|
| 任务使用记录 | `craft-capability/capability/craft-notes/craft-note-lifecycle.ts` 的 `observeDirectory`、`observeFileReference` | 自动观察要求已完成任务的 `task_id`、`session_id` 和 `outcome=completed`。文件观察还要求 artifact 引用或已确认的 Codebase 引用。显式固定可走单独入口。 |
| 去重与候选 | 同文件 `#observe` | 以对象、任务和会话构造幂等使用事件，重复上报不重复计数。新观察进入 candidate，带使用证据引用。 |
| 资格核验 | 同文件 `qualifyCandidates` | 在滚动窗口内按不同任务和会话计数，要求达到任务数和独立会话数门槛。核验只将候选标记为 qualified，不会自动确认或召回。 |
| 人工治理 | `craft/core` Notes 工具路由及 `craft_notes_confirm` | 候选需要确认后才进入默认召回。撤销应停止召回并保留审计记录。 |
| 召回 | `craft/core/application/use-cases/repository-context.ts` | 只在项目、目录或文件身份匹配时选择 Notes，并受 Context 工作集预算约束。 |

旧目录注册表 `craft-capability/capability/craft-notes/craft-notes-location.ts` 仍有按 `use_count` 达到 3 次晋级的兼容路径。它与当前的 `craft_note` 生命周期模型不是同一条链路。运行验收应从 `craft_notes_observe_directory` 和 `craft_notes_observe_file` 正常入口验证，不能只依据旧注册表的计数行为。

## 为什么当前没有可见沉淀

实现不会把普通文件系统访问自动变成 Notes。Host 必须在已完成任务后调用观察入口，并提供精确任务与会话身份。之后仍需资格 Worker 处理候选、用户确认，最终才可召回。此链路任一环节没有接入或运行，Notes 都可能有代码能力却没有真实记录。

本机存储检查覆盖 `~/.craft_data` 和 `~/Documents/project/eval-all` 下可发现的 Craft SQLite 存储，未找到 `craft_note`、`craft_note_usage` 或已确认 Notes 资产。该结论限于本机存储和本次路径范围。

## 只读验收设计

1. 选择一个真实、已完成的 `eval-all` 任务，并确认其 Host 会话、任务 ID、项目范围和实际使用目录。
2. 检查 Host 任务收尾是否调用 Notes 观察工具，读回对应的 `craft_note_usage`，核对任务和会话身份、对象路径、完成结果及幂等行为。
3. 检查 Notes qualification worker 是否运行，并观察候选在不足门槛、达到门槛、设备身份缺失和项目身份待确认时的状态与原因。
4. 检查人工候选列表是否可操作。只有确认后的 Note 才能通过 Context 正常入口召回，并应返回准确的项目/目录/文件范围。
5. 对确认后的 Note 做撤销回读，验证正常入口不再召回。
6. 验收报告分别记录观察、资格、确认、召回和撤销，不能以代码存在、工具注册或候选数量声称 Notes 已对真实工作产生价值。

## 建议

先在一个有代表性的 `eval-all` 仓库完成上述只读链路验收，定位实际断点后再决定是否补自动调用、Worker 运维或界面提示。不要通过批量扫描目录制造 Notes 使用证据。目录位置备注也应与 Knowledge 中的项目事实、Memory 中的稳定约定和 Experience 中的做法分开。

## 依据

- Craft Notes 设计稿：[2026-11-17-craft-notes-design.md](../superpowers/specs/2026-11-17-craft-notes-design.md)
- Notes 生命周期实现：[craft-note-lifecycle.ts](../../../craft-capability/capability/craft-notes/craft-note-lifecycle.ts)
- Notes 目录兼容实现：[craft-notes-location.ts](../../../craft-capability/capability/craft-notes/craft-notes-location.ts)
- Repository Context 选择入口：[repository-context.ts](../../core/application/use-cases/repository-context.ts)

本文记录 2026-12-02 的本地源码与存储核对。只读验收设计是后续建议，不代表真实 Host 链路已跑通。
