# 人读 Markdown 是正文源，索引与镜像可重建

状态：Accepted

Craft 的 Knowledge、Memory、Experience 正文以带 frontmatter 的 Markdown 文件作为人读源；SQLite 只保存索引、状态、版本、digest 与检索数据；自进化治理记录只保存 `content_ref`，不内联正文。项目级正文写入项目自己的 `.craft_data/<kind>/md/`，全局正文写入数据根的 `<kind>/md/`。自进化资产另有 `content/self-evolution/` 人读镜像和 `self-evolution/records/` 元数据 sidecar，它们是导航视图，不是权威正文；镜像和索引必须可以从规范正文与治理记录重建。

这个决定扩展 [ADR-0007](0007-markdown-content-store-source-of-truth.md)，并固定三条边界：第一，正文可读性优先于查询便利性，用户不依赖 Workbench 或 SQLite 就能打开目录理解内容；第二，`content_ref` 只指向正文，治理投影仍然 content-free，不把正文塞进 receipt、inbox 或索引；第三，路径、镜像和索引都不是身份，身份仍是稳定 record ID、版本、scope 与 digest。

可检查后果：

- 每个规范 Markdown 文件带 frontmatter：record kind、ID、version、scope、status、source、body digest、updated_at。
- `content/README.md` 解释目录结构；`content/INDEX.md` 提供人读导航；`content/index.json` 只做导航索引，不是全文库。
- 镜像文件名和项目目录带稳定 hash 后缀；镜像、索引与 README 拒绝 symlink；索引损坏时重建，不阻塞正文读取。
- 项目级 Memory 的 `content_ref` 落在项目 `.craft_data/memory/md/`；旧全局路径通过兼容读取保留，不静默迁移或覆盖。
- 治理记录的 `self-evolution/records/*.md` 只含元数据与正文指针，不含正文；候选、当前、诊断、撤销状态无需查 SQLite 即可看到。
- 任何缓存或物化索引都必须绑定正文 digest 与版本；正文变化后旧索引失效，不能反向覆盖正文。
