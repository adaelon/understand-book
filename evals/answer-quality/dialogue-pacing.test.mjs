import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditDialogueSurface,
  classifyClosingMove,
  dialogueScenarios,
  prepareDialoguePairReview,
} from './dialogue-pacing.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const adr0196Evidence = path.join(root, 'docs/evidence/adr0196-generalized-20261130');

test('historical essay-style samples trigger the exact meta-label, sprawl, and hollow-menu detectors', () => {
  const historicalT10 = `你卡住的地方在欠字上。\n\n## 一、先看承诺本身的单位\n内容一。\n\n## 二、逆差是怎么填满的\n内容二。\n\n## 三、用数字看一遍（下面是假设数，只为看清算术）\n内容三。\n\n边界要说清：这套安排指 1944 到 1971 年。`;
  const auditT10 = auditDialogueSurface(historicalT10, { expectedMove: 'step_and_hook' });
  assert.equal(auditT10.passes_surface, false);
  assert.ok(auditT10.meta_labels.includes('hypothetical_disclaimer'));
  assert.ok(auditT10.meta_labels.includes('boundary_label'));
  assert.equal(auditT10.essay_sprawl, true);
  assert.equal(auditT10.closing_move, 'clean_stop');
  assert.equal(auditT10.move_aligned, false);

  const menuEnding = '金条不用搬了，但每张美元仍绑定固定分量的黄金储备。\n\n要不要就顺着这一点，看看压力最后全落到谁身上？';
  assert.equal(classifyClosingMove(menuEnding), 'hollow_menu');
  assert.equal(auditDialogueSurface(menuEnding, { expectedMove: 'step_and_hook' }).passes_surface, false);

  const abMenu = '作者把这三问留作思考题。\n\n你想接着确认的是统计量对上的那一步，还是方差齐对应什么？';
  assert.equal(classifyClosingMove(abMenu), 'hollow_menu');

  const stiffChinese = '战后各国对这一货币体系进行了一定程度的修补，在实物层面上省去了运输；权重与带宽只有一项被改变时，不宜反过来当作原因。';
  const auditStiff = auditDialogueSurface(stiffChinese, { expectedMove: 'direct_stop' });
  assert.deepEqual(
    auditStiff.stiff_syntax.sort(),
    ['bureaucratic_buyi', 'cengmian_nominalization', 'light_verb_jinxing', 'passive_only_one_changed'],
  );
});

test('verbatim source quotations inside quotes or blockquotes do not trigger stiff-syntax false positives', () => {
  const grounded = [
    '作者把布雷顿森林体系看成给金本位打的补丁，原话叫“对金本位进行一定程度的修补”[[source:source_ref_01]]。',
    '',
    '> 对这件事进行讨论，在实物层面上看很重。',
    '',
    '既然每张流到境外的美元都能按 35 美元换回 1 盎司真金子，而美国金库里的黄金存量锁死不变，要是美国接着往外多付美元，你觉得最先卡住哪一步？',
  ].join('\n');
  const audit = auditDialogueSurface(grounded, { expectedMove: 'step_and_hook' });
  assert.deepEqual(audit.meta_labels, []);
  assert.deepEqual(audit.stiff_syntax, []);
  assert.equal(audit.closing_move, 'open_reasoning_or_restate');
  assert.equal(audit.passes_surface, true);
});

test('lookup and direct-answer turns require clean_stop and reject unasked trailing quizzes', () => {
  const crispLookup = '这里的「培风」指凭靠、乘着厚积的大风。庄子前面铺垫风不够厚就托不起大翼，所以鹏鸟必须等海动风起，借这股风力才能往南飞[[source:source_ref_02]]。';
  assert.equal(auditDialogueSurface(crispLookup, { expectedMove: 'direct_stop' }).passes_surface, true);

  const naggingLookup = crispLookup + '\n\n那你觉得如果风不够厚，鹏鸟还能飞起来吗？';
  const nagAudit = auditDialogueSurface(naggingLookup, { expectedMove: 'direct_stop' });
  assert.equal(nagAudit.closing_move, 'open_reasoning_or_restate');
  assert.equal(nagAudit.move_aligned, false);
  assert.equal(nagAudit.passes_surface, false);
});

test('recorded ADR-0196 evidence files match expected historical failure signatures when present', {
  skip: !fs.existsSync(path.join(adr0196Evidence, 'T10-text/answer.md')),
}, () => {
  const t10 = fs.readFileSync(path.join(adr0196Evidence, 'T10-text/answer.md'), 'utf8');
  const t02 = fs.readFileSync(path.join(adr0196Evidence, 'T02-v3/answer.md'), 'utf8');
  const a10 = auditDialogueSurface(t10, { expectedMove: 'step_and_hook' });
  const a02 = auditDialogueSurface(t02, { expectedMove: 'step_and_hook' });
  assert.equal(a10.essay_sprawl, true);
  assert.ok(a10.meta_labels.includes('hypothetical_disclaimer'));
  assert.ok(a02.meta_labels.includes('boundary_label'));
  assert.equal(a02.closing_move, 'hollow_menu');
});

test('dialogueScenarios cover mechanism pacing, lookup stops, teach-back continuation, and blind pair generation', () => {
  assert.deepEqual(dialogueScenarios.map(s => s.id), ['D01', 'D02', 'D03', 'D04']);
  const d01 = dialogueScenarios[0];
  const review = prepareDialoguePairReview({
    scenarioId: d01.id,
    turnId: d01.turns[0].id,
    question: d01.turns[0].user,
    expectedMove: d01.turns[0].expected_move,
    baseline: { answer: '边界要说清：这套安排指 1944 年。要不要继续看？' },
    candidate: { answer: '日常付账改用美元省去了搬金条，但每 35 美元仍绑定 1 盎司黄金兑付义务。要是美元越发越多，金库那边会遇上什么麻烦？' },
  });
  assert.equal(review.jobs.length, 2);
  assert.deepEqual(review.jobs[0].mapping, { A: 'baseline', B: 'candidate' });
  assert.deepEqual(review.jobs[1].mapping, { A: 'candidate', B: 'baseline' });
  assert.equal(review.surface_summary.baseline.passes_surface, false);
  assert.equal(review.surface_summary.candidate.passes_surface, true);
});

const adr0198Evidence = path.join(root, 'docs/evidence/adr0198-dialogue-20261202');
test('recorded ADR-0198 v2 live samples satisfy all surface and turn-move gates', {
  skip: !fs.existsSync(path.join(adr0198Evidence, 'T01-recheck-v2/answer.md')),
}, () => {
  const cases = [
    ['T01-recheck-v2', 'step_and_hook'],
    ['T02-after-comparison-v2', 'step_and_hook'],
    ['T10-text-v2', 'adaptive_dialogue'],
    ['T04-narrow-v2', 'direct_stop'],
    ['T06-attribution-v2', 'direct_stop'],
    ['S3-reader-reasons-v2', 'adaptive_dialogue'],
    ['S3-direct-override-v2', 'direct_stop'],
  ];
  for (const [dir, expectedMove] of cases) {
    const answer = fs.readFileSync(path.join(adr0198Evidence, dir, 'answer.md'), 'utf8');
    const audit = auditDialogueSurface(answer, { expectedMove });
    assert.equal(audit.passes_surface, true, `${dir} failed audit: ${JSON.stringify(audit)}`);
  }
});

