# Linux 多人阅读现网运行说明

2026-12-07 **09:58 HKT** 已在 `115.190.121.150` 重启恢复后清理残留编译目录并完成前端热更新（沿用 `thinking-coach-20261206` 服务端，重启后服务 PID **658**，control schema 保持 **24**，`control.sqlite` 完整性校验 `ok`、50 个账号、33 份出版物；根分区恢复至 **4.5 GiB 可用 / 89% 已用**，`2.0 GiB` `/swapfile` 与 `understand-book-multi`、`nginx`、两项定时器均为 `active`）。本次上线全站对话区「上下两行定死空间」修复：移除教练页外围定死档位条/锚点条/8 条子结论条（统一移入 `.coach-scroll` 且子结论按安全前缀去重并默认折叠抽屉，全量 KaTeX 公式渲染），移动端输入框 `16px` 防 iOS Safari 自动放大裁边、多行输入自动伸缩、悬浮「记一下」避让 `.coach-composer`，并同步收紧答疑底栏单行、个人讨论、闭卷「练到会」与画板讨论区。旧入口文件备份于 `/opt/understand-book/backups/dialogue-space-20261207`，保留 `admin/` 与旧版哈希资源防在开标签页 404；公网 `https://understandbook.top` 经 `verify-web-release.py` 逐字节校验 3 个 HTML 入口、10 条路由与 13 份静态资源（`reader-TWI1wcq0.js`、`reader-qlVOdG72.css`）全部 `passed`，付费模型调用 **0 次**。注：昨日 3.6 GiB 内存机器上无 `-j 1` 并发编译 `server` 导致卡死，后端 `thinking_coach.rs` 的 5 条上限改动留待后续低内存 `-j 1`（或本地交叉编译）随下一次后端发布合入，当前前端已完整生效去重与默认折叠。

2026-12-06 **10:53 HKT** 已在 `115.190.121.150` 上线 [ADR-0199](adr/0199-explicit-thinking-coach-mode-and-bottleneck-drills.md)「显式双挡思维教练与三层死因分流训练」全量云端版本 `thinking-coach-20261206`（源码基于 `31c42129` 工作树导出 4,183 份文件并校验 SHA-256），服务 PID 由 `3401` 切至 **41507**，control schema 保持 **24** 无数据迁移。停服备份 `control.sqlite`、49 个学习库及 3 处发布配置至 `/opt/understand-book/backups/thinking-coach-20261206` 后完成切换；50 个 SQLite 数据库（49 个账号、33 份出版物、49 个学习库共 3,652 条记录）完整性校验全部 `ok`。公网 `https://understandbook.top` 经 `verify-web-release.py` 逐字节核验 10 条 HTML 入口与 13 份静态资源全部通过（保留旧版哈希静态资源防在开标签页 404），MiniLM 语义检索与四项演示能力 `ready`，未登录 401、读者 29 份／管理员 30 份书库、学习空间、后台账号／运维／模型设置及新增 `/api/workspaces/<id>/tutor/thinking-coach`（`state` 与 `readiness`）均 HTTP 200，付费模型调用 **0 次**。清理本次 Rust 编译中间产物后根分区可用 **4.5 GiB（88% 已用）**，`understand-book-multi.service`、`nginx`、`understand-book-operations.timer`、`understand-book-external.timer` 均为 `active`；本地验收回执位于 `docs/evidence/thinking-coach-release-20261206/`。另提醒 `model-rates.json` 将于 **2026-12-08 00:00 HKT** 到期需按期续接。

2026-12-05 **16:57:50 HKT** 因原主站 `184.195.172.171` 失联，已在火山引擎 `115.190.121.150`（CentOS Stream 9，挂载 2 GiB `/swapfile`）完成最新异地 Restic 快照 `cf090630`（2026-11-15 14:01 HKT）的业务数据还原与当前云端版重编上线，版本 `volcengine-restore-20261205`，服务 PID **3401**，control schema **24**。50 个 SQLite 数据库（49 个账号、33 份出版物、49 个学习库）完整性校验通过；源站 `115.190.121.150:443` 直连核验首页、阅读页、后台、未登录 401、读者 29 份／管理员 30 份书库、学习任务、画板、历史对话、视频封面、MiniLM 语义检索、四项演示能力 `ready` 及 IP 个人站 `personal-site` 全部 HTTP 200，模型调用 0 次，根分区剩余 **5.1 GiB（87% 已用）**。**待用户在 Cloudflare 控制台将 `understandbook.top` 的 `A` 记录从失联的 `184.195.172.171` 改回 `115.190.121.150`（保持橙色云朵代理）后公网域名即刻恢复**；另注 `model-rates.json` 将于 **2026-12-08 00:00 HKT** 到期需及时续接，且 11 月 16–26 日原主站未传出的数据不含在 `cf090630` 快照内。本地验收回执位于 `docs/evidence/volcengine-restore-20261205/origin-verification.json`，配置切换前备份位于 `/opt/understand-book/backups/pre-cutover-20261205`。

