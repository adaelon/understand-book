# Agent 原生单文件书包（`.ubk`）与书库中心切片方案

2026-12-09 · **U1–U3 已实施并通过验证（U4 待确认公开 Release 书单后推送）。** 架构决策入口：[ADR-0202](adr/0202-agent-native-ubk-book-package-and-hub.md)。

## 0. 目标、范围与职责边界

### 可观察结果

1. **打包、检查、解包与注水**：操作者可将任意已完成预构建的书籍目录一键打包为单文件 `.ubk`（`full` 全文模式或 `lens` 无原文骨架模式），支持 `inspect` 查看元数据、`unpack` 无损还原目录，以及对 `lens` 包通过本地 `source.txt` 执行 `hydrate` SHA-256 校验注水升级为 `full` 包。
2. **外部 Agent 零安装原生访问**：在未安装 Understand Book 的任意环境中，Agent 仅凭系统 `sqlite3` 或 Python 标准库 `sqlite3` 查询 `SELECT * FROM agent_guide` 即可自学习表结构，通过 `nodes_fts`、`structure_spine`、`formulas` / `formula_parameters`、`discourse` 与 `concepts` 毫秒级检索推理骨架、公式符号溯源与原文切片。
3. **Understand Book 人机同源直读**：将 `.ubk` 单文件直接放入 `.understand-book/`（或传入 `POST /api/book/open`、`read-tools` CLI、Book MCP、`PublishedLibrary`），无需手动解压即可在书架展示标题与封面、正常翻阅正文与内嵌图片、记录笔记高亮，并通过 Book MCP 全套工具无差别服务。
4. **公开分发仓库 `understand-book-hub`**：提供轻量 `catalog.json` 书单索引、零依赖 `ubk-reader` 查书技能、脱敏通用版 `book-sparring` 带书过招技能及下载脚本，`.ubk` 书包挂在 GitHub Releases 分发。

### 明确不做（本轮裁剪）

- 不替代构建期 `.runs` / `.build` 调度工作区存储（构建期仍以文件系统写阶段产物，发布后按需导出 `.ubk`）。
- 不在 `.ubk` 文件内部写入用户个人阅读进度、高亮或对话记忆（`.ubk` 严格只读，个人记忆仍归属本地/云端用户 Store，按 `book_id` + `source_fingerprint` 绑定）。
- 音视频大型流媒体分片（百 MB 级 `.mp4` / `.wav`）本轮不纳入公开 Hub 首发范围。

---

## 1. `ubk.v1` 单文件契约

### 1.1 SQLite 文件头与只读约束

