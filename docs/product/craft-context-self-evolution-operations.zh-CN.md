# Craft Context 自进化闭环：使用、诊断与回滚

状态：匹配当前工作区实现；真实 Host e2e 与打包验收仍需单独执行。

## 1. 入口

新写入使用带 `project_binding` 的 v2 工具：

| 目的 | 工具 |
| --- | --- |
| 从 TaskTrace/显式资产记录候选 | `craft_self_evolution_record` |
| 项目级晋级 | `craft_self_evolution_promote_project` |
| 全局资格、canary、current、反馈 | `craft_self_evolution_promote_global` |
| 读取 content-free ref | `craft_self_evolution_lookup` |
| 状态计数 | `craft_self_evolution_status` |
| 离线复核建议 | `craft_self_evolution_dreaming` |
| 配对验收报告 | `craft_self_evolution_acceptance_report` |
| 受控元演化准入 | `craft_self_evolution_meta_evolve` |
| 绑定反馈 | `craft_self_evolution_feedback_bound` |
| World 实体/关系 | `craft_self_evolution_world_model` |
| 场景注册/匹配 | `craft_self_evolution_scenario` |
| 短环境 Notes | `craft_self_evolution_notes` |

旧四工具 `accumulate/promote/search/feedback` 仅作兼容别名：它们同样要求 `project_binding`，并写入 canonical 项目 store，不再写旧的 `PLUGIN_DATA` store。新任务优先使用上表的 v2 工具名。

`craft_self_evolution_scenario` 的 `target_scope=global` 使用全局注册表；`action=seed` 会写入开放的候选种子（不会自动激活）。`craft_self_evolution_promote_global` 支持 `rollback/restore` 查看和恢复审计回滚点。旧 Notes 入口也可调用 `craft_notes_observe_world_subject` 写入扩展 World 主体。

`craft_self_evolution_dreaming` 只读：检查缺 SIM、重复 digest、负反馈、stale 和缺 Markdown 的 routeable 资产，返回建议，不写入。`craft_self_evolution_acceptance_report` 只从 paired manifest 推导 host/arm/task/latency/安全门，不接受调用方 tasks 数组。`craft_self_evolution_meta_evolve` 只做准入判断：允许 retrieval_weights、staleness_thresholds、consolidation_cadence、scenario_selectors，要求 eligible paired + held-out + rollback ref；identity/Frozen Floor/Core Policy/Evaluation Contract 等直接拒绝。

## 2. 存储位置

- 项目治理：由 `projectStorageDirectory` 解析，文件名为 `self-evolution/governance.json`。
- 全局治理：`<CRAFT_DATA_DIR>/self-evolution/global/governance.json`。
- 项目级 Knowledge/Memory/Experience 正文：项目目录下的 `.craft_data/<kind>/md/`。
- 全局正文：`<CRAFT_DATA_DIR>/<kind>/md/`。
- 人读入口：`<CRAFT_DATA_DIR>/content/README.md`、`content/INDEX.md`、`content/index.json`；自进化镜像在 `content/self-evolution/<kind>/<project|global>/`。
- 治理元数据镜像：`self-evolution/records/<id>-<hash>.md`（或项目 `.craft_data/self-evolution/records/`），只含状态、范围、版本、历史和正文指针，不含正文。
- 旧 `PLUGIN_DATA/self-evolution-store.json` 只读迁移；迁移不保存 statement 正文，旧 `current` 映射为 `diagnostic`。

治理文件只保存 asset ref、digest、scope、status、version、history、evidence/evaluation/promotion refs，不保存 prompt、transcript 或工具原始输出。正文是可读 Markdown；SQLite/JSON 是可重建索引，不是正文唯一入口。详见 [ADR-0048](../adr/0048-human-readable-content-tree-and-index-separation.md)。

## 3. 状态与复用

```text
candidate -> project_current -> project_confirmed
                                -> global_candidate -> global_canary -> global_current
diagnostic / degraded / revoked 为旁路状态
```

- 只有 `project_current`、`project_confirmed` 默认复用。
- `global_current` 仅在 `include_global=true` 时进入 receipt。
- `global_canary` 只对显式 canary 项目可见。
- `diagnostic`、`degraded`、`revoked` 默认不复用。
- 同一 session/task 的重复 `confirmed` 不增加独立计数。

## 4. 诊断

### 查看状态

```json
{
  "tool": "craft_self_evolution_status",
  "args": { "project_binding": "...", "project_root": "..." }
}
```

返回项目/全局记录数和按状态计数，`content_stored=false`。

### 查看可复用 ref

```json
{
  "tool": "craft_self_evolution_lookup",
  "args": {
    "project_binding": "...",
    "project_root": "...",
    "scenario_key": "product.web.acceptance",
    "include_global": false,
    "limit": 3
  }
}
```

receipt 包含 id、asset_ref、digest、version、asset_kind、scenario_key、status、scope，不含正文。

