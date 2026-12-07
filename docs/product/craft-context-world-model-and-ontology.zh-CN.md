# Craft Context 世界模型、核心本体与开放场景

状态：核心类型、关系与召回门禁已部分实现（World entity/relation active 状态会过滤 routeable recall）；完整 Page/Surface/Instance 覆盖仍为设计。当前状态以 [Craft Context 自进化当前状态与文档对账](craft-context-self-evolution-status.zh-CN.md) 为准。

## 1. 结论

“用手机或电脑 → 应用 → 系统/产品”这个方向是对的，但不能做成一条包含链。更准确的模型是类型化图：

```text
Device --runs--> Device Runtime --hosts--> ApplicationInstance
Application --accesses--> System
Product --realized_by--> System
System --exposes--> AccessSurface --contains--> Page / Endpoint
AccessSurface --accessed_via--> Application
Procedure / Acceptance / Diagnostic --applies_to--> System / Surface / Device Runtime
Knowledge / Decision / Note --about--> World entity
```

关键结论：

- **通用世界本体内置，但只内置稳定类型、关系、身份、scope 和生命周期规则。**
- **场景持续发现**，场景是检索和适用性维度，不是 World 实体，也不是数据主键。
- **Browser 是 Application，不是 Product/System。**
- **URL 是 locator，不是 Page 身份。**
- **一个 Application 可以访问多个 System；一个 System 可以有 Web、API、移动端等多个 Access Surface。**
- **Application 不能替代 System；地址集合也不能直接替代 Surface/Page。**

## 2. 为什么需要世界模型

没有世界模型时，Knowledge、Memory、Experience、Notes 只能靠文本和场景标签关联，容易出现：

- 把 Chrome 当成“产品”，把某个页面地址当成“系统”；
- 同一 URL 在不同 tenant、角色、环境中被错误合并；
- 一台机器上的路径被当成另一台机器的知识；
- 浏览器操作手册、验收脚本、排障脚本都混成一段 statement；
- 决策、事实、操作流程和审批混用同一个 `decision` 词；
- 场景越加越多，却仍无法回答“这条经验到底适用于哪个系统/页面/设备”。

世界模型要解决的是**主体和关系**，不是替代 Knowledge/Experience 的正文，也不是做一个通用推理机。

## 3. 分层：核心本体、场景、实例、适配器

### 3.1 Core World Ontology（内置、版本化）

只放稳定结构和约束，例如：

- 实体类型：`Device`、`Device Runtime`、`Application`、`ApplicationInstance`、`System`、`Product`（可选）、`AccessSurface`、`Page`、`Endpoint`、`Artifact`、`Procedure`、`Assertion`、`Evidence`；
- 关系类型：`runs_on`、`hosts`、`accesses`、`realized_by`、`exposes`、`contains`、`accessed_via`、`applies_to`、`uses`、`verified_by`、`evidenced_by`、`about`、`supersedes`、`derived_from`、`scoped_to`、`same_as`；
- 身份、scope、有效期、证据和冲突规则。

核心本体应随 Craft release 版本化，不能由某次任务中的模型输出直接改写。新增核心类型或关系需要版本化变更、评审和回滚路径；业务场景不进入核心本体。

### 3.2 Scenario Taxonomy（开放、持续发现）

场景是任务/适用性分类，不是 World 实体。继续复用现有 Knowledge/Experience Scenario Catalog 的两层、候选、冲突、合并/拆分、退出机制。

场景描述符应基于结构化 selector：

```json
{
  "key": "product.web.acceptance",
  "asset_kind_hint": "acceptance",
  "selectors": {
    "tool_family": ["browser"],
    "artifact_kind": ["script", "dom"],
    "verifier_kind": ["page_assertion", "api_side_check"],
    "runtime_kind": ["staging", "production"]
  },
  "applies_when": "对某个 Web Surface 执行可复核的页面验收",
  "excludes": "只读页面说明或没有独立断言的点击操作"
}
```

`keyword` 只能作为低权重提示，不能单独决定分类。无法匹配时进入 `unclassified` 或 `needs_review`，不能强制塞进 Knowledge。

### 3.3 Instance Registry（观察 + 确认）

具体设备、应用实例、系统、Surface、Page 和脚本按使用逐步发现：

- 自动观察只写 `observed`；
- 稳定的设备/系统/Surface 身份需要用户确认或独立证据；
- 合并实体必须通过显式 `same_as` 和证据，不能仅凭名称/URL 相似；
- ID 使用稳定属性摘要，不使用原始 URL、账号、token、客户名或路径。

