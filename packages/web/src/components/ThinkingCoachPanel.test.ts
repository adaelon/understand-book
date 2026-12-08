// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { afterEach, describe, expect, it } from 'vitest';
import { setLocale } from '../i18n';
import type { ThinkingCoachEnvelope } from '../api';
import ThinkingCoachPanel from './ThinkingCoachPanel.vue';

const mounted: ReturnType<typeof mount>[] = [];

function baseEnvelope(overrides: Partial<ThinkingCoachEnvelope> = {}): ThinkingCoachEnvelope {
  return {
    session: {
      id: 'coach-1',
      chat_session_id: 'chat-1',
      source_id: 'opt-book',
      source_revision: 'fp-1',
      revision: 2,
      mode: 'coach',
      status: 'selecting_task',
      can_resume: false,
      scratchpad_slots: [],
      assisted: false,
      halted_or_aborted: false,
      visible_turn_ids: [],
      draft: '',
    },
    messages: [],
    readiness: {
      source_id: 'opt-book',
      source_revision: 'fp-1',
      decision: {
        track: 'quantitative_challenge',
        anchor_lids: ['12.4'],
        heading: 'KKT Optimality Conditions',
        summary_cues: ['g_i(x) >= 0', 'LICQ'],
      },
    },
    patterns: [],
    ...overrides,
  };
}

function renderPanel(envelope: ThinkingCoachEnvelope | null, submitSeq = 0) {
  const wrapper = mount(ThinkingCoachPanel, {
    props: {
      envelope,
      submitSeq,
      activeChatSessionId: 'chat-1',
      renderMarkdown: (s: string) => `<p>${s}</p>`,
    },
    slots: {
      'gear-switch': '<div data-slot-gear-switch>GEAR</div>',
    },
  });
  mounted.push(wrapper);
  return wrapper;
}

afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount());
  setLocale('zh-CN');
  localStorage.clear();
});

