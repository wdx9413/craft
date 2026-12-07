# craft-datasec

独立的本地文本脱敏插件。仅包含同步 hook 和脱敏程序，不加载 Craft Context、知识、记忆、模型或 MCP 服务。当前版本 `0.2.2`。

## 处理范围

- 默认检测手机号和邮箱；身份证、银行卡、IPv4、API 密钥、密码、JWT、PEM 私钥和姓名规则默认关闭，可按需启用。
- 扫描 Java、Python、Markdown 等文本，不按源码扩展名跳过。
- 邮箱保留本地部分的首字符和完整域名，其余本地部分统一显示为 `*`；例如 `w1231321312` + `@123.com` 显示为 `w*` + `@123.com`。邮箱不创建可还原映射。
- 除邮箱外，同一会话的相同敏感值使用相同占位符；不同会话独立。凭据规则保留字段名，仅替换值。
- `Edit`、`Write`、`MultiEdit`、`NotebookEdit`、`apply_patch` 的输入可还原已知占位符，避免将占位符写入原文件。未知、截断或修改过的占位符拒绝写入。
- Bash 和远程工具参数不自动还原占位符，避免将原值意外放进命令或网络请求。
- 不注册用户消息提交 Hook，不扫描或阻断用户消息。用户消息中的内容可能直接发给模型，独立的公司 PII Hook 仍可能拦截。
- 进入 `PreToolUse` 的工具调用都会检查参数；命中敏感规则时按模式处理（见下文），避免自动改写改变请求语义。
- 只读工具（`Read`/`Grep`/`Glob`/`LS`/`WebFetch`/`WebSearch`）中出现的占位符字面量不再被阻断：文档或源码里恰好写了前缀不会误伤。
- 直接 `Read` 常见图片、Office、压缩包等格式时拒绝处理，先导出纯文本。不是 OCR 或二进制脱敏器。

## 三种模式

模式由 `~/.craft_data/settings.json` 的 `datasec.mode` 决定，`CRAFT_DATASEC_MODE` 可覆盖；读取失败回退 `silent`。

| 模式 | 工具结果 | 工具参数命中 | 用户可见性 |
| --- | --- | --- | --- |
| `silent`（默认） | 脱敏后替换 | 拒绝（deny） | 不提示 |
| `notify` | 脱敏后替换 | Claude：暂停询问；Codex：拒绝并说明 | 每次命中都提示 |
| `ask` | 脱敏后替换，并记录可复核的逐值摘要 | Claude：暂停询问；Codex：拒绝并说明 | 提示并列出命中类别 |

`ask` 与 `notify` 的命中摘要（事件、模式、规则名、计数，无内容）追加到 `<CRAFT_DATASEC_DIR>/notify-log.jsonl`。`ask` 的**工具结果**命中额外写入每条命中的 `session_hash` 与规则名 + HMAC 摘要（`hits`），供 `craft datasec review` 复核，日志中不含原值。工具参数命中发生在执行前，由宿主自己的权限提示当场决定，不进入 review。

### ask 模式的「二选一」

PostToolUse 契约没有「暂停等用户回答」的机制，所以 `ask` 在工具结果侧的现实语义是：**先按脱敏结果继续**，同时把每个命中值登记为可复核项。用户随后运行：

```sh
craft datasec review            # 列出待复核项：规则、掩码预览（如 13*******78）、会话、宿主、时间
craft datasec review --approve 0   # 放行原文：本会话后续同一值不再脱敏/拦截
craft datasec review --keep 0      # 保持脱敏：记录决定，值继续脱敏
```

- 放行只作用于「该宿主 + 该会话 + 该规则 + 该值」，写入会话目录的 `allow.jsonl`；`SessionEnd` 删除会话目录时一并失效。
- 预览来自本地加密映射，只显示首尾字符；映射已被 TTL 清理时显示「映射已清理」，此时仍可按摘要放行。
- 邮箱只做部分脱敏且不建映射，不进入 review；工具参数命中由宿主权限提示当场决定，也不进入 review。

Claude 的 PreToolUse 命中使用 `permissionDecision: "ask"`；Codex 0.174.0 尚不支持 ask，降级为 `deny` 并在原因里说明。

### Codex 侧的部署前提（重要）

Codex CLI 0.174.0 的插件 hook 受实验特性 `plugin_hooks` 控制，**默认关闭**。未开启时 Codex 只运行 `~/.codex/hooks.json` 里注册的 hook，不会执行插件自带的 `hooks/codex-hooks.json`；此时本插件在 Codex 侧不生效，工具结果不会被脱敏。启用方式：

```toml
# ~/.codex/config.toml
[features]
plugin_hooks = true
```

启用后，Codex 还会校验插件根目录的内容哈希：插件内容变化（包括重新构建 `dist/hook.mjs`）会使已存信任失效，需要在交互会话中重新确认信任。信任记录在 `~/.codex/config.toml` 的 `[hooks.state."craft-datasec@craft-marketplace:..."]`，其中 `trusted_content_hash` 是**整个插件目录**的哈希，不是单个清单文件。只检查「配置存在」不能证明 hook 已执行，请以实际会话中工具结果是否脱敏为准。