### 3.4 Adapters（可选提示）

coding、office、browser 等 adapter 只提高抽取精度，不是捕获门禁。没有匹配 adapter 的内容仍可按 `asset_kind` 提取并走 `general`/`unclassified` 路径。

## 4. World 实体

| 实体 | 定义 | 关键属性 |
| --- | --- | --- |
| `Device` | 物理或虚拟机器 | `device_class`、名称、位置、健康、别名 |
| `Device Runtime` | 设备上的运行条件 | OS、runtime、network、tenant、account、workspace |
| `Application` | 软件客户端或工具 | vendor、name、version、支持的访问方式 |
| `ApplicationInstance` | 设备上的具体安装/Profile | device、runtime、profile、account、version |
| `System` | 逻辑业务/技术系统 | owner、边界、版本、环境、kind |
| `SystemConnection` | System 在项目/租户/设备下的连接配置身份 | system、tenant/project scope、access surface；凭据只存外部引用，不进入 ID 或正文 |
| `Product` | 产品边界，可选 | owner、产品族、包含的 System |
| `AccessSurface` | 访问系统的一类稳定接口 | web/mobile/desktop/api/cli/ssh、origin group、route family、auth realm |
| `Page` | Web/UI 上的具体页面 | surface、route pattern、tenant、role、view state、app shell version |
| `Endpoint` | API/CLI/SSH 的具体入口 | surface、method/path、runtime、version |
| `Artifact` | 脚本、截图、DOM、测试报告、文档 | kind、digest、runtime、entrypoint、permissions |
| `Procedure` | 可复用操作序列 | owner、steps、preconditions、verification、artifact refs |
| `Assertion` | 可复核断言 | target、selector/condition、expected state |
| `Evidence` | 观察或验证证据 | source、digest、scope、outcome |

第一版建议只实现 `Device`、`Device Runtime`、`Application`、`ApplicationInstance`、`System`、`AccessSurface`、`Page`、`Artifact`、`Procedure` 九类核心对象；`Product` 和 `Endpoint` 可以先用属性或可选实体表达，避免过度建模。

## 5. 关系与约束

```text
Device --runs_on--> Device Runtime
Device Runtime --hosts--> ApplicationInstance
ApplicationInstance --instance_of--> Application
Application --accesses--> System
Product --realized_by--> System
System --exposes--> AccessSurface
AccessSurface --contains--> Page
AccessSurface --contains--> Endpoint
Page --accessed_via--> ApplicationInstance
Procedure --applies_to--> System | AccessSurface | Page | Device Runtime
Procedure --uses--> Artifact
Procedure --verified_by--> Assertion
Acceptance --asserts--> Page | Endpoint | System
Knowledge / Decision / Note --about--> Device | Device Runtime | Application | System | Surface | Page
```

必须保持的不变量：

- `Application` 和 `System` 是不同实体；一个应用可以访问多个系统。
- `Product` 和 `System` 是不同层级；一个产品可由多个系统实现。
- `Page` 至少由 `surface + route pattern + tenant + role + view state` 识别；原始 URL 只是 observed locator。
- `ApplicationInstance` 绑定设备/环境和 profile；浏览器本身不能被当作产品。
- `System` 可以有全局身份，但 system connection、tenant、账号和凭据必须项目/用户/设备作用域。
- `SystemConnection` 不能使用 global scope；其身份至少包含 system 与 tenant/project，token、cookie、密码、私钥等凭据字段会被拒绝。
- `Notes` 只能描述 World 主体，不能承载 procedure、acceptance 或 script 正文。
- `Evidence` 和 `Assertion` 必须能追溯来源；页面自报“成功”不能单独作为独立验收。

## 6. ID 与 scope 规则

### 6.1 ID

建议的稳定形态：

```text
device:<stable-hash>
device_runtime:<device-id>:<os/runtime/tenant-hash>
application:<vendor>:<name>@<major>
application_instance:<device-id>:<profile-hash>
system:<owner>:<system-key>
product:<owner>:<product-key>            # 可选
surface:web:<hash(origin-group + route-family + auth-realm)>
surface:api:<hash(endpoint-family)>
page:<hash(surface + route-pattern + tenant + role + view-state)>
artifact:sha256:<digest>
```

不要在 ID 中使用原始 URL、查询参数、session、token、账号、客户名或绝对路径。URL、路径和账号保存为可脱敏属性或引用。