describe('ThinkingCoachPanel (ADR-0200 4-Slot Action Gear & 4-Muscle Reflection Gear)', () => {
  it('disables chapter starter on unavailable section and preserves external draft until submitSeq increments', async () => {
    const wrapper = renderPanel(baseEnvelope({
      readiness: {
        source_id: 'opt-book',
        source_revision: 'fp-1',
        decision: {
          track: 'unavailable',
          reason: '本节偏重目录索引或纯感性片段，不含可证伪的定量约束或论证链；可直接带手头真问题过招，或切回「答疑」伴读。',
        },
      },
    }));

    const startBookBtn = wrapper.get('[data-coach-action="start-book"]');
    expect(startBookBtn.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('本节偏重目录索引或纯感性片段');

    const externalInput = wrapper.get('[data-coach-external-input]');
    await externalInput.setValue('我的业务延迟预算只有 15ms，目标函数不可微');
    await wrapper.get('[data-coach-action="start-external"]').trigger('click');
    expect(wrapper.emitted('start-external')?.[0]).toEqual(['我的业务延迟预算只有 15ms，目标函数不可微']);
    expect((externalInput.element as HTMLTextAreaElement).value).toBe('我的业务延迟预算只有 15ms，目标函数不可微');
    await wrapper.setProps({ submitSeq: 1 });
    expect((externalInput.element as HTMLTextAreaElement).value).toBe('');
  });

  it('keeps Action Gear within <=4 slots: single mother-task card, compact 4-slot scratchpad, folded history, inline premise check, and scaffold-first escape', async () => {
    const env = baseEnvelope({
      session: {
        id: 'coach-2',
        chat_session_id: 'chat-1',
        source_id: 'opt-book',
        source_revision: 'fp-1',
        revision: 5,
        mode: 'coach',
        status: 'counterexample_halt',
        can_resume: true,
        task: {
          kind: 'argumentation_arena',
          anchor_lids: ['40.2'],
          core_issue: '双方自愿签的低薪合同，是不是天然正当、没有剥削？',
          concrete_starter_case: '附近无其他岗位时，工人自愿签约低薪工厂。',
        },
        scratchpad_slots: [
          { label: '读下界', compact_value: '$70/3350 \\approx 20.9\\text{ms}$' },
          { label: '算下界', compact_value: '$0.14\\text{ms}$' },
        ],
        counterexample_verify: {
          learner_claim_quote: '只要自愿就没有问题',
          satisfied_premises: ['双方签约无暴力欺诈'],
          math_witness: '$1 + \\lambda \\cdot 0 = 1 \\ne 0$',
        },
        rapid_drill: {
          sub_skill_focus: 'Convert <= into standard g_i(x) >= 0 form',
          representation_lock: 'Always move terms to RHS - LHS >= 0.',
          target_streak: 3,
          current_streak: 2,
          total_attempts: 2,
          current_prompt: 'Rewrite 2x + 5 <= 11 as g(x) >= 0.',
        },
        assisted: false,
        halted_or_aborted: false,
        visible_turn_ids: ['turn-1', 'turn-2'],
        draft: '',
      },
      messages: [
        { id: 'turn-1', user: '', answer: '先说说你的直觉。', explain_direct: false, status: 'executing_task' },
        { id: 'turn-2', user: '只要自愿就没有问题', answer: '看五年后产线自动化的反例：结论还成立吗？', explain_direct: false, status: 'counterexample_halt' },
      ],
    });
    const wrapper = renderPanel(env);

    // 1. Mother task renders ONCE (no separate duplicate anchor bar + mother card) and displays <=4 scratchpad slots!
    expect(wrapper.findAll('[data-coach-card="mother-task"]')).toHaveLength(1);
    expect(wrapper.findAll('.coach-scratchpad-slot')).toHaveLength(2);
    expect(wrapper.find('.coach-bottleneck-pill').exists()).toBe(false);
    expect(wrapper.find('[data-coach-card="deconstruction"]').exists()).toBe(false);
    expect(wrapper.find('[data-coach-card="counterexample"]').exists()).toBe(false);
    expect(wrapper.find('[data-coach-card="peer-argument"]').exists()).toBe(false);

    // 2. Earlier turns auto-fold so only the latest exchange is open; premise check sits inside a collapsed 1-line drawer!
    const historyFold = wrapper.get('[data-coach-history-fold]');
    expect(historyFold.attributes('open')).toBeUndefined();
    expect(historyFold.get('summary').text()).toContain('查看前 1 轮过招');
    const verifyDrawer = wrapper.get('[data-coach-verify]');
    expect(verifyDrawer.attributes('open')).toBeUndefined();
    expect(verifyDrawer.text()).toContain('1 + \\lambda \\cdot 0 = 1 \\ne 0');

    // 3. RapidDrill + draft echo protection
    await wrapper.setProps({
      envelope: { ...env, session: { ...env.session!, status: 'rapid_drill' } },
    });
    expect(wrapper.get('[data-coach-card="rapid-drill"]').text()).toContain('2/3');

    const input = wrapper.get('[data-coach-reply-input]');
    await input.setValue('11 - 2x - 5 >= 0');
    await wrapper.setProps({
      envelope: { ...env, session: { ...env.session!, status: 'rapid_drill', draft: '11 - 2x' } },
    });
    expect((input.element as HTMLTextAreaElement).value).toBe('11 - 2x - 5 >= 0');
    await input.trigger('keydown', { key: 'Enter' });
    expect(wrapper.emitted('respond')?.[0]).toEqual(['11 - 2x - 5 >= 0']);
  });

  it('switches into Reflection Gear on completion: gates objective 4-muscle log behind 1-tap self-attribution and shows smoothing + author peer claims', async () => {
    const env = baseEnvelope({
      session: {
        id: 'coach-ref',
        chat_session_id: 'chat-1',
        source_id: 'wealth-book',
        source_revision: 'fp-1',
        revision: 6,
        mode: 'coach',
        status: 'independent_complete',
        can_resume: false,
        active_bottleneck: 'scorekeeping_blindspot',
        task: {
          kind: 'argumentation_arena',
          anchor_lids: ['40.2'],
          core_issue: '自愿交易是否必然排除剥削？',
          concrete_starter_case: '单一雇主小镇低薪签约。',
          revealed_author_argument: [
            '前提：双方自愿同意 -> 结论：利润来自交易风险定价',
          ],
        },
        learner_stance: '签约当天双方改善，但五年窗口锁死退出权。',
        scratchpad_slots: [{ label: '记分牌翻转', compact_value: '当天帕累托 vs 5年退出权锁死' }],
        reflection_log: {
          muscle_outcomes: [
            { muscle: 'syntax_deconstruction', outcome: 'independent_hit', evidence_note: '直接拆开剥削大词谈退出代价' },
            { muscle: 'implementation_landing', outcome: 'independent_hit', evidence_note: '落到技能折旧机制' },
            { muscle: 'scorekeeping_flip', outcome: 'coached_recovery', evidence_note: '经追问切出 5 年时间截取窗口翻转' },
          ],
          primary_bottleneck: 'scorekeeping_blindspot',
          historical_occurrence_count: 2,
          next_training_focus: '遇到效率判断时先主动拖动短期与长期两个时间窗口。',
        },
        latest_coach_reply: '两张记分牌的翻转边界都立住了，收官看本轮复盘 Log。',
        assisted: false,
        halted_or_aborted: false,
        visible_turn_ids: ['t1'],
        draft: '',
      },
      messages: [
        { id: 't1', user: '签约当天改善但五年锁死', answer: '收官', explain_direct: false, status: 'independent_complete' },
      ],
    });
    const wrapper = renderPanel(env);

    // Step 1: Composer input box is physically hidden in Reflection Gear, and objective log is gated behind self-check!
    expect(wrapper.find('[data-coach-reply-input]').exists()).toBe(false);
    expect(wrapper.find('[data-coach-self-check]').exists()).toBe(true);
    expect(wrapper.find('[data-coach-engineering-log]').exists()).toBe(false);

    await wrapper.get('[data-coach-attr="fell_for_packed_term"]').trigger('click');
    expect(wrapper.emitted('submit-reflection')?.[0]).toEqual(['fell_for_packed_term']);

    // Step 2: Once self_attribution is recorded, calibration gap, 4-muscle list, 2x recurring smoothing & author peer argument appear!
    await wrapper.setProps({
      envelope: {
        ...env,
        session: { ...env.session!, self_attribution: 'fell_for_packed_term' },
      },
    });
    expect(wrapper.find('[data-coach-self-check]').exists()).toBe(false);
    expect(wrapper.get('[data-coach-calibration]').text()).toContain('体感偏差校准');
    expect(wrapper.findAll('.coach-muscle-row')).toHaveLength(3);
    expect(wrapper.get('[data-coach-smoothing]').text()).toContain('本书已重复 2 次');
    expect(wrapper.get('[data-coach-card="peer-argument"]').text()).toContain('利润来自交易风险定价');
  });

  it('localizes all UI chrome including Reflection Gear into English with zero Han characters', async () => {
    setLocale('en');
    const wrapper = renderPanel(baseEnvelope({
      readiness: {
        source_id: 'opt-book',
        source_revision: 'fp-1',
        decision: {
          track: 'unavailable',
          reason: '「Contents」属于导航或索引片段，不包含可检验的推导或论证主张；请打开具体章节或带手头真问题过招。',
        },
      },
    }));

    expect(wrapper.text()).toContain('Chapter challenge');
    expect(wrapper.text()).toContain('Bring your own real problem');
    expect(wrapper.text()).not.toMatch(/[\u3400-\u9fff]/);

    // Also verify English Reflection Gear has zero Han leakage!
    await wrapper.setProps({
      envelope: baseEnvelope({
        session: {
          id: 'coach-en-ref',
          chat_session_id: 'chat-1',
          source_id: 'opt-book',
          source_revision: 'fp-1',
          revision: 4,
          mode: 'coach',
          status: 'independent_complete',
          can_resume: false,
          active_bottleneck: 'scorekeeping_blindspot',
          task: {
            kind: 'quantitative_challenge',
            anchor_lids: ['3.6'],
            prompt: 'Does doubling compute halve single-token latency when HBM bandwidth stays fixed?',
          },
          scratchpad_slots: [{ label: 'Bound', compact_value: 'Read 20.9ms >> Compute 0.14ms' }],
          reflection_log: {
            muscle_outcomes: [
              { muscle: 'syntax_deconstruction', outcome: 'independent_hit', evidence_note: 'Unpacked speed into latency vs throughput.' },
              { muscle: 'implementation_landing', outcome: 'independent_hit', evidence_note: 'Computed 20.9ms HBM bound.' },
              { muscle: 'scorekeeping_flip', outcome: 'coached_recovery', evidence_note: 'Identified large-batch prefill flip.' },
            ],
            primary_bottleneck: 'scorekeeping_blindspot',
            historical_occurrence_count: 1,
            next_training_focus: 'Test alternative workload scoreboards before generalizing.',
          },
          self_attribution: 'single_scoreboard_blind',
          latest_coach_reply: 'Clean reasoning across both scoreboards.',
          assisted: false,
          halted_or_aborted: false,
          visible_turn_ids: [],
          draft: '',
        },
      }),
    });
    expect(wrapper.text()).toContain('Self-calibration aligned');
    expect(wrapper.text()).toContain('Four thinking muscles log');
    expect(wrapper.text()).not.toMatch(/[\u3400-\u9fff]/);
  });
});
