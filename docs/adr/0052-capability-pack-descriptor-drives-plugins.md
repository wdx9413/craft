# ADR-0052：能力包是插件源的描述符，插件包是它的发行投影

状态：Accepted

`craft/plugins/` 保留，但它不是能力实现的归宿；它的角色是**发行投影的打包暂存区**。能力包（`craft-capability/` 的 `@craft/capability-*` npm 包）定义能力；插件包（`craft/plugins/<product>/`）只是同一次构建产出的宿主安装物。两者不是改名关系，混用会把"实现归属"和"分发形态"绑死。

真正的缺陷是**发行投影没有描述符**：能力包声明了 `product`，但产品目录、MCP surface、插件打包、检查脚本各自维护一份按产品名手写的表。实测新增一个 `craft-usage` 产品需要改八处（`release-catalog.ts`、`product-launch.ts`、`surface-registry.ts`、`pack-plugin.ts`、`check-plugin-package.ts`、`check-release-catalog.ts`、`sync-release-catalog.ts`、`release-build-inputs.ts`），且表间没有一致性检查——漏改一处只会得到一个指向不存在 bundle 的清单。决定：**用 `CapabilityPack`（进程内能力）/ `ProductPack`（独立产品）与 `ProductDescriptor` 作为唯一描述符，产品目录、surface 映射与打包分派都从它推导**；`@craft/capability-usage` 属于 `ProductPack` 而不是 `CraftCapability`，它的独立 `bin/craft-usage-mcp.ts` 是正确的（必须不打开 Craft store），错的是它还要手改八张表。描述符先落在 `craft-common-base` 的纯契约里，本次先加 `scripts/ci/audit-capability-packs.ts` 检查三张表的当前一致性，派生改造在 registry 可用后执行。

第三方能力包的接入口随之明确：宿主在装配期读取 `CRAFT_CAPABILITY_PACKS`（npm specifier 列表），经 `validateCapabilityPack` 校验形状、经 `capability_intake` 的 `active` 记录过供应链门禁后，追加到 `buildCapabilityRegistry`。第三方只需发布导出 `CraftCapability` 的 npm 包，不改 `craft` 源码；打包器 `craft-pack` 读 `ProductDescriptor` 生成插件。这与 deepseek-harness 的 `apply(ctx) → ctx.tools.register()` 是同一模式：宿主提供注册上下文，扩展自己注册。**没有加载器之前不得允许 `CRAFT_CAPABILITY_PACKS`**——否则等于给任意 npm 包自动执行权，绕过 ADR-0024。

可检查后果：`audit:capability-packs` 已在 `test` 链上，三条规则（能力声明的 product 必须有 ReleaseProduct、每个 ReleaseProduct 必须有 `plugins/<name>/`、每个非 `standalone-*` surface 必须在 `MCP_PRODUCT_SURFACES` 注册并有 `craft-mcp.cjs`）任一不满足即退出 1；已反向证伪（临时移走 `plugins/craft-datasec` 后审计报错退出 1，恢复后归零）。退役的 `craft-capability` / `craft-quality` / `craft-skill-quality` 三个插件目录已删除；`plugins/` 下只保留 `RELEASE_PRODUCTS` + `INDEPENDENT_*` 的产品。详见 [capability-pack-design.md](../architecture/capability-pack-design.md)。
