# 实施记录：Understand Book Antigravity 构建插件适配

## 1. 目标与范围

在不改动既有 Codex 插件（`plugins/understand-book/`）与确定性构建引擎（`understand-book-build.exe`）二进制协议的前提下，新增一套原生适配 Google Antigravity（App / IDE / `agy` CLI）的本地构建与维护插件 `plugins/understand-book-antigravity/`，并支持安装同步到 `~/.gemini/config/plugins/understand-book/`。

本切片覆盖：
- 插件包结构（`plugin.json`、`mcp_config.json`、`hooks.json`、`assets/logo.svg`、`agents/`、`skills/`、`scripts/`）
- 专用执行器子代理 `understand_book_executor` 的工具隔离与 `automatic_build_executor_session.v3` 会话执行
- 针对 Antigravity 单进程共享 MCP 连接池与 ~9.8 KB 工具内联截断阈值的桥接适配
- 子代理 `open` 失败的有界控制诊断（`diagnose-child.mjs`）与 Root `PreToolUse` 越权拦截钩子
- 可复跑程序契约校验与真实模型端到端样书构建冒烟验收

## 2. 宿主差异发现与关键设计决策

### §2.1 专用子代理级 MCP 挂载与多路复用桥接

**决策**：在 `agents/understand_book_executor.md` 内使用子代理级 `mcpServers` + `tools: []`，由 `executor-mcp-bridge.mjs` 按子代理 `_meta["antigravity.google/conversation_id"]` 派生独立上游 `executor.mcp` 子进程。
**命门**：
1. Antigravity Language Server 对每个 MCP 配置项维持单进程共享连接，并在 `initialize` 前先发 `server/discover` 探针（须返回 JSON-RPC `-32601`）；而 Engine 的 `executor.mcp` 为单连接状态机且在 `DONE` 时主动关闭流退出。桥接层对外保持常驻连接，对内按子代理 `conversation_id` 一对一隔离上游 `executor.mcp` 进程，并在同一连接终止后继续重放 `connection_terminal`。
2. Gemini 函数声明会过滤带点号的工具名（如 `executor.open`），桥接层对外暴露下划线名称（`executor_open`、`executor_input_next`、`executor_generation_start`、`executor_submit_candidate`）并在转发上游时还原为 V3 点号名称。
3. 宿主对超过约 9.8 KB 的单次工具输出会自动截断转存至临时文件，而 `tools: []` 子代理无文件读取工具（实测在 `book_structure` 第 9 步 `reconcile` 触发 `tool_output_saved_to_disk_without_read_tool`）。桥接层将多块 `INPUT_BATCH` 按 `<= 8,500` 字节透明切片逐批交付（与 DSH 适配器的单块限流策略一致），消除宿主落盘截断。

### §2.2 Windows 原地同步与冷启动直连

**决策**：`install-local-plugin.mjs` 采用原地增量覆盖同步，并将安装副本的代理 MCP 启动器直接绑定到解析后的 `node.exe`。
**命门**：
1. Windows 下活跃 MCP 子进程占用 `~/.gemini/config/plugins/understand-book` 作为工作目录，整目录删除会触发 `EPERM`；原地覆盖不会破坏运行中句柄，也不会残留 `.staging-*` 同名插件造成命名空间静默丢弃。
2. Antigravity 对子代理级 MCP 在首次调用子代理时按需冷启动连接；若首次冷启动尚未完成握手，子代理按契约返回零调用 `bootstrap_unavailable`，由 `argument-book poll` / `build.step` 自动补发下一轮 handoff 恢复。

## 3. 代码入口与文件清单

- 插件清单与钩子：[plugin.json](plugins/understand-book-antigravity/plugin.json)、[mcp_config.json](plugins/understand-book-antigravity/mcp_config.json)、[hooks.json](plugins/understand-book-antigravity/hooks.json)
- 专用子代理：[understand_book_executor.md](plugins/understand-book-antigravity/agents/understand_book_executor.md)
- 编排与阅读技能：[understand-book-build/SKILL.md](plugins/understand-book-antigravity/skills/understand-book-build/SKILL.md)、[understand-book-executor/SKILL.md](plugins/understand-book-antigravity/skills/understand-book-executor/SKILL.md)、[understand-book-read/SKILL.md](plugins/understand-book-antigravity/skills/understand-book-read/SKILL.md)
- 桥接、诊断与安装脚本：[executor-mcp-bridge.mjs](plugins/understand-book-antigravity/scripts/executor-mcp-bridge.mjs)、[diagnose-child.mjs](plugins/understand-book-antigravity/scripts/diagnose-child.mjs)、[guard-root-executor-tools.mjs](plugins/understand-book-antigravity/scripts/guard-root-executor-tools.mjs)、[book-mcp-bridge.mjs](plugins/understand-book-antigravity/scripts/book-mcp-bridge.mjs)、[install-local-plugin.mjs](plugins/understand-book-antigravity/scripts/install-local-plugin.mjs)
- 验证入口：[verify-antigravity-plugin.mjs](scripts/plugin/verify-antigravity-plugin.mjs)

## 4. 验证入口与实际结果（2026-11-30）

### 最短复验命令

```powershell
# 1. 原有 Codex 插件契约回归检查
pnpm run test:maintenance-plugin

# 2. Antigravity 插件清单严格校验、钩子拦截、共享桥接并发多路复用、diagnose-child 纠偏与合成整书构建
node scripts/plugin/verify-antigravity-plugin.mjs

# 3. 同步到本机全局插件目录并校验安装态
node plugins/understand-book-antigravity/scripts/install-local-plugin.mjs
agy plugin validate "$HOME/.gemini/config/plugins/understand-book" --strict
```

### 验收状态区分

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| Codex 插件无回归（`pnpm run test:maintenance-plugin`） | **执行通过** | `plugin source contract ok: 0.1.0+codex.20261127124016` |
| 插件清单严格校验（`agy plugin validate --strict`） | **执行通过** | 仓库目录与 `~/.gemini/config/plugins/understand-book` 均为 `findings: []`（1 agent, 3 skills, 1 hook, 1 mcpServer） |
| 共享桥接并发多 worker、`build.step`/`build.refill`、`diagnose-child` 纠偏与 `INPUT_BATCH <= 9KB` 断言 | **执行通过** | `node scripts/plugin/verify-antigravity-plugin.mjs` 退出码 `0` |
| 真实 Antigravity 会话 + 真实 `understand_book_executor` 模型子代理端到端样书构建（`argument-book`） | **执行通过** | 证据保存在本地 `docs/evidence/antigravity-plugin-20261130/live-e2e-summary.json`：经历 1 次桥接冷重启 `bootstrap_unavailable` 自动恢复后，`local` 阶段 `4/4` 接纳、`book_structure` 阶段 `11/11` 接纳（共 13 次候选提交、41 次 MCP 调用，`rejectionCounts: {}`，`retryDispatches: 0`），终态 `completed` 并成功产出 `base.json`、`book_structure.json`、`formula_semantics.json` |
| 长篇整书语义质量、课程试课（`course-trial`）与自然语言阅读目标路线（`understand-book-maintenance.exe`）真实模型采样 | **未执行 / 待评价** | 本轮未配置 `UNDERSTAND_BOOK_DESKTOP_EXE` 与 `UNDERSTAND_BOOK_MCP_BIN`，长篇书籍教学语义与目标规划留待对应使用场景按需验收 |

## 5. `argument-book` 实时检查点落盘与断点续跑（含《科学空间》历史进度恢复）

### §5.1 机制变更

