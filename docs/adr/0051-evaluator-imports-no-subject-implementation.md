# ADR-0051：评测器不 import 被测实现，被测对象由所有者以 npm 包供给

状态：Accepted（已实施）

> **实施记录（2026-12-07）**：`craft-eval/src` 的 `@craft/capability-*` import 已归零，`craft-eval` 的 `@craft/*` 运行时依赖已清空。Craft 专属的一致性套件（`suite.ts`、`eval-cases.ts`、`paired-value-runs.ts`、`craft-service-shim.ts`、`craft-service-interface.ts`，共 2016 行）搬入 `craft/eval-conformance/`；`craft-eval` 保留通用引擎（suite/case 模型、执行、判分、统计、报告）并通过 package `exports` 子路径暴露给 `craft`。`craft` 的 `eval:*` 入口与 `scripts/dev/load-env.ts` 已同批改指新位置；`craft-eval` 的 `craft-common-log` 与 `craft-common-ontology` 幻影依赖已删除，`package-graph` baseline 已收紧一条。
>
> 仍待完成：把 `eval-conformance/` 的 9 处能力实现调用改为 `SubjectAdapter.observe` 注入（当前它们在 `craft` 侧直接 import 能力实现——这在所有者仓库内合法，但离 ADR 设想的"评测器不认识被测实现"还有一步）。该步骤需要 `craft` 侧先具备 `KnowledgeRelationKernel` 的 `neighbors`/`retract` 等操作，属能力补齐而非文件搬移。

`craft-eval` 必须解耦：**评测引擎不得 import 任何能力包的具体实现**。被测对象由它的所有者（`craft`）以 npm 包装配，作为 subject / 端口交给引擎执行。评测器只负责运行、判分、比较、证据与报告——这正是 [dependency-design.md](../architecture/dependency-design.md) 里"评测器依赖被测实现，让独立评测在结构上不成立"那条缺陷的修复。

这里的"不直接依赖"取严格读法：不是"改用公开导出、别走深层子路径"那么窄。较窄的读法（只把 `@craft/capability-*/...` 深层子路径换成公开导出）虽然也能让编译通过，但评测引擎仍然在编译期认识 `KnowledgeContribution`、`ExperienceLedgerKernel`、`TokenVault` 这些被测内部类型，被测对象一改内部结构评测器就得跟着改，"独立评测"仍然不成立。下面的搬移同时满足两种读法。

事实基础：`craft-eval/src/suite.ts`（940 行）在 16–25 行直接 import 九个能力实现符号（`KnowledgeRelationKernel`、`KnowledgeContribution`、`ExperienceContribution`、`activeProcedure`、`ExperienceDeduplicationKernel`、`ExperienceLedgerKernel`、`memoryDecayWeight`、`DEFAULT_RULES`、`TokenVault`）；`@craft/capability-*` 只出现在 `suite.ts`、`model-gateway.ts`、`model-egress-security.ts` 三处，后两者只用 `@craft/capability-datasec/rules`。`craft` 目前通过 `node node_modules/craft-eval/dist/src/suite.js` 调用这套 suite。

决定：把**Craft 专属的一致性套件**从引擎搬进 `craft` 的树里——`suite.ts`、`eval-cases.ts`（755 行）、`craft-service-shim.ts`、`craft-service-interface.ts` 以及 Craft 专属用例，作为 conformance pack，由现有 `eval:*` 脚本调用；`craft-eval` 只保留与具体被测对象无关的通用引擎（suite/case 模型、执行、判分、统计、报告）。`DEFAULT_RULES`/`Sanitizer` 这两个 datasec 用例**单独决定**：只有两个调用点，不为此新造共享包。

可检查后果与必须的后续项（记录在此，不在本轮执行）：`craft-eval/src` 不再出现 `@craft/capability-*`，`audit:package-graph` 对 `craft-eval` 的能力依赖边归零；`craft-eval` 的 `package.json` 删掉幻影依赖 `craft-common-log`（声明了但源码 0 处导入），删依赖是独立一步；`craft/scripts/dev/load-env.ts:12` 仍写着旧路径 `capability/craft-eval/suite.ts`、`eval:*` 脚本仍指向 `node_modules/craft-eval/dist/src/suite.js`，搬移后二者都要改，属于搬移的同批改动；`settings.ts` 用的是 `craftPaths`/`atomicPrivateJson`/`ensureLayout`，看起来是 `craft` 的 schema 而不是评测引擎的，搬移时一并判定归属。**本轮不改任何 `package.json`**：本地 Verdaccio（127.0.0.1:4873）未运行且 `craft-eval` 用 `package-lock.json`，此时改 manifest 无法锁定，只会留下不一致的依赖树；依赖删除等 registry 可用时再执行。`craft` 对包含文件强制 100% 覆盖率，而该 suite runner 目前没有单测，搬入时可能需要显式 exclude，需在覆盖率门禁清单里确认。
