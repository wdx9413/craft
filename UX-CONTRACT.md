# Craft 核心交互契约

在终端调用 `craft` 可以开始对话，脚本通过 `craft exec --json` 读取结构化结果。第一次使用先选模型服务或已安装的客户端。日常使用不要求先了解运行模式。工作台、MCP 和插件按需接入，不是开工前提。

收到回复时显示“待核对”，失败提供下一步；不要求用户翻日志判断有没有执行。原会话的目标与最近回复可以接续，权限不能接续。切换模型或目录后先核对，不能把上次资料发往新地址。见[执行协议](docs/technical/modules/cli-exec.md)。

Workbench/Desktop 的视觉、窗口与交互契约已迁到同级 `craft-workbench/UX-CONTRACT.md`；核心保留权限、确认、证据与状态一致性的业务契约。

见 [展示层拆分说明](docs/technical/modules/presentation-separation.md)。
