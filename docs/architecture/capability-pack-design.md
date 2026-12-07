# 能力包与插件包：边界、遗留设计与通用注册

Status: proposal（2026-12-07 评审稿）
Last verified: 2026-12-07

本文回答三个问题：`craft/plugins/` 还要不要；为什么"加一个新能力"今天要改八处；第三方能力包怎么接进来。结论先说：**`plugins/` 要保留，但它的角色必须被说清楚——它是"发行投影的打包暂存区"，不是能力实现。真正要改的是三张手工维护的产品表，以及缺失的能力包加载器。**

## 一、两个概念被混用了

| | 能力包（capability package） | 插件包（plugin payload） |
|---|---|---|
| 仓库 | `craft-capability/` | `craft/plugins/` |
| 形态 | npm 包，`@craft/capability-*` | 宿主可安装的目录：清单 + bundle + skills + hooks |
| 谁消费 | `craft` 内核在进程内装配 | Claude Code / Codex / DSH 等宿主 |
| 生命周期 | `CraftCapability` 契约：注册内核、声明归属、贡献 Context | 打包、签名、marketplace 发布 |
| 例子 | `@craft/capability-usage`、`@craft/capability-knowledge` | `plugins/craft-usage/`、`plugins/craft-context/` |

两者不是改名关系。能力包改名（`capability/craft-*` → `craft-capability/*` + `@craft/capability-*`）发生的是**源码归属**的迁移；`plugins/` 一直是**发行投影**。所以 `plugins/` 仍然需要，但必须遵守一条规则：**`plugins/<product>/` 的每一个字节都应该是从能力包描述符生成的；手写内容只允许 skills 与 hooks 声明这类宿主专属资产。**

### 遗留设计（已确认，处理见第五节）

1. `plugins/craft-capability/`、`plugins/craft-quality/`、`plugins/craft-skill-quality/` 是退役产品，`RETIRED_PUBLIC_PRODUCTS` 已列名，但目录还在，且 `craft/capability-catalog.ts` 的头注释还把 `capability/craft-memory/capability.ts` 当成"读者会去看的位置"（平铺后已不存在）。
2. `NEEDREAD.md:259` 仍然链接 `plugins/craft-capability/.codex-plugin/plugin.json`（退役文件，删除后是死链）。
3. `skills/craft-route/SKILL.md:19-23` 仍然推荐 `craft-capability` 和 `craft-quality` 两个已退役插件，且写着"所有质量评测现在路由到 craft-quality"——与 `craft-eval` 的现状矛盾。
4. `tests/typescript-runtime.test.ts:10` 的 `capabilityRoot` 仍指向 `craft-capability/capability`（平铺后不存在），导致该文件 3 个测试在 HEAD 上就失败；`tests/validation.test.ts:151` 同样路径但会静默跳过。

## 二、为什么"加一个新能力"要改八处

先分清两类能力，它们的成本完全不同：

- **进程内能力**（knowledge / memory / experience / codebase / context）：加一个只需要 ① `@craft/capability-*` npm 包 + ② `core/capability-catalog.ts` 的 `CRAFT_CAPABILITIES` 一行。**不需要 `bin/`，也不需要 `plugins/`**——它通过共用的 `craft-mcp.cjs` 的既有 surface 暴露。这条路径本来是对的。
- **独立产品**（datasec 的 hook、usage 的只读 MCP）：它们**不能**复用 `craft-mcp.cjs --product`，因为 `openServiceRuntime` 会打开 Craft store；usage 明确只读宿主日志、不碰 store；datasec 是同步 hook。它们必须有自己的 bundle 入口。所以 `bin/craft-usage-mcp.ts` 本身是**合法的**，不合法的是它之后还要手工改八张表。

`craft-usage` 这一版的实测触点（未提交 WIP）：

| # | 文件 | 改什么 |
|---|---|---|
| 1 | `core/release-catalog.ts` | `ReleaseProduct.name` 联合类型 + `surface` 联合类型 + `INDEPENDENT_MCP_PRODUCTS` |
| 2 | `core/interfaces/mcp/product-launch.ts` | `MCP_PRODUCT_SURFACES`（若走共享 runtime） |
| 3 | `core/interfaces/mcp/surface-registry.ts` | `COMPONENT_SURFACES` / `DAILY_COMPONENT_TOOLS` / `OWNED_ONLY_SURFACES` 与 `componentForSurface` |
| 4 | `scripts/release/pack-plugin.ts` | `componentBundles` 与 context/codebase 的特例块 |
| 5 | `scripts/release/check-plugin-package.ts` | 按产品逐个断言 |
| 6 | `scripts/release/check-release-catalog.ts` | 按产品逐个断言 |
| 7 | `scripts/release/sync-release-catalog.ts` | surface 文案分支 |
| 8 | `core/release-build-inputs.ts` | `runtime_version` 的产品特例 |

