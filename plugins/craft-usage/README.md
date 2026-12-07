# craft-usage

只读统计 Claude Code 与 Codex 宿主的 token 用量。数据来自宿主本地日志，不打开 Craft store、不写宿主日志、无网络。

当前版本 `0.1.1`。

## 三类口径

1. **总览 + 按模型**：input / output / cacheRead / cacheWrite / reasoning，按天与本地小时分桶。
2. **craft-context 插件**：
   - A. 归因调用份额：Claude 用原生 `attributionPlugin`；Codex 按 `craft_*` 工具调用轮次派生（轮级近似）。
   - B. 常驻注入成本：craft-context hook 注入（Claude）与 receipt developer message（Codex）的字符量估算。
   - C. 工具结果回灌：craft MCP 工具返回内容的字符量估算。
   - A/B/C 是三种不同语义，不可相加。
3. **指令文件注入**：AGENTS.md / CLAUDE.md / MEMORY.md / Codex `base_instructions` / skills 的每次注入字符量与估算 token。

## MCP 工具

- `craft_usage_host_report`
- `craft_usage_host_plugin`
- `craft_usage_host_instructions`

参数：`from`、`to`（ISO UTC）、`host`（`claude`/`codex`/`both`）、`tz_offset_minutes`（JS 约定，UTC+8 为 `-480`）、`chars_per_token`（默认 3.5）。

## 口径注意

- Claude 一次 API 响应会拆成多个 assistant block，每个 block 重复同一份 usage；已按 `requestRef` 去重并取组内最早时间戳，直接朴素求和会虚高约一倍。
- 缺失字段记 `null`，不填 0。
- 指令文件与注入/工具结果 token 是字符估算，不是真实 tokenizer 计数，也不是"因插件多花的净成本"。
- 报表 `coverage` 给出各宿主实际数据区间；本地 Claude 日志保留较短，区间外的日期没有数据。`host` 参数只过滤报表行，`coverage` 始终展示两个宿主的数据可用性。