实现会按实体种类校验稳定身份字段：`Device Runtime` 需要 device，`ApplicationInstance` 需要 application 与 runtime，`Surface` 需要 system、protocol 和 origin/route/endpoint family，`Page` 需要 surface、route pattern、tenant、role 与 view state，`Endpoint` 需要 surface 与 path/endpoint family。未知种类进入 `needs_review`，不会静默变成事实。

World 实体和关系都带版本和历史，可显式撤销与恢复；撤销和回滚都需要证据引用，历史不会被删除。

### 6.2 Scope

每个实体和资产都带 `scope_envelope`：

```json
{
  "visibility": "device|user|project|global",
  "project_ids": ["project:..."],
  "user_id": "user:...",
  "device_ids": ["device:..."],
  "tenant_id": "tenant:..."
}
```

默认：

- `Device`、`ApplicationInstance`：user/device scope；
- `Device Runtime`、`SystemConnection`：project + device/user scope；
- `System`、`Product`：可有稳定的全局身份，但连接和凭据不全局；
- `AccessSurface`、`Page`：项目默认；
- `Procedure`、`Acceptance`、`Diagnostic`：项目默认，跨项目需证据和脱敏；
- `Knowledge`：项目默认，全局需权威来源或跨项目证据；
- `Note`：设备/项目/用户 scope，按 subject 决定。

## 7. Knowledge / Memory / Experience / Notes 的挂接

| 资产 | 挂接方式 | 不承载 |
| --- | --- | --- |
| Knowledge | `about` Device/Device Runtime/Application/System/Surface/Page；Decision 带 owner、effective_at、supersedes | 操作步骤、临时状态 |
| Memory | `about` User/Project/Session/ApplicationInstance；偏好、临时约束 | 项目规范、全局真相 |
| Experience | `applies_to` System/Surface/Device Runtime；`uses` Artifact；`verified_by` Assertion/Evidence | 单纯环境说明、未经证实的决定 |
| Notes | `describes` Device/Device Runtime/ApplicationInstance/Surface/Page/Directory/File/Network | 流程、验收步骤、脚本正文、决策 |
| Project Brain | `has` Goal/Decision/Material/Outcome/Experience；通过 ref 指向世界实体 | 世界实体的正文复制 |
| Web Operation | 作为 Observation/Evidence，记录 URL、host、operation、receipt | Page/System 的稳定身份 |
| Browser Driving | Surface、Script、Assertion、Receipt 的实现基础 | Product/System 身份 |

### 7.1 Notes 的可扩展边界

Notes 的 `subject_type` 可以扩展，但语义不变：**短环境说明，不是操作手册**。

建议 v1 支持：

- `device`：机器角色、用途、位置、健康；
- `directory`：目录用途、仓库/工作区、版本；
- `file`：文件用途、稳定性、版本；
- `device_runtime`：OS、运行时、网络、tenant、workspace；
- `application_instance`：浏览器 Profile、账号、扩展、版本；
- `surface`：origin group、登录域、tenant 切换、环境入口；
- `page`：页面用途、owner、稳定 route pattern；
- `network`：机器之间的网络/拓扑说明（可作为可选类型）。

不要把 `procedure`、`acceptance`、`diagnostic`、`script`、`decision` 作为 Notes subject；它们分别属于 Experience、Knowledge 或治理记录。

示例：

```text
Note(application_instance, chrome-profile-a):
  这台笔记本上的 Chrome Profile A 使用 staging 租户；默认打开 admin.example.com。

Note(device_runtime, prod-01):
  Linux 22.04；运行 billing-api；位于内网 A；日志目录 /srv/logs。

Note(page, /admin/orders):
  订单审批列表页；owner 是 sales-ops；只在 tenant=acme 下可见。

不是 Notes:
  “点击发布 → 输入 token → 点击确认”                 # Experience Procedure
  “订单审批验收脚本期望 status=approved”               # Acceptance
  “采用人工审批而不是自动审批”                         # Knowledge Decision
```

## 8. 四类目标内容的完整建模

### 8.1 已确认的项目/产品决策

```text
Project --has--> Decision(knowledge)
Decision --about--> System/Product
Decision --supersedes--> previous Decision
Decision --evidenced_by--> ADR/PRD/issue/meeting evidence
```

字段：`title`、`rationale_digest`、`chosen_ref`、`excluded_refs`、`owner`、`effective_at`、`status`、`supersedes`。

`project_decision` 是项目控制记录；Knowledge `decision` 是带来源和适用范围的语义资产。两者用引用关联，不双写正文。

### 8.2 浏览器页面操作手册

```text
Procedure --applies_to--> Surface(web)
Procedure --contains--> steps (action + expected state)
Procedure --uses--> Artifact(optional screenshots/DOM digests)
Procedure --verified_by--> Evidence
```

