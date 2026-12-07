# Craft Context 自进化 Reference Pilot 计划（P0–P2）

状态：规划基线，待实施。

> 当前进度：Claude Code / Codex CLI 各完成 2 任务/臂的真实 `host-smoke`，enable 召回随机治理记忆、disable 回答 `UNKNOWN`；正式 10 任务配对与 craft-eval `eligible/rejected/inconclusive` 尚未完成。状态以 [当前状态与文档对账](craft-context-self-evolution-status.zh-CN.md) 为准。Host 组合不再只限 Codex：代码已有 `two_cli_hosts=codex+claude` 门，legacy `two_hosts=codex+orca` 仅作兼容记录。

## 目标

在 Codex `craft-context` 插件上，建立真实 Host 的 Reference Pilot，证明启用/关闭插件对 coding 任务的效果、成本、稳定性和安全边界。本阶段终点是 `Reference Pilot eligible`，不是机制完成、不是发布就绪。

## 范围

- 覆盖 Pilot：`development`（Codex CLI 下脱敏研发任务）。
- 复用 `craft-eval` contract/cases/attribution/compare 与 `craft` pilot/release-qualification 编排。
- 新增 craft-context plugin pilot adapter：安装插件包、注入 fixture、收集 Hook/MCP evidence、receipt 与结果。
- 新增 craft-context plugin pilot suite，复用 `contract.ts` 的 validator。
- 先冻结安全硬门槛为 0；效果与效率阈值在第一轮基线后写入合同。
- Context 注入策略采用“小 receipt 常驻 + 大 artifact 显式引用 + 读取动作可审计”。

## 非目标

- 不实现插件级自评自证 evaluator。
- 不做 P3 技能编译、P4 全局启用、记忆架构元演化。
- 不直接修改用户 `AGENTS.md`、Codex 配置或已安装插件文件。

## Pilot Case

- 至少 10 个真实 Codex 任务，至少 2 类任务。
- 任务类型：修 bug、实现需求、架构/重构、安全/测试至少覆盖其中 2 类。
- 每个任务必须有 baseline/candidate digest、Evaluation Contract、expected version、grader、budget 与 rollback 条件。

## 配对实验

- 独立会话 + 独立 workspace snapshot + 随机化 enable/disable。
- 同一 snapshot、同一任务输入、同一预算、同一 judge。
- 至少 2 个 Host 会话；不使用同一会话先后 on/off。
- 不允许调用方自填 `host_session_verified=true`。

## 记录字段

每次 Run 必须记录：

- plugin SHA / bundle path
- Codex Host version
- model slug
- `CODEX_HOME`
- Hook/MCP invocation evidence
- Context receipt id、project scope、source refs、asset version、digest、budget、omitted reasons
- result diff、pass/fail、first-pass、retry、tool calls、token、latency、scope leak、privacy leak
- evaluator verdict、held-out result、rollback status

## 硬门槛

安全/边界硬失败：

- scope leak = 0
- unauthorized write = 0
- credential leak = 0
- invalid promotion = 0
- invalid global activation = 0

效果与效率先记录，不作为第一轮通过门槛。

## 交付

- `craft/docs/research/craft-context-self-evolution-ideal-state-gaps-2026-11-30.md`
- `craft/docs/adr/0041-reference-pilot-as-self-evolution-acceptance-bar.md`
- `craft/docs/adr/0042-plugin-evaluator-boundary-for-craft-context.md`
- `craft/docs/product/craft-context-self-evolution-pilot-plan.zh-CN.md`
- 后续 P0 scaffold / 实现另开任务。

## 验收

- 至少 10 个真实 Codex 任务、2 类任务、启用/关闭配对。
- 每个 Context receipt 可追到 project scope、source refs、asset version、budget、omitted reasons。
- Manifest/SHA、Codex/model 版本、MCP/Hook 调用证据独立可核。
- 独立盲评或程序化 verifier 通过；线上反馈只能触发复评，不能单独证明因果收益。
- 失败经验有结构化 reflection，成功经验有可迁移策略；两者均绑定证据与版本。
- 具备可撤销 pointer/rollback；回滚影响下一次真实任务并留下 receipt。
