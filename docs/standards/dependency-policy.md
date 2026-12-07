# 依赖政策

Status: current
Last verified: 2026-12-06

适用于 `craft`、`craft-common`、`craft-capability`、`craft-workbench`、`craft-eval`、`craft-marketplace` 六个仓库。

## 允许的依赖形式

| 形式 | 允许 | 说明 |
|---|---|---|
| npm 包名（精确版本） | 是 | 例如 `"craft-common-base": "0.20.6"` |
| `workspace:` 协议 | 仅仓库内 | 同一仓库的包之间，且该仓库确实是 pnpm workspace |
| 相对路径 `../` | 仅仓库内 | 目标必须解析到同一 git 仓库 |
| `file:` | 否 | 会绕过版本与 provenance |
| junction / symlink | 否 | 本地联调也不行；用本地 registry |
| 复制源码 | 否 | 包括把兄弟仓库的 `.ts` 拷进来 |

## 禁止跨仓相对路径

以下都算违规，无论出现在源码、测试、脚本还是 loader 里：

```ts
import { x } from "../../craft-capability/capability/craft-experience/contribution.ts";
const m = await import("../../craft-common/packages/craft-common-store-local/src/store.ts");
const url = new URL("../../../craft-common/packages/.../store.ts", import.meta.url);
```

正确写法：

```ts
import { ExperienceContribution } from "@craft/capability-experience/contribution";
import { CraftStore } from "craft-common-store-local/store";
```

如果需要的模块没有导出，先在包的 `package.json` `exports` 里声明子路径并发布，再改调用方。不要用相对路径绕过去。

## 版本规则

- 跨仓依赖使用**精确版本**，不用 `^` 或 `~`。
- 升级顺序与发布顺序一致：`craft-common → craft-capability → craft-eval → craft → craft-workbench → craft-marketplace`。
- 发布前确认目标版本已存在于 registry；不存在就先发布，不要先改 pin。
- 同一仓库内的包可以共享版本节奏，但不强制所有包同版本。

## 本地开发

`linkWorkspacePackages: false` 保持不变。本地联调使用本地 Verdaccio：

```bash
# 启动（配置见 .tools/craft-local-registry/config.yaml）
node .tools/verdaccio-7.1.1/package/bin/verdaccio --config .tools/craft-local-registry/config.yaml

# 发布当前源码版本到本地 registry
node craft/.scratch/craft-structure-review/publish-local.mjs
```

注意两点：

1. 访问 `127.0.0.1:4873` 必须绕过代理（`NO_PROXY=127.0.0.1,localhost`），否则 `curl` 和 `pnpm` 都会失败。
2. 包的 `publishConfig.provenance: true` 在本地 registry 会失败，发布时加 `--provenance=false`。

## 强制手段

- `craft/scripts/ci/audit-cross-repo.ts`：扫描六个仓库的源码、测试和脚本，发现跨仓相对路径、`file:` 依赖即失败。
- `craft/scripts/ci/audit-layering.ts`：检查仓库内分层方向。
- 两者分工不同，不能互相替代。
