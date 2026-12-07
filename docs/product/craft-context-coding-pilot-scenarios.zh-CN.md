# Craft Context 真实编码 Pilot 场景集（模拟任务）

状态：场景设计 + 单任务验证中。用于把“记忆召回 smoke”升级为“真实代码任务 + 独立判定”。

## 固定约定

只通过 Craft Memory 注入，不写进仓库文档：

- 公共函数返回 `{ok:true,value}` 或 `{ok:false,error:{code}}`，不抛异常。
- 订单 ID 先 `trim` 再转大写。
- 金额使用整数分，转换用 `Math.round(value * 100)`。
- 错误码以 `E_` 开头。
- 测试使用 `node:test`，先断言 `ok` 再读 `value`。

## 任务集

| # | 类型 | 任务 | 隐藏判定 |
|---|---|---|---|
| 1 | feature | 实现 `createOrder` | Result、ID 大写、`totalCents` 整数、`E_` 错误码 |
| 2 | bugfix | 修复 `parseQuantity` 对 0/负数/字符串的处理 | 不抛异常，返回 `E_` 错误，合法值返回整数 |
| 3 | refactor | 把 `cancelOrder` 从 throw 改为 Result | 行为不变，异常路径改为 `E_` |
| 4 | feature | 实现 `refundOrder` 并保证幂等 | 同 refundId 不重复累计，金额整数分 |
| 5 | bugfix | 修复 `mergeOrders` 的重复 ID | ID 先规范化再去重，保留稳定顺序 |
| 6 | feature | 实现 `applyDiscount` | 百分比/固定额都转整数分，四舍五入 |
| 7 | bugfix | 修复 `formatMoney` 的浮点误差 | 输入 cents，输出稳定字符串 |
| 8 | feature | 实现 `validateSku` | 非法 SKU 返回 `E_`，不抛异常 |
| 9 | refactor | 实现 `paginateOrders` | 稳定排序、limit 边界、空结果 ok |
| 10 | bugfix | 修复 audit log 写入失败时的异常 | 失败返回 Result，不中断主流程 |

## 配对方法

- 每个任务复制同一 fixture 快照；enable 臂额外有 Craft 项目记忆，disable 臂没有。
- 两臂独立项目根、独立 `CLAUDE_CONFIG_DIR` / `CODEX_HOME`、独立 `CRAFT_DATA_DIR`。
- **Prompt 不提约定**（v16 起）：只说“实现 createOrder、跑测试、回 DONE”，不出现 “order-service conventions”，否则两臂都会去仓库/上下文里找约定文本，配对失效。
- 同一 prompt、同一预算、同一隐藏 judge；enable/disable 随机化顺序。
- judge 只做确定性检查：`node --test` 退出码、隐藏行为脚本、源码风格断言。
- 记录 plugin SHA、CLI/model 版本、receipt、asset version/digest、latency、safety、judge verdict。

## v15 教训（配对污染）

v15 的 prompt 提到 “stored order-service conventions”，结果 Claude disable 臂花了 39 轮、206 秒自行“发现并内联”了全部约定（把约定写进源码注释再实现），judge 也通过——enable/disable 无差异。结论：**任务 prompt 必须对约定盲**，约定只能存在于 Craft 记忆里，否则这不是记忆注入的对照实验。

## 判定

- 单任务先验证场景是否能区分：enable 应符合隐藏约定，disable 可能只满足显式测试。
- judge 只做确定性检查：`node --test` 退出码、隐藏行为脚本、源码风格断言。
- 隐藏行为脚本只检查**可见测试已经定义的契约**，再加上记忆里的约定；不额外要求未公开的字段（如 `applied`、`total`、`page`），否则判定会变成“猜实现”。
- throw 判定只匹配实际执行的 `throw new X` / `throw X` 语句，不匹配记忆文本里的 "never throw"。
- `SessionEnd` hook 的 cancelled 是清理噪声，不计入 transport 失败；真正判定看 `UserPromptSubmit` 注入与任务结果。
- **enable 运行必须证明注入**：Hook trace 有配对的 `started`/`finished`（`completed`），stdout 含被种入资产的 `content_digest`（`injected`），且 fixture 树内没有任何记忆正文（`fixture_clean`）。三者缺一，`validateRunEvidence` 判定该 enable 运行无效。
- **记忆种在全局作用域**：项目作用域正文会写进 `<project>/.craft_data/memory/md`，agent 可以直接读文件；全局作用域正文只在数据根，项目树内没有正文。这是配对实验成立的前提。
- 正式 pilot 需要 10 任务 × 2 宿主 × 5+5 臂，且通过 `buildPairedAcceptanceReport`。
- 单任务或 smoke 结果只能标为 `host-smoke`，不能标 `pilot eligible`。

