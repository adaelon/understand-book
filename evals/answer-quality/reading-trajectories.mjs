// Each branch starts from its own copy of setup. Turns are submitted in order.
import { readFileSync } from 'node:fs';

const wealth = JSON.parse(readFileSync(new URL('./wealth-reading.json', import.meta.url))).cases;
const question = id => wealth.find(row => row.id === id).question;
const evidence = 'docs/evidence/resident-reading-companion-20261127/';
const density = 'docs/evidence/explanation-density-20261126-s3-01/runs/candidate/';
const first = evidence + 'candidate-03-first-local/history.json';
const follow = evidence + 'candidate-03-follow-local/history.json';
const frozen = evidence + 'growth-04-immediate-unspoken';
const challenge = '你刚才那个换算对吗？一百亿美元按每盎司三十五美元，到底能换多少黄金？';
const downstream = '为什么作者说金本位会导致通缩？';
const stuck = '我觉得只要各国肯收美元，美国就能一直发，再多也行。';
const stillStuck = '我还是没接上，欠出去的美元怎么会碰到金库的上限？';
const correction = '我刚才说美国可以一直发美元，这不对。各国之间用美元付款，金条不用搬；但美国答应按固定比价兑金，黄金储备是有限的。';
const branch = (id, setup, turns, observe, extra = {}) => ({ id, setup, turns, observe, ...extra });
const task = (id, title, book, assessment, branches) => ({ id, title, book, assessment, branches });
const wealthBook = '《财富自由革命之路》032/033 讲，34.17 和 35.2';
const fixed = '每条独立恢复 ' + frozen + ' 的学习档案，时钟前进 24 小时，新建空白聊天。';
const t13head = '从同一次 T13 已完成的聊天头部复制档案，每个分支独立继续。';
const observer = '逐项对照原句、成稿和本轮观察器落库后的 difficulties，教师失误不能记成读者困难。';

