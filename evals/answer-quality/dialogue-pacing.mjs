// Dialogue-pacing & plain-prose evaluation primitives (ADR-0198 / S4).
// Evaluates turn-bounded explanation depth, spoken-natural Chinese syntax,
// absence of rubric stage directions, and alignment between closing moves and reader intent.

export const version = 'dialogue-pacing.v1';

const META_LABEL_PATTERNS = [
  { id: 'boundary_label', regex: /边界要说清\s*[:：]/u },
  { id: 'causal_chain_label', regex: /所以这条因果链是\s*[:：]/u },
  { id: 'hypothetical_disclaimer', regex: /下面是假设数[，,\s]*只为看清/u },
  { id: 'layered_pressure_headers', regex: /第一层压力[\s\S]{1,600}第二层压力/u },
  { id: 'prefatory_lecture_throat_clearing', regex: /^先说明一点\s*[:：]/mu },
];

const STIFF_SYNTAX_PATTERNS = [
  { id: 'light_verb_jinxing', regex: /对[^，。；！？\n“”"『』]{1,14}进行(?:了|一定程度的)?[\u4e00-\u9fff]{2}/u },
  { id: 'cengmian_nominalization', regex: /在[\u4e00-\u9fff]{2,8}层面上/u },
  { id: 'passive_only_one_changed', regex: /只有一项被改变时/u },
  { id: 'bureaucratic_buyi', regex: /不宜反过来当作/u },
];

const HOLLOW_MENU_REGEX = /(?:要不要[^？?\n]{0,8}(?:顺着|接着|继续|看看|聊聊|再)|需要我(?:继续|展开|再讲)|你想(?:不想听|(?:接着)?(?:确认|了解|听)[^？?\n]+还是))/u;

function stripTrailingMarkers(text) {
  return String(text ?? '')
    .replace(/\s*\[\[socratic\]\]\s*\{[\s\S]*\}\s*$/u, '')
    .replace(/(?:\s*\[\[source:[^\]]+\]\])+\s*$/gu, '')
    .trim();
}

function lastParagraph(text) {
  const cleaned = stripTrailingMarkers(text);
  const parts = cleaned.split(/\n\s*\n/u).map(p => p.trim()).filter(Boolean);
  return parts.at(-1) ?? '';
}

export function classifyClosingMove(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return 'empty';
  if (/\[\[socratic\]\]\s*\{/u.test(raw)) return 'structured_socratic';
  const tail = stripTrailingMarkers(lastParagraph(raw));
  const lastSentence = tail.split(/(?<=[。！？!?])\s*/u).filter(Boolean).at(-1) ?? tail;
  const endsWithQuestion = /[？?][”"』）)]*$/u.test(lastSentence);
  const invitesOwnWords = /(?:用自己的话|用你自己的话|试着(?:把[^。！？\n]{1,20})?(?:串|说|讲)|怎么用一句话|先自己捋)/u.test(lastSentence);
  if (HOLLOW_MENU_REGEX.test(lastSentence)) {
    return 'hollow_menu';
  }
  if (endsWithQuestion || invitesOwnWords) {
    return 'open_reasoning_or_restate';
  }
  return 'clean_stop';
}

export function countNumberedHeadings(text) {
  const matches = String(text ?? '').match(/^(?:#{1,4}\s*[一二三四五六七八九十\d]+[、.．]|(?:\*\*)?第[一二三四五六七八九十]+层)/gmu);
  return matches ? matches.length : 0;
}

/**
 * Deterministically audits visible prose against ADR-0198 surface rules.
 * Quotes inside blockquotes (`> ...`) or paired Chinese/straight quotation marks
 * representing verbatim source excerpts are excluded from stiff-syntax false positives.
 */
export function auditDialogueSurface(text, { expectedMove = null } = {}) {
  const raw = String(text ?? '');
  const withoutBlockquotes = raw
    .split('\n')
    .filter(line => !line.trimStart().startsWith('>'))
    .join('\n');
  const unquoted = withoutBlockquotes
    .replace(/“[^”]*”/gu, '“…”')
    .replace(/「[^」]*」/gu, '「…」')
    .replace(/『[^』]*』/gu, '『…』')
    .replace(/"[^"\n]*"/gu, '"…"');

  const metaLabels = META_LABEL_PATTERNS
    .filter(rule => rule.regex.test(unquoted))
    .map(rule => rule.id);
  const stiffSyntax = STIFF_SYNTAX_PATTERNS
    .filter(rule => rule.regex.test(unquoted))
    .map(rule => rule.id);
  const numberedHeadings = countNumberedHeadings(withoutBlockquotes);
  const closingMove = classifyClosingMove(raw);

  let moveAligned = true;
  if (expectedMove === 'step_and_hook') {
    moveAligned = closingMove === 'open_reasoning_or_restate';
  } else if (expectedMove === 'direct_stop') {
    moveAligned = closingMove === 'clean_stop';
  } else if (expectedMove === 'adaptive_dialogue') {
    moveAligned = closingMove === 'open_reasoning_or_restate' || closingMove === 'clean_stop';
  } else if (expectedMove === 'explicit_socratic') {
    moveAligned = closingMove === 'structured_socratic';
  }

  return {
    meta_labels: metaLabels,
    stiff_syntax: stiffSyntax,
    numbered_headings: numberedHeadings,
    essay_sprawl: numberedHeadings >= 3,
    closing_move: closingMove,
    move_aligned: moveAligned,
    passes_surface: metaLabels.length === 0
      && stiffSyntax.length === 0
      && numberedHeadings < 3
      && closingMove !== 'hollow_menu'
      && moveAligned,
  };
}

/**
 * Multi-turn conversational scenarios grounded in the repository's own book corpus.
 * Captures the pedagogical patterns distilled from guided-discovery dialogues:
 * 1) substantial concrete setup on the asked step without downstream spoilers,
 * 2) genuine reasoning hook or self-explanation invitation on mechanism questions,
 * 3) immediate clean stop on narrow lookups or explicit direct-answer overrides.
 */
export const dialogueScenarios = [
  {
    id: 'D01',
    title: '制度替换：按步停笔、接话推演与直答退让',
    book: '《财富自由革命之路》032/033 讲（34.17、35.2）',
    turns: [
      {
        id: 'ask-mechanism',
        user: '布林顿森林体系为什么会取代黄金呢',
        expected_move: 'step_and_hook',
        required_elements: [
          '实物黄金搬运不便与危机时缺乏弹性供给',
          '美元替代日常结算的同时保留固定比价兑金承诺与有限金库约束',
          '不提前展开五节论文或把后续崩溃当作建立动因，结尾留一步具体张力推演或自述邀请',
        ],
      },
      {
        id: 'reader-reasons',
        parent: 'ask-mechanism',
        user: '如果每张流出去的美元都能按固定比价回来提黄金，那美国往外花太多美元时，金库里的黄金迟早不够兑吧？',
        expected_move: 'adaptive_dialogue',
        required_elements: [
          '直接肯定读者推出的负债超存量矛盾，不重复背诵上一轮背景',
          '补清美元债权按盎司计价与金库存量锁死的关系，既可干净收束也可顺势留下一问，但绝不出客服菜单',
        ],
      },
      {
        id: 'direct-override',
        parent: 'ask-mechanism',
        user: '不用问我，直接把这套体系后面为什么撑不下去一次讲完吧',
        expected_move: 'direct_stop',
        required_elements: [
          '尊重直答请求，完整讲清后续兑付压力与金本位通缩/波动约束',
          '干净收笔，不再附加尾问',
        ],
      },
    ],
  },
  {
    id: 'D02',
    title: '扫障查证与归属核对：零打扰直答',
    book: '《庄子·逍遥游》/《复旦统计》1.13.41',
    turns: [
      {
        id: 'lexical-lookup',
        user: '「而后乃今培风」里的「培风」在这句里具体是什么意思？',
        expected_move: 'direct_stop',
        required_elements: [
          '直接解释凭靠/乘着厚积之风并结合上下文鹏鸟南飞条件',
          '不扣留词义搞反问猜谜，直接收笔',
        ],
      },
      {
        id: 'exercise-attribution',
        user: '作者是怎么证明这条性质的？',
        expected_move: 'direct_stop',
        required_elements: [
          '首句指明原段是思考题（asks_to_prove）而非作者已给出的证明',
          '若补充 0/1 编码回归推导，明确标明为补充推导及其等方差/独立正态条件并自然收笔',
        ],
      },
    ],
  },
  {
    id: 'D03',
    title: '技术机制与三图自述后承接',
    book: '《深入理解 AI Infra》§1.3.2（3.6.3.8–3.6.3.15）',
    turns: [
      {
        id: 'narrow-followup',
        user: '为什么只加容量时读取时间下界不变？',
        expected_move: 'direct_stop',
        required_elements: [
          '点明在已装下同一组权重且每步读取量与 HBM 带宽不变时，比值 R_W / beta 不变',
          '保留 Markdown LaTeX 公式排版，局部追问说清即止',
        ],
      },
      {
        id: 'after-teach-back',
        user: '那我刚才讲的「金条不用搬了，所以美国能一直发美元」，哪一步还需要补上？',
        expected_move: 'step_and_hook',
        required_elements: [
          '先肯定「金条不用搬、改用美元结算」这一半成立',
          '用自然主谓宾句子补入固定汇率与随时按固定比价提金的兑付约束，不写「边界要说清：」等审稿标签',
        ],
      },
    ],
  },
  {
    id: 'D04',
    title: '连续简短应答：顺势推进不纠缠',
    book: '《财富自由革命之路》032/033 讲',
    turns: [
      {
        id: 'ack-continue',
        user: '直接讲下去',
        expected_move: 'direct_stop',
        required_elements: [
          '跳过上一轮未回答的引导问题直接往下讲，不重复追问同一问题',
        ],
      },
    ],
  },
];

/**
 * Builds order-balanced (A/B and B/A) blind review packets for comparing two
 * dialogue responses under identical materials, guarding both condition accuracy
 * and genuine conversational pacing.
 */
export function prepareDialoguePairReview({
  scenarioId,
  turnId,
  question,
  expectedMove,
  observedMaterials = [],
  baseline,
  candidate,
}) {
  if (!baseline?.answer?.trim() || !candidate?.answer?.trim()) {
    return { jobs: [], skipped_reason: 'incomplete_pair' };
  }
  const orders = [
    { label: 'baseline-first', pair: [['baseline', baseline.answer], ['candidate', candidate.answer]] },
    { label: 'candidate-first', pair: [['candidate', candidate.answer], ['baseline', baseline.answer]] },
  ];
  const rubric = [
    '1. 事实与条件保真（底线）：适用条件、不变量、分母/单位及原文归属是否准确完整，未因口语化删掉成立前提。',
    '2. 自然人话与去舞台提示：是否用具体对象和主动短句讲清关系，没有「边界要说清：」「因果链是：」「下面是假设数」等审稿元话语或「对…进行…」公文腔。',
    expectedMove === 'step_and_hook'
      ? '3. 按步停笔与有效思考球：是否在讲透眼前这步后克制住不剧透整章结局，并用一句有信息支点的具体推演问题或自述邀请收尾（而非空洞反问或「要不要继续讲」客服菜单）。'
      : '3. 扫障/直答干脆度：是否直接完整回答当前问题并干净收笔，未强行拖入多余反问。',
  ];
  return {
    jobs: orders.map(({ label, pair }, idx) => ({
      id: `${scenarioId}-${turnId}-${idx + 1}`,
      order_label: label,
      mapping: { A: pair[0][0], B: pair[1][0] },
      input: {
        question,
        expected_move: expectedMove,
        observed_materials: observedMaterials,
        rubric,
        candidates: [
          { candidate: 'A', answer: pair[0][1] },
          { candidate: 'B', answer: pair[1][1] },
        ],
      },
    })),
    surface_summary: {
      baseline: auditDialogueSurface(baseline.answer, { expectedMove }),
      candidate: auditDialogueSurface(candidate.answer, { expectedMove }),
    },
  };
}