- **实时落盘**：[argument-book-coordinator.ts](skills/build/argument-book-coordinator.ts) 在局部与跨窗补边阶段每次验收通过后，将新增通过项实时追加写入 `<runRoot>/accepted-local.ndjson` 与 `<runRoot>/accepted-boundaries.ndjson`；`book_structure` 阶段继续复用 `<runRoot>/work/.understand-book/<bookId>/.build/` 下的持久回执。
- **断点续跑接口**：[argument-book-cli.ts](skills/build/argument-book-cli.ts) 与 [argument-book-run.ts](skills/build/argument-book-run.ts) 新增：
  - `<build-exe> argument-book resume <priorRunRoot> [--max-parallel 8] --available-agent-slots <free>`
  - `<build-exe> argument-book start <planPath> --confirm <ref> --resume-from <priorRunRoot> ...`
  启动时校验原运行非活跃且原书稿 SHA-256 指纹未变，自动分配新的 `runRoot`（完整保留原运行目录的诊断证据），预载已验收项并仅派发未完成的目标包。不带续跑参数的 `argument-book start` 保持全新重算语义不变。
- **验证**：`packages/core/test/argument-book-*.test.ts` 全套 9 个文件、40 项测试全部通过（含新增的增量落盘、未完项窄化续跑、活跃运行拒绝与改稿拒绝测试）。

### §5.2 《科学空间》（`spaces-llm`）5,732 项已通过产物恢复验证

- 通过 [recover-argument-book-rollout.ts](scripts/plugin/recover-argument-book-rollout.ts) 对 `01a21b9e-3a1e-7160-8ba5-20f21a1f1aaf` 所属 208 个子代理日志中的 `2,284` 次 `executor.submit_candidate` 调用执行同源类型、证据范围与传输上限门禁回放：
  - 恢复写入 `book-releases/spaces-llm/.runs/4291ac6d-0dab-46e9-9c89-0ca6870f657f/accepted-local.ndjson`（10,008,541 字节）；
  - 恢复通过项 **`5,732 / 20,681`**（校验淘汰 `18` 项，均与原 `result.json` 计数逐项完全一致），待派发工作包由 `7,393` 降至 **`5,240`**。

## 6. 吞吐瓶颈定位与单轮自动排空 / 候选上限优化（2026-12-01）

### §6.1 实测瓶颈定位（基于 `spaces-llm` 续跑运行 `5ac390dd-ad1d-4646-9b4c-b3463da5850d`）

对 `5ac390dd` 在 2.94 小时内的真实运行账本（验收项由 `5,732` 增至 `8,113`，平均并发度 `7.44 / 8`）做阶段拆解：
1. **机械控制回合占挂钟时间约 60%**：抽样子代理（如 `1376c3f2`）处理 7 个工作包时，实际生成候选的 7 次 `submit_candidate` 合计耗时 75s–180s，而 22 次纯机械搬运调用（`DELIVER_INPUT` -> `executor_input_next` × N -> `executor_generation_start`）在 35k–57k 缓存上下文下累计耗时约 348s（约 15s/轮）。
2. **`candidate_transport_limit` 误杀有效多目标候选（191 / 297 次拒绝）**：[argument-book-executor.ts](skills/build/argument-book-executor.ts) 原直接复用 `CODEX_EXECUTOR_TRANSPORT_PROFILE_V2` 的 `max_candidate_request_tokens = 2,048`；多公式/多段落工作包的合法 JSON 候选常达 2,200–3,800 估算 token（仅 6–11 KB，远低于 32 KiB 字节上限），触发门禁拒绝并丢弃已生成候选、拆包重算。

### §6.2 优化方案与契约边界

1. **放宽 `argument-book` 专属候选请求 token 上限（`2,048 -> 8,192`）**：
   - 在 [argument-book-executor.ts](skills/build/argument-book-executor.ts) 为 `argument-book` 派生独立传输配置（`max_candidate_request_tokens: 8_192`，保持 `max_candidate_request_bytes: 32_768` 与显式 `packet.maxCandidateBytes` 约束不变），不改动共享常量 `CODEX_EXECUTOR_TRANSPORT_PROFILE_V2`。
   - 在 [argument-book-executor.test.ts](packages/core/test/argument-book-executor.test.ts) 新增 >3,600 估算 token（~11 KB）多公式候选通过断言，同时保留 `maxCandidateBytes: 200` 字节超限拒绝回归（全套 10 个测试文件 48 项有效测试通过）。
2. **执行桥单轮自动排空快路径（Auto-Drain Handshake）**：
   - 在 [executor-mcp-bridge.mjs](plugins/understand-book-antigravity/scripts/executor-mcp-bridge.mjs) 中，当上游返回无媒体块的 `DELIVER_INPUT`（来自 `executor_open` 或 `executor_submit_candidate`）时，桥接进程在本地毫秒级自动调用上游 `executor.input.next`：
     - 若整包分块已完结且 `delivered_input` 序列化 `<= 6,900` 字节（总响应严格 `<= 8,500` 字节，低于 Antigravity ~9.8 KB 落盘截断线），桥接进程继续在本地自动完成 `executor.generation.start`，向子代理直接返回附带 `delivered_input` 的 `GENERATE`（**1 次工具往返直达生成**）；
     - 若单包 `> 6,900` 字节，直接返回首个 `<= 8,500` 字节的 `INPUT_BATCH` 分片（省去 `DELIVER_INPUT` 空转回合），并在最后一个尾分片满足 `<= 6,900` 字节时自动合并返回 `GENERATE`（省去末尾 `generation_start` 空转回合）；
     - 桥接层维护非 `WAIT` 会话响应的精确请求重放缓存，保证多步合并后的幂等重放安全。
   - 同步更新 [understand_book_executor.md](plugins/understand-book-antigravity/agents/understand_book_executor.md)、[understand-book-executor/SKILL.md](plugins/understand-book-antigravity/skills/understand-book-executor/SKILL.md) 及 [understand-book-build/SKILL.md](plugins/understand-book-antigravity/skills/understand-book-build/SKILL.md)（补充 Windows `run_command` 须以 `IsDaemon=true` 托管 `argument-book start/resume` 后台协调器的操作规范）。

### §6.3 优化前后实测对比与验证结果

| 验证与对比项 | 优化前基线 | 优化后结果 | 状态与证据位置 |
| --- | --- | --- | --- |
| `argument-book` 与传输层单测 | 47 通过 | **48 通过 / 0 失败**（新增 2,048–8,192 token 候选门禁回归） | **执行通过**：`pnpm --filter @understand-book/core exec vitest run argument-book executor-transport` |
| 双路径共享桥接并发仿真校验 | 仅覆盖逐批 `DELIVER_INPUT -> INPUT_BATCH -> GENERATE` | 同时断言 `<=6.9KB` 单轮 `GENERATE`、`>9KB` 多片分流及重放幂等，全部响应 `<= 9,000 B` | **执行通过**：`node scripts/plugin/verify-antigravity-plugin.mjs` + `pnpm run test:maintenance-plugin` |
| 真实 `understand_book_executor` 子代理 2 章样书 `local` 阶段工具回合数 | **9 次**工具调用（含 6 次搬运/授权回合） | **3 次**工具调用（`open -> GENERATE`、`submit -> GENERATE`、`submit -> DONE`，搬运回合 **0 次**，工具轮数下降 **67%**；12 包长会话预期由 ~50 轮降至 ~13 轮，下降 **~74%**） | **执行通过**：`docs/evidence/antigravity-plugin-20261130/live-fastpath-e2e-summary.json` |
| 真实 `understand_book_executor` 子代理 2 章整书（`local` + 11 步 `book_structure`）总工具回合数 | 约 **60 次**模型工具调用 | **28 次**模型工具调用（下降 **53%**，`accepted: 5/5`，`structureAccepted: 11/11`，`rejectionCounts: {}`，`retryDispatches: 0`，终态 `completed`） | **执行通过**：同上（注：基线样书在 Flash 模型运行耗时 384s，本轮复验继承当前 Pro 深度思考模型运行耗时 1,362s，模型档位不同不可直接比挂钟秒数，工具回合数与零拒绝率可直接对照） |
| 《科学空间》（`spaces-llm`）剩余 `12,568` 项长程续跑吞吐 | 约 810 项/小时（`5ac390dd` 实测） | 已部署新版 `UNDERSTAND_BOOK_BUILD_EXE` 与全局插件，`5ac390dd` 已落盘 `8,113 / 20,681` 项，待用户在独立 Flash/常规会话执行 `argument-book resume` 实测长程吞吐 | **待长程运行验证** |