字段：URL/系统、角色/权限、前置条件、动作、locator、期望状态、失败恢复、完成标准、适用范围。`browser_ops` 只是检索标签，不是实体。

### 8.3 页面/产品验收能力与脚本

```text
Acceptance --asserts--> Page/Endpoint
Acceptance --uses--> ScriptArtifact
ScriptArtifact --verified_by--> TestEvidence
ScriptArtifact --produced--> Receipt
```

脚本保存 `digest`、语言/运行时、entrypoint、args、输入/fixture、期望输出、副作用、权限、测试证据和回滚。默认不可执行；执行由 Host 在明确授权下完成。

### 8.4 单机/多机排障手册与诊断脚本

```text
DiagnosticProcedure --applies_to--> System/Device Runtime/Device set
DiagnosticProcedure --uses--> ScriptArtifact
Notes --describes--> Device/Device Runtime/Network
Knowledge --about--> System/Device Runtime
Evidence --observed_on--> Device/Device Runtime
```

症状、检查、期望信号、修复和回滚进入 Diagnostic；机器/网络/目录说明进入 Notes；根因事实进入 Knowledge；脚本进入 Artifact。多机拓扑默认项目 scope，不自动全局化。

## 9. 通用捕获管线

输入是结构化的 `TaskTrace`，不是一段 prompt：

```json
{
  "goal": "bounded task goal",
  "source_kind": "user_statement|document|tool_trace|failure|approval",
  "steps": [
    {
      "kind": "tool|command|ui_action|edit",
      "name": "tool family",
      "input_digest": "sha256:...",
      "outcome": "passed|failed|unknown",
      "artifact_refs": []
    }
  ],
  "artifacts": [
    {
      "kind": "script|screenshot|dom|diff|test_report|document",
      "ref": "artifact:sha256:...",
      "digest": "sha256:...",
      "runtime": "optional",
      "entrypoint": "optional"
    }
  ],
  "verifier": {
    "kind": "test|command|page_assertion|human_review|external",
    "outcome": "passed|failed|unknown",
    "evidence_ref": "optional"
  },
  "user_corrections": [],
  "approvals": [],
  "scope": {},
  "session_id": "required at Host boundary",
  "task_id": "required at Host boundary"
}
```

处理顺序：

1. 从 trace 抽取 World 实体候选和 `subject_refs`；
2. 由 `asset_kind` 决定正文 owner；
3. 用结构化 selector 匹配 scenario；
4. 绑定 evidence、scope、source 和版本；
5. 进入 owner 的写入/评审门槛；
6. 未知或歧义进入 `needs_review`，不静默落 Knowledge。

不写死提示词：

- 分类依据是工具、artifact、verifier、文件、UI action、命令和环境结构；
- 模型可以提出 entity/relation/scenario 候选，但必须引用 trace/evidence；
- keyword 只作提示，不能单独决定持久化；
- 新场景通过配置/API 注册，不需要改核心代码；
- 新 adapter 只是候选，不是捕获门禁。

## 10. 生命周期与晋级

### 10.1 World 实体

```text
observed → candidate → confirmed → active → stale → revoked/merged
```

自动观察只创建 `observed`；设备/系统/Surface 身份需要确认；合并需要 `same_as` 和证据。

### 10.2 可复用资产

```text
candidate → project_current → project_confirmed
          → global_candidate → global_canary → global_current
          → degraded / revoked
```

Knowledge 走来源/评审/有效期；Experience 走独立验证、Shadow、Held-out、Signoff、Canary；脚本还要有 digest、权限、sandbox、测试证据；Notes 走人工确认/撤销，不做 eval-based global promotion。

### 10.3 场景

```text
candidate → active → conflicted / retired
```

场景可以持续发现、合并、拆分和退出；旧证据不自动算入新场景。

## 11. Craft Context 理想态

### 任务开始

- 读取当前 project scope 的最小充分上下文；
- 只注入有来源、未过期、与当前 World 主体相关的 Knowledge/Memory/Experience ref；
- 显示 device/runtime/application/system/surface/page 的 scope，不隐式跨项目；
- 不把完整正文塞入 Hook；正文按 ref 读取。

### 任务过程

- 记录结构化 tool/command/UI/diff/test 信号；
- 不把原始 transcript 或工具原始输出长期保存；
- 识别当前 World 主体和候选 asset kind；
- 记录 verification / failure / user correction。

### 任务结束

