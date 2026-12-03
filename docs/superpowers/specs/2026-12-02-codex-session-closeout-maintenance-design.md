# Codex 会话收尾维护入口设计

**在会话归档前，由用户主动检查并推进当前项目的可治理事项。**

| | |
|---|---|
| **状态** | 源码实现完成；scoped Notes capability 发布/安装与真实 Codex Host 验收待完成 |
| **范围** | Codex 会话内的 Memory、Knowledge、Experience、Notes 收尾维护 |
| **不包含** | 全项目批处理、绕过能力门槛、自动替用户解决语义冲突 |
| **相关决策** | [ADR-0045](../../adr/0045-codex-session-closeout-governance-review.md)、[ADR-0036](../../adr/0036-learning-worker-outlives-host.md) |

## 1. 总结

增加一个显式调用的 Codex Session Closeout Skill/命令，作为会话结束前的统一入口。它在当前项目与用户级范围内查看四类能力的待处理状态，运行确定、可重试的资格核验，并沿原有流程启动允许的评测。需要人工判断、确认、签核或发布的事项停下来等待处理。

`SessionEnd` Hook 仍在会话生命周期结束时排入轻量后台维护。它不能代替归档前的用户交互。两个入口共享治理工具与结果模型，不互相重复执行工作。

## 2. 现状依据

| 事实 | 来源 |
|---|---|
| Hook 在 `SessionEnd` 排入 Memory 轻量维护请求并启动 archive worker。 | `craft/core/interfaces/codex-hook-bridge.ts`、`craft/core/interfaces/memory-archive-worker.ts` |
| CLI 已暴露 Notes 候选查询、资格核验、确认和 resolve 等操作。 | `craft/core/cli.ts` 中的 Notes locations 命令 |
| Memory maintenance 工具存在于 MCP 和 Worker 路径，CLI 没有统一的四域收尾命令。 | `craft/core/mcp/tool-catalog.ts`、`craft/core/interfaces/memory-archive-worker.ts` |
| Experience Procedure 通过 Experience owner 与 Learning Worker 评测治理，Procedure 的路由资格依赖独立门槛。 | [Experience task trace distillation](2026-11-26-experience-task-trace-distillation-design.md)、[ADR-0033](../../adr/0033-experience-runbooks-are-governed-procedures.md) |
| Notes 能力当前实现了使用证据、资格核验和人工确认；已确认条目才进入默认召回。 | [Notes lifecycle](../../../../craft-capability/capability/craft-notes/craft-note-lifecycle.ts)、[Notes audit](../../research/craft-notes-capture-and-retrieval-audit-2026-12-02.md) |

上述是源码能力检查，不证明新 Skill 已实现，也不证明已安装 Host 提供归档前按钮。

## 3. 术语

**收尾维护**是用户在当前 Codex 会话仍可交互时，针对当前项目和用户级资产运行的有界治理检查与处理。它不是 Codex 会话归档本身。

**自动步骤**仅指无需模型推断或人工选择、并由原能力流程授权的可重复核验、状态刷新、候选去重、评测排队和可恢复重试。

## 4. 入口和处理范围

主入口是 Codex/Claude 可显式调用的 `craft-context-end` Skill：Codex 使用 `$craft-context-end`，Claude 插件命令为 `/craft-context:craft-context-end`。它先按 Craft Context Skill 的结束阶段规则检查当前对话中的可复用内容，再调用 MCP 工具 `craft_session_closeout`。工具接受 `run`、`get`、`resume`；重复运行可用稳定 `request_id`，或由 `session_host + session_id + project scope` 派生幂等运行 ID。用户在归档前运行它，不要求 Host 提供 archive-preparation Hook。

默认 scope 由调用方提供的当前项目根目录解析 canonical project identity。入口只检查该项目；Host 能提供已授权的 `user_scope_id` 时，也检查该用户 scope。没有该身份时不猜测。当前实现不扫描其他项目，也不提供其待处理计数。收尾入口给 Notes owner 显式传 scope：项目 scope 只核验 `notes_project_scope` 完全匹配的候选和使用事件。现有 Notes 数据没有可靠的用户归属写入契约，因此 user scope 下 Notes 报告 `not_run`，不会把未标记候选推断为当前用户数据。未传 scope 的旧后台资格核验调用保留原行为，不由收尾入口使用。

## 5. 工作流

