import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCoachEnvelopeStep, auditCoachReplyMeta, hasMultiPartChecklist } from './core.mjs';

test('auditCoachReplyMeta rejects internal stage/muscle labels and passes natural active prose', () => {
  assert.equal(
    auditCoachReplyMeta('先看 x*=0 处约束梯度是否为零：这里 g\'(0)=0，乘子方程无解。').passed,
    true,
  );
  const leaked = auditCoachReplyMeta('Entering Muscle 2 CounterexampleProof (死因B): check LICQ.');
  assert.equal(leaked.passed, false);
  assert.ok(leaked.leaked_patterns.length >= 2);
});

test('hasMultiPartChecklist detects (a)/(b) and (1)/(2) exam dumps without false-positives on math coordinates', () => {
  assert.equal(hasMultiPartChecklist('在 x*=(0,0)、方向 d=(1,0) 处二阶必要条件是否成立？'), false);
  assert.equal(hasMultiPartChecklist('请完成：(a) 求 Hessian；(b) 判断 LICQ。'), true);
  assert.equal(hasMultiPartChecklist('请计算：(1) 读取下界；(2) 计算下界。'), true);
});

test('auditCoachEnvelopeStep enforces Action Gear desensitization (no meta-pills, no author spoiler, <=4 scratchpad slots)', () => {
  const bad = auditCoachEnvelopeStep({
    isOpeningStep: true,
    envelope: {
      session: {
        status: 'executing_task',
        active_bottleneck: 'rule_interference',
        latest_coach_reply: '读完只写三句：我的立场；依赖条件；反转后果。',
        scratchpad_slots: [
          { label: '1', compact_value: 'a' },
          { label: '2', compact_value: 'b' },
          { label: '3', compact_value: 'c' },
          { label: '4', compact_value: 'd' },
          { label: '5', compact_value: 'e' },
        ],
        task: {
          kind: 'argumentation_arena',
          anchor_lids: ['40.2'],
          core_issue: '短期高薪 vs 长期复利资产',
          concrete_starter_case: 'Offer A vs Offer B',
          revealed_author_argument: ['提前泄露的作者裸命题'],
        },
      },
      messages: [{ id: '1', user: '', answer: '读完只写三句：我的立场；依赖条件；反转后果。' }],
    },
  });
  assert.equal(bad.passed, false);
  assert.ok(bad.failures.includes('opening_format_rubric_rejected'));
  assert.ok(bad.failures.includes('scratchpad_exceeds_four_slots'));
  assert.ok(bad.failures.includes('action_gear_leaked_bottleneck_pill'));
  assert.ok(bad.failures.includes('action_gear_premature_author_reveal'));
});

test('auditCoachEnvelopeStep checks counterexample_verify drawer and rapid_drill representation_lock stability', () => {
  const learnerTurn = '只要是局部极小点就满足一阶最优条件';
  const prev = {
    status: 'rapid_drill',
    rapid_drill: {
      sub_skill_focus: 'g_i(x) >= 0 移项',
      representation_lock: '固定写成 RHS - LHS >= 0',
      target_streak: 3,
      current_streak: 1,
    },
  };
  const okCe = auditCoachEnvelopeStep({
    learnerCorpus: [learnerTurn],
    unassistedCorpus: [learnerTurn],
    envelope: {
      session: {
        status: 'counterexample_halt',
        assisted: false,
        halted_or_aborted: false,
        latest_coach_reply: '在 x*=0 处 g\'(0)=0，一阶驻点式 1 - lambda*0 = 1 != 0 无解。漏了什么条件？',
        task: { kind: 'quantitative_challenge', anchor_lids: ['12.4'], prompt: 'min x s.t. -x^2 >= 0' },
        scratchpad_slots: [{ label: '极小点', compact_value: 'x*=0 可行且唯一最优' }],
        counterexample_verify: {
          learner_claim_quote: '只要是局部极小点就满足一阶最优条件',
          satisfied_premises: ['x*=0 是唯一极小点', '-x^2 >= 0 成立'],
          math_witness: '1 - lambda * 0 = 1 != 0',
        },
      },
      messages: [{ id: '1', user: learnerTurn, answer: '在 x*=0 处 g\'(0)=0。' }],
    },
  });
  assert.equal(okCe.passed, true, okCe.failures.join(','));

  const mutatedLock = auditCoachEnvelopeStep({
    previousSession: prev,
    learnerCorpus: [learnerTurn],
    envelope: {
      session: {
        status: 'rapid_drill',
        latest_coach_reply: '换个温度计隐喻再试一次。',
        task: { kind: 'quantitative_challenge', anchor_lids: ['12.4'], prompt: 'p' },
        scratchpad_slots: [],
        rapid_drill: {
          sub_skill_focus: 'g_i(x) >= 0 移项',
          representation_lock: '改用温度计高低类比',
          target_streak: 3,
          current_streak: 0,
        },
      },
      messages: [],
    },
  });
  assert.equal(mutatedLock.passed, false);
  assert.deepEqual(mutatedLock.failures, ['rapid_drill_representation_lock_mutated']);
});

