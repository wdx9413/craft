# Craft Context 作为 Codex 插件的真实闭环缺口分析

日期：2026-11-28

## 结论

当前工作区新增的 `runSelfEvolutionLoop` 等模块已经把“积累 → 外部验证 → 晋升 → 检索复用 → 反馈”的状态逻辑写出来了，但它们还没有成为 Codex 插件运行时的一条真实链路。距离“作为 Codex 插件实际跑通、持续积累使用”还差的是：把状态逻辑接到官方 Hook 生命周期、把外部验证结果接成可信终态、把复用入口接回 `craft_context_open` 的 receipt，并用真实 Host 证据证明它跑通。

换句话说，**库内闭环已完成，插件内闭环未完成**。

## 已经具备的部分

- 场景注册、冻结层、Value Gate、三域路由、三域写入、general 兜底已经实现并通过测试。
- 场景谓词匹配、积累账本、反馈状态机、外部验证晋升、检索复用、完整状态入口已经实现并通过测试。
- craft-context 插件已有 `.codex-plugin/plugin.json`、MCP server 配置、hooks 配置和安装脚本。
- Codex 官方支持插件 bundled hooks：默认读取插件根目录下 `hooks/hooks.json`，也可由 manifest 的 `hooks` 字段覆盖；插件 hook 命令 receives `PLUGIN_ROOT` 和 `PLUGIN_DATA`。

## 关键缺口

### 1. 新增闭环模块尚未进入打包产物和 MCP 工具面

`runSelfEvolutionLoop`、`matchRegisteredScenario`、`searchReusableContent`、`recordAccumulation`、`promoteCandidate` 等只存在于源码 TypeScript 与测试中。当前 `craft-marketplace/plugins/craft-context/dist/plugin/craft-mcp.cjs` 与 `craft-codex-hook.cjs` 中没有这些符号，也没有对应工具名。

因此 Codex 会话无法调用它们，Hook 也无法驱动它们。第一步必须是把新模块编入插件产物并暴露受控 MCP 工具面，或者由 Hook 直接调用一个新增的 CLI 入口。

### 2. Hook 只做 context resolve 和信号记录，不驱动自进化闭环

当前 `codex-hooks.json` 注册了 `SessionStart`、`UserPromptSubmit`、`PostToolUse`、`Stop`、`SessionEnd`、`PreCompact`，命令都是 `craft-codex-hook.cjs --member context`。

打包产物中的行为主要是：UserPromptSubmit 返回 bounded context receipt；PostToolUse 记录验证信号；Stop/SessionEnd 收尾。它还没有把这些事件串成“任务完成 → 识别有价值内容 → 请求外部验证 → 晋升 → 下次 prompt 注入复用 receipt”的状态机。

### 3. 终态证据仍不可信

官方 Hooks 文档明确：`PostToolUse.tool_response` 是工具专属输出；Bash 非零退出也会触发 `PostToolUse`；文档没有保证退出码在顶层对象中。仓库内真实探针也记录过：隔离 `CODEX_HOME` 与 `codex-cli 0.163.0` 下，对 `true`/`false` 各执行两次，四次 `PostToolUse` 的 Bash `tool_response` 都是空字符串，无法区分成功与失败。

这意味着“测试通过/命令成功”的终态不能单靠 PostToolUse 判断。需要引入显式验证桥：例如让 Codex 通过 MCP 提交 `craft_eval_run_report`，或让 Hook 在 Stop/PostToolUse 只提交不带结论的原始信号，由工作区内的验证命令生成有 evidence_ref 的 report，再由 promotion gate 消费。

### 4. craft-eval 仍不在插件内

当前 `craft-context` 只消费外部 verdict，`craft-eval` 本身仍是外部验证器。这符合 ADR-0039，但要“实际跑通”，必须定义谁来运行 craft-eval、如何把 report 传给 craft-context、report 的真实性边界是什么。

目前 promotion-gate 接受 `craft-eval` 或 `external:*` 字符串，但没有校验报告来源真实性。它可以作为状态门控，不能作为安全认证。

### 5. 复用尚未回流到默认上下文入口

新模块有 `searchReusableContent` 与 `buildContextReceipt`，但现有 UserPromptSubmit Hook 的 context resolve 仍走原有 Knowledge/Memory/Experience/Codebase 流程。没有证据显示它会读取 `self_evolution_content` 或调用新的 reusable search。

要形成“积累后真的用起来”，必须把 reusable current 条目的 digest/version/ref 并入 `craft_context_open` 和 UserPromptSubmit receipt，而不是只提供独立函数。

### 6. 工具名和宿主可见性不足

官方 MCP 文档说明 Codex 可以连接 MCP server，但插件安装/启用不会自动信任 hook；hook 定义需要在 `/hooks` 或桌面端 Review hooks 中信任。插件更新若改动脚本，Codex 会要求重新 review。