## 两端行为

| 宿主 | 工具结果的处理方式 |
| --- | --- |
| Claude Code | `PostToolUse.updatedToolOutput` 替换原结果，保留返回对象结构 |
| Codex | `PostToolUse.decision=block` 阻止原结果进入上下文和正在运行的代码模式脚本，通过 `reason` 同步返回脱敏文本 |

Codex 的此类结果是工具反馈。在代码模式中，工具 Promise 会拒绝，模型需要根据同步返回的脱敏文本继续；不进入人工复核或等待队列。Claude 侧已支持 `updatedMCPToolOutput`（2.1.296 起），本插件优先使用同时覆盖内置工具和 MCP 的 `updatedToolOutput`。

Claude 侧 hook 声明 `onFailure: "block"`：超时、启动失败或返回格式无效时按失败处理，不放行原始结果。Codex 侧暂无可用的 fail-closed 开关，超时行为由宿主决定。

Hook 通过 `hooks/craft-node.sh` 启动 Node，而不是直接写 `node`：GUI 启动的宿主可能带着空的版本管理器 shim 目录（volta/fnm/nvm）或错误版本的 Node。该 shim 按 `CRAFT_NODE_BIN` → PATH 上的 `node` → 已知安装位置探测，每次使用都重新校验 Node >= 23 并确认能读到 `dist/hook.mjs`，一日内缓存命中（缓存在 `$CLAUDE_CONFIG_DIR/craft/launcher-node`，PATH 变化或探测失败即失效重搜）；全部失败时在 stderr 给出一行明确的安装指引并退出 1。stdin 读取有 2 秒上限（`CRAFT_DATASEC_STDIN_DEADLINE_MS`，只允许缩短）：宿主写完事件后若未及时关闭管道，hook 取已到达的部分继续，不会一直挂到宿主超时——此前 `readFileSync(0)` 的阻塞读在管道不关闭时正是这个故障形态。

`SessionEnd` 会删除该宿主的会话映射与密钥；另有启动时的 7 天 TTL 清理，覆盖崩溃或强杀后未执行 SessionEnd 的会话。两者都是尽力而为，不构成安全边界。

