# Craft Usage：宿主 Token 用量统计插件设计

**按天（并细化到每小时）统计 Claude Code 与 Codex 的 token 用量；覆盖三类口径：①按模型 + 总览，②craft-context 插件，③指令文件（AGENTS.md / CLAUDE.md / MEMORY.md）。**

|            |                                                         |
| ---------- | ------------------------------------------------------- |
| **状态**   | Implemented（2026-12-07）：`@craft/capability-usage` 0.1.1 + `craft-usage` 双宿主插件 |
| **负责人** | Craft Usage 维护者                                       |
| **范围**   | 只读聚合 Claude Code / Codex 本地日志；新增 `craft-usage` 的 Claude 插件与 Codex 插件；不含联网、不含计费对账 |
| **读者**   | Craft Usage 实现者、宿主适配、发布/打包维护者            |
| **相关**   | [ADR-0019 transcript 不对外成为能力](../../adr/0019-transcript-is-not-an-external-capability.md)、[既有 UsageKernel](../../../core/usage.ts)、[成本账本](../../../node_modules/craft-common-log/dist/cost-ledger.js)、[Hook 运行时诊断](../../../core/interfaces/codex-hook-runtime-diagnostics.ts) |

---

## 1. 目标与非目标

### 目标（三类口径都要，主视图按天、细化到小时）

| 口径 | 内容 | 维度 |
| --- | --- | --- |
| **① 总览 + 按模型** | 全部 token 用量 | 天 / 小时 × 模型 × 分项（input/output/cacheRead/cacheWrite/reasoning） |
| **② craft-context 插件** | 归因到 craft-context 的用量 | 天 / 小时 × 模型 × 三种语义（调用份额 / 常驻注入 / 工具结果） |
| **③ 指令文件** | AGENTS.md / CLAUDE.md / MEMORY.md 注入成本 | 天 / 小时 × 文件 × 类型（Project / AutoMem / 系统 base_instructions） |

同时发布 **Claude 插件**与 **Codex 插件**，名 `craft-usage`。

### 非目标

- 不联网、不读远端账单、不做 API 计费对账（价格只来自本地可配置价格表）。
- 不统计 craft-context 之外的其它插件（Codex 无原生维度；Claude 可后续扩展，本轮不做）。
- 不改宿主日志、不在 Hook 热路径做重活（见 §7）。
- 不把 `transcript` 变成 Craft 能力（遵循 ADR-0019：只在 Usage 聚合器里只读消费）。
- 指令文件口径是"注入成本"，不是"模型因此多花的净成本"（后者需 A/B 实验，属非目标）。

---

## 2. 可行性结论（本机实测，非推断）

| 口径 | 结论 | 证据 |
| --- | --- | --- |
| ① 每日·按模型（Claude） | 可做 | assistant 行带 `.message.usage` 与 `.message.model`；本机去重后 10,404 请求 / 4 天 |
| ① 每日·按模型（Codex） | 可做 | `token_usage_record.payload.usage` 带 input/output/cached/reasoning 与 model；本机 21,889 条 / 29 天 |
| ② craft-context（Claude） | 可做（原生） | `attributionPlugin:"craft-context"`；12-05/06 实测 input 11.9% / output 24.9% / cacheRead 7.4% |
| ② craft-context（Codex） | 可做（轮级派生） | `craft_*` 工具调用 / 注入 developer message 定位到 `turn_id`；本机 464 次注入 ≈ 4.1 万 token |
| ③ 指令文件（Claude） | 可做（原生） | `attachment.type==="instructions"` 带 `files[].{path,type,content}`；AGENTS.md 注入 138 次 ≈ 1.15 万 token |
| ③ 指令文件（Codex） | 可做（原生） | 用户消息 `# AGENTS.md instructions …` + `session_meta.base_instructions`；AGENTS 注入 60 次 ≈ 7.2 万 token |
| 小时粒度 | 可做 | 所有记录都有 UTC 时间戳；Codex 实测 136 个不同 UTC 小时 |

**已知边界**：Claude 本地日志约保留 4 天；更早的按模型日汇总只能取 `~/.claude/stats-cache.json`（有损、output 口径）或 OTel（需 `CLAUDE_CODE_ENABLE_TELEMETRY=1`）。Codex 有 29 天。报表必须显式标注数据覆盖区间。

---

## 2.1 与既有 `core/usage.ts` 的区别（重要，避免重复造轮子/命名冲突）

仓库里**已有** `UsageKernel`（`core/usage.ts`）与 `craft_usage_report` MCP 工具，但口径不同：