## 7. `formula_semantics` 的 `context_lids` 校验假阳性与重试诊断修复（2026-12-01）

### §7.1 故障根因（基于 `spaces-llm` 续跑运行 `40f870ea-8eae-4ead-bd48-272fa95345f1`）

`40f870ea` 从 `8,113` 续跑至 `8,699 / 20,681` 项时，因 `formula-1-12-116-6-9-7ff421c83d` 连续 3 次验证失败触发 `state: "failed"` 中断。统计该次运行的 `rejections.ndjson` 发现，**71 次目标拒绝中有 57 次（80.3%）**均源于 `formula.context_lids`（上一次运行 `5ac390dd` 的语义校验拒绝中亦有 90 次同类错误）：

1. **提示词缺失示例与层级说明**：[argument-book-candidates.ts](packages/core/src/argument-book-candidates.ts) 的 `formula` 示例 JSON 未包含 `context_lids`，模型常将其误放在 `candidate` 顶层触发 `schema_invalid: Unrecognized key(s) in object: 'context_lids'`（第 1 次失败），重试时删除 `context_lids`。
2. **冗余手抄校验**：最终产物 `FormulaSemantics` 不保存 `context_lids`，`argument-book` 已为每个公式目标算好严格 `visibleLids`，但校验器在 `context_lids` 缺失或少抄时把允许集合缩成 `[formula_lid]`（或部分子集），拦截掉已在 `visibleLids` 内的合法引用（第 2、3 次失败）。
3. **误导性报错与截断**：[extractor-contract.ts](packages/core/src/extractor-contract.ts) 的 `assertAllowedLids` 对 `formulaEvidence` 硬编码 `expected: "subset of input visible_lids"` 而未指向 `formula_semantics[i].context_lids`；[argument-book-coordinator.ts](skills/build/argument-book-coordinator.ts) 拆包重试时共用 `reason.slice(0, 800)` 会截断后半段目标报错。

### §7.2 修复改动

1. **[argument-book-candidates.ts](packages/core/src/argument-book-candidates.ts)**：
   - 新增 `normalizeFormulaCandidate`，在保持严格 `visibleLids` 隔离不变的前提下：① 将单公式候选顶层误放的 `context_lids` 提升至 `formula_semantics[0].context_lids`（不掩盖其他未知键，不放行越界 LID）；② 自动将 `parameters`/`composition`/`context_links` 中已引用且确属本目标 `visibleLids` 的 LID 补入 `formula_semantics[i].context_lids`，使后续 `parseExtractorCandidate`、`gateFormulaSemanticsCandidate` 与落盘后的 `buildFormulaSemanticsSidecar` 一致通过；任何不在 `visibleLids` 内的 LID 仍严格拒绝。
   - 在 `renderArgumentCandidateInstructions` 的 `formula →` 示例 JSON 中补齐 `"context_lids":["1.1"]` 并明确层级及 `visible_lids` 约束。
2. **[extractor-contract.ts](packages/core/src/extractor-contract.ts)**：`assertAllowedLids` 支持显式 `expected`，`validateProfile` 对公式证据越界返回 `subset of /formula_semantics/<i>/formula_lid + /formula_semantics/<i>/context_lids (all within input visible_lids)`。
3. **[argument-book-coordinator.ts](skills/build/argument-book-coordinator.ts)**：`retryRejected` / `retry` 按拆包后的子集分别组装对应目标的报错并放宽单次截断至 `2,000` 字符。
4. 补充回归测试：[argument-book-candidates.test.ts](packages/core/test/argument-book-candidates.test.ts) 与 [extractor-contract.test.ts](packages/core/test/extractor-contract.test.ts)。

### §7.3 验证与部署结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| 合同同步与 `extractor-contract` 回归（`pnpm verify:extractor`） | **执行通过** | `extractor contracts synchronized (3 checked)`；`21 passed (21)` |
| `argument-book`、`formula-semantics`、`profile-sidecar-router` 回归 | **执行通过** | 11 个测试文件全部通过（含新增顶层提升、缺省补齐与越界隔离断言；`argument-book-candidates.test.ts` `17/17`） |
| Codex / Antigravity 插件与新构建引擎集成验证 | **执行通过** | `pnpm run test:maintenance-plugin` 通过；重编并部署 `UNDERSTAND_BOOK_BUILD_EXE`（旧版备份为 `.before-formula-context-20261201`）；`node scripts/plugin/verify-antigravity-plugin.mjs` 退出码 `0` |
| `40f870ea`（8,699 项）检查点重放兼容性校验 | **执行通过** | `totalTargets: 20681, plannedPackets: 7393, checkpointLines: 8699, matched: 8699, mismatched: 0`，可直接从 `40f870ea` 断点续跑 |
| 《科学空间》（`spaces-llm`）从 `8,699` 项继续跑完剩余 `11,982` 项 | **待长程运行验证** | 待用户下发从 `book-releases/spaces-llm/.runs/40f870ea-8eae-4ead-bd48-272fa95345f1` 续跑的指令 |

## 8. 桥接层多片交付 `6.9 KB / 8.5 KB` 断崖与状态机越相兜底修复（2026-12-01）

### §8.1 故障根因（基于 `build-llm-from-scratch` 运行 `eefbc0d9-0cc0-4f63-9bc5-6ce82aab911f` 与历史诊断统计）

统计 `antigravity-child-diagnostics/*.jsonl` 全部 67 次历史错误发现，其中 **42 次（62.7%）** 为子代理在多片 `INPUT_BATCH` 交互中的状态机失步穿透到上游 `executor.mcp`，被 [build-executor-tool-adapter.ts](packages/core/src/build-executor-tool-adapter.ts) 统一映射为误导性的 `bootstrap / protocol_incompatible` 并直接置连接终态（含 `executor.input.next` 19 次、`executor.submit_candidate` 16 次、`executor.generation.start` 7 次）：

1. **`6,900 B` 与 `8,500 B` 阈值断崖**：桥接层原按 `MAX_INLINE_INPUT_BATCH_BYTES = 8,500` 贪心打包分片，但 `tryAutoStartGeneration` 仅对 `delivered_input <= 6,900` 字节自动代调 `executor.generation.start`。当尾片落在 `6,901–8,500` 字节区间时，桥接层清空 `pendingInputBatch` 并退回带 `final_for_generation: true` 的 `INPUT_BATCH`，迫使习惯连续调用 `executor_input_next` 直达 `GENERATE` 的子模型突然切换工具；一旦子模型惯性再调一次 `executor_input_next`（如 `019c4490` 第 15 步），请求直接穿透至已处于 `phase = "final_batch"` 的上游进程触发致命 `protocol_incompatible`。
2. **缺少桥接侧分片状态兜底**：子代理若在非末尾桥接分片上提前调用 `executor_generation_start`（历史 7 次），或传入失步 `ack_through_ordinal`，原桥接层直接清空缓存并透传上游导致整个 worker 报废。