新闭环如果只作为内部函数存在，模型看不到、也调不到；如果新增 MCP 工具，必须进入工具发现白名单和 prompt 说明，并控制工具描述成本。仓库已有记录显示单次 `craft_info` 调用可消耗大量输入 token，工具面膨胀会直接伤害真实使用体验。

### 7. 安装与发布链路存在“本地可装、官方受限”的风险

官方 plugin packaging 文档说明：lifecycle hooks 对 Codex desktop 是 manually installed plugins only；安装或启用插件不会自动 trust hooks。仓库内 `INSTALL.md` 已提示重启 Codex 并信任 hook，INSTALL 脚本也复制了 `dist/plugin`。

这意味着即使实现完成，真实推广也要区分：本地/manual install 可以带 hooks；公共提交路径可能不接受含 lifecycle hooks 的插件。需要为“无 hooks 的 MCP-only fallback”准备降级路径。

### 8. 性能和锁竞争仍是真实可用性门槛

仓库内已有大量本机证据：`craft_context_open` 与 Craft Context Hook 曾出现 `database is locked`、`STORAGE_BUSY`、PostToolUse P95 1,822ms、UserPromptSubmit 20 秒 timeout 配置、semantic index 冷调用约 20–32 秒。官方 Hook 文档也说明多个匹配 hook 并发运行，命令 hook 默认同步等待。

自进化闭环若继续同步写中央库、在 UserPromptSubmit 做重活，会把现有延迟和锁竞争放大。应把重活移到后台 hook 或异步 worker，UserPromptSubmit 只读轻量 receipt。

## 建议的补齐顺序

### 第一优先级：让插件真的能调用新闭环

- 将新增模块编译进插件 dist。
- 新增受控 MCP 工具面，例如 `craft_self_evolution_accumulate`、`craft_self_evolution_promote`、`craft_self_evolution_search`、`craft_self_evolution_feedback`，或提供一个 `craft_run` 资源操作。
- 把工具加入 discovery 白名单与 skill 文档。
- 用真实 Codex 会话调用 `craft_info` 和新工具，确认模型可见、可调用。

### 第二优先级：建立可信终态与验证桥

- 不把 PostToolUse 空字符串当成功。
- 定义 `craft-eval` 报告提交协议和 evidence_ref 绑定。
- promotion gate 只消费有外部来源标识的完整 report；缺失 gate fail closed。
- 记录“报告完整性”而非“密码学真实性”，符合现有 ADR 的边界。

### 第三优先级：把复用回流到 prompt 入口

- `craft_context_open` 和 UserPromptSubmit receipt 读取 reusable current 条目。
- receipt 只包含 id/digest/version/scenario/domain/scope，不包含正文。
- 使用结果通过 Stop 或显式 MCP feedback 回写 confirmed/degraded/revoked。

### 第四优先级：稳定性与真实验收

- 把索引、eval、候选生成移到 background hook 或 worker，避免 UserPromptSubmit 同步重活。
- 拆分 SQLite 写路径或分片，避免中央库锁竞争。
- 固定 Codex CLI 版本，做真实 Host e2e：安装、信任 hooks、调用工具、完成任务、产生 report、晋升、下个会话命中 receipt。
- 建立指标：冷/热 prompt 延迟、hook 超时率、STORAGE_BUSY 次数、候选生成率、晋升率、复用命中率、误晋升率、token 成本。

## 最小可跑通路径

如果目标是尽快证明“不是单元测试，而是 Codex 插件真的跑通”，最小闭环应是：

1. 打包新工具到 `craft-mcp.cjs`。
2. 在一个真实 Codex 会话中显式调用 `craft_self_evolution_accumulate`，输入任务摘要和 project scope。
3. 由工作区测试命令生成带 evidence_ref 的外部 report，显式调用 `craft_self_evolution_promote`。
4. 另一个新会话 prompt 中，UserPromptSubmit 或 `craft_context_open` 返回该 current 条目的 content-free receipt。
5. 模型根据 receipt 中 digest/version 调用具体 read 工具，再完成任务。
6. Stop 或显式 feedback 工具记录 confirmed/degraded/revoked。

完成这六步，才能说“插件内自进化闭环实际跑通”。当前状态只完成了第 3 步背后的状态机，尚未完成 1、2、4、5、6 的 Host 接线。

## 参考来源

- Codex Hooks 官方文档：https://learn.chatgpt.com/docs/hooks.md
- OpenAI Plugins 打包文档：https://developers.openai.com/plugins/build/plugins.md
- Codex MCP 文档：https://developers.openai.com/learn/docs-mcp
- 仓库内 ADR-0034、ADR-0039、ADR-0040
- 仓库内研究文档 `craft/docs/research/self-evolution-review-2026-10-23.md`、`craft/docs/research/self-evolution-acceptance-2026-10-20.md`
- 仓库内插件配置：`craft-marketplace/plugins/craft-context/.codex-plugin/plugin.json`、`mcp.json`、`hooks/codex-hooks.json`
