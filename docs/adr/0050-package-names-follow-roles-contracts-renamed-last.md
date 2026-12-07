# ADR-0050：包名跟随角色，角色先固定为 contracts，改名最后落地

状态：Accepted

`craft-common-base` 的名字是位置隐喻而不是角色，因此它的边界一直没有被定义清楚，杂物持续被塞进去。决定：**该包的角色是 L1 契约层——协议、校验、确定性原语，零 I/O**；目标包名是 `craft-common-contracts`；但**改名最后落地，不先落地**。

理由是一条可直接检查的事实：今天的 `craft-common-base` 并不是零 I/O。它包含 `workflow.ts`（`spawnSync`、`node:fs`、`node:path`，`runStep` 会真的起子进程、读文件）和 `embedding-retrieval.ts`（`node:sqlite` 的 `DatabaseSync` 加 `fetch`），并且有 9 个文件 `import type` 自 `craft-common-store-local`（8 个只为 `JsonObject`，`capability-protocol.ts` 同时取 `JsonObject` 与 `ContextReadRef`）。在这样一个包里先把名字改成 "contracts"，等于发布一个名字在说谎的包，并为一个零行为变化付出六仓同步改 pin、重发、改文档的代价。所以顺序是**先让内容配得上名字，再改名**。

改名的两个触发条件，缺一不可：第一，`JsonObject` 与 `ContextReadRef` 下沉到契约/存储端口叶子包，消除 `base → store-local` 这条类型边；第二，`workflow.ts` 与 `embedding-retrieval.ts` 移出到允许做 I/O 的包。过渡期的硬规则：在 `package.json` 的 `description` 与 README 里把角色固定为 contracts，且**不再向 `base` 增加任何 I/O**；新增共享代码必须先满足"两个以上能力使用 + 稳定 + 技术中立"。

可检查后果：`audit:package-graph` 的 R1 条目（`common-imports-store-adapter`，base 9 个文件、log 4 个文件）在内容迁移前只减不增；改名作为独立的一次 breaking 发布，前置条件是 R1 对 `craft-common-base` 归零，而不是按日期触发。角色命名规则固定为 `craft-common-<角色>`，角色取自 `ontology` / `contracts` / `store` / `store-<backend>` / `log` 五个，不再新增位置隐喻名（如 `base`、`core`、`common`）。