| 维度 | 既有 `UsageKernel` | 本设计 `craft-usage` |
| --- | --- | --- |
| 数据源 | Craft **自己 store 的 receipt**（`codex_receipt`/`claude_receipt`/`outcome`…） | 宿主**本地日志**（`~/.claude`、`~/.codex`） |
| 覆盖范围 | 只有 Craft 自己记录过的调用 | 宿主全部对话（含非 Craft 触发的轮次） |
| 模型维度 | **无** | 有 |
| 插件归因 | 无 | craft-context |
| 指令文件 | 无 | 有 |
| 时间桶 | 天/周/月/年（UTC） | 天 + 小时（本地时区） |

结论：`craft-usage` 是**新增能力**，不是扩展 `UsageKernel`。共享"缺失即未知、不填 0"语义，成本加权复用 `CostLedgerKernel`。

**命名冲突处理**：
- CLI `craft usage` 已被 `service.usageReport`（即 `UsageKernel`）占用 → 不抢该名字，用插件自有 MCP 工具，或 `craft usage host` 子命令。
- MCP 工具 `craft_usage_report` 已存在 → 新工具用不冲突的名字：`craft_usage_host_report`、`craft_usage_host_instructions`、`craft_usage_host_plugin`。

---

## 3. 数据源与字段（契约）

### 3.1 Claude Code

- **路径**：`~/.claude/projects/<project-slug>/<session-uuid>.jsonl`（子代理在 `subagents/`、`workflows/` 子目录，同结构）。
- **每响应 usage**：`type==="assistant"`，`message.usage.{input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens_details.thinking_tokens}`，模型在 `message.model`。
- **归因**：同行 `attributionPlugin / attributionSkill / attributionAgent / attributionMcpServer / attributionMcpTool`（同一 `requestRef` 内一致，实测 0 例冲突）。
- **指令文件**：`type==="attachment" && attachment.type==="instructions"`，`attachment.files[] = {path, type: "Project"|"AutoMem"|…, content}`。
- **Hook 注入**：`type==="attachment" && attachment.type==="hook_additional_context"`，`hookName` 区分来源。
- **时间**：`timestamp`（UTC ISO）、`sessionId`、`requestRef`。

### 3.2 Codex

- **路径**：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`（每 thread 一个文件，子代理独立 rollout）。
- **每响应 usage**：`type==="token_usage_record"`，`payload.usage.{input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens}`；`payload.model` 或缺省取同文件最近 `turn_context.payload.model`；`payload.turn_id`、`payload.response_id`。
- **指令文件**：`response_item` 且 `payload.role==="user"`、文本以 `# AGENTS.md instructions` 开头；`session_meta.payload.base_instructions.text` 为系统基础指令。
- **craft 信号**：`payload.type==="function_call"|"custom_tool_call"` 且 `name` 以 `craft_` 开头；或注入的 developer message 文本含 `"receipt_id":"context_resolution_`。
- **时间**：行级 `timestamp`（UTC ISO）。

### 3.3 Craft 自有锚点（辅助校验）

- `~/.craft_data/trace/hook-runtime/v1/*.jsonl`：每次 Hook 的 `started`/`finished`，带 `host`、`event`、`member`、`session_hash`、`turn_hash`。用于确认"craft-context 在该轮确实运行过"。

### 3.4 时间桶与去重归属时刻（正确性关键）

- **主视图**：`day`（本地时区 `YYYY-MM-DD`）+ `hour`（本地时区 `YYYY-MM-DDTHH`）。
- **时区**：所有时间戳是 UTC；分桶按**本地时区**（本机 UTC+8）。实现注入 `tzOffsetMinutes`，默认取运行环境；单测用固定 offset。
- **Claude 去重组归属时刻**：同一 `requestRef` 的多个 assistant block **时间戳各不相同**（实测 7050 组中 6409 组有多个时间戳；跨小时仅 2 例、跨天 0 例）。规则：**去重后取组内最早时间戳**作为该请求唯一归属时刻，保证一个请求只落一个小时/天桶。
- **Codex**：每 `token_usage_record` 自带时间戳，按 `response_id` 去重后直接用它。

---

## 4. 正确性硬约束（实现必须逐条覆盖，均有单测）

