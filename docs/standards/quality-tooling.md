# 质量工具与 CI

Status: partial
Last verified: 2026-12-08

本文说明六个仓库统一的质量门禁。`craft` 有较强的自定义审计；其余仓库只有 typecheck 与测试。**六个仓库仍然没有可运行的 CI**，原因是所有 `.npmrc` 都指向本地 Verdaccio，而 Craft 包没有发布到任何 CI 可达的 registry。

## 现状

| 能力 | craft | craft-common | craft-capability | craft-eval | craft-workbench | craft-marketplace |
|---|---|---|---|---|---|---|
| typecheck | 有 | 有（逐包） | 有（逐包） | 有 | 无独立 | 无 |
| 单元测试 | 有 | 有（四包聚合，见下） | 部分 | 有 | 有 | 有 |
| 分层审计 | 有 | 无 | 无 | 无 | 无 | 无 |
| 跨仓边界审计 | 有 | 无 | 无 | 无 | 无 | 无 |
| 包级依赖图审计 | 有（基线棘轮） | 无 | 无 | 无 | 无 | 无 |
| 能力包-插件一致性审计 | 有 | 无 | 无 | 无 | 无 | 无 |
| 文档链接审计 | 有 | 无 | 无 | 无 | 无 | 无 |
| 本体-文档一致性审计 | 有 | 无 | 无 | 无 | 无 | 无 |
| 格式化 / lint | 自定义 | 无 | 无 | 无 | 无 | 无 |
| CI | 模板（未启用） | 无 | 无 | 无 | 无 | 无 |

## craft-common 单元测试门禁

`craft-common` 四个包各自的 `test` 脚本此前只有 `craft-common-ontology` 有，其余三个包的 `tests/*.test.ts` 没有任何入口执行它们。2026-12-08 补齐：

| 位置 | 命令 |
|---|---|
| `craft-common-base` / `craft-common-log` / `craft-common-store-local` 的 `scripts.test` | `node --experimental-strip-types --test "tests/**/*.test.ts"` |
| `craft-common-ontology` 的 `scripts.test` | 原命令不变（含 100% 行/函数/分支阈值） |
| `craft-common` 根 `test` / `test:coverage` | `node scripts/run-package-tests.mjs` |

`scripts/run-package-tests.mjs` 从 `pnpm-workspace.yaml` 读包列表，逐个执行每个包自己的 `test` 脚本，汇总 `tests/pass/fail/skipped`，以下情况一律返回非 0：包目录或 manifest 缺失、包没有 `test` 脚本、某个包退出非 0、某个包报告 0 个测试（glob 失效时正是这种表现）。glob 必须加引号交给 Node 自己展开——Windows 的 `cmd.exe` 不展开 `**`，引号是 shell 无关的写法。

### 为什么不能从 craft 侧触发

- `craft/package.json` 的 `test` 链里没有跨仓步骤；`test:ts`（`scripts/ci/test.ts`）只枚举 `craft/tests/*.test.ts`。
- `audit-cross-repo.ts` 明确禁止通过相对路径伸手到兄弟仓库（`cross-repo-path`），从 craft 侧 import craft-common 的测试文件本身就会判违规。
- `craft/.github/workflows/ci.yml` 是 `workflow_dispatch` 且只 checkout `craft` 一个仓库，runner 上没有 `craft-common`。

所以入口只能是 `craft-common` 自己的根 `test:coverage`。`test:e2e`（`node ../.tools/verify-craft-coverage.mjs`）会 ping 本地 Verdaccio，registry 未起时跑不了，不能当门禁。

### 当前状态（2026-12-08 实测，连续三次一致）

| 包 | tests | pass | fail | skipped | 退出码 |
|---|---|---|---|---|---|
| `craft-common-base` | 95 | 94 | 0 | 1 | 0 |
| `craft-common-log` | 73 | 73 | 0 | 0 | 0 |
| `craft-common-ontology` | 24 | 24 | 0 | 0 | 0（覆盖率 100%） |
| `craft-common-store-local` | 197 | 194 | 0 | 3 | 0 |

根 `test:coverage` 因此是绿的（4/4 包通过）。

此前 `craft-common-store-local` 在 Windows 上有 34 个失败，全部是测试自身的 POSIX 假设、不是产品缺陷：27 个 `ENOENT` 来自 `registerProject` 把 `project:<64hex>` 直接当目录名（`:` 在 Windows 路径段非法），4 个 `EPERM` 来自需要特权的 `symlinkSync`，3 个断言来自 `ino`/`chmod 0`/`mode & 0o777` 的 POSIX 语义。这些在接入门禁的同一天另行修复（目录名 sanitize、无特权的 junction、文件 symlink 能力探测后 skip），修复前该包 163/197 通过。

门禁本身要能证伪：临时在 `craft-common-base/tests/` 放一个 `assert.equal(1, 2)` 的测试，根 `test:coverage` 会报 `FAIL craft-common-base: tests=95 pass=93 fail=1 (exit 1)` 并以 1 退出；删除后恢复绿色。**不要为了让门禁变绿而跳过包或吞掉失败**：那正是本次要消除的"测试不可证伪"问题。