2026-11-26 **15:33:34 HKT** 在 `all-pending-20261126` 上发布《复旦统计》（`fudan-stat-calibrated`），发布 ID 为 `01a216c6-0bf1-7292-b9ce-552767424a8a`。54 个现有账号获得阅读权限，后续注册账号自动获得相同权限（普通读者书目 31 → 32，管理员 32 → 33）。维护用时 **8.549 秒**，当前服务 PID **562456**；控制库发布前备份与验收回执位于 `/opt/understand-book/acceptance/fudan-stat-20261126`。公网真实浏览器验证书目、书籍学习首页刷新、正文、153 张插图抽检、Tutor `ready`、未登录 401 及自由阅读顶栏无第二行横栏全部通过。[书籍入口](https://understandbook.top/index.html?view=learning&collection_book=fudan-stat-calibrated&collection_publication=01a216c6-0bf1-7292-b9ce-552767424a8a) · [公网回执](performance/fudan-stat-publication-20261126/public-verification.json)

2026-11-26 **13:36:12 HKT**，正式网站已全量合并切到 `all-pending-20261126`，当前 PID **560164**，control schema **24**。此次更新包含移除云端自由阅读主导航下方的书名横栏（将「书籍学习首页」与「本书课程 →」收进右上角「更多阅读工具」）、讲后三图与课内表达（Teach-Back）以及 11 月 20 日以来的全部云端前后端改动，并保留 11 月 20 日两处热修。停接单 **42.276 秒**，54 个学习库共 4,263 条记录、54 个账号、35 个出版对象、4,269 条模型账本及《财富自由革命之路》54 项授权与默认授权逐行保留；公网 4 个 HTML 入口、9 份引用资源、普通读者 31 份／管理员 32 份目录、正式服务、Nginx 与两项定时器均正常，模型探针请求 0 次。清理本次构建中间产物与隔离副本后根分区可用 **6.809 GiB（8.91%）**。冷备恢复点 `/opt/understand-book/backups/all-pending-20261126`。[发布范围、验证与回退](performance/all-pending-release-20261126/README.md)

2026-11-20 **01:37:22 HKT**，`all-pending-20261120` 已完成书架及阅读顶栏热修。当前 PID **488392**。书架沿用真实名称或既有书籍标识，无目录长书的标题随当前阅读位置更新。普通读者 31 份、管理员 32 份目录项与旧版逐条一致；正式站、Nginx 和两项定时器运行正常。[正式回执](performance/book-title-20261120/final-health.json) · [热修范围与恢复点](performance/all-pending-release-20261120/README.md#公网对照发现的两处热修)

2026-11-20 **01:07:50 HKT**，正式网站切到 `all-pending-20261120`，PID **480978**。此次更新包括云端 Reader 与 Admin 的双发行装配、带读与闭卷、专注阅读、理解记录，以及长对话压缩与截断恢复。停接单 **24.396 秒**，54 个学习库共 4,194 条记录逐行保持；《财富自由革命之路》的 54 项读者授权和新账号默认授权均保留。恢复点 `/opt/understand-book/backups/all-pending-20261120`。[发布范围、验证与回退](performance/all-pending-release-20261120/README.md)

2026-11-19 **10:55 HKT** 清理正式站根分区：移除四处发布目录的 Rust 编译中间产物及三处旧验收环境的 Web 构建产物，释放 **6.35 GiB**。根分区可用空间从 **2.31 GiB** 增至 **8.66 GiB（11.33%）**，使用率从 **97%** 降至 **89%**。正式服务 PID **440154** 持续运行，公网首页返回 200，未登录访问 `/api/auth/me` 返回 401，巡检已解除磁盘告警。

11 月 15 日生成的本地快照仍待异地传输，最近一次重试被 Restic 仓库遗留的独占锁阻塞。待传快照及既有备份均已保留。

2026-11-17 **15:48:46 HKT** 在现有 `all-pending-20261116` 上发布《财富自由革命之路》，发布 ID 为 `01a1e87a-baa2-7441-b85d-17673186431e`。54 个现有账号获得阅读权限，后续注册账号自动获得相同权限。普通读者通过正式域名从书库进入书页并打开正文，封面和 Tutor 就绪状态均已验证。维护用时 **9.851 秒**，服务 PID **440154**。发布和验收回执、发布前控制库快照位于 `/opt/understand-book/acceptance/wealth-freedom-revolution-20261117`。[书籍入口](https://understandbook.top/index.html?view=learning&collection_book=justin-sun-z-library-sk-1lib-sk-z-lib-sk&collection_publication=01a1e87a-baa2-7441-b85d-17673186431e)

2026-11-16 **19:12:42 HKT** 已热更新普通提问／课程恢复期间“练到会”标题闪现修复：未知状态使用翻页加载动画，确认练习后才显示练习界面。沿用 `all-pending-20261116`、PID **430880**，服务未重启；公网 10 个入口及 13 项资源通过。恢复点 `/opt/understand-book/backups/closed-book-loading-20261116`。[发布与验证记录](performance/closed-book-loading-20261116/README.md)。

2026-11-16 **17:56:12 HKT** 已将尚未上线的云端代码统一切到 `all-pending-20261116`，PID **430880**。包含书籍／成套课程学习入口、原任务恢复、应用与闭卷练习、课程筛选、画板视频及后台修改；17:57:38 发布《最优化方法 I》及三课，原 AI Infra 双课保留。维护 **62.935 秒**，**53 个学习数据库、3,717 条记录**逐行保留，schema 不变。**662 项相关检查**、生产备份副本验证、公网资源与账号、两本书桌面／手机浏览器验收通过，模型调用 0 次。恢复点 `/opt/understand-book/backups/all-pending-20261116`；备份及运维定时器均恢复 active。[完整发布、内容与恢复记录](performance/all-pending-release-20261116/README.md)。教学质量 LE5 沿原记录保留待验收。以下保留历史。

2026-11-13 **22:11:01 HKT** 已上线阅读器 `<sub>` / `<sup>` 显示、跨上下标完整划线与引用，以及新对话快捷按钮移除、演示页开关常驻。沿用 `all-pending-20261113`，当前 PID **359409**；前端热更新，服务端分组补丁重开维护 **27.978 秒**，无数据迁移。同期发布《数据科学与知识工程：复习与开卷速查（公式详解版）》，49 个现有账号及未来账号按既有默认规则可读，原有预构建文件保留。Linux 132 项前端测试、多人划线接口回归及正式构建通过；正式域名实测选中、划线、刷新、完整引用与返回，以及桌面／手机新对话界面通过。回退点 `/opt/understand-book/backups/reader-scripts-20261113`。发布、验证与恢复记录。以下保留历史。

2026-11-13 **15:01:12 HKT** 已合并上线近期待发布的云端改动，包括理解地图、课程与补学、教学观察隔离、教师纠错与档案修订、音乐表达、语音输入及后台管理。当前版本 `all-pending-20261113`，control schema **24**、learning schema **7**；切换维护 **42.984 秒**，**49 个学习数据库、3,347 条记录**逐行保留。Linux 六个正式程序及读者／后台 Web 构建通过，**1,443 项相关自动化检查、6 个受控浏览器场景**通过；公网 10 个入口、13 项资源、旧账号、桌面／手机及后台验证通过。备份任务于 15:03 正常重开服务，最终 PID **350828**；新增付费模型请求 **0 次**。恢复点为 `/opt/understand-book/backups/all-pending-20261113`。教学归纳仍有旧状态未完整更新等已知问题。完整发布与恢复记录。以下保留历史。

2026-11-11 **20:12:08 HKT** 已热更新来源阅读的目录同步、正文宽度及紧凑布局，沿用实际运行版本 `delivery-repair-20261111`、PID **285614**。Linux 36 项相关测试、类型检查与多人前端构建通过；公网 10 个入口、13 项静态资源及普通账号／管理员读取通过。补齐当前静态目录缺失的既有后台构建；未重启服务、无数据迁移。发布与恢复记录。以下保留历史。

2026-11-11 **11:09:07 HKT** 已上线两门探究课及三维知识对象，11:10:20 发布 **AI Infra · 资源与批处理决策课**，11:25:19 正式 HTTPS 验收通过。当前版本 `inquiry-course-20261111`、PID **269674**，control schema **24**，learning schema **6 → 7**。两课包含原文来源、概念与多轮实验、针对性反馈、理解记录、决策与迁移及三维对象操作；公开入口见共享预构建工作区。完整备份及独立恢复检查通过，**3,146 条**原学习记录逐行保留；切换维护 **289.026 秒**。两课真实预测反馈、理解入库、桌面／手机及对象提问草稿验证通过，验收费用 **0.156227 元**，专用账号已停用。开放后恢复须保留 schema 7 与新增学习数据。上线、验收与恢复记录。以下保留历史。

2026-11-09 **13:27:56 HKT** 已完成运行修复发布，当前版本 `operations-remediation-r2-20261109`、PID **207632**、schema **24**，最终切换维护 **31.883 秒**。视频检索位置可接续原文读取；浏览器不可用时停止无效重绘；告警恢复按具体能力判定，并补齐联网费率、历史预占提醒。按用户批准释放 **472 条、128.654186 元**历史预占，未知供应商成本保留并由平台承担。真实视频及白板验证、重新登录读取、现有账号数据检查通过。材料补建按用户决定暂缓。检查与修复记录 · 发布与验证证据。

2026-11-09 **12:08:25 HKT** 已修复画板预览浏览器路径漏配，正式 HTTPS 的画板制作、预览、保存及重新登录读取通过，验证费用 **0.043705 元**。沿用 `continuous-source-20261108`、schema 23，PID **201165**，配置切换维护 **3.531 秒**；新增启动前浏览器与渲染资源检查，自动巡检已确认恢复。修复与验证记录。

2026-11-08 **18:10:47 HKT** 已上线统一的文字来源阅读，版本 `continuous-source-20261108`、PID `195637`，切换维护 **28.447 秒**。候选基于 `operations-observability-20261108`，沿用生产数据根 `production-20261031` 和 schema 23，恢复点为 `/opt/understand-book/backups/continuous-source-20261108`。Linux 115 项前端定向测试与正式构建通过。公网验证覆盖引用高亮、前后分页、工作区首页和阅读现场的笔记来源、桌面 1440px 与手机 390px、关闭后返回笔记。课程来源随探究短课发布。切换回执 · 公网验证。

2026-11-08 **15:31:43 HKT** 已上线业务可用性、失败明细及自动邮件告警，版本 `operations-observability-20261108`、PID `192657`，最终切换维护 **14.791 秒**，控制库升级至 **schema 23**。每分钟独立巡检并向 `zjxlijo@gmail.com` 通知异常、升级和恢复；两封演练邮件已确认收件。费率覆盖检测、历史结果补录、用户与运维计数分离、正常/不可读/到期的隔离验证及正式问答通过，实际验证费用 **0.017793 元**。首次尝试被新监测的供应商匹配错误拦截，已恢复旧版后修正、复测并重发。沿用原数据根；上线证据、邮件规则与同机监测边界。

2026-11-08 **10:42:21 HKT** 已续接到期模型费率并恢复问答，10:42:40 正式 HTTPS 真实提问成功保存及交付。费率与 `adaelon` 原额度期均续至 **2026-12-08 00:00 HKT**，原余额与历史费用保留；版本仍为 `tutor-locality-20261106`、PID `188030`、schema 22。两次维护分别 13.180 / 3.751 秒，第二次修正替换配置的服务账号读取权限。验证实际费用 **0.016020 元**；原四轮失败及两轮运维验证均保留。故障、恢复与续接记录。

2026-11-06 **15:00:51 HKT** 已上线 Tutor 的 Pass1/discourse 取证和理解承接，版本 `tutor-locality-20261106`、PID `179438`，维护 **10.511 秒**。Linux 四项真实读源检查、8 项续读回归与正式账号、公网检查通过，额外模型费用 0 元。数据根 production-20261031、schema 22。发布记录。

2026-11-06 **09:53:50 HKT** 已上线谱面乐器导航和收起入口，基于当前 `coach-cost-20261105` 仅更新前端，PID `166920` 保持。Linux 39 项相关测试、类型检查、多人构建与静态入口检查通过；正式贝九桌面、390px 手机及连续播放翻页验证通过。根盘当前约 99% 已用，旧开发目录 `target/debug` 有约 23.36 GiB 可清理构建产物；尚未删除服务器文件。发布与磁盘检查。

2026-11-05 **15:55:12 HKT** 已上线知识树、理解果实及苏格拉底问答联动，版本 `knowledge-tree-socratic-20261105`、PID `159704`，维护 **9.174 秒**。Linux 25 项相关检查、163 项 Web 检查与六个正式程序构建通过；正式账号可读的 25 份材料、28 个发布版本均成功返回知识树，桌面／手机入口、真实模型提问、“先到这里”及草稿保留通过。沿用 production-20261031、schema 22，无数据迁移。发布、公网与恢复记录。

2026-11-05 **00:06:00 HKT** 已上线音乐回答中的可听谱例与 Yamaha C5 原始无损钢琴，版本 `answer-piano-lossless-20261104`、PID `152604`，维护 **25.586 秒**。Linux 21 项音乐检查、152 项 Web 检查及六个正式程序构建通过；正式贝九第 17–21 小节的真实 Agent 回合、四键同亮、和弦接续、FLAC 请求、来源重开与桌面/手机点听通过。沿用原数据根、schema 22，无数据迁移。发布与恢复记录。

2026-11-04 **18:51:04 HKT** 已继续热更新普通对话区阅读空间，覆盖音乐伴听、阅读问答和手机。正式 HTTPS 的长回复样例中，1524 × 694 窗口的侧栏回复高 484px、输入栏高 69px，手机无横向溢出，页面运行错误为零。沿用 `reading-followup-20261104`、PID 138264，维护时间为零。普通对话发布与公网记录。

2026-11-04 **16:54:07 HKT** 已合并发布演示分屏阅读空间、演示快照只读和发送备份提示修复，版本 `reading-followup-20261104`，PID `138264`。后台构建期间网站正常服务，确认活动任务归零后切换，维护 **30.056 秒**。Linux 131 项相关检查、多人前端及六个正式程序构建通过，切换前后的账号读取与制作能力一致，沿用 production-20261031、schema 22。发布与恢复记录。

2026-11-04 **15:14:58 HKT** 已更新正式站音乐伴听的自动翻页。实际 HTTPS 阅读器以 1× 连续播放《魔王》，在慢网测试中自然跨过全部 8 个分页点，全程保留可读谱面。手机翻页和临近页尾恢复播放也已验证。实播与发布记录

2026-11-04 已更新原谱阅读器的底部常驻小地图，01–09 及回听标记直接控制原声定位，完整导览以浮层打开。正式《魔王》桌面和手机九组交互验证通过，谱面区域高 562px、播放栏高 83px；沿用 `presentation-scenes-20261103`。见真实页面与发布记录。

2026-11-04 **09:48:18 HKT** 已发布“舒伯特—李斯特《魔王》（原谱跟听）”：259 秒原声、9 页原谱、148 小节、5309 个音头及 165 个休止符，维持“部分跟谱”提示。39 个现有及未来站内账号默认可读，正式 HTTPS 的 15 项播放、谱面、权限及手机检查通过。沿用 `presentation-scenes-20261103`、schema 22，程序未升级，无数据迁移；默认授权维护 20.938 秒，服务 PID `124236`。见发布与恢复记录。

2026-11-03 **21:03:36 HKT** 已上线演示页选型、五个场景及三维制作指导，版本 `presentation-scenes-20261103`，PID `103148`。Linux 17 项回归、15 组场景预览、读者／管理员读取与公网资源检查通过；维护 17.807 秒，沿用 production-20261031、schema 22，无数据迁移。发布与恢复记录。

2026-11-03 **19:57:11 HKT** 已上线 Tennstedt 1992 贝九四乐章，版本 `beethoven9-tennstedt-20261103`，PID 97114。330 页总谱、四章原声及六段合成示范已向 38 个现有与未来站内账号开放；公网实播、补页及手机导览通过。沿用 production-20261031、schema 22，无数据迁移；两次维护分别 9.681 / 6.152 秒。原服务功能和用户数据保留，旧 Coates 继续撤下。见正式发布与恢复记录。

2026-11-03 14:57:24 HKT 已上线“记一下”自动避让操作按钮修复，沿用 `music-publication-20261103`，PID 91848 保持。公网桌面、低高度窗口及 390/320px 长草稿、拖放避让与发送命中通过；真实请求中普通点击停止返回 HTTP 200，测试对话已清理。刷新阅读页面使用新版；发布、截图与恢复记录。

2026-11-03 14:28:30 HKT 已发布吴冠中《审美力》当前完成的预构建成果，书籍 `shenmeili-wu-guanzhong`，默认发布 `01a1a018-4dd9-76e3-bac0-b6d116a0e7b9`。按项目默认规则向现有及未来站内账号开放；561 个正文叶节点、全书结构和 Tutor 公网验证通过，正式教学材料仍在准备中。沿用 `music-publication-20261103`，默认授权维护耗时 0.35 秒，服务已恢复。详见发布及验证记录。

2026-11-03 11:24:32 HKT 已上线阅读顶栏与目录布局，沿用现网版本 music-publication-20261103、PID 88489。完整书名位于左侧目录顶部，顶栏显示目录、章节和进度。11:26 HKT 公网桌面及 390/320px 实际目录开合、选章返回正文检查通过。前端恢复点和证据见发布记录。

2026-11-03 00:14:30 HKT 已合并上线阅读输入引导、学习入口、演示开关、发送按钮、画板首页、新手引导及模型限流恢复。当前服务器 `184.195.172.171`，版本 `all-pending-20261102`，PID `84751`，正式数据根 `/opt/understand-book/data/production-20261031`；维护 26.738 秒，无数据迁移。353 项前端与 74 项后端检查、隔离副本和公网接口及桌面/手机页面验证通过。默认前台模型并发和活动回合上限为 8；旧版本与配置恢复点保留。详见本次发布记录。以下为历史记录。

2026-10-30 17:49 HKT 已上线用户确认的“记一下”浮动入口：移除底部整行占位，自动避开可见输入区和手机导航，可拖动、记住位置，一点击入正文并继续草稿。基于当前线上 `all-pending-20261030`，仅替换 Reader 前端入口和相关资源；PID 524591 保持。17:50 HKT 公网资源字节与读者登录读取通过，17:52 HKT 公网桌面／手机交互及截图验收通过，刷新页面生效；[发布与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/note-launcher-20261030/README.md)。

2026-10-30 16:57 HKT 已上线发送按钮避让与画像导航：随手记入口独立占位，发送不再被“继续写／我的想法”遮挡；主导航改为“问答 · 画像 · 工具”。沿用 `all-pending-20261030`，仅更新前端，PID 524591 保持。17:01 HKT 公网桌面/手机验收通过，刷新页面生效；[验证与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/send-button-20261030/README.md)。

2026-10-30 16:38 HKT 已恢复合并发布漏掉的 12 个后台静态文件，`/admin/invites` 等后台入口恢复正常。沿用 `all-pending-20261030`，服务 PID 524591 未变；未重启服务或改写业务数据。发布包已补齐，并增加安装前、切换前及公网网页资源检查。10 个公网页面、13 个入口引用资源和 9 个后台读取接口通过；详情及浏览器验收限制见[后台 404 修复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/admin-static-repair-20261030/README.md)。

2026-10-30 15:16:36 HKT 已合并上线随手记浮窗与消息／画布／演示关联、自由图解与右侧提问区、来源行内公式排版。当前 release `all-pending-20261030`、PID 524591，control schema 22；Memory 按账号加载升级至 6。60 份聊天、106 份画布文件、23 份记忆原内容、1 个空间笔记本和 18 条额度记录保留。候选真实数据写入、桌面／手机与公网验收通过。首次历史 schema 门禁误判已自动恢复后修正，最终切换维护 9.8 秒。已开放后的恢复不能直接使用旧 schema 5 程序或覆盖新数据，详见[发布与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/all-pending-release-20261030/README.md)。后续继续以实际线上源码为基线，以下保留历史。

2026-10-30 13:03:37 HKT 已上线画板来源版本绑定修复，当前 release `board-source-publication-20261030`，PID 514831、schema 22，维护 13.92 秒。从实际线上 `personal-notes-20261030` 仅合入来源保存与读取修复，现有可编辑导图、笔记和阅读功能保留；新画板在保存候选前记录确切出版版本，旧画板按原回合或画板中的版本恢复来源。60 份聊天、106 份图板文件和 18 条额度记录保持，无数据迁移。最新《上下文状态》导图的数据副本中，14 个来源从全部 404 恢复为全部可读，原文弹窗、高亮、滚动和返回画板已实际验收。见[修复、验证与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-source-publication-20261030/README.md)。以下日期段落保留历史。

2026-10-30 12:34:24 HKT 已发布《为什么钢铁做成的军舰不会沉入海底》并按用户指定设为仅 `adaelon` 可读，无未来账号默认授权。默认发布 `steel-warship-buoyancy / 01a18b15-50e0-76b1-8266-5586050ec579`，标准深读六阶段完成、Pass2 禁用，Tutor 与正式教学素材均 ready；12:36:41 HKT 公网其他账号拒绝访问及后台授权验证通过。服务仍为 `personal-notes-20261030`，发布和访问调整无程序升级或数据迁移。见[发布与验证记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/steel-warship-publication-20261030/README.md)。

2026-10-30 11:50:34 HKT 已将 PN1–PN6、服务端统一供应的 MiniLM 语义召回与隐藏首页 Windows 下载入口合并上线。当前 release `personal-notes-20261030`，PID 506143，control schema 22、MemoryDocument schema 5，维护 10.57 秒。58 份聊天文件、100 份图板文件、1 个空间笔记本及 18 条额度记录保留；读者和管理员的公网能力检查、桌面/手机界面验收通过。MiniLM 由服务器安装、检查与预热，用户无须配置模型。真实版本、合并基线、模型供应、数据副本验证和恢复边界见[发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/personal-notes-20261030/deployment/README.md)。后续发布仍从实际 release 合并，以下日期段落保留历史。

2026-10-29 23:55:12 HKT 已上线 MA0–MA5：主 Agent 按需计划并完成取证、制作与交付，默认教师成稿审核退出等待路径，两类教练及正式学生评分保留。当前 release `main-agent-planned-20261029`，从实际线上 `reader-outline-20261029` 合并，PID 475325、schema 21；维护 11.72 秒，无数据迁移，57 份聊天、100 份图板文件和 17 条额度记录保持。2026-10-30 00:09 公网资源与账号能力、00:10 桌面／手机实际阅读验收通过；详见[发布记录与恢复点](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/main-agent-planned-20261029/deployment/README.md)。主工作树仍未包含全部既有线上功能，后续发布以实际 release 为基线。以下日期段落保留历史。

2026-10-29 10:26:13 HKT 已上线独立书架显示名称，当前 release `catalog-title-20261029`，在 `board-source-window-20261028` 基础上仅修改标题读取。10:27:10 公网管理员与普通读者验证《失败的逻辑：事情因何出错，世间有无妙策》中文书名及原书阅读通过；出版包、账号授权与资料类型保持。维护 7.06 秒，无数据迁移，详见[书架名称修正](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/catalog-title-20261029/README.md)。

2026-10-29 00:09:26 HKT 已上线画板全屏、书内主张引用规则与可连续滚动的临时原文阅读窗口。当前 release `board-source-window-20261028`，源码 `ce641fdd`、PID 422201、schema 21；维护 10.31 秒，无数据迁移，54 份聊天文件、100 份画板文件及 17 条额度记录保持。生产副本与公网验证通过，旧来源中 8 个缺失出版版本的问题经旧程序对照确认保持。刷新云端页面后生效，详见[发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-source-window-20261028/README.md)。

2026-10-28 20:28:02 HKT 已上线可编辑思维导图、页面返回恢复、画板纠错和后台实时监控，20:33 公网复核通过。当前 release `editable-mind-map-20261028`，PID 407117、schema 21；维护 10.11 秒，无数据迁移，53 份聊天、88 份画板和 15 条额度记录保持。见[完整上线记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/combined-release-20261028/README.md)。发布源码提交 `341dcd4d`，位于 `codex/combined-release-20261028`；独立工作树 `../understand-book-mind-map`。后续发布应从当前 release 或该提交继续合并，主工作树尚未包含全部线上源码。以下日期段落保留历史。

2026-10-28 17:43:29 HKT 已上线零基础教学默认与对话接续规则；当前 release `beginner-dialogue-20261028`、PID 400133、schema 21。维护 9.63 秒，无数据迁移；50 份聊天、85 份画板及 13 条额度周期保持。Linux 构建、数据副本旧画板读取和公网读者／管理员入口通过。已有聊天在下一轮使用新规则。见[上线与验证记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/beginner-dialogue-20261028/deployment/README.md)。以下日期段落保留历史。

2026-10-28 13:58:50 HKT 已上线 Rust 讲解与原生画板表达规划改进；当前 release `rust-board-teaching-20261028`、PID 392557、schema 21。维护 9.63 秒，无数据迁移；50 份聊天、85 份画板和 13 条额度周期保持，线上空间笔记与注册行为保留。合并前端 57 项测试、Linux 实际预览、隔离数据副本 8 张旧画板及公网读者／管理员入口通过。刷新页面使用新版。见[合并发布与验证记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/rust-board-teaching-20261028/deployment/README.md)。以下日期段落保留历史。

2026-10-28 10:35:23 HKT 已合并上线画板元素样式、数学排版、创作指导与播放后关系线保留修复；当前 release `board-visual-math-20261028`、PID 375303、schema 21。维护 11.19 秒，无数据迁移；原 46 份聊天、85 份画板文件和 12 条额度周期保持，空间笔记及邮箱注册／内测不限额度功能保留。80 项相关前端测试、Linux 服务账户实际预览、数据副本 8 张旧画板读取通过；10:37:25 HKT 公网入口、9 份 JS/CSS、画板预览资源及读者／管理员接口复核通过。刷新云端页面使用新版，已有画板沿用原位置。见[合并发布与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-appearance-20261028/deployment/README.md)。以下日期段落保留历史。

2026-10-27 23:06:31 HKT 已上线后台复核有限重试、孤儿取消、模型请求时限、用户锁及 SSE 并发修复；当前 release `capacity-fixes-20261027`、PID 339783、schema 21，保留此前空间笔记与内测不限额度。维护 12.15 秒，切换检查无在途或排队问答；两条孤儿任务已取消，44 份聊天文件及 10 条额度周期保留。数据副本与公网登录／阅读／历史／管理入口通过。200 人候选配置未启用，未压测；见[发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/capacity-200-20261027/deployment.md)。以下日期段落保留历史。

2026-10-27 18:26:17 HKT 已补齐《西方经济学（宏观部分·第八版）》197 张图片；18:29:25 HKT 普通读者经公网逐张验证全部 HTTP 200、内容与本地已解码图片一致，缺图 0，随后正文及 4 张完整补图的浏览器抽查通过。原发布 ID、正文、结构、读者授权和阅读位置标识保持；release 仍为 `registration-gift-20261027`，验证时 PID 317538、schema 20。成功修复维护 9.54 秒，备份及首次启动探测回退记录见[插图恢复与线上验证](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/macro-image-recovery-20261027/README.md)。刷新原书即可加载图片。以下日期段落保留历史。

2026-10-27 18:15:03 HKT 已上线邮箱注册赠送：注册成功同事务开通 10 元 AI 使用额度、30 天有效，重复提交不重复赠送；注册前和成功提示已同步中英文。用户指定漏领账号已补发 10 元，有效至 2026-11-26 18:14:32 HKT。当前 release `registration-gift-20261027`、PID 316139，schema 20；数据副本完整注册、补发重试、原账号健康与公网资源复核通过。见[发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/registration-gift-20261027/README.md)。

2026-10-27 12:18:50 HKT 已不停服发布《庄子》当前已完成的预构建成果，书籍 `zhuangzi`，默认发布 `01a17b95-11ce-77a0-a914-d4fdf470da73`。仅 `admin`、`adaelon`、`puff` 可读；正文、图片和全书结构公网验证通过，Tutor 可用，正式教学素材仍在准备中。服务 PID 283510 和现网 release 保持。见[发布与验证记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/zhuangzi-publication-20261027/README.md)。

2026-10-27 12:03:30 HKT 已合并发布画板候选—教学检查—正式保存链路和内测码游客体验，当前 release `board-chain-guest-20261027`、PID 283510、schema 20。用户原问题在真实隔离服务中完成生成与更正，最终 60 项内容、58 个原生图形及五步路线保存、内容和浏览器验收通过；合并程序恢复 34 个旧聊天、两个工作区及原画板一致。游客输码后直接进入，每枚码一次 5 元，开放邀请人可读默认材料并排除项目书；已修复既有自动默认授权与游客授权重复的问题。维护 33.43 秒，无数据迁移；首页、Reader、五份 JS/CSS 和公开游客入口复核通过。Windows 0.3.8 安装包保持，刷新云端页面即可。见[合并发布与验收记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-chain-guest-20261027/README.md)。以下日期段落保留历史。

2026-10-26 23:16:27 HKT 已发布刷新恢复修复，当前 release 为 `board-refresh-20261026`、PID 227778，schema 20。22:30 的新回复保存规则误用于旧画板回执读取，导致旧账号历史加载失败；22:45 已先恢复旧服务，本次将新内容判断与旧记录恢复分开，并保留上下文容量修复。最终程序使用含 2 个工作区、28 个聊天的实际账号副本验证书库、旧聊天、原画板及讨论，刷新重读一致；12 项保存测试通过。维护 11.71 秒，没有数据迁移，前端与 Windows 0.3.8 安装包未变。见[故障与发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-refresh-fix-20261026/README.md)。以下日期段落保留历史。

2026-10-26 22:30:08 HKT 已上线长对话续问的上下文容量判断与失败卡片修复，当前 release 为 `board-context-20261026`、PID 220655，schema 20。实际请求超长时先进入已有整理和压缩流程；未完成回复保留在讨论中，不再自动成为画板成果。维护 15.53 秒，切换时没有活跃任务，既有账号、书籍和正文检查一致，22:31 公网入口正常。前端资源和 Windows 0.3.8 安装包未变，云端窗口使用新服务。见[故障与发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-context-fix-20261026/README.md)。以下日期段落保留历史。

2026-10-26 21:44:30 HKT 已上线新画板运行反馈及原生图解教学检查修复，当前 release 为 `board-running-20261026`、PID 216245，schema 20。图解候选和实际预览进入保存前的教学检查；前端显示工作步骤，修复静止加载图标及跨画板残留完成提示。维护 16.45 秒，已有账号和资料目录保持一致；21:45:54 公网多人页面及所引用的 5 份 JS/CSS 与构建产物一致。见[故障与发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-running-fix-20261026/README.md)。以下日期段落保留历史。

2026-10-26 20:27:07 HKT 已完成 WB6 部署纠正与画板公式显示修复。19:27:17 HKT 将误装的本地版页面替换为多人云端构建；20:16:11 HKT 修正多人服务启动时的画板预览资源目录，维护 7.67 秒。当前 release `board-book-20261026`、schema 20、PID 211799。用用户失败轮次的原草稿在实际服务账户下重新预览，15 个原生图元能正常渲染；草稿仍有一处布局重叠，需要后续生成回合调整，不代表旧回答已重新交付。原账号、资料、画板及 Windows 0.3.8 下载保留。本次没有模型请求或数据迁移，详情见[部署纠正记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/reader-cloud-fix-20261026/README.md)。以下保留历史发布记录，18:48 的文件与接口检查未覆盖本次两个故障。

2026-10-26 18:44:57 HKT 已上线画板内直接提问、持续讨论、工作区相关历史检索、原生导图与原位改图。当前 release `board-book-20261026`、schema 20、验证时 PID 208500，维护 11.6 秒。真实两轮验收完成原节点改字、右移 80px 与完整蓝圈，历史原文和旧修订保留；AI Infra 8206 项预构建继续可导入。18:48:28 HKT 公网页面/资源/导入重开与 Windows 0.3.8 完整下载复核通过，专用 QA 账号已停用。见[WB6 发布与验收](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-book-20261026/README.md)。以下保留历史发布记录。

2026-10-26 12:57:20 HKT 已上线 Pass1、Discourse 与 BookStructure 直接加入知识画板，修复 AI Infra 既有预构建不出现在目录的问题。当前 release `board-prebuild-20261026`、schema 20、PID 174506，维护 14.8 秒。三类共 8,206 项，支持分类与全量搜索、导入重开和原文预览；既有账号、授权资料、数据根与 Windows 0.3.8 下载保留。本次无模型调用，专用验收账号已停用。见[发布与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/board-prebuild-20261026/README.md)。以下保留历史发布记录。

2026-10-26 11:06:09 HKT 已发布 Windows **0.3.8**，更新本机阅读资源、原生中英文菜单与语言接续，连接当天最新云端版本。官网两个下载入口完整文件比对通过；原生 7 项、前端 8 项测试通过。仅替换下载文件，release `combined-20261026`、PID 162658 保持，无服务重启或数据库修改。真实安装与 WebView2 启动验证被自动审批阻止，本机仍为 0.3.7；证据、限制与旧包恢复见[Windows 发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/windows-release-038-20261026/README.md)。以下保留历史发布记录。

2026-10-26 09:27:37 HKT 已合并上线知识画板 WB1–WB4、公式输出、Harness 缓存机制、LangSmith 观测修复，以及此前未上线的构建与结构提取改动。当前 release `combined-20261026`、schema 20、PID 162658；维护 14.48 秒，原数据根、账号、授权资料及首页与管理界面保留。发布前发现并修复 Messages 续问的计价格式兼容问题；实际模型两轮与恢复续问、费用结算、Linux 画板预览及公网桌面／手机关键流程通过。Windows 下载包仍为 0.3.7。详情见[合并发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/combined-release-20261026/README.md)。以下保留历史发布记录。

2026-10-24 20:28:55 HKT 已更新首页为阅读、视频与音乐的学习工作区，接入最新真实截图与中英场景展示。仅追加首页资源、原子替换 `home.html`，当前 release 仍为 `english-20261024`，服务 PID 34889 与 Reader 入口保持，无重启。首页独立包及公网验证见[发布与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/home-workspaces-20261024/README.md)。后续从远端旧源码重建首页时须带入本次源文件与文案。

2026-10-24 19:07:10 HKT 已上线网站与云端阅读器英文适配，当前 release `english-20261024`、schema 20、验证时 PID 34889。维护 12.85 秒，原数据、授权资料及今天的其他更新保留，管理后台继续中文。正式页面调用 `deepseek-v4-flash` 的三轮英文提问、中文提问与中文理解反馈，均完整输出英文；手机语言切换及刷新通过。Windows 下载包仍为 0.3.7。后台分析两项未成功及一条缺失用量记录据实保留，见[发布、真实模型与费用记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/english-release-20261024/README.md)。以下保留历史发布记录。

2026-10-24 08:00:15 HKT 已上线目标按资料与工作区恢复、历史演示首次读取修复，当前 release `goal-presentation-20261024`、schema 20、验证时 PID 733416。以原线上源码为基线收拢本次修改，维护 13.30 秒，账号、资料和数据根保留。线上接口及公网浏览器六组目标恢复、四次切换、历史演示首次读取与刷新恢复验证通过；测试账号已停用，模型调用 0。见[发布与验收记录](performance/goal-presentation-recovery-20261023/release-20261024/README.md)。以下保留历史发布记录。

2026-10-23 17:43:11 HKT 已上线开书等待优化与加载、取消、15 秒超时重试，当前 release `book-open-20261023`、schema 20、验证时 PID 691209。去掉旧 Reader 提前加载和重复恢复请求，开书时暂停 PDF 封面；响应丢失后的创建/隐式连接重试复用现场。同条件源站浏览器三次中位数：视频/文字进入 Reader 由 17.425/19.539 秒降至 4.570/3.860 秒。维护 12.18 秒，既有账号授权、资料与数据根保留；Windows 下载仍为 0.3.7。测试、测量网络边界、备份及上线复核见[发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/book-open-20261023/README.md)。以下保留历史发布记录。

2026-10-23 13:00:51 HKT 已上线谱面事实全链路与谱面截图提问，当前 release `music-score-images-20261023`、schema 20、验证时 PID 677907。舒伯特默认发布为 `01a16721-f123-7850-a8fd-b59c4beb1a1f`，课程第 3 版；Windows 0.3.7 已公开下载并更新本机安装。维护窗口 14.05 秒，历史账号授权与原数据根保留。候选服务、公网事实与媒体、完整安装包比对通过；真实模型图片联测含两条可解析来源。见[发布、验收与已知问题](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/music-score-images-release-20261023/README.md)。以下保留历史发布记录。

2026-10-21 已上线视频按需分段播放与启动链路修复，当前 release `video-playback-20261021`、schema 20、验证时 PID 551569。派生媒体先授权再由 nginx 发送，通过 `opt-understand\x2dbook-media.mount` 将播放缓存只读挂载到 `/opt/understand-book/media`，私有数据根保持 0700。Windows 0.3.5 已发布并安装。公网 Edge 完整阅读页首帧本次实测 26.919 秒，之前 90 秒内未出画面；限速对照为 67.490 → 13.986 秒。配置、数据准确性、Windows 验收与回退见 [视频播放发布记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/video-playback-release-20261021/README.md)。以下保留历史发布记录。

2026-10-21 20:32:05 HKT 已上线工作区封面与布局、视频可读标题及学习成果保存范围修复；当前 release `workspace-library-title-20261021`、schema 20、PID 541359。Windows 0.3.4 已发布并完成本机安装。见 [发布、验证与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/workspace-library-release-20261021/README.md)。以下保留历史发布记录。

2026-10-21 09:22:14 HKT 已上线云端学习配套服务、Reader/Admin 与 Windows 0.3.0 下载，release `cloud-20261021`，schema 19，PID 489592。升级前完整备份、旧业务数据副本比较、公网 API／资源和七条浏览器路径通过。价格、配额、真实课程仍未配置，个人上传未开放；运营准备宿主须在开售前接入。见[发布、验证与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/cloud-learning-20261020/release-20261021/README.md)。以下为历史发布记录。

2026-10-20 20:34:32 HKT 已上线 OM0–OM6 交互教学与学习接续，release `om6-20261020`，schema18，PID471137。服务、沙箱 worker 与 Reader 同步更新；原数据根保持，停服至恢复入口 14.84 秒，完整备份、API 与静态验收通过。公网七条页面检查完成，沿用既有小地图中文标签接口 501 限制。已有标签页刷新加载新版。见[发布、验证与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/interactive-teaching-continuity/release-20261020/README.md)。

2026-10-16 17:16 HKT 已上线目录跳转优化与专注阅读白底：跳转关键路径直接提交并携带正文，最近正文缓存、连续点击合并和旧读位/补载结果隔离；专注模式去掉右上角菜单，保留底部阅读工具。release `reader-navigation-20261016`、schema14、PID69724，前后授权材料与制作能力一致。见[实现、实测与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/reader-navigation-20261016/README.md)。

2026-10-16 16:02 HKT 已上线新版解释模板、三维制作与导出、演示版本/反馈、跨书补讲与理解接续、当日对话压缩修复。release `current-20261016`、schema14、PID64600；主服务、worker与前端目录一并更新。Linux Runtime611通过；前端127通过；Server795项经并行与逐项复验通过。Linux真实三视口WebGL预览与交付通过，无外部模型调用。reader11项/admin12项授权版本、正文、私有隔离和四项制作能力与切换前一致，停服至恢复本机验收11.88秒。见[上线与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/current-release-20261016/README.md)。下列旧日期段落保留历史。

2026-10-16 00:14 HKT 已上线上下文缓存稳定性 CC1–CC3，release `context-cache-20261015`、schema14、PID14712。基础 system 与指导差量发布、48 KiB 批量回收及精简 checkpoint 消费投影生效。Linux Runtime 590通过/0失败/4忽略；读者11项、管理员12项授权书籍版本清单与切换前一致，正文读取、私有书籍隔离、四项展示能力和公网入口通过。停服至本机恢复验收16秒，沿用原数据；线上长会话缓存率尚未测量。见[上线与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/context-cache-cc-20261015/deployment/README.md)。下列旧日期段落保留历史。

2026-10-15 22:44 HKT 已上线命令行书籍热发布，release `online-publication-20261015`、schema14、PID4476。22:48 HKT 真实热发布与同编号重试通过，PID不变；《深入 Understand Book》仅 admin、adaelon 可读。首次升级停启15.06秒，后续发书不需停服。见[上线、验收与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/online-publication-20261015/README.md)。下列旧日期段落保留历史。

2026-10-15 18:24:16 HKT 已发布目录长标题重叠修复，沿用 `current-20261015`。目录行按内容高度展开；线上《深入理解ai agent》292项在1440×900、1100×440、390×844均无文字越界，搜索及滚动通过。仅更新前端，服务PID 101669保持。刷新页面加载新版；见 [验证与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/outline-wrap-20261015/README.md)。

2026-10-15 15:15:29 HKT 已发布当前工作区的产品改动，release 为 `current-20261015`，Tutor 指导 `tb4.v5`，服务 PID 101669、active。包含正文/PDF专注分页、精确读位与来源接续、相关阅读器修复及新出题规则。15:30:19 HKT 同版追加首页内测群二维码，支持查看原图与保存，保留10月22日前有效提示；15:53:32 HKT 加入版权页脚、服务条款、隐私说明、联系我们与关于我们入口。两次首页更新均未重启服务。数据根与 schema 13 沿用，账号、材料、聊天及笔记保留。FP7 剩余性能验收按用户明确指令暂停，不宣称完整通过。见 [发布与回退记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/current-release-20261015/README.md)。下列旧日期段落保留历史。

2026-10-14 17:55:48 HKT 已发布理解判断问题的区分力与按需追问规则。现网 release 为 `tutor-question-discrimination-20261014`，Tutor 指导 `tb4.v3`，服务 PID 53917、active。新回合中的理解判断问题须要求未被代答的关系运用；证据不足保持尚未确认，按下一步教学需要追问。数据根与 schema 13 沿用，公网首页、登录、11 本授权材料及四项制作能力验证通过。见 [发布与恢复记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/tutor-question-discrimination-20261014/README.md)。下列旧日期段落保留历史。

2026-10-13 22:41 HKT 已发布《这一刀怎么补》（`last-hit-positioning`）与演示长图导出。现网 release 为 `last-hit-default-grants-20261013`，schema 13，4 个现有账号均已授权，以后创建的账号自动获得该书。演示工具栏点击“导出长图”可预览并下载保留当前 HTML 布局及参数的完整 PNG。服务 PID 3526、active；数据根沿用。实现、验证及恢复点见 [发布记录](默认材料授权与补刀站位发布.md)。

2026-10-13 21:46:44 HKT 已发布演示工作区布局修复：演示正文独占左侧高度，关联教学与作答移到右侧对应回合；从问答全屏打开演示时使用正确分栏，收起恢复原全屏状态。沿用 `tutor-response-fit-20261013` release，静态资源更新为 `reader-CfJ2PVJy.js` / `reader-BpRNSPKW.css`，服务 PID 8915 持续运行。正式首页、阅读入口与直接引用资源逐字节一致。见 [修复、验证与回退记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/presentation-layout-fix-20261013/README.md)。

2026-10-13 20:58 HKT 已发布 Tutor 表达判读与记忆适配修正，现网 release 为 `tutor-response-fit-20261013`，PID 8915。Tutor 指导采用 `tb4.v2`，历史教案可按原文与当前表达修订；指定错误理解已追加更正，原话、帮助条件和历史对话保留。数据根与 schema 12 沿用，公网首页、登录和四项制作能力 ready。原演示修复包含于此版本；详见 [实施与验证记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/tutor-response-fit-20261013/README.md)。

2026-10-13 19:51 HKT 已发布演示环境与失败终答修复，现网 release 为 `presentation-recovery-20261013`，数据根仍为 `multi-reader-to-tb-20261012`，schema 12；既有品牌与阅读前端保持。已修正生产执行器目录归属、隔离历史恢复演练实例，并让工具发现和终答反映真实环境状态。实际服务账户下的绘图、写页、三视口预览及交付通过，公网制作四项能力均 ready。见 [故障与部署记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/presentation-recovery-20261013/README.md)。下列旧日期段落保留历史。

2026-10-12 08:53 HKT 已整体发布 main 合并提交 `8497f29`（Tutor TC0–TC6、Reader 与 MCP0–MCP9），MCP10 正式 HTTPS 和恢复验收完成。现网 release 为 `mcp10-20261012`，数据根 `multi-reader-mcp10-20261012`，schema 12；服务 active。MCP 入口 [https://understandbook.top/mcp](https://understandbook.top/mcp)，本人从 [MCP 接入](https://understandbook.top/?account=mcp) 创建凭证。旧账号、材料、私人文件和模型费用保留，完整版本／恢复边界见 [MCP10 运行单](内测MCP-发布运行单.md)。下列旧日期段落保留历史。

2026-10-09 20:00 HKT，INV0–INV9 与 T15–T18 已同版发布。schema 9，正式域名注册/找回/后台和原账号阅读复核通过，真实收信在隔离同版候选通过。现网此版因缺少 Tutor 必要接纳回执阻塞旧书；随后已按用户要求修改源码，直接使用已有 Pass1、discourse 与 BookStructure，修复已于 20:32:02 HKT 部署并通过公网与实际 Tutor 界面复核，书籍无需重建或重新导入。见 [Tutor 上线记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/tutor-artifacts-deployment-20261009/README.md)。版本、数据根、备份和证据见 [INV9 发布运行单](邮箱账号-INV9发布运行单.md)。

2026-10-09 15:26 HKT 已发布无文字翻页加载动画：56px 书页、1.85 秒一轮，入口文件下载、登录恢复、初始书架与工作区加载连续显示，内容就绪立即退场。15:32 HKT 公网登录、打开书籍与刷新恢复验收通过，脚本错误 0、问答模型请求 0；原服务持续 active。刷新页面加载新版。见[发布与回退记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/reader-loading-20261009/README.md)。

2026-10-09 14:55 HKT 已发布阅读助手连续对话布局：单行输入按需展开、任务收为一行并按需打开详情、顶部一行导航、发送与停止共用一个位置。刷新已打开页面加载新版。15:00 公网登录、打开书籍、历史、草稿与桌面/手机布局验收通过，模型请求 0；仅更新前端，原服务进程和私人数据保持。见 [发布与回退记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/reading-assistant-space-20261009/README.md)。

2026-10-09 正式入口已切换为 [https://understandbook.top/](https://understandbook.top/)，后台为 [https://understandbook.top/admin/](https://understandbook.top/admin/)。Cloudflare A 记录代理到 `115.190.121.150`，用户已确认 Full (strict) 与 Always Use HTTPS；源站安装 Origin CA 证书，Nginx Host 与后端 Origin 同步使用域名。旧 IP HTTPS 入口以 308 保留路径跳转到域名。公网证书、管理员登录/后台 API/退出及源站路由验收通过，模型请求 0。详见 [域名接入记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/domain-20261009/README.md)。

2026-10-08 已切换到 `/opt/understand-book/releases/adm10-20261008`，schema8。ADM运营后台、账号额度、EX14.0–3（ex14.v4 / Manim）与近期阅读器修补已上线。后台入口 `https://115.190.121.150/admin/`，用户名admin，密码单独交付。reader/puff/adaelon/admin各10元成本额度、30天；付费开通收款11元授予10元；联系19847595883。旧标签页刷新加载新版。备份、验收和费用差额见[ADM10发布运行单](运营后台-ADM10发布运行单.md)。以下旧日期段落保留历史。

2026-10-02 已发布对话排序与闲置恢复修补，随后EX13/JL上线，当时 release 为 `/opt/understand-book/releases/ex13-jl-20261002`。历史列表与问答正文最新在上；返回网页和重试会重新绑定失效现场并保留同一对话草稿，运行恢复回执补齐展示字段。发布与实机复验见[修复记录](修复记录-Linux对话排序与闲置恢复.md)及[EX13/JL上线记录](Linux上线-EX12-EX13-JL.md)。旧标签页刷新一次加载新版。

2026-10-03 16:51，AI Infra全书BSR7结构已发布为新的默认书籍版本`01a100f5-e3c3-72f3-8bfb-eb8a08774ab5`：14单元、956重点、345主干点、11跨章主线。沿用原正文/base与图片，补入结构、篇章索引和修正后的公式释义；reader、puff、adaelon继承原权限，旧版与私人数据保留。HTTPS实际读取全量通过，服务active，模型请求0。[发布与验收记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/book-structure-bsr7.md#linux书籍同步)。已打开的旧现场仍绑定旧发布，从材料选择中打开新版（默认）即可使用。

已部署：2026-10-01 MU12 布局与首屏修补，以及 MU13 刷新传输修复。刷新请求时间线及最终实测见 [MU13 记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/linux-reader-refresh-root-cause-20261001.md)，布局见 [MU12 记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/linux-reader-layout-startup-20261001.md)。迁入与制作环境配置沿用 [MU11 记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/linux-multi-reader-mu11-20261001.md)。

同日 15:29 已追加选书封面：原书图片、PDF 首页与书名回退，15:30 公网登录、手机布局、选书及正文验收通过。见 [选书封面发布与验收](选书封面.md)。

同日 16:31 删除正文“高亮整段 / 记笔记”浮动条，保留选中文字后的操作与已有批注。仅更新前端，无服务重启、无数据迁移；旧源码与网页 index 位于 `/opt/understand-book/backups/reader-toolbar-removal-20261001-162958`。见 [发布回执](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/reader-toolbar-removal/deployment.json)。

16:32 公网验收：桌面与 390px 手机点击正文均无段落浮动条；选中文字仍能打开笔记编辑器，取消后正常返回阅读，页面脚本错误为 0。已有批注查看/编辑/删除由组件测试覆盖；本次线上所选段落无已有批注。见 [验收结果](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/reader-toolbar-removal/verification.json)。

## 入口与版本

- 正式入口：`https://understandbook.top/`（源站已切回火山引擎 `115.190.121.150`，需 Cloudflare `A` 记录指向 `115.190.121.150`）；后台 `https://understandbook.top/admin/`；`https://115.190.121.150/` 继续托管 `/var/www/personal-site`，其余路径 308 跳转到域名。
- release：`/opt/understand-book/releases/volcengine-restore-20261205`；服务、沙箱 worker、多人阅读器与管理后台使用该版本。
- 服务：`understand-book-multi.service`（PID 3401）；账户 `understand-book`；后端 `127.0.0.1:8788`；2 GiB `/swapfile` 已写入 `/etc/fstab`。
- 数据：`/opt/understand-book/data/production-20261031`（由 Restic 快照 `cf090630` 还原），control schema 24；旧资料归属账号 `reader`。
- 环境：`/opt/understand-book/multi-reader.env`，0600；已将制作运行时、Chromium 预览浏览器、MiniLM 与 LibreOffice 路径对齐为火山引擎 CentOS Stream 9 实际路径。
- 初始登录资料：远端 `/opt/understand-book/multi-reader-credentials.json`，0600；本地交付另存用户私人目录。凭证不进入仓库或运行证据。

查看状态与日志：

```bash
systemctl status understand-book-multi
journalctl -u understand-book-multi -n 100 --no-pager
```

## HTTPS 续期

正式域名的源站证书为 `/etc/nginx/ssl/understandbook.top.pem`，私钥为 `/etc/nginx/ssl/understandbook.top.key`，覆盖根域名与一级通配子域名，有效期至 2041-10-05 04:37 UTC。Cloudflare 管理浏览器侧证书续期。Origin CA 证书用于 Cloudflare 到源站的连接，正式域名保持橙色云朵代理；若将来需要域名直连源站，改用公开可信的域名证书。

后续发布继续使用 `server_name understandbook.top`、`proxy_set_header Host understandbook.top` 与 `UNDERSTAND_BOOK_ORIGIN=https://understandbook.top`。旧 IP 证书继续服务旧书签的 HTTPS 跳转，其续期机制如下。

证书 `/etc/letsencrypt/live/understand-book-ip/{fullchain.pem,privkey.pem}` 覆盖公网 IP，使用 Let's Encrypt shortlived profile。申请方式见 [官方说明](https://letsencrypt.org/2026/03/11/shorter-certs-certbot)。现有 80 端口站点只增加 ACME challenge 路径，其他路由保留。

`understand-book-cert-renew.timer` 每六小时检查续期，带最多 30 分钟随机延迟和 Persistent；成功后 deploy hook 先验证 Nginx 配置，再 reload。首次模拟续期已成功。检查入口：

```bash
systemctl list-timers understand-book-cert-renew.timer
journalctl -u understand-book-cert-renew.service --no-pager
/opt/understand-book/tools/certbot/bin/certbot certificates --cert-name understand-book-ip
```

续期依赖公网 80 端口的 `/.well-known/acme-challenge/` 可访问，目录 `/var/lib/understand-book-acme`。不要只替换证书文件而移除续期入口。

## 迁入与旧数据

本次材料目录共 9 项。四个旧来源清单在迁移副本中将 `truth_file=source.txt` 对应的 canonical 路径归一化为 `source.txt`，补齐发布合同要求的来源身份；正文与 base 未改。旧测试 `missing-paper` 路径和正式论文目录内容一致，使用正式目录的阅读位置；原位置、原 session / registry 和来源清单存入该账号的 `private/mu11-legacy-metadata.json`。

停写后的原始私人数据与配置：`/opt/understand-book/backups/mu11-legacy-raw-20261001`。迁移 operation 与完整快照：`/opt/understand-book/backups/mu11-production-20261001`。旧 `/opt/understand-book/data/lx6` 与 `/opt/understand-book/books` 均保留。

迁移计划与副本：`/opt/understand-book/acceptance/mu11/production-migration.json`、`production-input`。快照包含完整材料副本；用户记忆和原私人文件逐字节核验，聊天原字段保持，补确切发布绑定。迁入完毕后不重跑该导入计划来覆盖新业务写入。

## 对话历史与演示环境

对话历史按当前材料显示。新打开材料时建立独立阅读现场，默认尚未选择聊天；空白对话不表示历史丢失。点击“本书历史”或空白区的历史入口可以打开旧记录。迁入的 17 段对话分布为 `ai-agent-engineering` 6、`quantification-essence` 7、`mastering-rust` / Transformer 论文 / `quickstart-demo` / `sample-book` 各 1；其他三份材料在旧数据里没有对话。

演示配置为服务根 `presentation-sandbox.json`，worker 使用现网 release。当前 Ubuntu 制作运行时位于 `/opt/understand-book/tools/render-runtime-ubuntu`，画板预览浏览器为 `/opt/understand-book/tools/render-runtime-ubuntu/browsers/google-chrome/chrome`，Node 为 `/opt/understand-book/tools/node-v24.20.0-linux-x64/bin/node`；以下版本信息保留迁入时的记录。运行时沿用已验收的 Matplotlib 3.11.0 / Manim 0.21.0 / PyAV 17.1.0。`/etc/polkit-1/rules.d/49-understand-book-render.rules` 授予专用宿主账号 systemd 的 `manage-units` 权限；生产模板及权限边界见 [发布运行单](Linux多人阅读-MU11发布运行单.md)。生成任务仍为 nobody，使用独立文件系统、网络命名空间和原有资源限额。制作状态从登录后的 `/api/auth/me` 查看，改配置后需重启宿主；浏览器刷新后显示新能力。

## 业务备份与异地恢复（2026-11-09）

**已启用并验证**：14:08:44 HKT 最新异地快照 `1cd7750f94f9` 完成，包含当前 R2 版本；已恢复验证 1,186 个用户文件、47 个数据库和示例材料，主机备份与异地监测定时任务均 active/enabled。采集时须短暂停写，本次最新窗口为 53.446 秒。

备份覆盖控制库、全部账号聊天/笔记/画板及学习数据、已发布材料、当前可部署程序和网页、制作/嵌入运行时、服务配置与凭证。缓存、编译中间产物和临时观测队列不入业务快照。使用加密 restic 仓库，共用数据块避免重复传输；[官方恢复用法](https://restic.readthedocs.io/en/stable/050_restore.html)。

- 主机：`184.195.172.171`。`understand-book-backup.timer` 每小时尝试；距最近成功采集不足 23 小时跳过，活动问答或后台任务未结束也跳过。空闲时短暂停止接收新请求并停写，完成本地一致副本后立即恢复网站，异地传输在后台进行。
- 本地：`/opt/understand-book/backups/business`，`latest` 指向最近成功异地传输的快照，保留 2 份。本次任务的发布前控制库与配置恢复点另行保留。
- 异地：退休服务器 `115.190.121.150` 的 `/opt/understand-book/backups/production-restic`，保留最近 7 份 business 快照。旧机仍承担备份和监测，不能随旧业务退役而关停。
- 状态：主机 `operations/backup-status.json` 中 `offsite_at` 和 `snapshot_id` 表示完成异地备份；只有 `finished_at` 不代表已传到另一台机器。传输日志在 `operations/backup-transfer.log`，失败时下次先重传已冻结的副本。
- 异地监测：旧机 `understand-book-external.timer` 每分钟检查正式 HTTPS、备份新鲜度和磁盘。超过 36 小时没有新备份或可用磁盘不足 1 GiB 会按原收件配置告警。计划维护最多豁免 120 秒的网站告警，不豁免备份或磁盘告警。
- 恢复凭证在主机 `operations` 私有目录，另存本机 `E:\allwork\backups\understand-book-recovery`，仅当前 Windows 用户可访问。凭证不能随代码提交，也不能仅依赖故障主机上的副本。

查看任务与备份结果：

```bash
systemctl list-timers understand-book-backup.timer
journalctl -u understand-book-backup.service -n 50 --no-pager
cat /opt/understand-book/operations/backup-status.json
# 旧备份节点
systemctl list-timers understand-book-external.timer
cat /opt/understand-book/operations-external/status.json
```

恢复先落到独立目录；不要直接覆盖运行中的生产根。磁盘须容纳选中快照的恢复体积。在主机可调用已配置的仓库参数（密码不会出现在命令行）：

```python
import runpy, subprocess
ops = runpy.run_path('/opt/understand-book/operations/backup-production.py')
subprocess.run([*ops['restic_args'](), 'snapshots', '--tag', 'business'], check=True)
# 把 SNAPSHOT_ID 换成上一步选定的业务快照。
subprocess.run([*ops['restic_args'](), 'restore', 'SNAPSHOT_ID',
                '--target', '/opt/understand-book/restore-isolated'], check=True)
```

绝对来源路径会保留在恢复目录下：业务副本中的 `restore.json` 记录数据根和 release，`data` 对应生产数据根，`release` 对应程序版本，`config`/`operations` 对应服务配置和运维任务；`tools`、`models-ubuntu` 独立位于原 `/opt/understand-book` 路径。替换生产前先停写并保留当前数据，恢复专用服务账号、同发行版系统依赖及文件属主，再按原路径放回这些目录与配置。先验证控制库、用户数据和示例材料，再启用服务与定时任务；不能把旧快照当作常规发布回退覆盖上线后的新写入。

旧备份节点的 Python SQLite 3.34.1 不支持当前 STRICT 表；数据库校验使用已有 Node 24 运行时的 SQLite 3.53.4，不能把旧工具的语法拒绝判断为数据损坏。

本次恢复演练的实际范围、快照和结果在修复证据记录。恢复演练只操作隔离目录。

## 账号、备份与回退

新增 / 改密 / 禁用账号前先停服务，操作后启动；密码从 stdin 输入：

```bash
systemctl stop understand-book-multi
/opt/understand-book/releases/operations-remediation-r2-20261109/target/release/manage_reader /opt/understand-book/data/production-20261031 password reader
systemctl start understand-book-multi
```

材料授权使用同 release 的 `publish_book`；参数见 [MU11 运行单](Linux多人阅读-MU11发布运行单.md)。日常恢复点使用 `reader_maintenance backup`，目标必须是新的独立目录；停服、备份、启动按 [MU9](Linux多人阅读-MU9迁移恢复.md) 执行。

旧服务为 `understand-book.service`，旧 release `/opt/understand-book/releases/working-tree-c12cbb9-huawei-viewport-20260919-1140`。切换后停用旧服务自启；原 Nginx 8080 配置存于原始恢复点的 `configuration/understand-book-reader.conf`。

回退前先停止新版并保留最新恢复点。若新版已产生写入，先按 MU9 导出 reader 并验证旧程序读取，再决定回退目标；不能直接切回旧 lx6 根而丢弃新写入。若尚无新写入，可以恢复原 8080 配置、停用新版、重新启用旧服务。每次 Nginx 改动先 `nginx -t`，成功后 reload。

## MU12 页面与程序回退

MU12 仅更新程序与 Nginx 配置，沿用原私人数据根；配置回退点为 `/opt/understand-book/backups/mu12-config-20261001`。版本静态资源一年 immutable 缓存并启用 gzip，HTML 与 API 不缓存。页面点击“收起”后用右上角“菜单”恢复，账号/退出位于工具栏“账号”内。当前一次公网选书至正文约 2.55 秒，详见 MU12 实测。

## MU13 刷新修复与回退

MU13 在原 MU12 release 内追加 HTTP/2、所有 JSON API gzip、PDF 已知长度及首个请求即限定字节范围的按需读取。API 仍不缓存、逐次授权，SSE 不受 JSON 压缩影响。当前一次公网稳定刷新：Rust 文字书约 0.315 秒，Transformer PDF 约 4.079 秒，不能套用为所有材料/网络的固定时间。Nginx 原配置在 `/opt/understand-book/backups/mu13-nginx-20261001.conf`，原 Server / 网页 index / 相关源文件在 `/opt/understand-book/backups/mu13-pdf-20261001`；回退二进制前同样先检查活动/未保存问答，并在停服后恢复。旧网页资源保留，恢复 index 即可回退网页版本。

## 选书封面回退

封面变更沿用 MU12 release 与原数据根，仅叠加封面相关源码；未迁移书籍、聊天或笔记数据。发布前恢复点 `/opt/understand-book/backups/book-covers-20261001-151852` 保留原源码、五个程序和网页 index。回退程序前检查活动/未保存问答并停服；网页旧静态资源保留，可恢复旧 index。发布回执见 [deployment.json](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/book-covers/deployment.json)。

## 已知限制

用户明确决定 MU10 预构建相关失败不阻挡此次部署；原始失败与单独复跑结果仍保留。当前机器没有完成冻结的 8 GiB / 40 GiB 空闲容量和完整渲染混合负载验收；实体 iPhone、Tauri 完整来源 / 富呈现、RE7 正式验收仍单列。网络制作在补齐运行时与宿主权限后已开启，四项 capability 均为 true / ready；模型问答沿用已配置 Provider。


## 2026-10-13 23:44 演示长图高清与顶部品牌栏

在现有 `last-hit-default-grants-20261013` release 更新前端：`reader-CI6pWOjO.js` 提供 4 倍像素长图及顶部 logo/understand-book 品牌栏。后端 PID 3526 保持运行。23:45 核对用户入口 `index.html?account=login` 返回新程序，线上文件与已验证多用户生产构建字节一致。旧入口和源文件备份位于 `/opt/understand-book/backups/presentation-export-quality-20261013T154355Z`，旧静态资源保留。详见 [发布与验证记录](https://github.com/adaelon/understand-book/blob/625b4405af3b011e87d4eb256f819c8075f88613/docs/performance/presentation-export-quality-20261013/README.md)。