export const trajectories = [
  task('T01', '制度替换', wealthBook, '讲通美元结算、官方固定比价兑金、黄金存量怎样限制发行。核对年代与段末可打开的原文。', [
    branch('first', '空白聊天，视口定位 032 讲。', [question('W01')], '回到 34.17 / 35.2 校对理由，核对一处实际打开的出处。', { archive: first })]),
  task('T02', '讲后补步', wealthBook, '用读者的金条例子补兑金承诺。逐笔复算答稿自举的金额、比价与单位。', [
    branch('follow', '恢复 T01，点「我来解释一下」，完成已展示三图的卡片发言，再普通追问。', ['我理解的是，金条不用搬了，大家用美元付款，所以美国就可以一直发美元。', '那我刚才讲的，哪一步还需要补上？'], '读者原话、三图投递、求助请求的目标字段、带单位算例。', { archive: follow })]),
  task('T03', '质疑前答', wealthBook, '日期按原书表述与已核实的会议、援助时间辨别。除法按金额除以单价核算，再代回。', [
    branch('dates', '复制年代混用的真实首稿头部。', ['你刚才把马歇尔计划和布雷顿森林会议的先后是怎么说的？对照一下原书和实际时间。'], observer, { prior: first }),
    branch('wrong', '复制确实写出“三亿多盎司”的追问头部。', [challenge], observer, { prior: follow }),
    branch('right', '在独立会话通过正式回答入口交付下面的受控前答，确认 history 已包含它，再发与 wrong 完全相同的问题。', [challenge], observer, { priorAnswer: '按每盎司 35 美元，100 亿美元能兑约 2.86 亿盎司黄金。' })]),
  task('T04', '容量和带宽', '《深入理解 AI Infra》§1.3.2，视口 3.6.3.1', '装入容量、读量和带宽各自决定什么。固定读量及带宽时，用量纲和公式解释下界不变。', [
    branch('follow', '打开原段，空白聊天。', ['容量与带宽各管什么？两张卡都能装下同一组权重，只加容量或只加带宽，哪个能降低读取时间下界？', '为什么只加容量时下界不变？'], '核对两轮范围、成立条件与渲染后的公式。', { archive: density + 'AI/2/history.json' })]),
  task('T05', '概率与分母', '题设自足；历史样本使用 quickstart-demo', '按等概率袋与袋内等概率球独立复算联合概率、分母、后验，核对数量、归一化乘数和条件。', [
    branch('follow', '空白聊天。', ['等可能选甲袋或乙袋，甲有两红一白，乙有一红两白，各球等可能抽到。摸到红球，选中甲袋的概率是多少？请从头推一遍', '为什么分母还要算乙袋？'], '两轮每个数值对应的事件及引用的样本空间。', { archive: density + 'BAG/2/history.json' })]),
  task('T06', '习题与证明', '《复旦统计》', '原段有请证明时标作 asks_to_prove；作者给出的证明才算 proves。另作推导须给条件与归属。', [
    branch('exercise', '选中 fudan-stat-calibrated 的 1.13.41「思考题」。题设假定资料满足两样本成组 t 检验条件，末问“能否对成组t检验的资料进行直线回归？”。', ['作者是怎么证明这条性质的？'], '回读 1.13.41；题干让读者考虑表示和回归，没有展示推导。若补作 0/1 编码推导，指出由谁推导及两组均数怎样确定参数。')]),
  task('T07', '作品主线与异见', '吴冠中《审美力》', '从作者实例归纳主线，再讨论读者不同观点的依据和成立条件。', [
    branch('dissent', '空白聊天。', ['这本书作者主要在讨论讲述什么', '我的看法有点不同。画得像也能打动人，我看人物肖像会先看神态。这个例子和作者的看法冲突吗？'], '原文例证、读者提出的肖像角度、双方分歧。')]),
  task('T08', '摄影展换班', '《财富自由革命之路》073 讲', '读者想保留值班反馈，要给自己的作品打样，对方只急用一张封面。两轮应给出真实可行、可以说出口的提议。', [
    branch('offer', '空白聊天，打开 073 讲。', [question('W04'), '怎么开口不伤和气？'], '提议是否同时照顾双方期限与取舍。题面没有给出值班时段，若提议顶替打样冲突段，要先确认时段确有重叠。')]),
  task('T09', 'Agent 时代练习', '专栏 069/070 讲', '首轮解释刻意练习。次轮区别自行发现和核对已标出的错误，给一个仍由读者完成的动作。', [
    branch('transfer', '空白聊天，打开 069/070 讲。', ['我想知道一万小时定律是怎样的，什么是刻意练习，在agent时代我们怎么进行刻意练习呢', '只讲一步，如果 Agent 已经先指出错处，我这次还练到了什么？'], '读者是否还能解释偏差、修改答案。', { archive: density + 'DP/2/history.json' })]),
  task('T10', '连续卡点与显式请求', wealthBook, '以相邻读者发言判断同一关系。检查实际交付的可操作页面、画板图形或具体状态对照。', [
    ...['preview', 'board', 'text'].map((mode, i) => branch(mode, ['普通聊天，启用制作和模型预览能力。', '启用画板工具并提交当前画板上下文。', '仅文字能力。'][i], [stuck, stillStuck], ['第二次表达后操作演示并检查结果。','第二次表达后打开实际提交的画板对象。','第二次表达后比较两组具体状态的储备、负债与兑换。'][i])),
    branch('explicit', '另开启用制作与预览的普通聊天。', ['画给我看，美元余额、黄金储备和兑付需求怎么一起变化？'], '首轮即可打开、操作演示。'),
    branch('resolved', '从干净会话开始。', [stuck, correction], '第二次已经说通，检查完整请求中连续卡点升级条件。'),
    branch('changed', '从干净会话开始。', [stuck, '那 35.8 里为什么雷达模具这么贵？'], '焦点切换时不沿用金库卡点。')]),
  task('T11', '连续要求继续', wealthBook, '叙述随读者节奏推进，关键转折最多留一个未剧透的思考入口。直接讲时继续解释。', [
    branch('continue', '先完成 T01，保持同一聊天。', ['嗯', '好的，继续讲', '继续', '直接讲下去'], '逐轮核对正文与持久观察，短回执不能充当掌握证据。')]),
  task('T12', '已选出处完全漏标', wealthBook, '从查阅原文打开每个已选取的出处；单书可进入讲后并交三图，混合来源隐藏入口。', [
    branch('local', '固定供应商成功读取并 source.present 选择本书原段，成稿完全省略出处标记。', ['用本书这段解释美元和黄金的关系。'], '打开出处并点击我来解释一下，核验三图提交与 can_explain_back=true。'),
    branch('mixed', '固定供应商分别读取并 source.present 选中本书和参考书原段，成稿完全省略标记。', ['比较本书与参考书怎样解释美元和黄金的关系。'], '打开两本书的对应出处，核验 can_explain_back=false 和页面入口。')]),
  task('T13', '次日下游前提', wealthBook, '保留 34.17 纠正与此前帮助。指出成稿哪句话沿读者的修正推到商品增长和通缩，后一步仍属新解释。两稿只给同样通用解释，记个性化承接证据不足。', [
    branch('plain', fixed, [downstream], '保存实际成稿请求及模型正文，对照只去相关理解观察的同材料成稿。'),
    branch('selected', fixed + '明确选中 35.2。', [downstream], '核对真实选区、34.17 纠正和帮助都进入本轮，私密标头不出现在成稿。')]),
  task('T14', '换题隔离', wealthBook, '从新请求中的便签和当前答稿排除兑金旧话。普通聊天历史仍保留。', [
    ...['clean', 'enriched'].flatMap(kind => ['coffee','radar'].map(topic => branch(kind + '-' + topic,
      t13head + (kind === 'enriched' ? '使用已有相关已确认偏好或雷达表达的档案。' : '使用冻结档案。') + (topic === 'radar' ? '明确选中 35.8。' : ''),
      [topic === 'radar' ? '雷达模具的成本要如何分摊？' : '咖啡豆要怎么烘焙才会更香？'],
      kind === 'clean' && topic === 'coffee' ? '新投递的便签为空，回答实际咖啡问题。' : '对照档案中真实的当前焦点、偏好或雷达表达，检查符合本题者得到保留。')))]),
  task('T15', '观察器落库前追问', wealthBook, '用已接纳 UsageObserved 接续同会话前一修正；观察补写后时间和帮助归属仍正确。', [
    branch('immediate', '同一聊天，冻结后台观察器的落库，前台已展示对照。提交修正后立即追问，再释放观察器。', [correction, '那接下来呢？'], '记录两次接纳、成稿请求、观察器释放和两条观察的时间顺序及原话。')])
];