### §8.2 修复改动

1. **[executor-mcp-bridge.mjs](plugins/understand-book-antigravity/scripts/executor-mcp-bridge.mjs)**：
   - **消除多块尾片断崖**：`slicePendingInputBatch` 对多块合并的末尾分片限制 `delivered_input <= 6,900` 字节，使下一轮 `input_next` 稳定走自动 `GENERATE` 快路径（总轮数不变，消除工具切换断崖）；
   - **实测总包长自动直通与生成缓存**：`tryAutoStartGeneration` 对单块尾片按合并后的 `GENERATE + delivered_input` 实际字节数 `<= 8,500` 直接放行；仅在叠加长 `retry_feedback` 超出 `8,500` 字节时缓存 `pendingGenerateCall` 并先返回末尾 `INPUT_BATCH`；
   - **本地状态机越相兜底**：① 记录 `pendingFinalBatchAck`，当子代理在 `final_for_generation: true` 分片后误调 `executor_input_next` 确认末尾序号时，在桥接侧自动转换为 `executor.generation.start`（或消费 `pendingGenerateCall`）返回 `GENERATE`；② 当 `pendingInputBatch` 仍有未交付分片而子代理提前调用 `executor_generation_start` 或传入失步 `ack_through_ordinal` 时，按已交付进度继续推进下一分片而非透传上游炸毁连接。
2. **[verify-antigravity-plugin.mjs](scripts/plugin/verify-antigravity-plugin.mjs)**：新增真实引擎回归，覆盖非末尾分片提前调用 `executor_generation_start`、`> 6.9 KB` 区间自动排空，以及叠加 `retry_feedback` 超 `8.5 KB` 触发末尾 `INPUT_BATCH` 后复现 `019c4490` 误调 `executor_input_next` 的自动恢复。

### §8.3 验证与安装结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| Codex 插件契约回归（`pnpm run test:maintenance-plugin`） | **执行通过** | `plugin source contract ok: 0.1.0+codex.20261127124016` |
| Antigravity 桥接断崖与状态机兜底真实引擎回归（`node scripts/plugin/verify-antigravity-plugin.mjs`） | **执行通过** | 退出码 `0`，完整走通 `local` + `book_structure` 并产出 `base.json`、`book_structure.json`、`formula_semantics.json` |
| 全局插件同步与严格清单校验（`install-local-plugin.mjs` + `agy plugin validate --strict`） | **执行通过** | 已同步至 `~/.gemini/config/plugins/understand-book`，`✔ Validation passed` |

## 9. `build.refill` / `build.step` 畸形引用前置校验边界修复（2026-12-02）

### §9.1 故障根因（基于 `d2l-pytorch-20200313` 续跑诊断 `abreq1_c1c64832...`）

在 `d2l-pytorch-20200313`（`book_structure` 断点续跑）中，`build.refill` 因主 Agent 手工拼接 `live_by_slot` 时将 75 字符 `opaque_handoff_ref` 漏抄末尾 1 位（74 字符），在引擎内部触发 `NEEDS_USER`（`reason: "build_engine_failed"`、`code: "build_step_failed"`、`choices: []`）停机：

1. **外层补位校验放行畸形引用**：[automatic-build-refill.ts](skills/build/automatic-build-refill.ts) 仅校验 `opaque_handoff_ref` 与 `completed_refs` 为 `z.string().min(1).max(1024)`、`live_by_slot` 键为任意 `z.string()`，未校验 `abhandoff1_<64hex>` / `abdispatchslot1_<64hex>` 格式，导致畸形 ref 未抛出 `AutomaticBuildRefillRequestError`（`invalid_refill_request`）。
2. **调度锁内抛未分类错误**：请求穿透至 [automatic-build-driver.ts](skills/build/automatic-build-driver.ts) `automaticBuildWorkerStep` 的 `liveRootRefs.map(resolveRef)` → [automatic-build-worker.ts](packages/core/src/automatic-build-worker.ts) `registryFile`，抛出普通 `Error("invalid worker identity")`，被 `automaticBuildDriverFailureResponse` 升级为需维护介入的内部故障 `build_step_failed`。
3. **同类缺口**：异步 CLI 入口 `runAutomaticBuildDriverCommandWithPreparation` → `automaticBuildWorkerStep` 在调用 `validateStepRequest` 之前即执行 `readInvocation` 与 `withAutomaticBuildWorkerSchedulerLock`，使畸形 `build.step` 请求同样在校验前触碰状态目录并可能误报 `build_step_failed`。

### §9.2 修复改动

1. **[automatic-build-refill.ts](skills/build/automatic-build-refill.ts)**：收紧 `live_by_slot` 键 schema 为非空有界字符串（`z.record(ref, owned)`），在 `RefillEngine` 新增可选前置校验钩子 `validateHandoffRef` 与 `validateSlotKey`，在读取 `invocation` 或修改任何状态前对 `live_by_slot` 键/值与 `completed_refs` 校验并统一归入 `AutomaticBuildRefillRequestError`（保留直接使用合成短 ID 的独立单元测试兼容）。
2. **[automatic-build-driver.ts](skills/build/automatic-build-driver.ts)**：
   - 新增 `validateHandoffRef`（校验 `HANDOFF_REF`）与 `validateRefillSlotKey`（校验 `DISPATCH_SLOT_REF | HANDOFF_REF`）并注入 `automaticBuildRefill`；
   - 在 `automaticBuildWorkerStep` 与 `automaticBuildStepTransitions` 入口最前端校验 `validateStepRequest` 以及 `liveRootRefs` / `completedRootRefs`，任何格式错误立即抛出 `AutomaticBuildStepRequestError`（`invalid_step_request`），不读盘也不获取 `worker-scheduler` 锁。
3. **[understand-book-build/SKILL.md](plugins/understand-book-antigravity/skills/understand-book-build/SKILL.md)**：在步骤 5 补充说明要求通过本地 JSON 状态文件读写 `live_by_slot` / `completed_refs`，不手抄 75 字符引用、不提前从 `live_by_slot` 删除 `terminal_children`。
4. **[automatic-build-driver-failure.test.ts](packages/core/test/automatic-build-driver-failure.test.ts)**：新增 6 项回归测试（先复现 `5/5` 失败再修复通过），覆盖截断 74 位 `opaque_handoff_ref`、截断 79 位 `dispatch_slot_ref`、空槽位键、畸形 `completed_refs`，以及针对已存在 Codex invocation 的异步 `build.refill` / `build.step` 校验拒绝与零状态触碰断言。

