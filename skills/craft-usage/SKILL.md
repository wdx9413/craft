---
name: craft-usage
description: 只读统计 Claude Code 与 Codex 宿主的 token 用量：总览与按模型、craft-context 插件成本、指令文件注入成本，支持按天与本地小时分桶。
---

# Craft Usage

统计两个宿主（Claude Code、Codex）本地日志中的 token 用量。只读：不写宿主日志、不打开 Craft 存储、无网络。

## 何时使用

用户问"花了多少 token / 哪个模型用得多 / craft-context 占多少 / AGENTS.md 注入成本"这类问题时调用。

## 工具（三个只读 MCP 工具）

| 工具 | 用途 |
| --- | --- |
| `craft_usage_host_report` | ① 总览 + 按模型：input / output / cacheRead / cacheWrite / reasoning，天 + 本地小时 |
| `craft_usage_host_plugin` | ② craft-context：归因响应 token（A）+ 注入/工具结果字符估算（B/C） |
| `craft_usage_host_instructions` | ③ 指令文件：AGENTS.md / CLAUDE.md / MEMORY.md / base_instructions / skills，按文件×天/小时 |

参数：`from`、`to`（ISO UTC，可选）、`host`（`claude`/`codex`/`both`）、`tz_offset_minutes`（JS 约定，UTC+8 为 -480）、`chars_per_token`（默认 3.5）。

## 口径说明（必须随报表转述）

- **去重**：Claude 一次 API 响应拆成多个 block 且每个 block 重复同一份 usage，已按 `requestRef` 去重并取组内最早时间戳；直接朴素求和会虚高约一倍。
- **缺失即未知**：日志里没有的字段记 `null`，不是 0。
- **缓存分列**：主线程 prompt 大头来自 cacheRead（约 0.1x 价），token 数 ≠ 成本。
- **craft-context 三语义**：A=归因调用的响应 token；B=注入字符（receipt/skills/AGENTS 注入）；C=工具结果字符。B/C 是字符估算（`ceil(chars/chars_per_token)`），不是计费 token。
- **指令文件是"注入成本"**：每次会话注入的字符量估算，不是模型因此多花的净成本。
- **数据覆盖区间**：Claude 本地日志约保留数天；Codex 更长。报表的 `coverage` 字段给出各宿主实际区间，超出区间的天数没有数据，不要外推。
- **host 过滤**：`host` 只过滤报表行；`coverage` 始终展示两个宿主的数据可用性，便于判断请求范围是否超出本地日志保留期。

## 输出

报表 schema 为 `craft.usage-host.v1`：`coverage`、`overview.{daily,hourly}`、`craft_context.{daily,hourly}`、`instructions.{daily,hourly}`、`unavailable_metrics`、`unavailable_sources`。
