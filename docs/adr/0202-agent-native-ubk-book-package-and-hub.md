# ADR-0202 Agent 原生单文件书包（`.ubk`）与人机同源分发中心

2026-12-09 · **U1–U3 已完成并通过真实书包与在线 Reader 验收（待 U4 确认公开上架书单后推送 `understand-book-hub`）。** 实施路径、表结构契约与验收入口见[切片方案](../切片方案-Agent原生单文件书包与书库中心.md)。关联基线：[ADR-0014](0014-读时工具层纯函数基座.md) · [ADR-0024](0024-utf16-span-and-source-sidecar.md) · [ADR-0167](0167-local-online-book-publication.md) · [ADR-0201](0201-published-release-seeded-incremental-argument-book-updates.md)。

Understand Book 的预构建产物目前以散装目录（`.understand-book/<book_id>/`）存储 `source.txt`、`base.json`、`book_structure.json`、`formula_semantics.json`、`discourse_index.json`、`math_structure.json` 及 `assets/`。在向外部分发预构建书籍及供通用 Coding Agent（Claude Code、Codex、Cursor、Antigravity 等）消费时，现有形态遇到三项阻碍：
1. **外部 Agent 冷启动门槛**：单本大书（如 `spaces-llm-20261208`）散装 JSON 合计逾 40 MB，通用 Agent 直接 `read_file` 会撑爆上下文窗口，若强制用户先安装 Understand Book 的 Rust MCP 进程才能查阅，会造成严重传播阻力。
2. **人机双轨割裂**：若为外部 Agent 单独导出切片 Markdown 树，Understand Book 自身的本地阅读器与在线书库无法直接消费，且容易与 `ReadOnlyBase` 权威结构漂移。
3. **公开分发的版权分层与 Git 体积膨胀**：公开书库中心（`understand-book-hub`）既要分发开源许可/自有全文书包，也需支持不携带受版权保护原文的纯推理骨架分发；同时数十 MB 的二进制书包及周期性增量版本不能直接写入 Git 历史。

## §1 双层同源的 SQLite 单文件容器（`.ubk`）

**决策**：定义扩展名为 `.ubk` 的单文件标准 SQLite 3 容器（`application_id = 0x55424B31` `"UBK1"`，`user_version = 1`），在同一文件内同时物化**零依赖 Agent 关系/全文检索层**与**无损权威产物文件层（`ubk_files`）**。

**否决**：
- 自定义专有二进制或纯 ZIP 归档后缀：外部通用 Agent 无法在不解压大 JSON 或不安装专用 CLI 的前提下按符号、论证角色和全文索引直接毫秒级查询。
- 仅存关系表、丢弃原始权威 JSON 旁路：破坏 `ReadOnlyBase`、`BookStructureSidecar`、`FormulaSemantics` 与多媒体/论文旁路（`pdf_source_map.json` 等）的无损往返与哈希一致性。
- 仅在 SQLite 内塞入整块 `base.json` BLOB 而不展开结构化查询表：外部 Agent 用 `sqlite3` 打开后仍面对数十 MB 的不透明 JSON，沦为空壳包装。