1. **去重**：Claude 一次 API 响应拆成多个 assistant block，**每个 block 重复同一份 usage**。按 `requestRef`（缺省回退 `message.id`，再回退 `uuid`）去重。实测按 `uuid` 计 22,166、按 `requestRef` 计 10,416，朴素求和虚高约 **375%**。
2. **Codex 累计值不可加**：只累加每条 `token_usage_record.payload.usage`（per-response），按 `response_id` 去重；`turn_token_usage`/`thread_token_usage`/`total_token_usage` 是累计值，绝不跨轮相加。
3. **时区**：分桶按本地时区，不用 `timestamp.slice(0,10)` 直接切（会每天错 8 小时）。
4. **小时桶唯一归属**：Claude 去重组取组内最早时间戳（§3.4），避免同一响应被拆进两个桶。
5. **缓存分列**：token 数 ≠ 成本。主线程实测 **94.7% 的 prompt token 来自 cacheRead（约 0.1x 价）**。必须 input/output/cacheRead/cacheWrite 分列；成本用可配置价格表加权，缺失记 `unknown` 不填 0。
6. **特殊行**：跳过 `<synthetic>`；模型名归一（`group/free[1m]` → `group/free`）。
7. **子代理**：Claude 子代理 transcript 分开计、不重复计入父会话；Codex 子代理独立 rollout，按 `session_id` 汇总、按 `thread_id` 区分。
8. **缺失即未知**：任何字段缺失/类型不符 → 记 `null` 并计入 `unavailable_metrics`，绝不静默当 0（复用 `CostLedgerKernel` 语义）。

---

## 5. 归因模型（② craft-context，三种语义必须分列）

只报"归属调用份额"会系统性低估插件真实成本，用户会误读成"插件只花 11.9%"。报表分三列：

| 语义 | 含义 | Claude | Codex |
| --- | --- | --- | --- |
| **A. 归属调用份额** | 该响应由 craft-context 的 skill/agent/MCP 驱动 | `attributionPlugin` 原生 | 轮级派生：该轮出现 craft 信号 |
| **B. 常驻注入成本** | Hook 注入的 receipt 进入上下文，在后续**无 attribution 的轮次**继续计费 | `hook_additional_context` | 注入的 developer message |
| **C. 工具结果字节** | craft 工具返回内容被回灌 | `attributionMcpTool` + tool_result | `craft_*` 工具输出 |

- craft-context **A/B/C 三列都给**。
- 其它插件：Claude 侧 A 列可扩展（数据已在日志里），Codex 侧标 `unavailable`，不编造。

---

## 6. 指令文件统计（③）

按 `path` + `type` 汇总，给出：出现次数、每次字符数、估算 token、按天/小时合计。

- 估算口径：`ceil(chars / ratio)`，`ratio` 可配置（默认 3.5；与既有 statusline 的 `ceil(chars/3)` 并存，报表标注所用口径）。
- Claude：读 `instructions` attachment 的 `files[]` 原文。
- Codex：读 `# AGENTS.md instructions` 用户消息 + `base_instructions` + `skills_instructions` developer 消息。
- 明确标注是**注入成本**，非净成本。

---

## 7. 架构与落位

按 [能力包与插件包设计](../../architecture/capability-pack-design.md)：**能力实现是 npm 包，插件只是发行投影**。craft-usage 的边界是"只读宿主日志、不打开 Craft store"，因此它的 MCP 入口必须是独立 bundle——`craft-mcp.cjs --product` 会在 `openServiceRuntime` 里打开 Craft store，这个产品不能走那条路径。

```
craft-capability/craft-usage/        # @craft/capability-usage（npm 包，纯函数、零 Craft 依赖）
├── transcripts.ts                   # 定位并流式读取 Claude/Codex 日志（分片、去重、时区、小时桶）
├── aggregate.ts                     # 按天/小时 × 模型 × 插件 × 指令文件聚合
├── report.ts                        # 组装报表 + 复用 CostLedger 语义 + unavailable_metrics
├── types.ts
└── package.json

craft/                               # 只放宿主编排与发行投影
├── bin/craft-usage-mcp.ts           # 独立 MCP stdio 入口（不打开 Craft store）
├── scripts/release/build-usage-plugin.ts  # esbuild 打包 bin + @craft/capability-usage → craft-usage.cjs
└── plugins/craft-usage/             # 打包产物：.claude-plugin/.codex-plugin/mcp.json/skills/dist
```

**描述符（目标态，见 capability-pack-design.md）**：craft-usage 是第一个 `kind: "own-bundle"` 的 `ProductDescriptor`——`name: "craft-usage"`、`surface: "standalone-mcp"`、`external_marketplace: true`、`entry: "bin/craft-usage-mcp.ts"`、`skills: "skills/craft-usage"`。`release-catalog.ts` 里那一行只是过渡；描述符落地后产品表由它推导，新增同类产品不再需要改八张表。

**明确不做的**：不为 craft-usage 在 `core/mcp/tool-catalog.ts` 里加工具（它不在 Craft 的 MCP 目录里），也不把它的工具塞进 Context 的 surface；它的工具只在 `bin/craft-usage-mcp.ts` 自己的 server 中声明。

**只读、离线**：MCP 工具只读本地文件，无网络；不写宿主日志；不碰 craft-context 存储。