### §9.3 验证与部署结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| 修复前缺陷复现（`vitest run test/automatic-build-driver-failure.test.ts`） | **已复现预期失败** | 修复前 5 项新增用例全部失败，实测返回 `automatic_build_refill.v1` / `automatic_build_step.v1`（含 `build_step_failed`）而非 `automatic_build_request_error.v1` |
| 核心失败边界、补位、计时、worker 回归与类型检查 | **执行通过** | `automatic-build-driver-failure.test.ts`（21/21）、`automatic-build-refill.test.ts`（7/7）、`automatic-build-dispatch-timing.test.ts`（5/5）、`automatic-build-worker.test.ts`（6/6），合计 **39/39 通过**；`pnpm --filter @understand-book/core exec tsc --noEmit` 退出码 `0` |
| 完整驱动协议回归（`automatic-build-driver.test.ts`） | **执行通过** | **87/87 通过**（耗时 416.96s） |
| Codex / Antigravity 插件契约与新引擎端到端校验 | **执行通过** | `pnpm run test:maintenance-plugin` 通过；重编 581-module `understand-book-build-x86_64-pc-windows-msvc.exe`（SHA-256 `967C6534...`）并原子部署至 `UNDERSTAND_BOOK_BUILD_EXE`（旧版备份为 `.before-refill-validation-20261202`）；`node scripts/plugin/verify-antigravity-plugin.mjs` 与 `agy plugin validate --strict` 均通过 |
| 安装版二进制实测原失败载荷（74 位截断 ref） | **执行通过** | 隔离临时注册表实测返回 `automatic_build_request_error.v1`（`code: "invalid_refill_request"`）且注册表目录未创建（`untouched: true`） |
| `d2l-pytorch-20200313` 后续 `book_structure` 路由耗时优化（只读测量基线：单次 `routeAutomaticBuildSnapshot` ~20s + `readAutomaticBuildStageUsage` ~11.1s，其中已关闭 `profile_sidecar` 占 ~9.0s） | **未改动 / 留作独立切片** | 本次仅修复参数校验边界，未触碰 `build-orchestrator` 与 `automatic-build-metrics`，保持既有 `plan_digest` 与历史工作区零漂移 |

## 10. `argument-book poll` 未知 `--ended-handoff` 静默忽略与未启动幽灵 worker 死锁修复（2026-12-02）

### §10.1 故障根因（基于 `spaces-llm` 续跑运行 `311102df-2a6b-4eb5-86be-e2d9a5390af4`）

`311102df` 在推进到 `book_structure` 最后 1 项（`894 / 895`，`queued: 1`）时，连续 `poll` 均返回 `activeWorkers: 1`、`inFlight: 0`、`spawn: []` 卡死：

1. **宿主 1 字符抄写截断触发未启动 handoff**：`task-6465` 派发 75 字符引用 `abhandoff1_...e53643c1`，主代理调用 `invoke_subagent` 与后续 `--ended-handoff` 时均漏抄末尾字符 `1`（74 字符 `...4e53643c`）；子代理在 `open` 阶段因格式不合法报 `invalid_arguments` 退出，从未调用协调器 `claim()`。
2. **引擎静默吞掉未知 `--ended-handoff` 且无启动超时回收**：
   - [argument-book-coordinator.ts](skills/build/argument-book-coordinator.ts) 原 `poll()` 对 `this.workers.get(ref)` 为 `undefined` 的 `--ended-handoff` 静默 `continue`，且 [argument-book-run.ts](skills/build/argument-book-run.ts) `control()` 将所有非 200 响应统一包装为误导性的 `Cannot contact the live book build...`；
   - 从未 `claim()` 的 handoff 无超时回收机制，永久保持 `{ active: true, opened: undefined, assignment: undefined }`，使 `idle = this.active - this.inflight` 恒多出 `1` 个幽灵空闲位；当末尾只剩 `queued == 1` 时，`jobs.length - idle == 0`，`count == 0`，永久停止派发。

### §10.2 修复改动

1. **[argument-book-coordinator.ts](skills/build/argument-book-coordinator.ts)**：
   - `poll()` 在修改状态前校验所有 `ended` 引用必须属于当前运行（`this.workers.has(ref)`），否则立即抛出 `Unknown --ended-handoff ref: ... (active handoffs: ...)` 显式提示当前活跃 handoff 列表；对当前运行已退休的合法引用保持幂等放行；
   - 为每个新派发 worker 记录 `issuedAt`，新增 `reapStaleUnopenedWorkers`（默认 `DEFAULT_UNOPENED_WORKER_TIMEOUT_MS = 180_000` ms，支持通过 `unopenedWorkerTimeoutMs` 配置），在每次 `poll()` 与后台定时器中自动退休超时仍未 `claim()` 的幽灵占位；迟到的已退休引用后续若调 `claim()` 直接返回 `done` 且不虚增 `workerStarts`。
2. **[argument-book-worker-client.ts](skills/build/argument-book-worker-client.ts)** 与 **[argument-book-run.ts](skills/build/argument-book-run.ts)**：
   - 新增 `ArgumentBookRequestError` 区分协调器业务校验错误（HTTP 非 200）与进程连接丢失错误，`control()` 直接透传 `ArgumentBookRequestError`，保留进程终止时的 `Cannot contact the live book build...` 提示不变；
   - `serveArgumentBookRun` 后台定时器接入 `engine.reapStaleUnopenedWorkers()`。
3. **[argument-book-run.test.ts](packages/core/test/argument-book-run.test.ts)**：新增 2 项回归测试（先复现 `2/2` 失败再修复通过），覆盖 74 位截断 `--ended-handoff` 报错与活跃引用提示、已退休引用重复上报幂等，以及 `unopenedWorkerTimeoutMs` 到期自动回收幽灵占位解除 `queued: 1` 死锁与迟到 `claim()` 安全收敛。

### §10.3 验证与部署结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| 修复前缺陷复现（`vitest run test/argument-book-run.test.ts -t "ended-handoff\|unopenedWorkerTimeoutMs"`） | **已复现预期失败** | 修复前 2 项新增用例全部失败（截断 ref 静默返回状态对象、超时后 `spawn` 仍为 `[]`） |
| 全套 `argument-book` 测试与类型检查 | **执行通过** | 9 个测试文件共 **44 通过 / 1 跳过 / 0 失败**（含 `argument-book-run.test.ts` `7/7`、`argument-book-end-to-end.test.ts` `1/1`）；`pnpm --filter @understand-book/core exec tsc --noEmit` 退出码 `0` |
| Codex / Antigravity 插件契约与新构建引擎部署验证 | **执行通过** | `pnpm run test:maintenance-plugin` 通过；重编 581-module `understand-book-build-x86_64-pc-windows-msvc.exe`（SHA-256 `F80D797E...`）并原子部署至 `UNDERSTAND_BOOK_BUILD_EXE`（旧版备份为 `.before-ghost-worker-20261202`）；`node scripts/plugin/verify-antigravity-plugin.mjs` 退出码 `0` |
| 《科学空间》（`spaces-llm`）从 `311102df` 检查点续跑收尾（剩余 `book_structure` 最后 1 项） | **待继续执行** | 原运行 `311102df-2a6b-4eb5-86be-e2d9a5390af4` 已正常落盘 `result.json` 并保留全部 894 项 `book_structure` 回执，可直接用新版 `UNDERSTAND_BOOK_BUILD_EXE argument-book resume` 跑完最后阶段 |

## 11. EPUB 纯标题发现分片假阳性拒绝与 V3 输出契约显式版本提示修复（2026-12-02）

### §11.1 故障根因（基于 `d2l-pytorch-20200313` 续跑停机 `unit:2:fragment:0003` 与全量 91 次失败审计）

`d2l-pytorch-20200313` 在 `book_structure` 发现阶段从 `406/682` 推进至 `661/682`（`core_leaves: 7136/7236`）时，在 `unit:2:fragment:0003`（`core_leaf_lids: ["2.7.1"]`，原文 `"食用方法"`）触发 `NEEDS_USER`（`reason: "retry_exhausted"`）。对当日全部 91 次发现阶段失败记录审计后定位两类系统性根因（合计 **84 / 91 = 92.3%**）：