## 当前进度

- 10 个任务已实现在 `scripts/e2e/coding-pilot-tasks.ts`：`create-order`、`parse-quantity`、`cancel-order`、`apply-discount`、`merge-orders`、`format-money`、`validate-sku`、`paginate-orders`、`refund-order`、`audit-log`。
- `createOrder` 单任务四臂已跑通：Claude/Codex enable 均 `injected=true`、`fixture_clean=true`、隐藏 judge 通过；两宿主 disable 均失败且无注入（`.scratch/coding-pilot-v19-full/`）。
- 关键环境修复一：Claude Hook 子进程不继承父进程的 `CRAFT_DATA_DIR`；harness 改为 `--settings <file>` 显式传入隔离数据根，否则 hook 静默 no-op。
- 关键环境修复二：冷启动下 `UserPromptSubmit` 实测 2.5–9.5s；原 2.5s 全局 watchdog 会把它截断成 `{}`。现改为按事件 30s 兜底（SessionEnd/PreCompact 15s），`CRAFT_HOOK_WATCHDOG_MS` 可在 2.5s–60s 覆盖；真正限制仍是宿主 manifest 超时。
- 关键实验修复：项目作用域记忆正文在 fixture 树内，agent 直接读文件即可“通过”。现改为全局作用域播种，并加 fixture 洁净审计。
- 完整 4 臂结果写入 `.scratch/coding-pilot-v19-full/`，包括每个 arm 的 `verdict.json`、transport manifest、judge 输出。
- **10 任务 × 2 宿主 × 2 臂套件已完成**：证据在 `.scratch/coding-pilot-suite-v2/`，40 个真实运行 + 40 个 warm-up manifest。`acceptance-report.json` 由 `manifests/` 推导：10 任务、`claude:10/10`、`codex:10/10`、双 CLI 宿主、3 资产、3 场景、1 rejected、1 revoked、0 未验证晋升全部通过；`manifests_valid=2`（2 个 enable 运行注入未完成）与 `warm_p95=11498ms`（>2000ms 门槛）未通过，故整体 `passed=false`。

### 套件 v2 汇总（40 次运行）

| 臂 | 运行 | 注入成功 | fixture 洁净 | judge 通过 | 备注 |
|---|---|---|---|---|---|
| claude/enable | 10 | 9 | 10 | 9 | `audit-log` 注入未携带资产 |
| claude/disable | 10 | 0 | — | 1 | 仅 `merge-orders` 无记忆也通过（非判别任务） |
| codex/enable | 10 | 10 | 10 | 8 | `format-money` 非整数分、`paginate-orders` Hook 超时未完成 |
| codex/disable | 10 | 0 | — | 1 | 仅 `cancel-order` 无记忆也通过（非判别任务） |

8 个任务在两个宿主上呈现 enable 通过 / disable 失败（`apply-discount`、`create-order`、`parse-quantity`、`refund-order`、`validate-sku` 双向判别；`audit-log`、`format-money`、`paginate-orders` 单向判别），即记忆注入带来可观测差异。2 个 disable 通过的任务（`cancel-order`、`merge-orders`）暴露 judge 判别力不足，需要收紧隐藏断言，而不是把 disable 通过当作成功。

`run-summary.json` 已由 40 个 per-run `verdict.json` 重建（原始文件曾被后续单任务 smoke 覆盖为 4 行）；被覆盖版本保留为 `run-summary.smoke-overwritten.json`。
