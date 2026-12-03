# ADR-0197 全栈教学提示分层收敛、统一英文与按需审核装配

2026-11-30 · **已接受。** 分层实现、定额门禁与回归结果见[切片方案](../切片方案-全栈教学提示分层收敛与按需审核.md)。关联决策：[ADR-0196](0196-reading-companion-understanding-growth-and-long-tail-routing.md) · [ADR-0193](0193-accessible-entry-and-high-density-mechanism-explanation.md) · [ADR-0194](0194-resident-only-reading-and-local-model-gateway.md)

ADR-0196 将纯文字普通阅读收敛到了 2,000 字符主讲定额内，但全栈其余路径仍存在严重的提示膨胀、跨文件重复、历史错题硬编码与中英混装：普通阅读一旦激活 `presentation.author` 或进入画板便退回重型课程栈（暴涨 35 KB+）；正式课程/练习同时注入四份重叠规约（约 24.3 KB）并混入离线评测员指南；交付审核器（`teaching-delivery.v38` 等四份文件合计逾 60 KB）对纯文本问答也无差别挂载视频裁剪、乐谱小节线、画板与考纲规则；`tutor_coach` 重复抄写观察规则并在全局课程示例中硬编码特定 AI Infra 课例数值（`20.90 ms`、`work_gflops`），且嵌套长 JSON 缺少括号闭合容错；底层系统指令中英文交错，偏离 `resident_authored_instruction_assets_are_english` 的设计约束。

## 决策

1. **展示载体与教学体制解耦。** 会话处于普通伴读（`ordinary_observation`）且没有已接纳的正式教学设计（`current_design` 为空）时，激活 `presentation.author` 或使用 `board.author` 仍保持 `ordinary_reading` 轻量主讲与 `agent.reader_note` 便签，仅增量挂载对应载体契约（演示阶段模块或画板引用契约），不注入 `tutor.step` 与正式课程状态栈；存在正式 `current_design` 时仍按原合同恢复完整 Tutor 上下文。
2. **交付审核按数据包特征动态挂载，清除错题补丁。** 独立审核保留事实支路（`tutor_text_review`）、解释支路（`tutor_explanation_review`）与完整交付支路（`tutor_delivery_review`）的职责隔离，但公共规则只保留核心契约；画板引用、视频帧像素、音乐谱面与播放回执、数学结构（`math_context`）、考试评分要求与视口截图说明均按待审 `packet` 的实际字段按需追加。删除 Rust 借用外观、停车行程表填法、单层元素与整模型字节、一刀切禁用“不是 X 而是 Y”等特定错题补丁。
3. **观察器与教练共享单一观察内核，增加确定性闭括号容错。** `tutor_coach` 抽取单一理解观察契约供普通对话与课程教练共用，音乐伴听规则仅在 `music_question` 存在时装载，课程示例删除特定算例数值补丁。解析模型公开输出时，若标准 JSON 解析因嵌套对象漏写闭合 `}` 失败，先执行字符串感知的定界符栈确定性补全并继续完整 Schema 与证据校验，仍不合法再动用单次修正额度。
4. **正式教学规约职责去重、路由精简并全栈统一英文。** `teaching_quality_contract.md`（证据与修订边界）、`learner_starting_point.md`（零基础起点与参与节奏）、`tutor_explanation_principle.md`（机制连接与表征选择）、`tutor_writing_rules.md`（受控清晰表达与量纲口径）各自只承担单一职责，删除跨文件五重重复与离线评测员段落；压缩 `EVIDENCE_ROUTING`、`TOOL_DISCOVERY` 与 `NAVIGATION` 的重复防呆语；全部内置系统提示资产统一为英文并纳入 `resident_authored_instruction_assets_are_english` 与字符上限单测，用户可见语言继续由 `agent.response_language` 独立控制。

## 否决的备选方案

- **维持现有 60 KB 全量审核提示依赖前缀缓存：** 冷启动与切换分支仍承受高首字延迟，更重要的是大量无关媒资规则和负向禁令会持续稀释当前问题的关键判断。
- **完全删除 `teaching_quality_contract` / `tutor_writing_rules` 等独立模块：** 多项课程、画板与双支路审核契约依赖各自的职责切分（例如事实审核不含 `learner_starting_point` 与 `tutor_explanation_principle`，解释审核不含教材事实核查）；保持模块边界、消除内部重复与错题补丁既能大幅瘦身，又不会混淆审核支路职责。