外加 `scripts/release/build-usage-plugin.ts` 这样的新构建脚本、`plugins/craft-usage/` 六个清单文件、`skills/craft-usage/`、以及测试里的产品清单断言。**根因不是"能力包不够插件化"，而是发行投影没有描述符：每个产品要手写五张表，且这些表之间没有一致性检查。**

## 三、目标：一个描述符，所有表从它推导

在 `craft-common-base` 增加（纯契约，无 I/O）：

```ts
export type ProductKind =
  | { readonly kind: "shared-runtime" }                    // 复用 craft-mcp.cjs --product
  | { readonly kind: "own-bundle"; readonly entry: string } // 自有 MCP 入口（usage）
  | { readonly kind: "hooks-only"; readonly entry: string }; // 无 MCP（datasec）

export interface ProductDescriptor {
  readonly name: string;                    // craft-knowledge / craft-usage
  readonly surface: string;                 // 对应 surface-registry 或 standalone-*
  readonly category: "Productivity" | "Developer Tools";
  readonly external_marketplace: boolean;
  readonly kind: ProductKind;
  readonly skills?: string;                 // skills/<name>
  readonly hooks?: { readonly claude: string; readonly codex: string };
  readonly assets?: readonly string[];      // codebase analyzers 之类的额外资产
}

/** 进程内能力包：注册内核、贡献 Context、拥有工具归属。 */
export interface CapabilityPack {
  readonly capability: CraftCapability;
  readonly product?: ProductDescriptor;
}

/** 独立产品包：不进入 Craft 内核，不打开 Craft store，自己起 MCP 或 hook。 */
export interface ProductPack {
  readonly product: ProductDescriptor;
}

export type Pack = CapabilityPack | ProductPack;
```

关键区分：`@craft/capability-usage` **不是** `CraftCapability`——它没有 `register`、没有 `contributes`、不拥有内核工具，只是"读宿主日志的独立 MCP 产品"。把它叫 `capability-*` 是沿用了仓库名，语义上它是 **ProductPack**。命名上更诚实的做法是 `@craft/product-usage`（或直接 `craft-usage` npm 包）；改名是独立决定，本文只要求分类正确：它走 `ProductPack` 路径，不需要伪装成能力。同理 `craft-datasec` 是 `ProductPack`（hooks-only）。

派生规则（每条都可写成测试）：

1. `CRAFT_CAPABILITIES` = `CAPABILITY_PACKS.map(pack => pack.capability)`；`buildCapabilityRegistry` 不变。
2. `RELEASE_PRODUCTS` = 有 `product` 的 pack 投影 + 显式声明的非能力产品（`craft` 自身、纯 hook 产品）。**产品表不再手写。**
3. `MCP_PRODUCT_SURFACES` = `kind === "shared-runtime"` 的产品，name → surface 自动生成。
4. `pack-plugin.ts` 按 `kind` 分派：`shared-runtime` 复制 `craft-mcp.cjs`；`own-bundle` 复制 `build-<name>.cjs`；`hooks-only` 复制 `hook.mjs`。特例（context 的 reference skills、codebase 的 analyzers）变成描述符里的 `assets`/`skills` 字段，不再写 if。
5. 所有 check 脚本只断言"描述符与磁盘一致"，不再按产品名写断言。

## 四、第三方能力包怎么接进来

今天的事实：**没有任何运行时加载机制**。`CRAFT_CAPABILITY_PACKS` 全仓库零匹配；`CapabilityIntakeKernel`（ADR-0024 的 discovered→scanned→conformance_passed→approved→active）只写记录、永远 `executable: false`；`CapabilityLifecycleKernel` 和 `CapabilityConnectorKernel` 是另外两套只记录不加载的账本。`buildCapabilityRegistry` 是唯一装配缝（`core/application/service-foundation.ts:541`）。**加载器只服务 `CapabilityPack`**：`ProductPack` 是构建期打包描述，不会进入 Craft 进程（独立 bundle 自己起 MCP），所以第三方若只做 ProductPack，不需要 craft 加载，只需要自己的分发。