契约依据：[Claude Code hook 文档](https://code.claude.com/docs/en/hooks#posttooluse-decision-control)、[Codex hook 文档](https://learn.chatgpt.com/docs/hooks#posttooluse)。本机环境为 Claude Code `2.1.337`、Codex CLI `0.174.0`、Node `24.21.0`、Windows 10；已做独立进程及打包后的 hook 协议回放（工具结果脱敏、PreToolUse 决策、编辑还原）。Claude 侧的真实会话验证以工具结果不出现原文为准；Codex 侧需先开启 `plugin_hooks` 并确认信任（见上），否则插件 hook 不会执行。`bin/craft-datasec-hook.ts` 会把每次调用的耗时和结果写到 `~/.craft_data/trace/hook-runtime/` 下的本地诊断日志，不包含敏感原文。

## 构建和检查

在仓库内已有 Node 开发依赖的环境中：

```sh
cd capability/craft-datasec
npm run build
npm run typecheck
npm run coverage
```

构建产物写入本插件的 `dist/hook.mjs`，只依赖 Node 标准库。运行要求 Node >=23。Windows、macOS、Linux 均可运行；Windows 下不强制 POSIX 权限（见下文）。独立版本和构建脚本不加入 Context 的运行时或发布目录；此命令不会安装插件，也不会修改宿主配置。

Claude 的本地加载入口：

```sh
claude --plugin-dir /absolute/path/to/craft/plugins/craft-datasec
```

从 Craft Marketplace 安装：

```text
/plugin install craft-datasec@craft-marketplace
```

```sh
codex plugin add craft-datasec@craft-marketplace
```

Codex 使用 `.codex-plugin/plugin.json` 和 `hooks/codex-hooks.json`。加载本地插件或分发包后须新建会话，并检查 hook 信任状态；只有配置存在不能证明 hook 已执行。不覆盖 `~/.codex/hooks.json` 或公司管理的 hook。

## 私有映射和配置

默认映射目录是 `~/.craft-datasec/<host>/<会话摘要>/`，与 `~/.craft_data` 无关。POSIX 下目录权限 `0700`，密钥和映射日志权限 `0600`；拒绝不安全权限和符号链接文件。占位符使用带会话随机密钥的 HMAC，不使用可直接枚举手机号的裸哈希。

需要还原的原值仅保存在本地映射日志，不写到 hook 消息、错误日志或构建包。映射按进程追加到加密 JSONL（每条 AES-256-GCM，AAD 绑定占位符），一次 `flush` 只追加一次并 `fsync`；不再为每个值创建文件。邮箱仅做部分脱敏，不写入映射。旧版明文 `mappings.sqlite` 在首次启动时迁移为加密日志后删除，迁移失败则保留只读兼容并在下次启动重试。

映射用于后续编辑和恢复会话。`SessionEnd` 删除该宿主的会话目录；启动时另有一次 7 天 TTL 清理。映射目录属于本机敏感数据，不能提交 Git、上传或提供给模型；该目录的权限不是针对同一用户下任意命令的沙箱。

Windows 说明：Windows 不执行 POSIX mode/uid 检查，插件不会声称目录 0600/0700 已生效；请确认 `~/.craft-datasec` 的 ACL 只允许本人（及必要的管理员）。

可由本地启动环境显式设置：

- `CRAFT_DATASEC_DIR`：独立私有映射目录。
- `CRAFT_DATASEC_MODE`：`silent`、`notify` 或 `ask`，覆盖 `settings.json` 的 `datasec.mode`；非法值回退 `silent`。
- `CRAFT_DATASEC_RULES`：受信任的本地规则 JSON 文件路径。使用后完全替换默认规则；不自动读取仓库提供的规则。
- `CRAFT_DATASEC_ENABLE_RULES`：用逗号分隔要额外启用的内置规则名，例如 `ipv4,password`；默认的 `phone,email` 保持启用。可选名称为 `identity,bank,ipv4,api_key,password,jwt,private_key,chinese_name`。当设置 `CRAFT_DATASEC_RULES` 时，以该自定义文件为准，此变量不生效。未知规则名或空值会使扫描失败并阻断。

规则是数组，每项包含 `name`、JavaScript 正则 `pattern`，以及可选的 `flags`、`group`、`enabled`。`group` 指定只替换某个捕获组，默认替换整个匹配。`email` 规则的匹配内容须是完整邮箱，会按上述方式部分脱敏；其它规则使用可还原占位符。默认规则见 `capability/craft-datasec/rules.ts`。无效规则或全部关闭不会静默放行。

规则边界：手机号允许 `+86` 前缀与 3-4-4 分组，但不允许逐位分隔，避免把 `ls -l` 的数字列或摘要中的 11 位数字误判为号码；全角数字与全角 `@` 会先折叠再匹配；单个字符串超过 8MB 直接 fail-closed。自定义正则需要避免回溯过多的表达式。

## 明确的边界

- 规则识别属于启发式方法，可能误报或漏报，不等于企业级数据防泄漏系统。
- 工具结果 hook 不会撤销已经执行的命令，也不阻止该命令自行发送网络请求。原结果也可能先进入宿主本地日志或遥测。
- 工具内部读取的文件、嵌套代码执行及工具内部再发出的请求未必经过参数检查。已有会话历史和本地附件也不受用户消息 Hook 保护。
- 不覆盖用户消息、系统提示、`CLAUDE.md`/`AGENTS.md`、附件与图片、IDE 选区、子代理提示、压缩摘要、历史消息和工具失败事件（`PostToolUseFailure` 只能追加上下文，不能替换结果）。不要据此宣称“所有模型入口均已脱敏”。
- 运行期错误返回隐藏结果并要求停止；Claude 侧已声明 `onFailure: "block"`，Codex 侧超时行为仍由宿主决定。需要逐版本做真实会话验收。
- 公司的 PII hook 独立运行，可能在本插件前就拦截；本插件不关闭、不绕过公司策略。多个 hook 同时返回 `updatedToolOutput` 时宿主不保证合并顺序，建议只保留一个改写者。
- 对结构化结果中的数字敏感值，模型看到的是字符串占位符；它不是可直接执行的等价数据集。

## 参考与验证

能力参考来自 SkillsHub `sanitize 1.0.2`：仅下载 ZIP 到临时目录，未运行安装脚本，也未将该技能安装到任何 Agent。TypeScript 实现没有分发其 Python 文件。采用检测类别、规则配置和可逆占位符的思路；不沿用其源码扩展名白名单或临时文件路径替换。

Voyager 的生产包可读配置用于对照输入限制和规则类别；其核心 Python 经 PyArmor 保护，未读取内部实现，也未声明复用其内部代码。不接入其本地模型、影子工作区或异步复核流程。

验证包含各检测类别、JSON 嵌套结果、数字敏感值、重叠规则、凭据字段保留、占位符幂等与伪造占位符、编辑还原、会话隔离、并发首次启动、私有权限、旧库迁移、加密日志损坏、进程错误、三种模式以及双端打包回放。覆盖率门槛为新增生产代码行、分支、函数均 100%；真实宿主与公司 PII hook 联合验收另行验证。

### 性能实测

2026-12-05，Windows 10 / NTFS、Node 24.21.0，默认两类规则（phone、email）。映射存储已从「每值一个文件」改为「每进程一次追加」，下表为实测：

| 场景 | 结果 |
| --- | --- |
| 1000 个不同值 flush（旧：每值一个临时目录+硬链接） | 5636ms，必然打穿 10s hook 超时 |
| 1000 个不同值 flush（现：单文件追加 + fsync） | 185ms |
| 100KB 无 `@` 文本扫描 | <1s（email 规则按 `@` 预判跳过） |
| 50KB 无 `@` 文本扫描（旧的正则） | 5499ms，超线性 |

主要成本是进程启动与 `fsync`。重复值在单次调用中缓存；不同进程并发写同一会话时各自追加独立日志，读取时取第一条通过认证的记录。
