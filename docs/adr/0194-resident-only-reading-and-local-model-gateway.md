# ADR-0194 书内统一运行内置 Resident 并通过本机模型网关复用订阅

2026-11-26 · **架构决策已接受，四项切片已落实到工作树，实机证据见切片方案第 5 节。** 本决策修订 ADR-0189 的书内 ACP 边界。书内执行器切换与订阅网关入口在同一版本发布。[ADR-0189](0189-local-agent-learning-with-acp-and-mcp.md) · [切片方案](../切片方案-书内原生引擎收敛与首用体验提速.md)

在《复旦统计》考前试学中，读者把「内置 Agent」理解为已自带模型。首次提问遇到未配置模型，便从输入框切换到已经登录的 Codex。书内 ACP 每轮启动外部编程 Agent 并握手，普通问答由该 Agent 自己的提示词和工具循环编排。这次试学中，读者等到了较单薄的首答，也没得到需要的交互演示。读者希望在书里用已有订阅学习，并沿用 Reader 的原文取证、零基础讲解和演示制作能力。

**书内工具执行和教学编排归公共 Reader，模型通过配置的协议供 Resident 调用。** 移除书内 ACP 执行分支、输入框选择器和桌面设置的「我的 Agent」。普通问题走 Resident 取证问答。「我来解释一下」沿用 Reader 已有的两阶段编排，先仅据学生原话和题目还原其表达，再回读原文对照。「练到会」沿用闭卷尝试与帮助记录。读者启用的教学 Skill 随所属书或学习工作区进入适用的教学回合。历史 ACP 回合保留原署名、笔记关联与可回跳的来源。[零基础教学默认](../实施记录-零基础教学默认.md) · [讲后三图对照](0192-visible-teach-back-reasoning-comparison.md) · [闭卷对话练到会](0183-closed-book-dialogue-to-independent-performance.md)

## 订阅复用与跨入口边界

读者可通过本机网关 Magpie 将已配置的订阅或路由组作为 HTTP 模型服务，也可直接连接模型 API 或本机 Ollama。首次引导先读取网关目录，由读者选定实际使用的路线。工具、图像和输出额度按这条路线的能力配置。演示制作要求模型能接收预览截图。服务和用途绑定由各宿主按 ADR-0186 保存并热应用。网关自行决定如何访问上游，例如 Magpie 的 Claude 订阅会调用本机 Claude CLI。配置耗时与真实订阅的首段讲解耗时分别验收。[ADR-0186](0186-multi-protocol-reader-model-providers.md) · [Magpie 订阅实现](https://github.com/yetone/magpie#subscriptions) · [网关协议](https://github.com/yetone/magpie/blob/main/docs/reference.md)

跨工具学习保留 **「外部客户端 → 本机 Reader」** 单向接入。访客 `book_mcp` 提供指定书籍的检索和原文。Claude Code、Codex、OpenCode、终端或 ChatGPT Web 经读者授权的个人 CLI/stdio MCP，可继续保存笔记和接续学习任务。公共 Reader 持有学习事实、原文证据与帮助归属。[个人学习 CLI 与 MCP](../个人学习CLI与MCP.md)

## 否决的备选方案

- **在书内 ACP 补齐教学提示词与演示工具**会要求两套执行器持续同步取证、教学约束和页面交付逻辑。外部客户端仍掌握其系统提示词、压缩、权限确认及错误报告，Reader 还要为每个回合完成握手。
- **保留书内 ACP 作为并列入口**会延续试学中观察到的问题。模型尚未配置时，读者把已登录的编程 Agent 当成了最短路径。把订阅接入放在模型设置和首次提问处，能在这一步直接解决配置问题。