目标设计（对齐 deepseek-harness 的 `apply(ctx) → ctx.tools.register()` 先例，但落在 `CraftCapability.register(registry)` 这个既有契约上）：

```text
CRAFT_CAPABILITY_PACKS="acme-craft-foo@1.2.3,@tencent/craft-capability-kb@0.9.0"
        │
        ▼
service-foundation 装配期：
  1. import.meta.resolve() 解析 npm 包（只允许 npm specifier，禁止相对路径）
  2. validateCapabilityPack() 运行期校验（纯函数，形状不符拒绝加载）
  3. 供应链门禁：capability_intake 里必须存在 name+version+content_digest 匹配且 state=active 的记录
  4. 追加到 CRAFT_CAPABILITIES 之后 → buildCapabilityRegistry
  5. 外部包只能挂到自己 owns 匹配的工具上；不能声明既有 component surface
```

这样第三方只要：`npm publish @acme/craft-capability-foo`（导出 `CraftCapability`）+ 在宿主配置里写一行包名。**不改 craft 源码。** 插件分发侧同理：`craft-pack <package>` 读取 `ProductDescriptor` 生成 `plugins/<name>/`，第三方可以自己发到任意 marketplace；craft 只提供打包器与模板，不替他们托管。

需要同步修的两处既有概念重叠（否则第三方会问"到底该往哪登记"）：

- `CapabilityIntakeKernel`、`CapabilityLifecycleKernel`、`CapabilityConnectorKernel` 三套账本并存。目标：**intake 是唯一供应链门禁**，lifecycle 降级为安装记账的兼容别名，connector 只负责 connector 资产。第三方加载只认 intake。
- `PluginDiscovery` 只生成提案、不安装（这是对的，保持）。它应该改为引用 `CapabilityPack` 的包名，而不是自由文本能力标签。

## 五、本次先做的安全改动（不需要 registry）

1. 删除三个退役插件目录：`plugins/craft-capability/`、`plugins/craft-quality/`、`plugins/craft-skill-quality/`（共 6 个 tracked 文件 + 14 个本地文件；无脚本/测试/运行时依赖）。
2. 修 `NEEDREAD.md:259` 的退役链接：改为指向 `core/capability-catalog.ts` 与本文。
3. 修 `skills/craft-route/SKILL.md:19-23`：移除 `craft-capability`/`craft-quality` 推荐，按当前 `RELEASE_PRODUCTS` 重写。
4. 修 `tests/typescript-runtime.test.ts:10` 的 `capabilityRoot`：`../../craft-capability/capability` → `../../craft-capability`（平铺后的真实布局）。
5. 新增 `scripts/ci/audit-capability-packs.ts`：检查 ① 每个带 `product` 的 `CraftCapability` 都有同名 `ReleaseProduct`；② 每个 `RELEASE_PRODUCTS` 条目都有 `plugins/<name>/` 目录；③ 每个 `MCP_PRODUCT_SURFACES` 条目都有 surface 注册。这样"忘记改表"会失败而不是静默漂移。

后续（需 registry 可用 + 跨仓版本固定）：把 `CapabilityPack`/`ProductDescriptor` 移进 `craft-common-base` 并发布；按第三节派生五张表；实现第四节的加载器与第三方包模板；把 `craft-usage` 改成第一个走描述符的独立产品。

## 六、不做什么

- 不把 `plugins/` 删掉或改名：它是发行投影，删掉后 marketplace 没有可审查的暂存区。要做的是让它的内容由描述符生成。
- 不把 `bin/craft-usage-mcp.ts` 删掉：usage 必须不打开 Craft store，独立入口是对的；错的是没有描述符驱动它的打包。
- 不在本轮实现动态加载：第三方包加载必须先有供应链门禁和版本固定，否则等于给"任意 npm 包自动执行"开后门。
- 不合并三套账本：那是独立的数据迁移，本文只固定"intake 是唯一门禁"。

## 七、验收

- `audit:capability-packs` 对当前树干净（在 `craft-usage` WIP 完成前会报它就是预期）。
- 退役目录删除后 `check-release-catalog.ts`、`audit:capability-map`、`check-doc-links.ts` 全绿。
- `tests/typescript-runtime.test.ts` 3 个用例通过。
- 新增一个反证：临时给一个 `CraftCapability` 加 `product: "craft-nonexistent"`，审计必须报错；删除后恢复。