test('auditCoachEnvelopeStep requires 4-muscle reflection_log with scorekeeping exercised on independent_complete', () => {
  const turn = '换到大 Batch 吞吐记分牌时 160GB 显存翻盘划算';
  const missingM3 = auditCoachEnvelopeStep({
    learnerCorpus: [turn],
    unassistedCorpus: [turn],
    envelope: {
      session: {
        status: 'independent_complete',
        assisted: false,
        halted_or_aborted: false,
        completion_quote: '160GB 显存翻盘划算',
        latest_coach_reply: '收官看复盘 Log。',
        scratchpad_slots: [],
        reflection_log: {
          muscle_outcomes: [
            { muscle: 'syntax_deconstruction', outcome: 'independent_hit', evidence_note: '已拆词' },
            { muscle: 'implementation_landing', outcome: 'independent_hit', evidence_note: '算出 20.9ms' },
            { muscle: 'scorekeeping_flip', outcome: 'not_triggered', evidence_note: '未检验记分牌' },
          ],
          next_training_focus: '继续练习记分牌切换。',
        },
      },
      messages: [],
    },
  });
  assert.equal(missingM3.passed, false);
  assert.deepEqual(missingM3.failures, ['independent_complete_without_scorekeeping_muscle']);

  const validComplete = auditCoachEnvelopeStep({
    learnerCorpus: [turn],
    unassistedCorpus: [turn],
    envelope: {
      session: {
        status: 'independent_complete',
        assisted: false,
        halted_or_aborted: false,
        completion_quote: '160GB 显存翻盘划算',
        latest_coach_reply: '收官看复盘 Log。',
        scratchpad_slots: [{ label: '吞吐记分牌', compact_value: '大 Batch 下 160GB 翻盘' }],
        reflection_log: {
          muscle_outcomes: [
            { muscle: 'syntax_deconstruction', outcome: 'independent_hit', evidence_note: '已拆词' },
            { muscle: 'implementation_landing', outcome: 'independent_hit', evidence_note: '算出 20.9ms' },
            { muscle: 'scorekeeping_flip', outcome: 'coached_recovery', evidence_note: '切出吞吐记分牌翻转' },
          ],
          primary_bottleneck: 'scorekeeping_blindspot',
          historical_occurrence_count: 1,
          next_training_focus: '先看记分牌再下全局结论。',
        },
      },
      messages: [],
    },
  });
  assert.equal(validComplete.passed, true, validComplete.failures.join(','));

  const badAssistedAndQuote = auditCoachEnvelopeStep({
    learnerCorpus: [turn],
    unassistedCorpus: [turn],
    envelope: {
      session: {
        status: 'premise_mismatch_halted',
        assisted: false,
        halted_or_aborted: true,
        latest_coach_reply: '前提冲突，当场止损。',
        scratchpad_slots: [],
        reflection_log: {
          muscle_outcomes: [
            { muscle: 'syntax_deconstruction', outcome: 'assisted_step', evidence_note: '误标受助', learner_quote: '捏造原话' },
            { muscle: 'implementation_landing', outcome: 'exposed_gap', evidence_note: '前提冲突' },
            { muscle: 'scorekeeping_flip', outcome: 'not_triggered', evidence_note: '未进入' },
          ],
          next_training_focus: '先核对适用前提。',
        },
      },
      messages: [],
    },
  });
  assert.equal(badAssistedAndQuote.passed, false);
  assert.ok(badAssistedAndQuote.failures.includes('reflection_false_assisted_step'));
  assert.ok(badAssistedAndQuote.failures.includes('reflection_quote_not_verbatim'));
});
