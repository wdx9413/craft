## 变更说明

<!-- 这个 PR 做了什么，为什么。 -->

## 影响的仓库与版本

| 仓库 | 是否改动 | 版本变化 | 说明 |
|---|---|---|---|
| craft | | | |
| craft-common | | | |
| craft-capability | | | |
| craft-eval | | | |
| craft-workbench | | | |
| craft-marketplace | | | |

跨仓依赖升级必须遵守发布顺序：`craft-common → craft-capability → craft-eval → craft → craft-workbench → craft-marketplace`。见 `docs/standards/dependency-policy.md`。

## 验证

<!-- 粘贴实际运行的命令与结果，不要只写“已测试”。 -->

```bash
# 例如
pnpm run typecheck
pnpm run audit:layering
pnpm run audit:cross-repo
```

## 检查清单

- [ ] 没有新增跨仓相对路径 import、`file:` 依赖或 junction（`audit:cross-repo` 通过）
- [ ] 新增/修改的领域词已写进 `CONTEXT.md`，并同步 `docs/domain/concepts.md`
- [ ] 新增文档放在 `craft/docs` 对应分区，并带 `Status` / `Last verified`
- [ ] 新增 ADR 已同时更新 `docs/adr/README.md`（`audit:docs` 通过）