**命门**：
1. **零安装 Agent 自解释查询层**：内置首表 `agent_guide`（30 行内说明标准 SQL 查询范式）、`book_meta`、`nodes`（仅在叶子存原文切片，容器存标题，避免层级重复膨胀）、`nodes_fts`（`fts5` `trigram` 中英混排全文索引）、`structure_spine` / `structure_throughlines` / `structure_key_stops`、`formulas` / `formula_parameters`、`discourse` 及 `concepts` / `concept_edges`。任何具备 `sqlite3` 或 Python 标准库 `sqlite3` 的 Agent 无需安装 Understand Book 即可按公式符号、论证骨架与跨章概念精准查书。
2. **无损权威产物层（`ubk_files`）**：对 JSON/文本旁路采用 `zlib` 压缩存储，对已压缩图像按原字节存储，保留每个构件的原始相对路径与 `sha256`；`unpack` 可逐字节还原发布目录。打包收尾强制切回 `PRAGMA journal_mode = DELETE` 并 `VACUUM`，保证分发态严格为单一文件且读时以 `SQLITE_OPEN_READ_ONLY` 打开不改写 `mtime`。
**展开**：[切片方案 §1–§2](../切片方案-Agent原生单文件书包与书库中心.md#1-ubkv1-单文件契约)。

## §2 Full 全文包与 Lens 骨架包的版权分层及本地注水

**决策**：`.ubk` 原生区分 `package_mode = "full"`（含原文与 `nodes_fts`）与 `package_mode = "lens"`（剥离全部原文字符串与原书图片，仅保留 `source_sha256`、逐节点 `sha256`、UTF-16 `span` 及全套语义/公式/结构骨架），并提供确定性 `hydrate` 本地注水命令。

**否决**：
- 在公开书库中混发无授权商业图书的 `source.txt` 原文：触碰版权红线，无法公开发布。
- 为无原文模式另造一套互不兼容的文件格式与查询表结构：增加工具链分叉成本。

**命门**：`lens` 模式下 `ubk_files` 不含 `source.txt`、`original.pdf`、`source.epub` 及原书 `assets/*`，`nodes.text`、`nodes.heading` 与 `formulas.latex` 置 `NULL`，不建 `nodes_fts`；当用户持本地合法导出的规范 `source.txt`（或本地构建目录）执行 `read-tools hydrate <book.ubk> <source>` 时，先严格校验 `sha256(source.txt) == book_meta.source_sha256`，通过后原地补齐 `ubk_files["source.txt"]`、叶子 `nodes.text`、公式 `latex` 与 `nodes_fts`，升级为完整 `full` 书包。未注水的 `lens` 书包被 `Book::load` 打开时返回明确可执行的注水提示，绝不静默产出空文本。
**展开**：[切片方案 §2.3](../切片方案-Agent原生单文件书包与书库中心.md#23-版权分层与-hydrate-注水协议)。

## §3 Understand Book 全链路人机同源直读

**决策**：`read_tools::Book::load`、`reader-service` 本地书架/资源路由、Book MCP（`LibraryMcpState`）及 `server::PublishedLibrary` 直接识别并加载 `.ubk` 单文件，与传统目录书包并存。

**否决**：
- 要求用户下载 `.ubk` 后必须先手动运行 `unpack` 解压成目录才能放进 `.understand-book/` 阅读：打断“下载单文件放进书库即读”的人机同源体验。

**命门**：`Book::load(path)` 自动识别目录或 `.ubk` 文件，内存直读 `ubk_files` 还原完整 `Book` 实例；`reader-service` 扫描 `.understand-book/` 时同时索引子目录与顶层 `*.ubk`（仅查询 `book_meta` 摘要，不触发整书反序列化），`/book/asset_manifest`、`/book/assets/*`、封面提取与笔记 `source_fingerprint` 校验均透明支持 `.ubk` 单文件；在线多租户 `PublishedLibrary::publish` 接收 `.ubk` 时解包入暂存区并复用既有准入门禁。
**展开**：[切片方案 §3](../切片方案-Agent原生单文件书包与书库中心.md#3-understand-book-人机同源直读链路)。

## §4 书库中心（`understand-book-hub`）的代码与二进制分离分发

**决策**：公开 GitHub 仓库 `understand-book-hub` 仅版本化管理 `catalog.json` 书单注册表、零依赖 `ubk-reader` / `book-sparring` Agent 技能与校验脚本；`.ubk` 单文件产物全部通过按版本打标的 GitHub Releases 分发并校验 SHA-256。

**否决**：
- 将数十 MB 的 `.ubk` 二进制文件直接提交进 Git 树或依赖 Git LFS 配额：随周期性增量更新迅速耗尽仓库体积或触发免费 LFS 带宽锁死。

**命门**：`catalog.json` 记录每本书的 `book_id`、`edition`、`package_mode`（`full` | `lens`）、`license`、`source_url`、`download_url`（指向 GitHub Release 资产）、`sha256` 与统计指标；配套技能支持零依赖 SQLite 直查与 Understand Book MCP 双通道自动路由。
**展开**：[切片方案 §4](../切片方案-Agent原生单文件书包与书库中心.md#4-understand-book-hub-公开仓库结构与配套技能)。