1. **EPUB 纯文本标题分片被误判为有正文并拦截空摘要（当日 35/91 次；剩余 21 个未提交分片中占 15 个）**：
   - `STRUCTURE_DISCOVERY_PROMPT` 明确要求纯标题核心包返回空 `summary_fragments` 且禁止引用标题造证据；
   - 但 EPUB 导入工作区的标题段落无 Markdown `#` 前缀（如 `2.7.1 = "食用方法"`、`109.1 = "6.10 双向循环神经网络"`），[book-structure-evidence.ts](packages/core/src/book-structure-evidence.ts) `bookStructureReferenceScope` 仅过滤 `/^#{1,6}\s/u`，导致该 LID 进入 `allowed`；随后 [book-structure-generation.ts](packages/core/src/book-structure-generation.ts) `validateObservation` 以 `core_leaf_lids.some(lid => allowed.has(lid))` 判定 `coreHasBody = true`，将合规的 `summary_fragments: []` 拒绝为 `/summary_fragments` `schema_invalid`。
2. **首轮生成高频漏填顶层 `"version"` 字段（当日 49/91 次）**：
   - `STRUCTURE_DISCOVERY_PROMPT` 正文仅写 `Emit book_structure_fragment_observation.v1 with parent_unit_lid, summary_fragments, ...`，未点名 JSON 键名 `"version"`；模型首轮提交常缺 `"version"` 消耗 1 次 `semantic_attempt`，叠加纯标题分片拒绝即耗尽 3 次预算触发 `NEEDS_USER`。
3. **两处零失效硬约束**：
   - 不能修改 `STRUCTURE_DISCOVERY_PROMPT`（`prompt_sha256` 已冻结于 `v4/policies/.../policy.json` 与 `AUTOMATIC_BUILD_RELEASE_POLICY_MEMBERS_V1`，改动会触发 `policy_set_frozen` 或使已提交产物失效）；
   - 不能修改 `bookStructureReferenceScope` 或 `isStructureBodyExcerpt`（否则会改变渲染 `input_hash` 使已提交的 87 个引用标题 LID 的发现产物失效，并清空 101 个单叶标题章的 `evidence_by_unit[unitLid]` 导致后续 `organization.chapters` `.min(1)` 死锁）。

### §11.2 修复改动

1. **[book-structure-generation.ts](packages/core/src/book-structure-generation.ts)**：
   - 新增 `normalizeStructureHeadingTitle` 与 `hasDiscoveryBodyCore`，在 `validateObservation` 计算 `coreHasBody` 时，对 `discovery` 分片将单行归一化文本与 `[discovery.section_title, title, ...title_path]` 完全匹配的叶子视为纯标题（不要求非空 `summary_fragments`），同时保持 `bookStructureReferenceScope`、`input_hash` 以及引用该 LID 的非空摘要继续合法，真正含正文的分片仍强制要求有据摘要。
2. **[automatic-build-executor-session.ts](packages/core/src/automatic-build-executor-session.ts)**：
   - 在 `AutomaticBuildSemanticCandidateContractV3` 新增可选提示字段 `candidate_schema_requirement?: string`（沿用既有 `source_review_requirement` 模式，不改 `output_contract.version`、`prompt_sha256` 与 `input_hash`）；
   - 当 `stage === "book_structure" && kind === "structure_fragment"` 时在 `GENERATE.output_contract` 注入显式键要求：`Top-level candidate JSON MUST include "version": "book_structure_fragment_observation.v1" and exact required keys: ["version", "parent_unit_lid", "summary_fragments", "candidate_key_stops", "role_hints", "dependency_hints", "evidence_lids"].`。
3. **[book-structure-discovery.test.ts](packages/core/test/book-structure-discovery.test.ts)**：
   - 新增 2 项回归测试（先复现 `2/2` 预期失败再修复通过），覆盖 EPUB 纯文本标题核心接受空摘要与引用摘要、正文核心拒绝空摘要、`input_hash` 零漂移，以及 V3 会话 `GENERATE.output_contract.candidate_schema_requirement` 透出且 `STRUCTURE_DISCOVERY_PROMPT` SHA-256 恒等于 `e095216021f2a48716fd105ec618f6b2732916813b8d21c5cb870e6c7d95f139`。

### §11.3 验证与部署结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| 修复前缺陷复现（`vitest run test/book-structure-discovery.test.ts -t "accepts empty or cited\|surfaces explicit version requirement"`） | **已复现预期失败** | 修复前 2 项新增用例分别复现 `discovery body needs a grounded overview` 与 `candidate_schema_requirement === undefined` |
| 发现阶段、执行器会话、MCP 适配与合同回归 | **执行通过** | `book-structure-discovery.test.ts`（9/9）、`automatic-build-executor-session.test.ts`（53/53）、`build-executor-mcp.test.ts`（14/14）、`build-executor-tool-adapter.test.ts`（9/9）合计 **85/85 通过**；`pnpm verify:extractor`（21/21）与 `pnpm --filter @understand-book/core exec tsc --noEmit` 退出码 `0` |
| 构建引擎重编与在线无损热替换部署 | **执行通过** | `node scripts/desktop/build-sidecar.mjs` 重编 581-module `understand-book-build-x86_64-pc-windows-msvc.exe`（SHA-256 `81CED750...`）与 `workbench-stage.mjs`，通过 NTFS 原地改名移出旧运行映像（备份为 `.before-discovery-heading-20261202`，SHA-256 `F80D797E...`）未打断并发运行中的其他构建进程；`pnpm run test:maintenance-plugin` 与 `node scripts/plugin/verify-antigravity-plugin.mjs` 退出码 `0` |
| `d2l-pytorch-20200313` 全量冻结任务与已落盘产物零失效复核 | **执行通过** | 只读校验 `book-structure-discovery.full.v2`：`prompt_sha256` 一致（`e0952160...`），**682/682** 冻结任务 `input_hash` 完全匹配，**661/661** 已提交产物通过 `readBookStructureGenerationArtifact` 复验 |
| `d2l-pytorch-20200313` 剩余 21 个发现分片及后续章节/主题收敛 | **待继续执行** | 待用户确认后，将暂停后已提交的 7 个子代理随 `choice_id: "retry_current"` 一并传入 `build.refill` 续跑 |

## 12. 大规模文集 `BookStructure` 章节浏览账本挤压、128 步死锁与单波 321s 重算瓶颈修复（2026-12-02）

### §12.1 故障根因（基于 `spaces-llm` 续跑工作区 `826328d7-8681-4368-b7f3-3fbf911f97ef` 只读实测）

《科学空间－大模型文章合集》（`spaces-llm`，7.02 MB、489 篇文章、15 个顶层分类章、5,342 个 Discovery 分片、11,604 个去重候选停靠点、82,870 条正文摘录）在推进完 11 个中小章节后，剩余 4 个超大章（`1.12` 3,429 候选、`1.16` 2,211 候选、`1.17` 1,412 候选、`1.14` 858 候选）卡在 `ordinal = 68~69` 且每波切换长达 5 分多钟：

1. **单波次快照重算耗时 `321,526 ms`（5 分 21.5 秒）阻塞执行器 HTTP 提交**：
   - [argument-book-structure.ts](packages/core/src/argument-book-structure.ts) `nextArgumentBookStructure` 从未调用 `prepareBookStructureInputs` 生成 `.build/automatic-build/v4/book-structure-inputs.json`，导致每波章节动作都对 5,342 个已完成 Discovery 分片重跑切分路由与输入哈希校验（占 `278.0s` / `86.5%`）；
   - [build-orchestrator.ts](packages/core/src/build-orchestrator.ts) 在单次快照内对 5,342 个分片文件同步读取校验两遍（`readStructureCandidateCatalog` 二次读取校验占 `11.0s`），且 [book-structure-organization.ts](packages/core/src/book-structure-organization.ts) 每次从 `ordinal = 0` 重放 383 个组织动作并反复全表扫描 82,870 条摘录与 11,604 个候选（占 `22.1s`）。