## 已创建但未启用的文件
以下文件已经写进仓库，但**不是生效的门禁**。启用条件写在每个文件头部。

| 文件 | 状态 | 启用条件 |
|---|---|---|
| `craft/scripts/ci/audit-monolith-budget.ts` | 已接入 `test` 链 | — |
| `craft/scripts/coverage/check-coverage-inventory.ts`（`audit:coverage-inventory`） | 门禁机制已可证伪，但**未接入 `test` 链** | 补齐 120 个 `new_missing` 生产文件的 gate 归属（`craft-common-store-local` 之外的剩余缺口） |
| `craft/scripts/coverage/coverage-gates.ts --full` | 机制已可证伪（git 扫描失败、空文件列表、空 production 分母均失败），但**未接入默认链** | 201 个覆盖组的全量运行耗时超过十分钟，需先分层门禁 |
| `craft-common/scripts/coverage-inventory.py`（`test:coverage:inventory`） | 门禁机制已可证伪；`craft-common-base` / `craft-common-log` / `craft-common-ontology` 已完整，`craft-common-store-local` 仍有历史缺口 | 补齐 `craft-common-store-local` 的 8 个文件覆盖后并入默认链 |
| `craft/.github/workflows/ci.yml` | `workflow_dispatch`，手动触发 | Craft 包发布到 CI 可达的 registry，或配置镜像 |
| `craft/biome.json` | 配置存在，未安装 `@biomejs/biome`，未接入 CI | 先在本地跑通 `biome check` 并处理存量告警 |
| `craft/.github/CODEOWNERS` | 占位 owner | 替换为真实团队 handle |
| `craft/.github/PULL_REQUEST_TEMPLATE.md` | 生效 | — |
| `craft/.github/ISSUE_TEMPLATE/bug_report.md` | 生效 | — |
| `craft-common/.changeset/config.json` | 配置存在，未安装 `@changesets/cli` | 安装 CLI 并跑一次 `changeset version` 验证 |
| `craft-capability/.changeset/config.json` | 配置存在，`fixed: []` | 先决定是否把七个包固定为同版本 |

`craft-capability` 的 `fixed` 组刻意留空：七个包当前版本跨度很大（`craft-datasec` 0.2.2，`@craft/capability-experience` 0.21.2），强行 `fixed` 会让它们同时跳到同一版本号，这是一个需要人决定的产品决策，不是配置默认值。

## 建议补齐（按优先级）

### P0：每个仓库的 CI

每个仓库加 `.github/workflows/ci.yml`，至少包含：

```yaml
name: ci
on: [push, pull_request]
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm run typecheck
      - run: pnpm test
```

`craft` 额外加 `pnpm run audit:layering`、`pnpm run audit:cross-repo`、`pnpm run audit:docs`、`pnpm run audit:consistency`。

**注意**：CI 不能访问本地 Verdaccio。跨仓依赖必须发布到公共 registry 或 CI 可达的私有 registry，否则 `pnpm install` 会失败。这是当前最大的阻塞项。

### P1：统一格式化与 lint

引入 Biome（单一工具，配置简单，支持 monorepo 嵌套 `extends: "//"`）：

```json
{
  "$schema": "https://biomejs.dev/schemas/2.0.0/schema.json",
  "root": true,
  "formatter": { "indentStyle": "space", "lineWidth": 120 },
  "linter": { "enabled": true, "rules": { "recommended": true } },
  "javascript": { "formatter": { "quoteStyle": "double", "semicolons": "always" } }
}
```

CI 用 `npx @biomejs/biome ci`。不要用 Biome 替换现有自定义审计；它只负责格式与通用 lint。

### P2：版本与发布

`craft-common` 与 `craft-capability` 是多包仓库，建议引入 Changesets：

```json
{
  "fixed": [["craft-common-base", "craft-common-log", "craft-common-ontology", "craft-common-store-local"]],
  "linked": [],
  "access": "public",
  "baseBranch": "main"
}
```

`fixed` 保证同组包同版本发布，避免出现本次发现的 `craft-common-log` 依赖 `craft-common-base@0.20.5` 但 0.20.5 从未发布的情况。

### P3：仓库治理文件

- `CODEOWNERS`：每个仓库至少一个 owner。
- PR 模板：要求写“影响的仓库与版本”“验证命令与结果”。
- issue 模板：按 `.scratch/` 约定，或链接到 `docs/agents/issue-tracker.md`。
- Renovate / Dependabot：只对非 Craft 的第三方依赖启用自动 PR；Craft 包之间的升级必须手动，因为要遵循发布顺序。

## 不建议现在做的

- 不要引入 ESLint + Prettier 双工具链；Biome 一个足够。
- 不要给 `craft` 增加第二套覆盖率门禁；现有 `coverage-gates.ts` 已经很强。
- 不要在 CI 里跑全量 `craft test`（包含 build + plugin smoke），耗时过长；拆成 typecheck、audit、unit 三个 job。
