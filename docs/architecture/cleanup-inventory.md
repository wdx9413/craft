# 临时与备份产物清理清单

Status: proposal
Last verified: 2026-12-06

本清单由 Phase 0 基线脚本生成，**尚未删除任何文件**。确认后再执行。

## 汇总

| 仓库 | 数量 | 体积 |
|---|---|---|
| `craft` | 92 | 164.0 MB |
| `craft-workbench` | 7 | 20.4 MB |
| `mytest` 根 | 3 | 5.3 MB |
| **合计** | **102** | **189.6 MB** |

所有条目均 **未被 git 跟踪**（`tracked = 0`）。

## 分类

### A. 覆盖率与调试输出（可安全删除）

`craft/` 根目录下的 `.cov-*.lcov`、`coverage.json`、`.tmp-*.log`、`.tmp-*.mjs`、`.tmp-*.cjs`、`.tmp-*.ts`。

这些是调查覆盖率缺口时的一次性产物，`.gitignore` 已覆盖 `.cov*` 与 `.tmp-*`。删除不影响构建或测试。

### B. 隔离数据根（可安全删除）

`craft/.tmp-scope-debug`、`.tmp-scope-debug2`、`.tmp-scope-debug3`、`.tmp-scope-debug4`。

每个包含独立的 `settings.json`、`db/craft.db`、`knowledge/`、`memory/`、`experience/`。是 scope 调试时创建的隔离数据目录，不是用户数据。

### C. V8 覆盖率临时目录（可安全删除）

`craft/.tmp-v8*`（约 15 个）、`craft-workbench/.tmp-cov-*`（4 个）、`craft-workbench/.tmp-v8cov-agent`。

`--test-coverage-directory` 的输出目录，可随时重建。

### D. 打包中间产物（可安全删除）

`craft/.tmp-pack`、`.tmp-pack-2`、`.tmp-pack-3`。

插件打包验证的中间目录。

### E. 备份目录（需先确认内容）

- `craft/node_modules.broken-backup`（体积最大）
- `craft/node_modules.incomplete-backup`
- `mytest/.parallel-backup-craft`
- `mytest/.all-changes-before-strip.patch`（4.7 MB）

这些是 node_modules 损坏时的本地备份和历史 patch。**删除前建议确认**：`node_modules` 当前可正常安装（已验证），所以备份不再需要；但 `.all-changes-before-strip.patch` 可能是唯一的历史记录。

### F. 诊断目录（需先确认内容）

`mytest/.tmp-datasec-diag/`（15 个文件）

包含 datasec 权限探测的 `acl.txt`、`probe.txt`、`perf.mjs`、`run*.log`。如果 datasec 权限问题已经解决，可以删除；否则保留作为排查参考。

## 建议

1. **A–D 直接删除**：共约 90 项，纯生成物。
2. **E 确认后删除**：先检查 `.all-changes-before-strip.patch` 是否已进入 git 历史。
3. **F 确认后删除**：确认 datasec EPERM 问题已不再需要这些日志。

## 删除命令（确认后执行）

```bash
# A–D
rm -rf craft/.tmp-* craft/.cov-* craft/coverage.json
rm -rf craft-workbench/.tmp-cov-* craft-workbench/.tmp-v8cov-agent
```

注意：`craft/.tmp-*` 会同时匹配 `.tmp-scope-debug*`、`.tmp-v8*`、`.tmp-pack*`，覆盖 A–D 全部分类。执行前用 `ls -d craft/.tmp-*` 再确认一次。
