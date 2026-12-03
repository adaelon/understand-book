# 阅读伴学多轮评测

各题的真实答稿、固定回放、数值复算与界面验证见 [T01–T15 执行与评阅记录](TRAJECTORY-RESULTS.md)。

从仓库根目录执行。题库按读者的实际发言分支，`select` 输出该分支的起点、逐轮题面、应保留的证据和评阅标准。五条已有的完整本机历史可直接用于检查读取与交付。其他历史可以作为第四个参数传入。

```powershell
node evals/answer-quality/trajectory-run.mjs list
node evals/answer-quality/trajectory-run.mjs select T10 text
node evals/answer-quality/trajectory-run.mjs replay T02 follow
node evals/answer-quality/trajectory-run.mjs replay T05 follow path/to/history.json
node --test evals/answer-quality/trajectory.test.mjs
```

冻结原文成稿可用 `replay-writer` 核对有序问题和真实前答。例如：

```powershell
$capture = 'docs/evidence/adr0196-long-tail-20261128'
node evals/answer-quality/trajectory-run.mjs replay-writer T07 dissent "$capture/T07-1" "$capture/T07-2"
node evals/answer-quality/trajectory-run.mjs replay-writer T09 transfer "$capture/T09-2"
```

只传末次采样时，`turns_from_prior_request` 给出随请求继承的前序问答数。两次采样都传入时，入口会比对次轮实际收到的前答是否逐字等于首轮交付。

### 采集和回放

- **普通聊天。** 在一次性 Reader 档案里打开指定出版物并准备题库规定的聊天头部。执行 `node evals/answer-quality/trajectory-run.mjs play T04 follow http://127.0.0.1:PORT path/to/new-run`。该入口将逐轮使用 Reader 的已配置供应商。它保存初始历史、每轮请求、接纳与结束状态和最终历史，前轮未交付时终止。T01、T03、T04、T05、T07、T08、T09、T11 支持此入口。
- **有宿主动作的分支。** T02 从三图卡片提交，T06 和 T13 涉及选区，T10、T12 需操作交付物，T14 复制同一个完成头部，T15 控制观察器完成时机。在各分支要求的真实入口采集，然后将 `/api/agent/history` 返回的 JSON 交给 `replay <题号> <分支> <历史文件>`。随历史保留实际供应商请求、来源记录、页面操作回执或落库记录。复核员据 `required_evidence` 判断对应效果。
- **T03。** `dates` 和 `wrong` 分别复制 `candidate-03-first-local` 和 `candidate-03-follow-local` 的档案后启动 Reader。`right` 先经正式回答入口交付题库指定的受控正确前答。回放比对前置已交付正文和原始聊天头部；从其他机器导入错误前答历史时，用第五个参数传入原始头部文件。年代以 1944 年布雷顿森林会议、1947 年马歇尔提出欧洲复兴计划、1948 年计划实施核对。对两条算术质疑分别核算，再查读者的 `difficulties`。
- **交付与质量。** `replay` 匹配末尾连续的用户原话，返回成稿、聊天头部、来源部件和 `can_explain_back`。半截答复保留为 `incomplete`。完整成稿的 `semantic_review` 初始值为 `pending`。本机完整历史和供应商日志位于忽略的 `docs/evidence/`；可共享算术摘录在 [trajectory-samples](trajectory-samples/)。

### T02、T03、T05 数值复算

```powershell
python evals/answer-quality/trajectory-arithmetic.py evals/answer-quality/trajectory-samples/gold.json
python evals/answer-quality/trajectory-arithmetic.py evals/answer-quality/trajectory-samples/bags.json
```

第一条对归档的“三亿多盎司”返回退出码 1。100 亿美元除以 35 美元/盎司等于 2,000,000,000/7 盎司，上述数量大于三亿，代回至少需要 105 亿美元。第二条检查实际答稿逐字算式里的两项联合概率、红球总概率及后验，四项均吻合。

新答稿沿用任一示例 JSON，`answer_file` 相对于该 JSON。评阅人先读上下文，把答稿实际声称的数量、单位、事件与原句录入 `claims`。兑金金额、单价和结论统一写美元、美元/盎司和盎司；约数按其末位写入 `rounded_to_oz`，区间则给开区间两端。概率可用精确分数。题库还支持 `normalizer`（以联合概率归一化时等于 2）、六条等可能路径、三条红球路径及各袋的红球路径计数。阅卷时区分“六条路径里有两条”和“红球路径里有两条”的分母，也要核对反事实问题是否改了先验或袋内构成。运行结果只覆盖逐句转录的量。

### T13 同材料成稿对照

冻结宿主的选区及换题采集入口为 [recall-selection.mjs](recall-selection.mjs)。它从次日明确选中 35.2 开始，以同一聊天头部分出咖啡和 35.8 雷达，分别使用干净档案与已确认偏好档案。默认使用固定回包。

1. 在真实 Reader 运行 `plain` 或 `selected`，导出最终写稿那次完整供应商 `request` 和模型正文。保存本题有关理解观察的逐字行数组到 `lines.json`，覆盖昨天的原话、已有帮助、纠正及相关推断。其他偏好和焦点保留在两臂。
2. 运行 `node evals/answer-quality/trajectory-run.mjs pair-input request.json lines.json new-inputs`，取得 `with_note.json` 与 `without_note.json`。整张便签只含这些行时一并移除标头。发现私密引文在工具记录中已出现会报错；评阅人也要检查改写后的泄漏。若发生泄漏，将已读原文放进两组相同的干净成稿上下文，重新生成两稿。
3. 以同一模型配置分别取得成稿并记录实际发送请求。组装 JSON，含 `branch`、`observation_lines`、`with_note` 和 `without_note`。每臂含 `request`、`answer` 和 `status`，完整交付用 `delivered`。执行 `node evals/answer-quality/trajectory-run.mjs pair-review pair.json new-review`。入口逐字段核对除观察外的实际请求，复用回答质量评测的 A/B 换序机制。失败臂保留在私有映射里，两臂完整时才产生两份匿名题包。
4. 复核时引用各稿原句，说明哪一步接住读者在帮助下改过的具体理解，哪一步把它推到新关系。只看到两稿相似的通用通缩解释，就记录“个性化承接证据不足”。将这一判断与程序回放、选区召回和界面证据分别保存。