1. 解析当前项目根目录和 canonical project identity；仅在 Host 提供授权 user scope 时纳入该 scope。收到 Host session ID 时，以与 `SessionEnd` Hook 相同的 lease key 执行 Memory light maintenance，Hook 之后会复用其维护回执。
2. Memory 对各 scope 执行 proposal-only Review、读取 scoped governance tasks；项目 scope 还通过 Memory owner 的 `memoryPromotionRun` 处理已有观察晋级工作项。
3. Knowledge 只列该 scope 的 claim，并用该 owner 的 `knowledgeAutoReview` 及其当前策略评估。符合所有原门槛时由 Knowledge 策略自行决定晋级；收尾工具不修改状态字段。
4. Experience 只列该 scope 的 Procedure 和已有等待评测 dispatch。收尾工具不伪造 worker 身份、不创建未经授权的新 dispatch；真实 worker/评测入口继续执行原有独立证据、Held-out、Signoff、Canary 和回滚合同。
5. Notes 通过其有界资格核验器刷新当前项目 scope 的资格；项目核验不混用其他项目的使用事件。现有数据无法可靠定位 user scope，故标记该范围未运行。qualified 仍是等待用户确认，收尾工具不确认 Note。
6. 返回仅含状态、候选/评测引用、版本和受控原因码的报告，不存储组件正文。失败组件可用 `resume` 重试，其余已完成组件保留原结果。
7. 同一个 request ID 或 session/scope 派生 ID 重复运行会复用报告；同一个 Host session 的收尾检查和 `SessionEnd` Memory maintenance 共用 lease key。

## 6. 各能力边界

| 能力 | 收尾入口可做 | 仍由原能力控制 |
|---|---|---|
| Memory | scoped proposal-only Review、治理任务、现有观察晋级工作项、session light maintenance | 冲突解决、用户确认、TTL、撤销和作用域晋级 |
| Knowledge | scoped claim 自动审查和原策略授权的评估/晋级 | 来源信任、独立证据、语义审查与策略门槛 |
| Experience | scoped Procedure 与已有等待评测 dispatch | 新 dispatch 的 worker 领取、评测执行、Held-out、Signoff、Canary、路由启用及回滚 |
| Notes | 运行 scoped 有界资格核验并返回当前项目 scope 的候选 ID 与资格原因码；无法证明 user scope 归属时报告未运行 | Device/项目身份、候选文字、人工确认、撤销与匹配范围 |

“过期”或“冲突”统一作为待处理类别展示，不统一采用删除或自动选择胜者。各组件对 stale、revoked、superseded、expired 的语义保持独立。

## 7. `SessionEnd` Hook 分工

`SessionEnd` Hook 执行轻量、非交互工作：幂等排入 Memory session archive 请求，启动已有 Worker，并保留可查询的状态。它不执行跨域审阅，不自动确认 Notes 或 Knowledge，不自行晋级 Memory，也不批准 Experience Procedure。

如果收尾 Skill 收到准确的 Host 与 session ID，它会生成与 Hook 相同的 lease ID 并先运行轻量维护；随后 Hook 入队时，Worker 复用已写入的 maintenance receipt，不重复计算或重复 expiry。Hook 失败时保留可恢复状态，不阻断 Host 会话结束。

## 8. 验收

- 当前项目绑定正确时只检查该项目与 user scope。尝试用相似名称或未绑定路径读取其他项目时失败关闭。
- 四个能力都能显示“无事可做”、待处理、已处理、排队、等待用户、失败或部分完成，并给出组件和原因。
- 每个自动动作由原有组件入口执行，可回读其状态和审计引用。
- 冲突、缺证据、确认、Signoff 和发布步骤不会被自动跳过；不同候选需逐项确认。
- Experience 评测仍绑定精确候选与独立评测证据，未通过评测时保持不可路由。
- 重复调用、Hook 与 Skill 竞态、Worker 重启和超时都幂等且可恢复。
- 失败组件可通过 `resume` 按原 run ID 重试；已排队的 Experience 评测由原 Worker 继续。
- 真实 Codex Host 验证用户可在归档前显式调用 Skill。没有验证的 Host UI 按钮不列为已支持入口。
- `SessionEnd` Hook 的轻量路径与人工收尾入口各自独立测试，证明 Hook 不等待交互，也不阻止会话结束。

## 9. 收益、成本和剩余问题

一个入口能减少用户分别检查四个能力的负担，也让候选停在哪里更容易理解。跨组件状态和不同治理合同会增加聚合适配、权限校验和恢复测试成本。统一入口可能让用户误以为一次运行等于批准所有变更，因此反馈必须逐项列出自动动作和等待动作。

当前尚未用真实 Codex Host 验证 Skill 发现/调用；自动 Experience dispatch 也有意留给持有真实 worker 身份的原 Worker。运行 `craft_session_closeout` 本身不会等待这些异步评测结束。当前工具接受授权的 `user_scope_id`，但不会自动发现当前用户身份。

---

本文同时记录实现契约和验收边界。Source test 通过不代表真实 Host 已发现 Skill，也不代表独立评测已有业务效果提升。