### 检查失败原因

- `project_binding` 缺失或格式错误：写操作 fail closed。
- `verdict` 缺字段、digest/version 不匹配、合同过期、评测者不独立、硬门槛非零：候选进入 `diagnostic`。
- `global_candidate` 门槛不足：缺少 3 个项目、每项目 2 个独立 session/task、3 个匹配对、held-out 或审批时拒绝。
- `global_current` 门槛不足：缺少 5 个匹配对、canary 未通过或审批缺失时拒绝。
- `self_evolution_unavailable`：Context/Hook 无法读取治理 receipt；不会阻塞其他 Context 成员。

## 5. 回滚

全局记录从 `global_current` 反馈为 `degraded` 或 `revoked` 时：

- 保留原记录和历史证据；
- 写入 `review_required=true` 与 `review_status`；
- 保存 `rollback_ref`，指向回滚前的 `global_current` 版本；
- `resolveGlobalRollback` 解析回滚目标，`restoreGlobalRollback` 追加 `global_rollback` 历史后恢复；
- 不删除失败版本，不影响其他项目自己的已验证记录。

项目反馈绑定 receipt、asset、session、task、turn、evidence；`revoked` 为终态，不能通过普通 feedback 恢复。

## 6. Notes 与 World Model

Notes subject 支持：`device`、`directory`、`file`、`device_runtime`、`application_instance`、`surface`、`page`、`network`。Notes 只保存短环境说明、来源和 scope，不承载 procedure、acceptance、script 或 decision。

World Model 支持 Device、Device Runtime、Application、ApplicationInstance、System、SystemConnection、Product、Surface、Page、Endpoint、Artifact、Procedure、Assertion、Evidence、Note。Page 身份使用 surface、route pattern、tenant、role、view state 和 app version；原始 URL 只是 locator。SystemConnection 使用 project/tenant/device scope，凭据字段不会进入 identity。未知实体进入 `needs_review`，不静默变成事实。实体和关系都带版本与历史，`revoke/rollback/revoke_relation/restore_relation` 均要求证据，不删除历史。

## 7. 真实 Host 验收边界

单元测试与本地 CLI 不能替代真实 Codex 插件验收。插件必须由现有打包脚本生成，并通过 stdio MCP/Hook 在真实 Codex 会话中验证：

1. 工具列表可见；
2. 两个独立项目写入相互隔离；
3. `accumulate/record -> promote -> craft_context_open` 返回 receipt；
4. global 只在显式允许时出现；
5. Hook 执行证据与任务效果证据分开报告。

当前工作区的全仓 `tsc` 与 `test:plugin` 仍受既有缺失导出/依赖阻断；插件 bundle 由现有脚本生成并单独执行了 stdio 与真实 Codex 会话验收，不能把配置存在当作真实执行证明。

已实际验证的部分：

- 2026-12-05 的真实 Claude Code / Codex CLI 双臂 smoke：每臂 2 个任务，enable 能召回只存在于治理记忆中的随机口令，disable 回答 `UNKNOWN`；证据在 `.scratch/claude-paired-evidence-v6/`、`.scratch/codex-paired-evidence-v5/`。这是 `host-smoke`，不是 pilot eligible。
- 用现有 `pack-plugin` 脚本生成的 `craft-context` 产物在 Context Agent surface 中可见 87 个工具，低于 Host 90 工具上限。
- 在临时 `CODEX_HOME` + 临时本地 marketplace 中安装打包产物，真实 Codex CLI 会话的 UserPromptSubmit Hook 注入了 `project_binding`；`craft_self_evolution_record` 写入 candidate，后续 `craft_self_evolution_status` 从 0 变为 1。
- 在另一条同项目真实会话中，完整 verdict（含 `candidate_id`、digest、version、独立 evaluator/source、硬门槛）使 `craft_self_evolution_promote_project` 从 `candidate` 晋级到 `project_current`，随后 `craft_context_open` 返回 `self_evolution.entries[0].status=project_current`，receipt 只含 id/ref/digest/version/kind/scenario/status/scope，不含正文。
- 缺少 `verdict.candidate_id` 的真实会话被正确拒绝为 `diagnostic`，证明 fail-closed 行为在 Host 路径生效。
- 旧四工具作为兼容别名时同样要求 `project_binding`，并写入 canonical 项目 store。

两个部署注意点：

- 如果显式设置 `CRAFT_DATA_DIR`，Hook 与 MCP 进程必须指向同一目录；平台可能只把外层环境传给 Hook，而不传给 MCP 子进程。此时应在插件的 MCP `env` 中同时设置 `CRAFT_DATA_DIR`。
- 写工具会按 Host 审批策略请求批准；`approval policy=never` 会正确拒绝 `craft_context_open`/`craft_self_evolution_record` 等写路径。`response_detail=full` 还必须同时提供 `max_tokens`。