2. **`seen_refs` 重复回传吃光 20,000 token 输入窗口，分页退化至 `1 条/波` 并必撞 `128` 步上限**：
   - [book-structure-planning.ts](packages/core/src/book-structure-planning.ts) 每步在模型输入中全量附带 `seen_refs` 与 `selection_submission.accepted_stop_refs`；第 69 步时历史 ID 占去 `17,194~17,324` tokens（`>91%`），迫使 `fitStructureOrganizationExecution` 将 `candidate_index_page_size` 从 `64` 折半至最低极限 `1`（每波仅能浏览 1 个新候选）；
   - [book-structure-organization.ts](packages/core/src/book-structure-organization.ts) 对章节动作写死硬上限 `128`（[book-structure-planning.ts](packages/core/src/book-structure-planning.ts) `from_action_ordinal` 亦写死 `.max(127)`），`1.12` 仅剩 59 步预算却有 2,543 个未浏览候选，继续原样运行必触发输入超限或 `action budget exhausted` 报错。

### §12.2 修复改动

1. **大章浏览账本窗口化压缩、历史回执零失效重放与动态步数上限**（[book-structure-organization.ts](packages/core/src/book-structure-organization.ts)、[book-structure-planning.ts](packages/core/src/book-structure-planning.ts)）：
   - Core 内部 `work.seen_refs` 完整保留；当章节 `seen_refs.length > 128` 且账本（`seen_refs` + `accepted_stop_refs`）超过 `14,000` tokens（或常规折半仍超预算）时，`fitStructureOrganizationExecution` 在投递体中仅保留最近窗口（`128 → 64 → 32 → 16`）的 `seen_refs` 并附带 `seen_refs_summary`（`total_seen`、`chapter_total`、`all_candidates_browsed`、`omitted_earlier_seen_count`），完整保留 `selection_submission.accepted_stop_refs`，同时将 `candidate_index_page_size` 恢复为完整 `64` 条/页；
   - `step()` 在启用账本压缩且新 `work_unit_id` 尚无产物时，自动探测磁盘上是否已存在旧未压缩拟合（缩页版）的合法回执，确保已落盘的 `361` 份章节动作回执与 `11` 个已完成章节 **100% 原地复用零重跑**，并从下一个待执行步起无缝切回 `64` 条/页；
   - 新增 `chapterActionBudget(candidateCount) = Math.max(128, 128 + Math.ceil(candidateCount / 16) * 2)` 替代固定 `128` 上限（如 3,429 候选章上限扩展至 `558` 步），并将 `from_action_ordinal` schema 上限提升至 `4095`。
2. **`BookStructure` 预处理落盘、磁盘 `stat` 校验缓存与索引复杂度消除**（[argument-book-structure.ts](packages/core/src/argument-book-structure.ts)、[build-orchestrator.ts](packages/core/src/build-orchestrator.ts)、[book-structure-generation.ts](packages/core/src/book-structure-generation.ts)、[book-structure-candidates.ts](packages/core/src/book-structure-candidates.ts)）：
   - `nextArgumentBookStructure` 在缺失 `book-structure-inputs.json` 时自动调用 `prepareBookStructureInputs(target, "full")` 持久化分片路由；
   - `routeBookStructureProductionStage` 将当轮已校验的单元/分片产物直接传入 `readStructureCandidateCatalog`，消除同一波内对 5,342 个分片的二次重复读盘校验；`collectStructureCandidates` 将 `section_lid` 匹配从 $O(C \times S)$ 全表扫描改为按 `.` 层级向上查 `Set`（$O(\text{depth})$）；
   - 对 `loadAutomaticBook`、`readPreparedBookStructureInput`、`unit_observation / unit_artifact` 产物校验、`readStructureCandidateCatalog` 以及已接纳章节动作步（链式哈希 + `statSync` 的 `mtimeMs/size` 校验）建立有界进程内缓存，磁盘文件发生任何增删改时即时失效。
3. **新增回归测试**（[book-structure-planning.test.ts](packages/core/test/book-structure-planning.test.ts)、[argument-book-structure.test.ts](packages/core/test/argument-book-structure.test.ts)）：
   - 新增 3 项回归用例（先复现 `3/3` 红灯再修复转绿）：覆盖 2,500 候选大章窗口化压缩保持 `64` 条/页并跨过 `>130` 步完成验收、已落盘缩页旧回执无损重放后下一待办步立即恢复 `64` 条/页，以及 `argument-book` 波次自动落盘并在收尾迁出 `book-structure-inputs.json`。

### §12.3 验证与部署结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| 修复前红灯基线复现 | **已复现预期失败** | 3 项新增回归用例在修复前分别复现页大小退化为 `16`（预期 `64`）及 `book-structure-inputs.json` 未生成（`false`） |
| 核心类型检查与定向回归套件 | **执行通过** | `pnpm --filter @understand-book/core exec tsc --noEmit` 退出码 `0`；`book-structure-planning.test.ts`（17/17）、`argument-book-structure.test.ts`（2/2）、`book-structure-optional-pass2.test.ts`（1/1）、`book-structure-outline-capacity.test.ts`（7/7）、`argument-book-run.test.ts`（7/7）、`argument-book-end-to-end.test.ts`（1/1）、`book-structure-discovery.test.ts`（9/9）全部通过 |
| `826328d7` 实书工作区重放兼容与波次耗时实测 | **执行通过** | 已完成 `11 / 15` 章节与 `361` 份章节动作回执 **100% 复用**（`structure_blocked: null`）；稳态单波次耗时从 **`321,526 ms`（5m 21.5s）降至 `11,647 ms`（11.6s，提速 27.6 倍）**；在途 4 个大章（`1.12`/`1.14`/`1.16`/`1.17`）待办包 `delivered_index_items` 全部从 **`1` 恢复至 `64`**（紧凑输入降至 `14,860~17,058` tokens） |
| 构建引擎重编与 NTFS 无损热替换部署 | **执行通过** | `node scripts/desktop/build-sidecar.mjs` 重编 581-module `understand-book-build-x86_64-pc-windows-msvc.exe`（新 SHA-256 `609B66124C5BD5D3F5B5BE70CBDCD0712AF2AFF0CBD30182D41EE6DEB625D70E`，旧版 `81CED750...` 原地改名备份为 `.before-structure-scale-20261202`）及 `workbench-stage.mjs`；`pnpm run test:maintenance-plugin` 与 `node scripts/plugin/verify-antigravity-plugin.mjs` 退出码均为 `0` |
| 《科学空间》（`spaces-llm`）从 `826328d7` 检查点续跑收尾 | **已推进至 `3e3c1a56`（`13 / 15` 章完成）** | `3e3c1a56-18a7-4d6a-b3b2-5d2e8bb9cd9d` 完成 64 轮（新增 `151` 项通过，收口 `1.14` 与 `1.17`），暴露出续跑目录路径重定位与 `accepted_stop_refs` 膨胀两处后续问题，见 `§13` |

## 13. `argument-book resume` 预处理缓存路径重定位与大章 `accepted_stop_refs` 分层抽样压缩修复（2026-12-03）

### §13.1 故障根因（基于 `spaces-llm` 续跑工作区 `3e3c1a56-18a7-4d6a-b3b2-5d2e8bb9cd9d` 核查）