- 从 TaskTrace 抽取候选；
- 生成 Decision、Procedure、Acceptance、Diagnostic、Note 或 Script Artifact；
- 绑定 evidence、scope、source 和版本；
- 未知内容进入 review，不自动发布。

### 复用与反馈

- 后续任务按 project + World subject + scenario 检索；
- 只返回 content-free receipt；
- 使用后绑定 receipt/asset ref 记录 confirmed/degraded/revoked；
- 跨项目晋级需独立项目证据、脱敏、held-out 和审批。

## 12. 覆盖策略

不追求“枚举所有 AI 场景”。固定的是：

- World 实体类型和关系；
- asset kind；
- scope、evidence、lifecycle；
- 身份与安全不变量。

开放的是：

- scenario key、父子关系、适用/排除边界；
- adapter；
- 具体设备、应用、系统、Surface、Page 和脚本实例。

覆盖指标应是：

- 实体/关系覆盖率；
- asset kind 召回与误路由率；
- unknown/needs_review 比率；
- 同类内容同义表述稳定性；
- 复用命中率、误用率、跨项目泄漏率；
- 真实任务效果，而不是场景数量。

## 13. 非目标

- 不把世界模型做成通用推理机；
- 不把模型总结直接写成事实或决策；
- 不枚举所有业务场景或写死业务提示词；
- 不让 Notes 承载操作流程、验收步骤或脚本正文；
- 不让 Browser 变成 Product/System；
- 不把 URL 当 Page 身份；
- 不自动修改 Core Policy、权限或认证边界；
- 不把多机拓扑、租户或凭据自动全局化。

## 14. 待 grill 的决策

1. **Product 是否第一版一等实体**：推荐先保留可选 Product，主要用 `System.kind=product`，等出现一产品多系统时再提升。
2. **Notes 扩展边界**：推荐支持 device/directory/file/device_runtime/application_instance/surface/page/network；`system/product` 用 Knowledge/Registry，不放入 Notes。
3. **Browser 建模**：推荐 `Application` + `ApplicationInstance`；Web 产品用 `System` + `AccessSurface(web)` + `Page`。
4. **Page 身份**：推荐 `surface + route pattern + tenant + role + view state + app shell version`；原始 URL 只做 locator。
5. **核心本体演进**：推荐核心类型/关系人工版本化；场景和 adapter 自动/半自动发现但不能改 Core Policy。
6. **脚本归属**：推荐 Script Artifact 作为 Experience/Procedure 的受治理附件，不新建第五个正文库。
7. **全局晋级**：沿用 3 个独立项目、每项目 2 个独立 session、跨项目 held-out、效果合同和人工批准。
8. **Notes 的 project/global 边界**：推荐 project/device/user 默认，global 只允许脱敏后的稳定环境模式，不允许原始路径/账号/租户。

## 15. 验收条件

- [ ] 同一 Chrome 访问两个 System 不串；
- [ ] 同一 System 的 Web/API 两个 Surface 不串；
- [ ] 同一 URL 在不同 tenant/role 下生成不同 Page 身份；
- [ ] 多机诊断不会把 A 机路径写成 B 机知识；
- [ ] 决策、浏览器手册、验收脚本、诊断手册分别落到 Knowledge、Experience、Acceptance、Diagnostic；
- [ ] Notes 可扩展 subject_type，但不会保存流程或脚本正文；
- [ ] 场景换用同义表述或新语言仍能通过结构 selector 稳定路由；
- [ ] 未知/歧义内容进入 needs_review，不静默变成 Knowledge；
- [ ] 脚本默认不可执行，必须有 digest、权限、测试证据和独立验收；
- [ ] 核心本体的新增类型/关系可版本化、可撤销、可回滚。

## 16. 参考

- `craft/docs/adr/0032-versioned-evolution-ontology-and-immutable-core-policy.md`
- `craft/docs/adr/0033-experience-runbooks-are-governed-procedures.md`
- `craft/docs/adr/0034-codex-context-plugin-self-evolution-plan.md`
- `craft/docs/adr/0035-craft-context-learning-scope-and-data-boundary.md`
- `craft/docs/adr/0040-craft-context-self-evolution-content-accumulation.md`
- `craft/docs/technical/modules/self-evolution-ontology.md`
- `craft/docs/technical/modules/scenario-taxonomy.md`
- `craft/docs/product/craft-context-codex-self-evolution-ideal-state.zh-CN.md`
- `craft/core/browser-driving.ts`
- `craft/core/web-operation.ts`
- `craft/core/capability-base.ts`
- `craft-capability/capability/craft-knowledge/project-brain.ts`
- `craft-capability/capability/craft-notes/craft-notes-location.ts`
