# 第一次使用 Craft CLI

在要处理的项目目录打开终端。需要 Node.js 23 或更高版本。已安装的 `craft` 如果没有 `exec` 命令，请先确认版本，别把旧版 `run` 的派发号当成会话号。

```sh
craft version
craft --help
```

源码环境已有依赖时，可以用 `node core/cli.ts` 代替 `craft`。安装和构建要求见 [README](../README.md#安装)。

## 选一种方式开始

**以前配过模型。** 先运行 `craft model list`。左边是配置 ID，右边是发给网关的模型名。例如 `magpie  group/free`，只想试用这一次：

```sh
craft exec --probe --model magpie
craft exec --model magpie "读一下 sample.txt，告诉我里面的编号"
craft chat --model magpie
```

有已登记的模型、还没选默认时，直接运行 `craft` 就能为本次对话选一个。它和 `--model` 一样，不修改默认选择。要让工作台也使用这个配置，执行 `craft model use magpie`，再回工作台刷新。旧版本只在本机回环地址保存的网关密钥可以沿用，密钥不会复制到会话或新配置。免费组由网关管理，组名不保证上游始终免费，也不代表模型一定运行在这台电脑上。

**第一次配置模型 API。** 先在当前环境配置密钥。下面的地址、模型名和环境变量名是示例，请换成自己的。不要把密钥值写在命令里。

```sh
craft provider add office --base-url https://gateway.example/v1 --model example-model --api-key-env OFFICE_MODEL_KEY
craft model list
craft model use office
craft auth status
craft exec --probe
```

默认使用 OpenAI 兼容的 Chat Completions 协议。服务商提供 Anthropic Messages 时，加 `--protocol anthropic`。不同服务商分开配置凭据。`ready: true` 说明本机有配置，并未请求模型。第一次真正发送前，确认工作目录和资料可以交给这家服务商。

**已有原生客户端。** 在交互终端执行 `craft auth login codex` 或 `craft auth login claude`，由原客户端完成登录。首次运行 `craft init` 选择相应客户端。订阅不等于 API 余额，这条路径不会把订阅令牌交给第三方。工作台里直接选原生客户端即可，不用绕道 Craft CLI。

## 问一个能核对的问题

```sh
craft exec "找出当前目录里说明如何运行测试的文件，给出原文依据。只读。"
craft sessions
```

`craft` 进入连续对话。`/new` 重新读取配置，显示当前模型与服务地址，另起会话。`/exit` 退出。在原目录用 `craft resume <会话编号> "空表测试在哪里？"` 追问，不传问题就进入交互模式。接续时带上原目标和最近回复的摘录。如果在另一个窗口换了模型，旧对话会在发送前停下。

默认只读。`craft exec --edit "修正说明里的命令"` 需要交互终端确认。直连模型可以在已有目录中新建短文本，也能提议修改已有的普通 UTF-8 文本文件（最多 256 KiB）。每次写入单独确认并回读。新建时遇到同名文件就停，修改时原文变了就拒绝旧补丁。原生客户端的编辑权限和工具由该客户端控制。管道和工作台不能用这个选项。

要核对文件本身，可以给出一个能实际检查的条件。例如说明里应该有 `npm test`：

```sh
craft exec --edit --expect-file README.md --expect "npm test" "把测试说明改成项目现在用的命令"
craft exec --edit --expect-file result.txt --expect "合计" "汇总 sample.csv，在 result.txt 中写出合计"
```

只读任务需要指定已有文件。加上 `--edit` 后也可以核对准备新建的文件，父目录要已存在。指定核对条件不会授权写入。

即使模型回复“已经改好”，Craft 也要重新读文件，找不到指定文字就报失败。这只能证明这段文字存在，不代表测试跑过。省略 `--expect-file` 时只检查回复。

脚本调用用 `craft exec --json --read-only -`。把目标写到标准输入后关闭输入流。[协议](technical/modules/cli-exec.md)说明哪些结果可以继续。

## 已有工具如何接入

- 只在其他应用中用插件：`craft init --mode provider`，再按 [MCP 接入说明](../README.md#通用-mcp)配置。已在使用独立 Agent 时无需重新初始化。
- 按需登记自己的技能：`craft source add <技能目录>`，再执行 `craft capability search "需求澄清"`。检索不等于执行或授权。
- 想同时管理多项任务：独立安装 Craft Workbench。没装 Craft CLI 也能使用已有客户端。
- 排查问题：`craft paths` 查看本机数据目录，`craft doctor` 查看状态。用 `CRAFT_DATA_DIR` 可以隔离测试与日常数据。