- 文件后缀：`.ubk`
- `PRAGMA application_id = 0x55424B31;`（ASCII `"UBK1"`）
- `PRAGMA user_version = 1;`
- `PRAGMA encoding = "UTF-8";`
- 构建写入完成后执行 `PRAGMA journal_mode = DELETE;` + `VACUUM;`，确保无 `-wal` / `-shm` 附属文件；读时统一使用 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` 打开。

### 1.2 Layer 1：面向通用 Agent 的自解释关系与全文检索表

| 表名 | 核心列 | 用途与体积优化约束 |
| --- | --- | --- |
| `agent_guide` | `step, intent, sql_query, notes` | 首屏自解释说明书，引导任何 LLM 用 4–6 条标准 SQL 按“全书脊柱 → 符号/概念检索 → 论证依赖 → 叶子原文”渐进查阅 |
| `book_meta` | `key PRIMARY KEY, value` | `format_version`(`ubk.v1`)、`package_mode`(`full`\|`lens`)、`book_id`、`title`、`profile_id`、`source_sha256`、`source_utf16_len`、`license`、`source_url`、各表计数与 `created_at` |
| `nodes` | `ord, lid UNIQUE, parent_lid, depth, kind, is_leaf, span_start, span_end, heading, sha256, text` | 全书 LID 树；**仅叶子节点（`is_leaf = 1`）在 `full` 模式存 `text`**，容器节点只提炼首行 `heading`，避免父子区间重叠导致文本重复膨胀 |
| `nodes_fts` | `fts5(lid UNINDEXED, kind UNINDEXED, text, tokenize='trigram')` | `full` 模式下对叶子节点建中英混排全文索引，无需分词即可支持中文词组、英文术语与符号的 `MATCH` 与 `snippet()` |
| `structure_spine` | `ord, lid UNIQUE, role, heading, summary, evidence_lids_json, key_stop_ids_json, depends_on_json` | 展开 `book_structure.json` 脊柱单元 |
| `structure_throughlines` | `id PRIMARY KEY, name, summary, evidence_lids_json, lids_json, key_stop_ids_json` | 跨章贯穿主线 |
| `structure_key_stops` | `id PRIMARY KEY, lid, stop_type, title, reason, evidence_lids_json` | 定义、核心公式、转折点、警示等关键停靠点 |
| `formulas` | `formula_lid PRIMARY KEY, latex, overall_meaning, terms_json, evidence_lids_json, context_links_json` | 公式整体组合语义与上下文链接 |
| `formula_parameters` | `ord, formula_lid, symbol, label, meaning, unit, domain, evidence_lids_json` | 展开每个公式参数并在 `symbol`、`formula_lid` 建索引，支持跨全书按符号查定义 |
| `discourse` | `lid PRIMARY KEY, mode, local_function, rhetorical_move, local_summary, relations_json` | 展开 `discourse_index.json` 的局部论证职能与关联 |
| `concepts` / `concept_edges` | `id, node_type, name, source_lid, occurrences_json` / `source, target, edge_type, direction, scope, weight` | 展开 `base.json` 概念、实体、断言与语义边 |

### 1.3 Layer 2：无损权威产物表（`ubk_files`）

```sql
CREATE TABLE ubk_files (
    path TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    raw_bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    compression TEXT NOT NULL, -- 'zlib' | 'none'
    data BLOB NOT NULL
);
```

- 文本与 JSON 构件（`base.json`、`source.txt`、`book_structure.json`、`formula_semantics.json`、`discourse_index.json`、`math_structure.json`、`source_manifest.json`、`asset_manifest.json`、`display.json` 等）使用 `zlib` 压缩存入 `data`。
- `assets/*` 图像（PNG/JPEG/WEBP/GIF/AVIF）使用 `compression = 'none'` 直存（SVG 使用 `zlib`）。

### 1.4 版权分层与 `hydrate` 注水协议

- `full` 模式：完整写入 `ubk_files["source.txt"]`、`assets/*`、叶子 `nodes.text`、容器 `nodes.heading`、`formulas.latex` 与 `nodes_fts`。
- `lens` 模式：不写入 `source.txt`、`original.pdf`、`source.epub` 及原书 `assets/*`；`nodes.text`、`nodes.heading`、`formulas.latex` 为 `NULL`，不建 `nodes_fts`，保留 `book_meta.source_sha256` 与每个节点的精确 UTF-16 `[span_start, span_end)` 及切片 `sha256`。
- `read-tools hydrate <book.ubk> <source_txt_or_dir>`：读取本地 `source.txt`（及可选 `assets/`），验证整书 `sha256` 与 `book_meta.source_sha256` 完全一致后，写入 `ubk_files["source.txt"]`，回填 `nodes.text` / `nodes.heading` / `formulas.latex`，构建 `nodes_fts`，并将 `package_mode` 更新为 `full`。

---

## 2. 切片拆分与验证判据

### 切片 U1：`read-tools` 双层 `.ubk` 引擎与 CLI（`pack / unpack / hydrate / inspect`）
- **改动**：`crates/read-tools/Cargo.toml`（接入工作区已锁定的 `rusqlite` + `flate2` + `sha2`）、新增 `crates/read-tools/src/ubk.rs`、扩展 `crates/read-tools/src/lib.rs`（`Book::load` 自动分派 `.ubk`）与 `crates/read-tools/src/main.rs`。
- **判据**：单元测试覆盖 `pack(full) -> Book::load(.ubk)` 与原目录 `Book::load(dir)` 在 `manifest`、`text`、`search_text`、`context`、`concept`、`structure`、`formula_semantics` 输出完全一致；`unpack` 还原文件哈希一致；`pack(lens)` 确认零原文残留，错误原文 `hydrate` 被 SHA-256 拦截，正确原文 `hydrate` 后完整恢复 `full` 直读与 `nodes_fts` 检索。

### 切片 U2：`reader-service`、Book MCP 与 `server` 人机同源直读
- **改动**：
  - `crates/reader-service/src/lib.rs`：`list_book_library` 扫描顶层 `*.ubk`；`book_library_entry` / `book_dir_signature` 轻量读取 `.ubk` 元数据；`route_asset_manifest`、`route_book_asset_file`（`/book/assets/*`）、`source_manifest_value`、`current_note_source_fingerprint` 透明读取 `.ubk`。
  - `crates/reader-service/src/book_title.rs` & `book_cover.rs`：支持 `.ubk` 标题与内嵌封面读取及授权校验。
  - `crates/reader-service/src/mcp.rs`：`LibraryMcpState` 支持扫描、缓存与热加载 `.ubk`。
  - `crates/server/src/published_library.rs`：`dependencies` 支持 `.ubk` 解包入暂存区完成在线书库准入。
- **判据**：`reader-service` 与 `server` 定向测试通过；使用真实 Release `server.exe` 直接挂载 `.ubk` 文件验证 `/api/book/open`、`/api/book/structure`、`/api/book/formula_semantics`、`/book/asset_manifest` 与 `/book/assets/*` 返回 HTTP 200。

### 切片 U3：真实书包构建校验与 `understand-book-hub` 本地装配
- **改动**：将本地候选预构建书打包为 `.ubk`，用零依赖 Python `sqlite3` 脚本实测 `agent_guide`、`nodes_fts`、`structure_spine` 与 `formula_parameters` 查询；在本地独立目录装配 `understand-book-hub` 仓库（含 `README.md`、`catalog.json`、`scripts/ubk_query.py`、`skills/ubk-reader/SKILL.md` 及剥离私有坐标后的通用版 `skills/book-sparring/SKILL.md`）。
- **判据**：所有候选 `.ubk` 通过 `inspect`、Python 零依赖查询与 Rust Reader 直读三重检验。

### 切片 U4：确认公开上架书单并发布 `adaelon/understand-book-hub`
- **改动**：与用户确认首批上传至公开 GitHub Releases 的书目及模式（`full` / `lens`）后，通过 `gh repo create` 与 `gh release create` 发布并回填下载链接与 SHA-256 校验实测。

---

## 3. 实施记录与验证入口（2026-12-09）

### 3.1 可复跑验证命令与状态

| 检查项 | 命令 | 状态 |
| --- | --- | --- |
| `read-tools` `.ubk` 双层往返、`trigram` 全文检索、`Lens` 剥离与 `hydrate` SHA-256 注水单测 | `cargo test -p read-tools --lib ubk` | **执行通过**（2/2 passed） |
| `reader-service` 书架发现、Book MCP（`library_list_books` / `book_text`）、封面与内嵌图像路由直读 `.ubk` | `cargo test -p reader-service --lib library_mcp_and_reader_assets_serve_ubk_single_file_directly` | **执行通过**（1/1 passed） |
| `server::PublishedLibrary` 在线多租户书库直接导入 `.ubk` 单文件包 | `cargo test -p server --lib published_library_admits_ubk_single_file_package` | **执行通过**（1/1 passed） |
| 11 个真实书包（含 495 篇 `spaces-llm-20261208` Full/Lens、`performance-hints`、`d2l-pytorch`、`understanding-arguments` Lens）打包与零安装 Python `ubk_query.py` + Release `server.exe` 在线 HTTP 直读验证 | `python docs/evidence/ubk-20261209/build_packages.py` + `python docs/evidence/ubk-20261209/verify_e2e.py` | **执行通过 & 语义核对通过**（证据：`docs/evidence/ubk-20261209/`） |

### 3.2 已知限制与剩余待办

- 尚未执行浏览器/桌面窗口的前端点击手工视觉巡检（已通过 Release `server.exe` 真实 HTTP 接口验证 `/api/book/library`、`/api/book/open`、`/api/book/build_workbench`、`/api/book/structure`、`/api/book/formula_semantics` 与 `/api/book/assets/*` 内嵌 PNG 直出）。
- 音视频大型流媒体书籍尚未纳入 `.ubk` 公开 Hub 范围。
- U4 公开 GitHub 仓库 `adaelon/understand-book-hub` 及 Release 资产上传待确认最终公开书单后执行。