`3e3c1a56` 从 `826328d7` 复制工作区续跑完成 `1.14`、`1.17`（达 `13 / 15` 章，`structureAccepted: 151`）后，剩余 `1.16`（`1,921 / 2,211`，暂存 `777` 个停靠点）与 `1.12`（`2,054 / 3,429`，暂存 `749` 个停靠点）暴露两处瓶颈：

1. **复制缓存中的 `target_ref.workspace_dir` 失配导致每轮穿透重算**：
   - `argument-book resume` 将 `826328d7` 的 `.build/automatic-build/v4/book-structure-inputs.json` 复制到 `3e3c1a56`，文件内 `context.target_ref.workspace_dir` 及 `units[*].route.work_units[*].descriptor.target.workspace_dir` 仍写着旧路径 `826328d7`；
   - [argument-book-structure.ts](packages/core/src/argument-book-structure.ts) `nextArgumentBookStructure` 仅做 `existsSync(preparedInputsFile)` 判断，跳过 `prepareBookStructureInputs`，而 [build-orchestrator.ts](packages/core/src/build-orchestrator.ts) `readPreparedBookStructureInput` 因 `workspace_dir` 不等每波返回 `undefined` 并全量重算 5,342 个分片路由，且从不回写修正磁盘缓存。
2. **已暂存 `accepted_stop_refs` 膨胀至 749 / 777 条，挤压页大小并将在 `1.12` 后半程撞破 20,000 token 上限**：
   - `§12` 仅对 `seen_refs` 做了最近窗口压缩，未压缩 `selection_submission.accepted_stop_refs`；当暂存停靠点超过 700 条（单字段占 `~13,500` tokens）时，`1.12` 与 `1.16` 的每页候选被重新折半压缩至 `16` 条与 `8` 条；
   - `1.12` 按当前入选率收尾将累计约 `1,250` 条停靠点（单字段即超 `20,000` token 输入上限），原样续跑必触发 `StructureOrganizationBlocked`。

### §13.2 修复改动

1. **同指纹工作区迁移自动重定位 `book-structure-inputs.json`**（[build-orchestrator.ts](packages/core/src/build-orchestrator.ts)、[argument-book-structure.ts](packages/core/src/argument-book-structure.ts)）：
   - 新增 `preparationContextWithoutWorkspace` 与 `relocatePreparedBookStructureInput`：当 `book_id`、`profile_id`、`input_fingerprint`、`source_fingerprint`、`contracts`、`transport_profile`、`budget`、`outline` 全部一致而仅 `target_ref.workspace_dir` 因目录迁移改变时，在内存中直接将 `context.target_ref` 与全部 `work_units[*].descriptor.target` 重定位到当前 `target_ref`，避免重跑 5,342 个分片切分；
   - 导出 `hasPreparedBookStructureInputs(target)` 替代单纯的 `existsSync` 检查；当磁盘文件 `workspace_dir` 仍指向旧运行目录时，`prepareBookStructureInputs` 直接复用内存重定位结果并原子回写当前 `workspace_dir` 到磁盘缓存。
2. **大章 `selection_submission.accepted_stop_refs` 分层有界展示与三态历史回执重放**（[book-structure-organization.ts](packages/core/src/book-structure-organization.ts)）：
   - Core 账本 `work.selection_draft.accepted_stop_refs` 完整保留并在最终 `select` 时全量注入；当账本超 `14,000` tokens 且已暂存停靠点超过 `256` 条（或仅压 `seen_refs` 仍无法保留 64 条满页）时，`sampleAcceptedStopRefs` 按窗口（`128 → 64 → 32 → 16`）展示“前半程等距代表项（含首项）+ 最近暂存尾部窗口”并附带 `accepted_stop_refs_summary`（`total_accepted`、`shown_count`、`recent_tail_count`、`omitted_count`），兼顾浏览期去重与最终 `select` 跨全章挑选 `macro_stop_refs` 子集（同步覆盖 `revision.previous_selection.accepted_stop_refs`）；
   - `routeStructureOrganization` 新增 `ChapterLedgerCompactionMode`（`"full"` | `"seen_only"` | `"none"`），待办步默认采用 `"full"`，对无 `"full"` 产物的历史步骤依次探测磁盘是否已有 `"seen_only"`（`3e3c1a56` 新增的 151 步）或 `"none"`（`826328d7` 的 361 步）合法回执并无损重放。
3. **新增回归测试**（[argument-book-structure.test.ts](packages/core/test/argument-book-structure.test.ts)、[book-structure-planning.test.ts](packages/core/test/book-structure-planning.test.ts)）：
   - 新增 2 项回归用例（先复现 `2/2` 红灯再修复转绿）：覆盖复制工作区后 `book-structure-inputs.json` 及其全部 `work_units[*].descriptor.target.workspace_dir` 自动重定位且不使已接纳进度失效，以及 `seen_only` 缩页回执无损重放后切换 `"full"` 恢复 `64` 条/页、累计 `>1,260` 条 `accepted_stop_refs` 不超预算并在最终 `select` 全量保留全部已选停靠点。

### §13.3 验证与部署结果

| 验证项 | 状态 | 证据与结果摘要 |
| --- | --- | --- |
| 修复前红灯基线复现 | **已复现预期失败** | 2 项新增单测在修复前分别复现 `resumedSaved.context.target_ref.workspace_dir` 仍指向旧临时目录，以及 `seen_only` 续接步页大小退化为 `32`（预期 `64`） |
| 核心类型检查与回归套件 | **执行通过** | `pnpm --filter @understand-book/core exec tsc --noEmit` 退出码 `0`；`argument-book-structure.test.ts`（3/3）、`book-structure-planning.test.ts`（18/18）、`argument-book-run.test.ts`（7/7）、`book-structure-discovery.test.ts`（9/9）全部通过 |
| `3e3c1a56` 实书工作区只读重放与性能核验 | **执行通过** | `inputsFileUnmodified: true`（未触碰 `3e3c1a56` 磁盘文件）；已完成 `13 / 15` 章与 `512` 份历史回执 **100% 零失效重放**（`structureBlocked: null`）；冷启动重定位快照从 `321,526 ms` 降至 **`67,657 ms`**，稳态单波耗时 **`13,728 ms`**；在途 `1.12`（`2,054/3,429`，`749` 已选）与 `1.16`（`1,921/2,211`，`777` 已选）的 `delivered_index_items` 均从 `16` / `8` **恢复至满页 `64`**（展示 `128` 条抽样停靠点，`rendered_tokens` 分别为 `18,881` / `18,856`） |
| 构建引擎重编与 NTFS 无损热替换部署 | **执行通过** | `node scripts/desktop/build-sidecar.mjs` 重编 581-module `understand-book-build-x86_64-pc-windows-msvc.exe`（新 SHA-256 `B713BAFC635024486DAF402D2AD5B90319D8A1B83CF2C1B4ED30F43A0106443A`，旧版 `609B6612...` 备份为 `.before-accepted-stops-relocate-20261203`）及 `workbench-stage.mjs`；`pnpm run test:maintenance-plugin` 与 `node scripts/plugin/verify-antigravity-plugin.mjs` 退出码均为 `0` |
| 《科学空间》（`spaces-llm`）从 `3e3c1a56` 续跑收尾 | **未启动（按用户指令待命）** | `3e3c1a56` 原地保留未动；后续随时可执行 `argument-book resume "...\3e3c1a56-18a7-4d6a-b3b2-5d2e8bb9cd9d"` 跑完最后 2 章与主题收尾 |



