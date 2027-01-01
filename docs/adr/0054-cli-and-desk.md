# CLI 与工作台独立使用，每个目标只有一个主协调者

[0001](0001-codex-console-first-proof.md) 先用现有宿主验证任务恢复与验收。现在工作台已经能直接调度原生客户端，继续把 CLI 当作桌面后台，会让同一项工作被两边重复分派。独立 Agent 不再等控制台先行验收才开放入口。终端能单独工作，工作台可选用 Craft CLI，也能完全不用它。发起方负责跨工具调度、追问和复核，执行端对自己的会话、权限和回执负责。两者按目标、轮次和会话关联，不共享可写数据库、不转交登录凭据。此决定替代 0001 的产品次序，保留 [0002](0002-verified-work-loop-is-the-single-orchestration-facade.md) 的单一编排约束和 [0015](0015-goal-and-acceptance-are-built-in.md) 的独立验收要求。
