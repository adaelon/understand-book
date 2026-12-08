# ADR-0201 已发布书包驱动的技术书增量预构建与坐标重绑

2026-12-08 · **I1–I5 已全部实施并完成《科学空间》真实跟更对照验收。** 实施路径、数据结构与验收证据见[切片方案](../切片方案-已发布书包驱动的增量预构建.md)。承接 [ADR-0146](0146-portable-build-workspaces-and-incremental-book-updates.md) 的独立新版基座、旧版只读并存与历史引用不改写原则，针对 [ADR-0195](0195-argument-scoped-batched-extraction.md) 的论证组包管线及 `argument-book-structure.push.v1` 推式结构管线，替换构建侧的复用输入来源、已归并图谱剥离与结构传播方案；私人笔记与教学证据的读时跨版投影仍沿用 ADR-0146 §5–§6，不在本轮实施范围。

《科学空间－大模型文章合集》（`spaces-llm`，7.02 MB、489 篇）按 [ADR-0195](0195-argument-scoped-batched-extraction.md) 全量预构建需规划 7,393 个局部包（20,681 个子目标）、约 1,121 个跨窗补边包及 403 个结构任务。当上游连载新增若干文章或修订局部段落时，有两个现实约束使既有设计无法直接落地：
1. **现成成品无逐包原始回执**：`ADR-0195` 发布后唯一长期留存的是已归并的公开书包（`source.txt`、`base.json`、`discourse_index.json`、`formula_semantics.json`、`math_structure.json`、`book_structure.json`）。本机已完成发布包 `34bd0efa` 不含局部包 `.runs` 回执，且 `base.json` 已将 4,852 个跨处共现节点合并为单一 `occurrences` 数组、17,300 条 `graph_edges` 不带边级 `evidence_lids`。
2. **合集按专题插文引起全书后段 `LID` 顺延**：合集脚本将新文章插入所属专题分部中间，后段数百篇未改文章的正文与局部窗口切分未变，但版内 `LID` 坐标及嵌有旧坐标字符串的 `claim` / `key_stop` 标识符全部顺延；在线书库（`PublishedLibrary`）同时要求正文或实际附件变化时必须使用新的 `book_id`（[ADR-0167](0167-local-online-book-publication.md)）。

## §1 复用起点与新版身份

**决策**：增量构建直接消费显式指定的上一版已发布公开书包与新版原稿，产出拥有新 `book_id` 的独立完整书包及 `lid_migration_map.json`。

**否决**：
- 要求旧版必须保留 `.runs` 或 `.build` 逐任务原始回执才能增量更新：已发布的现成大书（如 `spaces-llm/34bd0efa`）无法受益，且把临时调度目录绑成长期存储契约。
- 原地覆写旧发布目录，或在正文变化时沿用同一 `book_id`：破坏旧版正在阅读的会话与私人引用事实，且会被 `PublishedLibrary` 的 `BOOK_CONTENT_CHANGED` 校验直接拒收。