---

## 8. 报表形态（建议输出）

```jsonc
{
  "schema": "craft.usage-host.v1",
  "coverage": { "claude": {"from":"…","to":"…","days":4}, "codex": {"from":"…","to":"…","days":29} },
  "tz_offset_minutes": -480,
  "overview": {                      // ① 总览 + 按模型
    "daily":  [{ "day":"2026-12-06", "model":"group/free", "input":…, "output":…, "cacheRead":…, "cacheWrite":…, "reasoning":…, "requests":… }],
    "hourly": [{ "hour":"2026-12-06T15", "model":"group/free", "input":…, "output":…, … }]
  },
  "craft_context": {                 // ② craft-context
    "daily":  [{ "day":"2026-12-06", "model":"group/free", "attribution":…, "injection":…, "tool_result":… }],
    "hourly": [ … ]
  },
  "instructions": {                  // ③ 指令文件
    "daily":  [{ "day":"2026-12-06", "path":"…/AGENTS.md", "type":"Project", "count":…, "tokens":… }],
    "hourly": [ … ]
  },
  "unavailable_metrics": []
}
```

---

## 9. 验收条件（每条都要有代码/测试/运行证据）

| # | 验收条件 | 证据形式 |
| --- | --- | --- |
| A1 | ① Claude 每日按模型，去重后与本机实测一致（10,404 请求 / 4 天） | 真实日志夹具 + 快照 |
| A2 | 朴素求和虚高被单测复现并证明去重后收敛（≈375% → 0） | 单测断言去重前后比值 |
| A3 | ① Codex 每日按模型，按 `response_id` 去重，不累加累计值 | 单测夹具 |
| A4 | 时区分桶正确：23:30Z 落到次日（UTC+8） | 边界单测 |
| A5 | 小时粒度正确：Claude 去重组取最早时间戳，同一响应不跨桶（含跨小时用例） | 单测 |
| A6 | 缓存分列：input/output/cacheRead/cacheWrite 各自独立 | 报表字段断言 |
| A7 | ② craft-context（Claude）用 `attributionPlugin`，占比与实测同量级 | 集成测试 |
| A8 | ② craft-context（Codex）按轮派生，craft 轮 token 与实测同量级 | 集成测试 |
| A9 | ③ 指令文件按文件×天/小时汇总，AGENTS.md/CLAUDE.md/MEMORY.md 都覆盖 | 单测夹具 |
| A10 | 缺失字段记 `null` 且进 `unavailable_metrics`，不填 0 | 单测 |
| A11 | Claude 与 Codex 两个插件都能被识别并加载 | 打包后 smoke |
| A12 | 只读、无网络：实现不引用 http/fetch | 静态检查 |
| A13 | 100% 行/分支/函数覆盖率（`core/usage-host/` 新增公共逻辑） | 覆盖率门禁 |

---

## 10. 风险与未决

1. **命名冲突**：`craft usage` 与 `craft_usage_report` 已存在（§2.1），新命令/工具必须用 `host` 前缀或子命令，避免破坏既有语义。实现前先读 `core/usage.ts` 与 `craft-service.usageReport`。
2. **Claude 日志保留短**（约 4 天）：跨更长时间只能靠 `stats-cache.json`（有损）或 OTel；报表必须标注覆盖区间。
3. **`attributionPlugin` 非全量**：本机仅 1,366/10,404 有值（skill 触发后才出现）。报表区分"有归因的请求"与"全量请求"。
4. **模型名被网关统一**：本机 magpie 网关把模型统一成 `group/free`，真实多模型形态不同（归因逻辑不变）。
5. **指令文件 token 是字符估算**，非真实 tokenizer；口径与价格需可配置并标注。
6. **小时桶边界**：实测跨小时仅 2 例、跨天 0 例，规则取组内最早时间戳；若未来数据出现大量跨小时组，需重新评估。
7. **未验证**：未真跑 OTel 端到端；未在真实计费账号对账单；本地打包未同步 `craft-marketplace`。

---

## 11. 实施顺序（建议）

1. `core/usage-host/usage-host-transcripts.ts` + 去重/时区/小时桶单测（地基，A2/A4/A5）。
2. `usage-host-aggregate.ts` + ① 每日/每小时按模型（A1/A3/A6）。
3. ③ 指令文件统计（A9）。
4. ② craft-context 归因（Claude 原生 + Codex 轮级，A7/A8）。
5. `usage-host-report.ts` 复用 `CostLedgerKernel`（A10）。
6. Claude + Codex 双清单 + 打包 + smoke（A11/A12）。
7. 覆盖率门禁（A13）。

先做 1–5 的核心 + 单测立住正确性，再做双插件打包发布。