**命门**：`argument-book` 规划与启动显式接收 `--from-release <prevPublishedDir>` 与新 `--book-id <newBookId>`。规范正文与实际附件哈希均未变化时，规划阶段直接报告零变更并阻断冗余构建；存在变化时必须使用不同于旧版的 `book_id`。旧版目录保持只读；新版独立物化全套公开文件，并随包产出 `lid_migration_map.json` 与可选的 `incremental_provenance.json`（均列入 `PublishedLibrary` 在线导入的可选保留文件白名单，不改动 `SourceManifestZ` 严格契约）。
**展开**：[切片方案 §1–§2](../切片方案-已发布书包驱动的增量预构建.md#1-操作者路径与版本身份)。

## §2 两级确定性结构对齐与内嵌坐标重写

**决策**：先按容器子树锚定章/节/单篇，再在容器内逐字节对齐叶子，重绑时同步转换结构化 `LID` 与局部标识符中的内嵌坐标。

**否决**：
- 仅按全书扁平叶子序列或相同 `LID` 编号比对：专题中间插入一篇文章会使后续章节配对错位或因坐标变化误判为修改。
- 对无唯一上下文锚的重复段落猜测最近邻匹配：违反 [ADR-0020](0020-记忆迁移-消费8a确定性diff-三命运重锚-v1不改写-读时投影非物化-禁猜最近邻.md) 与 ADR-0146 的引用红线，把错误锚点混入复用产物。
- 只替换 `lid / occurrences / evidence_lids` 字段而保留 `claim:1.2:...` 或 `unit:1.9:fragment:0180#claim%3A1.9.32...` 的原字符串 ID：重绑后会出现 ID 与真实坐标失配，甚至与新版新抽节点发生坐标前缀撞车。

**命门**：对齐纯确定性执行（零 LLM）。容器级综合层级深度、规范化标题及合集署名原文链接/首尾唯一锚点定位整篇移动或顺延；容器内叶子仅在 `kind` 相同且原文切片逐字节一致时判为 `unchanged(new_lid)`，唯一单叶替换判为 `modified(new_lid)`，重复或大段改写无法唯一锁定时判为 `unresolved`。仅 `unchanged` 参与语义复用。重绑函数在转换全部结构化 `LID` 字段的同时，确定性重写局部 `claim` 节点 ID 与 `BookStructureKeyStop.id`（含明文前缀与 URL 编码片段）中的旧坐标 token；纯语义命名的 `entity / concept` 节点保持原 ID 以便跨窗并集合并；若重写后仍发生异源 ID 碰撞，追加确定性版内后缀消歧。
**展开**：[切片方案 §3](../切片方案-已发布书包驱动的增量预构建.md#3-两级确定性对齐与坐标重绑契约)。

## §3 已归并终态产物的目标级剥离与局部边裁剪

**决策**：在 `planArgumentBook` 的子目标粒度判定复用，按“未变同窗双端共现”剥离旧 `base.json` 的局部图，并在新版落盘轻量归属索引以闭合多代演化。

**否决**：
- 凡触及跨处共现概念节点就将全书含该概念的窗口全部连坐重抽：`spaces-llm` 含 4,852 个多处共现节点，单篇删改会级联放大回全书重跑。
- 无条件保留旧 `base.json` 中两端节点仍存活的所有边：若两跨篇概念原本仅在已删改段落中建立局部关系，留在新版会形成无原文支撑的幽灵边。
- 整包但凡有一个子目标失效就丢弃同包其余子目标：浪费同包内未变的公式释义或论述项。

**命门**：先对旧版运行同版确定性 `planArgumentBook(oldBook)` 恢复旧窗口与子目标作用域；新版同一包内已满足复用条件的子目标直接预填入 `accepted`，仅将剩余缺口组包派发执行器：
1. **`pass1` 窗口**：仅当新版窗口 `leafLids` 全为 `unchanged` 且逆映射恰好等于某一完整 `oldWindow.leafLids` 时复用。从旧 `base.json` 提取 `source_lid ∈ oldWindow` 的 `claim`，以及 `entity / concept` 落在 `oldWindow` 内的 `occurrences` 子集；局部边仅在 `source` 与 `target` 均在该未变 `oldWindow` 剥离节点集中同时在场时保留（若旧版带有 `incremental_provenance.json`，则直接按精确窗口边归属提取）。跨分割窗边界边（`argument-book-boundaries`）仅在左右相邻旧窗口均整体未变且相邻关系未变时继承，否则重派边界补边包。
2. **`discourse / math / formula` 子目标**：仅当该目标 `visibleLids` 全为 `unchanged`、与旧版同类型目标可见域一致且旧条目全部引用均落在该可见域内时重绑复用；`math_structure` 条目退回候选态，交由新版全书统一重新消解引用与核验原文引句。
3. **代际归属闭合**：新版构建物化时同步写出可选的 `incremental_provenance.json`（记录每个局部窗口与边界目标接纳的边键，以及 `BookStructure` 切片观测摘要），使 `v2 → v3` 彻底消除无归属 `base.json` 在“同对概念跨多窗共现”极端情形下的残余边归属偶合。

**何时回头**：若在无 `incremental_provenance.json` 的首轮 `v1 → v2` 迁移抽检中，发现跨窗共现概念携带了来自已删文章的残余局部边，可对该轮涉及已删改窗口的共现概念对启用定向边界复核，不扩大为全书窗口连坐。
**展开**：[切片方案 §4](../切片方案-已发布书包驱动的增量预构建.md#4-局部阶段目标级剥离与重绑)。

## §4 `BookStructure` 分层复用与跨章综合载荷封顶

**决策**：未变顶层单元（或有归属记录的未变超大单元切片）复用局部结构卡片，发生任何内容变更时重跑轻量跨章综合并对综合输入路标数封顶。

**否决**：
- 跨章主线（`throughlines`）与单元先修（`depends_on`）也试图靠旧边打局部补丁跳过模型：跨章综合在 `spaces-llm` 中仅占 4 个任务（约 41 KB 总输入），跳过它省不下成本，却会漏掉新增博文与既有专题之间的跨篇主线和先修依赖。
- 将旧版单元的数千个历史 `key_stops` 原样塞入 `theme_synthesis / theme_verify` 载荷：`34bd0efa` 单单元平均含 260+ 路标，直接拼入综合请求会击穿执行器传输与上下文预算。

**命门**：
1. 顶层结构单元子树 100% `unchanged` 且坐标转换后的 `UnitDigest` 等价时，直接从旧 `book_structure.json` 重绑该单元的 `spine` 角色、摘要及全部有效 `key_stops`，跳过其 `chapter_batch` 或全部 `chapter_slice + chapter_reduce`；若顶层单元内发生局部增删改且旧版含 `incremental_provenance.json` 切片记录，则未变 `chapter_slice` 按切片级重绑复用，仅重跑受影响切片与该单元 `chapter_reduce`。
2. 凡有任何单元变化，Wave 2（`theme_synthesis` 或 `theme_cluster_plan → theme_verify`）基于新版全体单元卡片完整重跑。
3. 送入跨章综合载荷的每单元 `key_stops` 视图硬封顶为 `MAX_CHAPTER_STOPS`（24 条，优先保留宏路标与前版 `throughlines` 引用路标），而最终发布的 `book_structure.json` 仍完整保留未变单元重绑后的全部有效 `key_stops`。
**展开**：[切片方案 §5](../切片方案-已发布书包驱动的增量预构建.md#5-bookstructure-分层增量与载荷封顶)。

## §5 统一质量门兜底与单目标自动降级重抽

**决策**：所有复用成果与新抽成果汇合后必须通过与全量构建完全一致的门禁，任何不满足现行契约的旧条目在种子阶段自动回退为模型重抽。

**否决**：
- 为迁就旧版历史产物而放宽新版 `mergeAndGate`、质量地板、公式上下文校验或 Zod 严格模式：会把坐标失配或已废弃字段带入新版公开书包。
- 因单条旧公式或旧论述不满足升级后的门禁就直接报错终止整次增量构建：迫使操作者退回全量重跑。

**命门**：种子加载阶段对每个拟复用子目标独立试跑现行重绑与单项门禁（`buildFormulaSemanticsSidecar`、`buildTechnicalLearningDiscourseIndex`、`restoreMathStructureSourceQuotes`、结构卡片 `allowed_evidence_lids` 校验）；未通过项记入 `reuse_fallback_reasons` 统计并自动留给本次运行队列由模型重抽。最终组装与 `publishArgumentBook` 保持零特例，失败时保留诊断且不触碰旧版已发布书包。
**展开**：[切片方案 §6–§7](../切片方案-已发布书包驱动的增量预构建.md#6-统一门禁降级回退与可观测账本)。
