<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  ArrowUp,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  Compass,
  Footprints,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  Swords,
  Zap,
} from '@lucide/vue';
import { t as uiText } from '../i18n';
import type { ThinkingCoachEnvelope, ThinkingCoachMessage } from '../api';
import type { BottleneckKind } from '../generated/BottleneckKind';
import type { CoachMuscle } from '../generated/CoachMuscle';
import type { CoachSessionStatus } from '../generated/CoachSessionStatus';
import type { MuscleStepOutcome } from '../generated/MuscleStepOutcome';
import type { SelfAttributionChoice } from '../generated/SelfAttributionChoice';
import VoiceInput from './VoiceInput.vue';

const props = withDefaults(defineProps<{
  envelope: ThinkingCoachEnvelope | null;
  loading?: boolean;
  busy?: boolean;
  error?: string;
  submitSeq?: number;
  activeChatSessionId: string;
  canExplainBack?: boolean;
  renderMarkdown: (source: string) => string;
}>(), {
  loading: false,
  busy: false,
  error: '',
  submitSeq: 0,
  canExplainBack: false,
});

const emit = defineEmits<{
  'start-book': [];
  'start-external': [text: string];
  respond: [text: string];
  'explain-direct': [text: string];
  'scaffold-first': [text: string];
  'submit-reflection': [choice: SelfAttributionChoice];
  resume: [];
  pause: [];
  abort: [];
  'reset-task': [];
  'switch-answer': [];
  draft: [text: string];
  retry: [];
  goto: [lid: string];
  'open-voice-settings': [];
  'configure-model': [];
  'explain-back': [];
}>();

const externalDraft = ref('');
const replyDraft = ref('');
const taskCollapsed = ref(false);
const externalVoiceBusy = ref(false);
const replyVoiceBusy = ref(false);
const composing = ref(false);
const scrollBody = ref<HTMLElement | null>(null);
const replyInput = ref<HTMLTextAreaElement | null>(null);

const session = computed(() => props.envelope?.session ?? null);
const readiness = computed(() => props.envelope?.readiness ?? null);
const messages = computed(() => props.envelope?.messages ?? []);
const patterns = computed(() => props.envelope?.patterns ?? []);

const pendingClearTarget = ref<'external' | 'reply' | null>(null);

watch(
  () => `${session.value?.id ?? ''}:${props.activeChatSessionId}:${Boolean(session.value?.task)}`,
  () => {
    replyDraft.value = session.value?.draft ?? '';
    taskCollapsed.value = false;
  },
  { immediate: true },
);

watch(
  () => props.submitSeq,
  () => {
    if (pendingClearTarget.value === 'external') {
      externalDraft.value = '';
    } else if (pendingClearTarget.value === 'reply') {
      replyDraft.value = '';
      if (replyInput.value) replyInput.value.style.height = '';
    }
    pendingClearTarget.value = null;
  },
);

function syncReplyHeight() {
  const el = replyInput.value;
  if (!el) return;
  if (!replyDraft.value) {
    el.style.height = '';
    return;
  }
  el.style.height = '0px';
  el.style.height = `${Math.min(Math.max(el.scrollHeight, 34), 96)}px`;
}

watch(replyDraft, () => {
  void nextTick(syncReplyHeight);
});

watch(
  () => [
    messages.value.length,
    session.value?.status,
    session.value?.self_attribution,
    session.value?.rapid_drill?.current_prompt,
  ] as const,
  async () => {
    await nextTick();
    if (scrollBody.value) {
      scrollBody.value.scrollTop = scrollBody.value.scrollHeight;
    }
  },
);

const isTerminal = computed(() => {
  const st = session.value?.status;
  return (
    st === 'independent_complete' ||
    st === 'assisted_complete' ||
    st === 'premise_mismatch_halted' ||
    st === 'aborted_or_deferred'
  );
});

const showTaskStarter = computed(() => {
  if (!session.value || !session.value.task) return true;
  return session.value.status === 'selecting_task' || session.value.status === 'ended';
});

const isPaused = computed(() => session.value?.status === 'paused');

const isModelError = computed(() =>
  /PROVIDER|MODEL|API_KEY|模型|未配置/i.test(props.error),
);

function trackLabel(kind: string): string {
  if (kind === 'quantitative_challenge') return uiText('定量推导试刀');
  if (kind === 'argumentation_arena') return uiText('命题交锋擂台');
  return uiText('手头真问题');
}

function statusLabel(status: CoachSessionStatus, assisted = false): string {
  if (status === 'rapid_drill') return uiText('单点快练');
  if (status === 'scorekeeping_challenge') return uiText('记分牌与边界翻转');
  if (status === 'independent_complete') return uiText('独立走通');
  if (status === 'assisted_complete') return uiText('受助走通');
  if (status === 'premise_mismatch_halted') return uiText('前提冲突·已止损');
  if (status === 'aborted_or_deferred') return uiText('已收束复盘');
  if (status === 'paused') return uiText('已暂停');
  if (assisted) return uiText('实战推进（已受助）');
  return uiText('实战推进中');
}

function bottleneckLabel(kind?: BottleneckKind | null): string | null {
  if (!kind) return null;
  switch (kind) {
    case 'ill_posed_question': return uiText('顺着打包大词走了');
    case 'premise_mismatch': return uiText('前提不适用');
    case 'rule_interference': return uiText('底层条件或算账漏了');
    case 'scorekeeping_blindspot': return uiText('只看单一记分牌或短期窗口');
    case 'term_alignment': return uiText('术语直接对齐');
    case 'slot_overload': return uiText('单点符号生疏');
    case 'synthesis_gap': return uiText('单步懂但没串起来');
    case 'random_thrashing': return uiText('高频乱试·先停三秒');
    case 'time_budget_exceeded': return uiText('单轮时长已达上限');
  }
}

function muscleTitle(muscle: CoachMuscle): string {
  switch (muscle) {
    case 'syntax_deconstruction': return uiText('① 杀假问题与语法拆词');
    case 'implementation_landing': return uiText('② 压到底层实现与条件');
    case 'scorekeeping_flip': return uiText('③ 显化记分牌与截取窗口');
    case 'fine_grained_attribution': return uiText('④ 细颗粒证据归因');
  }
}

function muscleOutcomeLabel(outcome: MuscleStepOutcome): string {
  switch (outcome) {
    case 'independent_hit': return uiText('一次独立到位');
    case 'coached_recovery': return uiText('经追问自己补齐');
    case 'assisted_step': return uiText('借助拆步或讲透');
    case 'exposed_gap': return uiText('本轮暴露缺口');
    case 'not_triggered': return uiText('本轮未触及');
  }
}

const selfAttributionOptions = computed<Array<{ value: SelfAttributionChoice; label: string }>>(() => [
  { value: 'fell_for_packed_term', label: uiText('顺着打包大词走了') },
  { value: 'missed_implementation', label: uiText('底层条件或算账漏了') },
  { value: 'single_scoreboard_blind', label: uiText('只看单一记分牌或短期窗口') },
  { value: 'synthesis_or_jump', label: uiText('单步懂但没串起来') },
  { value: 'clean_pass', label: uiText('全程顺畅走通') },
]);

function choiceLabel(choice: SelfAttributionChoice): string {
  const found = selfAttributionOptions.value.find(o => o.value === choice);
  return found ? found.label : uiText('直接看客观 Log');
}

function expectedChoiceForBottleneck(kind?: BottleneckKind | null): SelfAttributionChoice {
  switch (kind) {
    case 'ill_posed_question':
      return 'fell_for_packed_term';
    case 'scorekeeping_blindspot':
      return 'single_scoreboard_blind';
    case 'synthesis_gap':
      return 'synthesis_or_jump';
    case 'rule_interference':
    case 'slot_overload':
    case 'premise_mismatch':
    case 'term_alignment':
    case 'random_thrashing':
    case 'time_budget_exceeded':
      return 'missed_implementation';
    default:
      return session.value?.status === 'independent_complete' ? 'clean_pass' : 'missed_implementation';
  }
}

const calibrationFeedback = computed(() => {
  const s = session.value;
  if (!s || !s.self_attribution || s.self_attribution === 'skipped_self_check') return null;
  const log = s.reflection_log;
  const actualKind = log?.primary_bottleneck ?? s.active_bottleneck ?? null;
  const expected = expectedChoiceForBottleneck(actualKind);
  if (s.self_attribution === expected) {
    return {
      aligned: true,
      text: uiText('体感校准一致：你对本轮卡点的直觉与回合证据吻合。'),
    };
  }
  const actualLabel = bottleneckLabel(actualKind) ?? choiceLabel(expected);
  return {
    aligned: false,
    text: uiText('体感偏差校准：你以为卡在「{0}」，本轮原话证据实际指向「{1}」。', [
      choiceLabel(s.self_attribution),
      actualLabel,
    ]),
  };
});

function localizeReadinessReason(reason: string): string {
  if (reason === '当前位置是目录、索引或非论证性片段，不设教练实战试刀。') {
    return uiText('当前位置是目录、索引或非论证性片段，不设教练实战试刀。');
  }
  if (reason === '当前位置没有可读取的正文段落，可切换章节或直接带手头真问题交流。') {
    return uiText('当前位置没有可读取的正文段落，可切换章节或直接带手头真问题交流。');
  }
  if (reason === '本节偏重目录索引或纯感性片段，不含可证伪的定量约束或论证链；可直接带手头真问题过招，或切回「答疑」伴读。') {
    return uiText('本节偏重目录索引或纯感性片段，不含可证伪的定量约束或论证链；可直接带手头真问题过招，或切回「答疑」伴读。');
  }
  const navMatch = /^「(.+)」属于导航或索引片段，不包含可检验的推导或论证主张；请打开具体章节或带手头真问题过招。$/.exec(reason);
  if (navMatch) {
    return uiText('「{0}」属于导航或索引片段，不包含可检验的推导或论证主张；请打开具体章节或带手头真问题过招。', [navMatch[1]]);
  }
  if (reason === '当前书籍暂无可核对的论证或推导正文，不设实战试刀。') {
    return uiText('当前书籍暂无可核对的论证或推导正文，不设实战试刀。');
  }
  if (reason === '当前小节缺少可判对错的定量边界或可交锋的论证因果链，不强行编造理解测验。') {
    return uiText('当前小节缺少可判对错的定量边界或可交锋的论证因果链，不强行编造理解测验。');
  }
  return reason;
}

const taskHeadline = computed(() => {
  const t = session.value?.task;
  if (!t) return '';
  if (t.kind === 'quantitative_challenge') return t.prompt;
  if (t.kind === 'argumentation_arena') return t.core_issue;
  return t.initial_statement;
});

const taskHeadlinePlain = computed(() =>
  taskHeadline.value
    .replace(/\$\$?/g, '')
    .replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '$1/$2')
    .replace(/\\ge(?:q)?\b/g, '≥')
    .replace(/\\le(?:q)?\b/g, '≤')
    .replace(/\\ne(?:q)?\b/g, '≠')
    .replace(/\\approx\b/g, '≈')
    .replace(/\\cdot\b/g, '·')
    .replace(/\\nabla\b/g, '∇')
    .replace(/\\lambda\b/g, 'λ')
    .replace(/\\(?:text|mathrm|left|right)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim(),
);

const scratchpadSlots = computed(() =>
  (session.value?.scratchpad_slots ?? []).slice(0, 4),
);

const hasLearnerResponded = computed(() =>
  messages.value.some(m => m.user.trim().length > 0 && !m.explain_direct && !m.scaffold_first_step),
);

/**
 * Keep at most the latest active turn visibly unfolded in Action Gear so earlier turns
 * never clutter the 4-slot visual budget (`ADR-0200` §3).
 */
const foldedHistoryMessages = computed<ThinkingCoachMessage[]>(() => {
  if (messages.value.length <= 1) return [];
  return messages.value.slice(0, -1);
});

const activeMessages = computed<ThinkingCoachMessage[]>(() => {
  if (messages.value.length <= 1) return messages.value;
  return messages.value.slice(-1);
});

const taskAnchors = computed(() => {
  const t = session.value?.task;
  if (!t) return [];
  if (t.kind === 'external_case') return t.candidate_book_lids;
  return t.anchor_lids;
});

const streakDots = computed(() => {
  const drill = session.value?.rapid_drill;
  if (!drill) return [];
  const total = Math.max(1, Math.min(6, drill.target_streak));
  return Array.from({ length: total }, (_, idx) => idx < drill.current_streak);
});

function onReplyInput(event: Event) {
  const val = (event.target as HTMLTextAreaElement).value;
  replyDraft.value = val;
  syncReplyHeight();
  emit('draft', val);
}

function insertExternalVoice(text: string) {
  externalDraft.value = externalDraft.value.trim()
    ? `${externalDraft.value.trim()} ${text}`
    : text;
}

function insertReplyVoice(text: string) {
  replyDraft.value = replyDraft.value.trim()
    ? `${replyDraft.value.trim()} ${text}`
    : text;
  emit('draft', replyDraft.value);
  void nextTick(() => replyInput.value?.focus());
}

function formatCoachMarkdown(raw: string): string {
  if (!raw) return '';
  if (raw.includes('$')) return raw;
  return raw
    .split('\n')
    .map(line => {
      const trimmed = line.trim();
      if (/^\\(?:min|max|sum|int|frac|nabla|begin)\b/.test(trimmed)) {
        return `$$${trimmed}$$`;
      }
      return line;
    })
    .join('\n');
}

function submitExternal() {
  const text = externalDraft.value.trim();
  if (!text || props.busy || externalVoiceBusy.value) return;
  pendingClearTarget.value = 'external';
  emit('start-external', text);
}

function submitReply() {
  const text = replyDraft.value.trim();
  if (!text || props.busy || replyVoiceBusy.value) return;
  pendingClearTarget.value = 'reply';
  emit('respond', text);
}

function submitExplainDirect() {
  if (props.busy || replyVoiceBusy.value) return;
  const text = replyDraft.value.trim();
  pendingClearTarget.value = 'reply';
  emit('explain-direct', text);
}

function submitScaffoldFirst() {
  if (props.busy || replyVoiceBusy.value) return;
  const text = replyDraft.value.trim();
  pendingClearTarget.value = 'reply';
  emit('scaffold-first', text);
}

function onReplyKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || composing.value) return;
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    submitReply();
    return;
  }
  if (session.value?.status === 'rapid_drill' && event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitReply();
  }
}
</script>

<template>
  <div class="thinking-coach-panel" data-coach-panel>
    <div ref="scrollBody" class="coach-scroll">
      <p v-if="loading && !envelope" class="coach-loading" role="status">{{ uiText('正在准备思维教练…') }}</p>

      <div v-if="error" class="coach-error-banner" role="alert">
        <p>{{ error }}</p>
        <div class="coach-error-actions">
          <button v-if="isModelError" type="button" @click="emit('configure-model')">{{ uiText('模型设置') }}</button>
          <button type="button" @click="emit('retry')">{{ uiText('重试') }}</button>
        </div>
      </div>

      <section v-if="isPaused && session?.task" class="coach-card coach-paused-card" data-coach-paused>
        <header class="coach-card-head">
          <Pause :size="16" aria-hidden="true" />
          <strong>{{ uiText('未结的实战任务已暂停保留') }}</strong>
        </header>
        <div class="coach-card-copy md" v-html="renderMarkdown(formatCoachMarkdown(taskHeadline))" />
        <div class="coach-card-actions">
          <button type="button" class="coach-primary-btn" :disabled="busy" @click="emit('resume')">
            <Play :size="15" aria-hidden="true" />{{ uiText('继续刚才的试刀') }}
          </button>
          <button type="button" class="coach-ghost-btn" :disabled="busy" @click="emit('reset-task')">
            <RotateCcw :size="14" aria-hidden="true" />{{ uiText('换题重置') }}
          </button>
        </div>
      </section>

      <template v-else-if="showTaskStarter">
        <div class="coach-intro">
          <p>{{ uiText('不替你直接喂全套答案：先由你亮出推导或主张，再按真实卡点拆概念、举一行反例或单点快练。想直接看解答时，随时切回「答疑」。') }}</p>
        </div>

        <section
          class="coach-starter-card"
          :class="{ disabled: readiness?.decision.track === 'unavailable' }"
          data-coach-starter="book"
          :aria-disabled="readiness?.decision.track === 'unavailable'"
        >
          <header class="coach-starter-head">
            <Swords :size="17" aria-hidden="true" />
            <div>
              <h4>{{ uiText('本章实战试刀') }}</h4>
              <span v-if="readiness?.decision.track === 'quantitative_challenge'" class="coach-mode-tag quant">{{ uiText('定量推导试刀') }}</span>
              <span v-else-if="readiness?.decision.track === 'argumentation_arena'" class="coach-mode-tag arena">{{ uiText('命题交锋擂台') }}</span>
              <span v-else class="coach-mode-tag muted">{{ uiText('当前小节不设试刀') }}</span>
            </div>
          </header>

          <template v-if="readiness && readiness.decision.track !== 'unavailable'">
            <p v-if="readiness.decision.heading" class="coach-starter-section">{{ readiness.decision.heading }}</p>
            <p class="coach-starter-desc">
              {{ readiness.decision.track === 'quantitative_challenge'
                ? uiText('围绕当前章节的公式、约束或复杂度边界出一道具体靶题，由你亲手推演第一枪。')
                : uiText('剥掉作者修辞与名人轶事，先由你对核心两难亮明立场，再与原书裸命题平权交锋。') }}
            </p>
            <div v-if="readiness.decision.summary_cues.length" class="coach-cue-list">
              <span v-for="(cue, idx) in readiness.decision.summary_cues" :key="idx" class="coach-cue-chip">{{ cue }}</span>
            </div>
            <button
              type="button"
              class="coach-primary-btn"
              data-coach-action="start-book"
              :disabled="busy"
              @click="emit('start-book')"
            >
              {{ busy ? uiText('正在出题…') : readiness.decision.track === 'quantitative_challenge' ? uiText('开始本章试刀') : uiText('进入命题擂台') }}
            </button>
          </template>
          <template v-else>
            <p class="coach-unavailable-reason">
              {{ readiness?.decision.track === 'unavailable' ? localizeReadinessReason(readiness.decision.reason) : uiText('正在核对当前章节可练性…') }}
            </p>
            <button type="button" class="coach-primary-btn" data-coach-action="start-book" disabled>
              {{ uiText('当前小节暂不设试刀') }}
            </button>
          </template>
        </section>

        <section class="coach-starter-card" data-coach-starter="external">
          <header class="coach-starter-head">
            <Compass :size="17" aria-hidden="true" />
            <div>
              <h4>{{ uiText('带手头真问题过招') }}</h4>
              <span class="coach-mode-tag external">{{ uiText('外部案例 · 检验适用边界') }}</span>
            </div>
          </header>
          <p class="coach-starter-desc">
            {{ uiText('把你工作或研究里正在卡壳的真问题直接倒进来（支持语音口述）。若前提与本章冲突，教练会当场喊停说明为何不能硬套。') }}
          </p>
          <textarea
            v-model="externalDraft"
            data-coach-external-input
            rows="3"
            :disabled="busy"
            :aria-label="uiText('手头真问题描述')"
            :placeholder="uiText('先用大白话说清你手头的问题、硬约束和打算怎么干…')"
          />
          <div class="coach-starter-footer">
            <VoiceInput
              :scope="`${activeChatSessionId}:coach-external`"
              :disabled="busy"
              @insert="insertExternalVoice"
              @active="externalVoiceBusy = $event"
              @open-settings="emit('open-voice-settings')"
            />
            <button
              type="button"
              class="coach-primary-btn"
              data-coach-action="start-external"
              :disabled="busy || externalVoiceBusy || !externalDraft.trim()"
              @click="submitExternal"
            >
              {{ busy ? uiText('正在拆解…') : uiText('拿真问题过招') }}
            </button>
          </div>
        </section>

        <details v-if="patterns.length" class="coach-patterns-drawer" data-coach-patterns>
          <summary>{{ uiText('本书已捕获的思维卡点记录（{0}）', [patterns.length]) }}</summary>
          <ul>
            <li v-for="pat in patterns" :key="pat.pattern_id">
              <span class="coach-pattern-kind">{{ bottleneckLabel(pat.kind) }}</span>
              <p>{{ pat.description }}</p>
            </li>
          </ul>
        </details>
      </template>

      <template v-else-if="session && session.task">
        <!-- Single Unified Mother-Task + <=4-Slot Scratchpad Card (no duplicate anchor bar, zero mid-action meta-labels) -->
        <section
          class="coach-card coach-mother-task-card"
          data-coach-card="mother-task"
          data-coach-anchor
        >
          <header class="coach-mother-head">
            <div class="coach-mother-badges">
              <span class="coach-track-pill">{{ trackLabel(session.task.kind) }}</span>
              <span class="coach-status-pill" :data-status="session.status">{{ statusLabel(session.status, session.assisted) }}</span>
            </div>
            <button
              type="button"
              class="coach-anchor-toggle"
              :aria-expanded="!taskCollapsed"
              :aria-label="taskCollapsed ? uiText('展开母任务详情') : uiText('收起母任务详情')"
              @click="taskCollapsed = !taskCollapsed"
            >
              <ChevronDown v-if="taskCollapsed" :size="15" aria-hidden="true" />
              <ChevronUp v-else :size="15" aria-hidden="true" />
            </button>
          </header>

          <p v-if="taskCollapsed" class="coach-anchor-headline" :title="taskHeadlinePlain">{{ taskHeadlinePlain }}</p>
          <template v-else>
            <div
              v-if="session.task.kind === 'quantitative_challenge'"
              class="coach-mother-body md"
              v-html="renderMarkdown(formatCoachMarkdown(session.task.prompt))"
            />
            <template v-else-if="session.task.kind === 'argumentation_arena'">
              <div class="coach-mother-body md" v-html="renderMarkdown(formatCoachMarkdown(session.task.core_issue))" />
              <div class="coach-arena-case md" v-html="renderMarkdown(formatCoachMarkdown(session.task.concrete_starter_case))" />
            </template>
            <template v-else>
              <p class="coach-card-copy">{{ session.task.initial_statement }}</p>
              <div v-if="session.task.reported_constraints.length" class="coach-premises-row">
                <span>{{ uiText('学员自述条件（与书中引文严格分列）') }}：</span>
                <span v-for="(c, idx) in session.task.reported_constraints" :key="idx" class="coach-premise-chip coach-inline-md md" v-html="renderMarkdown(formatCoachMarkdown(c))" />
              </div>
            </template>

            <div v-if="taskAnchors.length" class="coach-anchor-links">
              <button
                v-for="lid in taskAnchors"
                :key="lid"
                type="button"
                class="coach-lid-chip"
                @click="emit('goto', lid)"
              >
                <BookOpen :size="13" aria-hidden="true" />
                <span>{{ uiText('回到原段 {0}', [lid]) }}</span>
              </button>
            </div>
          </template>

          <div
            v-if="scratchpadSlots.length"
            class="coach-scratchpad"
            data-coach-scratchpad
            :aria-label="uiText('4 槽草稿黑板')"
          >
            <div v-for="(slot, idx) in scratchpadSlots" :key="idx" class="coach-scratchpad-slot">
              <span class="coach-slot-label">{{ slot.label }}</span>
              <span class="coach-slot-value coach-inline-md md" v-html="renderMarkdown(formatCoachMarkdown(slot.compact_value))" />
            </div>
          </div>
        </section>

        <!-- Action Gear: auto-fold earlier history so only the latest single-focus turn occupies working memory -->
        <template v-if="!isTerminal">
          <details v-if="foldedHistoryMessages.length" class="coach-history-fold" data-coach-history-fold>
            <summary>{{ uiText('查看前 {0} 轮过招', [foldedHistoryMessages.length]) }}</summary>
            <div class="coach-history-list">
              <div
                v-for="msg in foldedHistoryMessages"
                :key="msg.id"
                class="coach-exchange"
              >
                <div v-if="msg.user" class="coach-user-bubble">
                  <span v-if="msg.scaffold_first_step" class="coach-direct-tag">{{ uiText('请求只拆第一步') }}</span>
                  <span v-else-if="msg.explain_direct" class="coach-direct-tag">{{ uiText('请求直接讲透') }}</span>
                  <p>{{ msg.user }}</p>
                </div>
                <div
                  v-if="msg.answer"
                  class="coach-reply-bubble md"
                  v-html="renderMarkdown(formatCoachMarkdown(msg.answer))"
                />
              </div>
            </div>
          </details>

          <div
            v-for="msg in activeMessages"
            :key="msg.id"
            class="coach-exchange"
            data-coach-exchange
          >
            <div v-if="msg.user" class="coach-user-bubble">
              <span v-if="msg.scaffold_first_step" class="coach-direct-tag">{{ uiText('请求只拆第一步') }}</span>
              <span v-else-if="msg.explain_direct" class="coach-direct-tag">{{ uiText('请求直接讲透') }}</span>
              <p>{{ msg.user }}</p>
            </div>
            <div v-if="msg.answer" class="coach-reply-bubble">
              <div class="md" v-html="renderMarkdown(formatCoachMarkdown(msg.answer))" />
              <details
                v-if="session.status === 'counterexample_halt' && session.counterexample_verify"
                class="coach-verify-drawer"
                data-coach-verify
              >
                <summary>{{ uiText('核对前提与验算式') }}</summary>
                <div class="coach-verify-body">
                  <blockquote class="coach-claim-quote">{{ session.counterexample_verify.learner_claim_quote }}</blockquote>
                  <div class="coach-premises-row">
                    <span>{{ uiText('保持你的前提不变：') }}</span>
                    <span
                      v-for="(prem, idx) in session.counterexample_verify.satisfied_premises"
                      :key="idx"
                      class="coach-premise-chip coach-inline-md md"
                      v-html="renderMarkdown(formatCoachMarkdown(prem))"
                    />
                  </div>
                  <div
                    v-if="session.counterexample_verify.math_witness"
                    class="coach-math-witness md"
                    v-html="renderMarkdown(formatCoachMarkdown(session.counterexample_verify.math_witness))"
                  />
                </div>
              </details>
            </div>
          </div>

          <section
            v-if="session.rapid_drill && session.status === 'rapid_drill'"
            class="coach-card coach-drill-card"
            data-coach-card="rapid-drill"
          >
            <header class="coach-drill-head">
              <div class="coach-drill-title">
                <Zap :size="16" aria-hidden="true" />
                <strong>{{ uiText('单点快练靶场') }} · {{ session.rapid_drill.sub_skill_focus }}</strong>
              </div>
              <div class="coach-streak-badge" :aria-label="uiText('连中进度 {0} / {1}', [session.rapid_drill.current_streak, session.rapid_drill.target_streak])">
                <span
                  v-for="(hit, idx) in streakDots"
                  :key="idx"
                  class="coach-streak-dot"
                  :class="{ hit }"
                  aria-hidden="true"
                />
                <small>{{ session.rapid_drill.current_streak }}/{{ session.rapid_drill.target_streak }}</small>
              </div>
            </header>
            <div class="coach-drill-lock">
              <span>{{ uiText('固定表征规则：') }}</span>
              <span class="coach-inline-md md" v-html="renderMarkdown(formatCoachMarkdown(session.rapid_drill.representation_lock))" />
            </div>
            <div class="coach-drill-prompt md" v-html="renderMarkdown(formatCoachMarkdown(session.rapid_drill.current_prompt))" />
          </section>
        </template>

        <!-- Reflection Gear: Post-round self-attribution calibration + 4-muscle engineering log + author bare argument + cross-chapter smoothing -->
        <section
          v-else
          class="coach-terminal-card"
          :class="{
            success: session.status === 'independent_complete' || session.status === 'assisted_complete',
            halted: session.status === 'premise_mismatch_halted',
            deferred: session.status === 'aborted_or_deferred',
          }"
          :data-coach-terminal="
            session.status === 'independent_complete'
              ? 'complete'
              : session.status === 'assisted_complete'
                ? 'assisted'
                : session.status === 'premise_mismatch_halted'
                  ? 'premise-halted'
                  : 'aborted'
          "
          data-coach-reflection
        >
          <header class="coach-reflection-head">
            <CheckCircle2 v-if="session.status === 'independent_complete' || session.status === 'assisted_complete'" :size="18" aria-hidden="true" />
            <ShieldAlert v-else-if="session.status === 'premise_mismatch_halted'" :size="18" aria-hidden="true" />
            <Pause v-else :size="17" aria-hidden="true" />
            <div>
              <strong>
                {{ session.status === 'independent_complete'
                  ? uiText('已独立走通本轮母任务')
                  : session.status === 'assisted_complete'
                    ? uiText('已受助走通本轮母任务')
                    : session.status === 'premise_mismatch_halted'
                      ? uiText('前提冲突 · 当场止损')
                      : uiText('已跳过本轮实战（不计入独立走通）') }}
              </strong>
              <small class="coach-reflection-tag">{{ uiText('本轮复盘 Log') }}</small>
            </div>
          </header>

          <div
            v-if="session.latest_coach_reply"
            class="coach-closing-reply md"
            v-html="renderMarkdown(formatCoachMarkdown(session.latest_coach_reply))"
          />
          <p v-else-if="session.completion_reason">{{ session.completion_reason }}</p>

          <!-- Step 1: 5-second zero-LLM self-attribution check before revealing objective log -->
          <div v-if="!session.self_attribution && session.reflection_log" class="coach-self-check" data-coach-self-check>
            <p class="coach-self-check-title">{{ uiText('先凭体感拍一板：刚才哪一环最卡你？') }}</p>
            <div class="coach-self-check-grid">
              <button
                v-for="opt in selfAttributionOptions"
                :key="opt.value"
                type="button"
                class="coach-attr-chip"
                :data-coach-attr="opt.value"
                :disabled="busy"
                @click="emit('submit-reflection', opt.value)"
              >
                {{ opt.label }}
              </button>
              <button
                type="button"
                class="coach-attr-skip"
                data-coach-attr="skipped_self_check"
                :disabled="busy"
                @click="emit('submit-reflection', 'skipped_self_check')"
              >
                {{ uiText('直接看客观 Log') }}
              </button>
            </div>
          </div>

          <!-- Step 2: Objective 4-Muscle Engineering Log, Peer Author Argument & Cross-Chapter Smoothing -->
          <div v-else class="coach-engineering-log" data-coach-engineering-log>
            <p
              v-if="calibrationFeedback"
              class="coach-calibration-banner"
              :class="{ aligned: calibrationFeedback.aligned, gap: !calibrationFeedback.aligned }"
              data-coach-calibration
            >
              {{ calibrationFeedback.text }}
            </p>

            <div v-if="session.reflection_log" class="coach-muscle-section" data-coach-muscle-list>
              <span class="coach-section-label">{{ uiText('四块思维肌肉记录') }}</span>
              <ul class="coach-muscle-list">
                <li
                  v-for="(item, idx) in session.reflection_log.muscle_outcomes"
                  :key="idx"
                  class="coach-muscle-row"
                  :data-outcome="item.outcome"
                >
                  <div class="coach-muscle-top">
                    <strong>{{ muscleTitle(item.muscle) }}</strong>
                    <span class="coach-outcome-pill" :data-outcome="item.outcome">{{ muscleOutcomeLabel(item.outcome) }}</span>
                  </div>
                  <p class="coach-muscle-note">{{ item.evidence_note }}</p>
                </li>
              </ul>

              <div class="coach-smoothing-box" data-coach-smoothing>
                <p v-if="session.reflection_log.primary_bottleneck && session.reflection_log.historical_occurrence_count > 0">
                  {{ session.reflection_log.historical_occurrence_count >= 2
                    ? uiText('跨章平滑：本书已重复 {0} 次（系统性惯性盲区）', [session.reflection_log.historical_occurrence_count])
                    : uiText('跨章平滑：本书第 1 次出现（单次偶发波动，无需大改策略）') }}
                </p>
                <p class="coach-next-focus">
                  <strong>{{ uiText('下一步训练焦点：') }}</strong>{{ session.reflection_log.next_training_focus }}
                </p>
              </div>
            </div>

            <div
              v-if="session.task.kind === 'argumentation_arena' && session.task.revealed_author_argument?.length"
              class="coach-peer-box"
              data-coach-card="peer-argument"
            >
              <span class="coach-section-label">{{ uiText('原书剥离修辞后的裸命题（平权辩友，非标准答案）') }}</span>
              <div v-if="session.learner_stance" class="coach-stance-box">
                <span>{{ uiText('你的初始主张') }}</span>
                <p>{{ session.learner_stance }}</p>
              </div>
              <ol class="coach-peer-claims">
                <li v-for="(claim, idx) in session.task.revealed_author_argument" :key="idx" class="coach-inline-md md" v-html="renderMarkdown(formatCoachMarkdown(claim))" />
              </ol>
            </div>
          </div>

          <div class="coach-card-actions">
            <button type="button" class="coach-primary-btn" :disabled="busy" @click="emit('reset-task')">{{ uiText('再开一轮试刀') }}</button>
            <button type="button" class="coach-ghost-btn" :disabled="busy" @click="emit('switch-answer')">{{ uiText('切回答疑阅读') }}</button>
          </div>
        </section>

        <p v-if="busy" class="coach-thinking-status" role="status">{{ uiText('教练正在核对你的推演…') }}</p>
      </template>
    </div>

    <footer class="coach-composer" :class="{ 'coach-composer-idle': !session?.task || showTaskStarter || isPaused || isTerminal }">
      <div v-if="session?.task && !showTaskStarter && !isPaused && !isTerminal" class="coach-compose-box">
        <div class="coach-input-row">
          <textarea
            ref="replyInput"
            data-coach-reply-input
            :value="replyDraft"
            :disabled="busy"
            rows="1"
            :aria-label="session.status === 'rapid_drill' ? uiText('单点快练作答') : uiText('输入你的判断或推导')"
            :placeholder="session.status === 'rapid_drill'
              ? uiText('输入转换结果…')
              : uiText('亮出你的判断或条件…')"
            @input="onReplyInput"
            @keydown="onReplyKeydown"
            @compositionstart="composing = true"
            @compositionend="composing = false"
          />
          <button
            type="button"
            class="coach-send-btn"
            data-coach-action="send"
            :disabled="busy || replyVoiceBusy || !replyDraft.trim()"
            :aria-label="busy ? uiText('发送中') : uiText('提交推演')"
            :title="session.status === 'rapid_drill' ? uiText('提交（Enter）') : uiText('提交（Ctrl+Enter）')"
            @click="submitReply"
          >
            <span>{{ busy ? uiText('核对中') : uiText('出招') }}</span>
            <ArrowUp :size="16" aria-hidden="true" />
          </button>
        </div>

        <div class="coach-escape-bar">
          <slot name="gear-switch" />
          <VoiceInput
            :scope="`${activeChatSessionId}:coach-reply`"
            :disabled="busy"
            @insert="insertReplyVoice"
            @active="replyVoiceBusy = $event"
            @open-settings="emit('open-voice-settings')"
          />
          <div class="coach-escape-actions">
            <button
              v-if="!hasLearnerResponded && !session.assisted"
              type="button"
              class="coach-escape-btn"
              data-coach-action="scaffold-first"
              :disabled="busy || replyVoiceBusy"
              :aria-label="uiText('只拆第一步')"
              :title="uiText('只给第一步切入点，不代答最终结论（本轮记为受助）')"
              @click="submitScaffoldFirst"
            >
              <Footprints :size="13" aria-hidden="true" />
              <span>{{ uiText('拆第一步') }}</span>
            </button>
            <button
              type="button"
              class="coach-escape-btn"
              data-coach-action="explain-direct"
              :disabled="busy || replyVoiceBusy"
              :aria-label="uiText('这步直接讲透')"
              :title="uiText('直接拆解当前卡点（本轮记为受助，不计独立走通）')"
              @click="submitExplainDirect"
            >
              <CircleHelp :size="13" aria-hidden="true" />
              <span>{{ uiText('讲透') }}</span>
            </button>
            <button
              type="button"
              class="coach-escape-btn"
              data-coach-action="abort"
              :disabled="busy || replyVoiceBusy"
              :aria-label="uiText('先跳过')"
              @click="emit('abort')"
            >
              <span>{{ uiText('跳过') }}</span>
            </button>
            <button
              type="button"
              class="coach-escape-btn"
              data-coach-action="reset"
              :disabled="busy || replyVoiceBusy"
              :aria-label="uiText('换题')"
              @click="emit('reset-task')"
            >
              <span>{{ uiText('换题') }}</span>
            </button>
          </div>
        </div>
      </div>

      <div v-else class="coach-idle-footer">
        <slot name="gear-switch" />
        <span class="coach-idle-hint">{{ isTerminal ? uiText('本轮复盘 Log') : uiText('思维靶场 · 先亮判断再对质') }}</span>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.thinking-coach-panel {
  container-type: inline-size;
  container-name: thinking-coach;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--canvas);
  color: var(--ink);
}

.coach-scroll {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 12px 11px 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.coach-mother-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.coach-mother-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.coach-track-pill,
.coach-status-pill,
.coach-mode-tag,
.coach-reflection-tag,
.coach-outcome-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font: 600 11px/1.4 var(--sans);
  max-width: 100%;
  overflow-wrap: anywhere;
}

.coach-track-pill {
  background: color-mix(in srgb, var(--brand-accent) 15%, var(--canvas));
  color: var(--brand-accent-deep, #7c3f09);
}

.coach-status-pill {
  background: var(--surface-soft);
  color: var(--steel);
}
.coach-status-pill[data-status="rapid_drill"],
.coach-status-pill[data-status="scorekeeping_challenge"] {
  background: color-mix(in srgb, var(--brand-accent) 20%, var(--canvas));
  color: var(--brand-accent-deep, #7c3f09);
}
.coach-status-pill[data-status="independent_complete"],
.coach-status-pill[data-status="assisted_complete"] {
  background: color-mix(in srgb, var(--brand-green) 16%, var(--canvas));
  color: var(--brand-green-deep);
}

.coach-anchor-headline {
  margin: 0;
  font: 500 12.5px/1.45 var(--sans);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.coach-anchor-toggle {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 28px;
  min-height: 28px;
  padding: 3px;
  border: 1px solid var(--hairline);
  border-radius: 6px;
  background: var(--canvas);
  color: var(--steel);
  cursor: pointer;
}

.coach-scratchpad {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding-top: 7px;
  border-top: 1px dashed var(--hairline);
  min-width: 0;
}

.coach-scratchpad-slot {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  padding: 3px 8px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--brand-green) 10%, var(--canvas));
  border: 1px solid color-mix(in srgb, var(--brand-green) 24%, var(--hairline));
  font: 500 11.8px/1.45 var(--sans);
  overflow-wrap: anywhere;
}

.coach-slot-label {
  font-weight: 700;
  color: var(--brand-green-deep);
}
.coach-slot-label::after {
  content: "·";
  margin-left: 3px;
  opacity: 0.65;
}
.coach-slot-value {
  color: var(--ink);
}

.coach-history-fold {
  border: 1px dashed var(--hairline);
  border-radius: 9px;
  padding: 6px 10px;
  background: var(--surface-soft);
  font-size: 12px;
  min-width: 0;
}
.coach-history-fold > summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--steel);
  user-select: none;
}
.coach-history-list {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.coach-verify-drawer {
  margin-top: 8px;
  padding-top: 6px;
  border-top: 1px dashed var(--hairline);
  font-size: 12px;
  min-width: 0;
}
.coach-verify-drawer > summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--steel);
  user-select: none;
}
.coach-verify-body {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.coach-stance-box {
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--hairline);
}
.coach-stance-box > span {
  display: block;
  font: 600 11px/1.4 var(--sans);
  color: var(--steel);
  margin-bottom: 3px;
}
.coach-stance-box > p {
  margin: 0;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}

.coach-anchor-links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.coach-lid-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 3px 9px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--canvas);
  color: var(--brand-green-deep);
  font: 500 11.5px/1.3 var(--sans);
  cursor: pointer;
}

.coach-inline-md {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.coach-inline-md :deep(p) {
  margin: 0;
  display: inline;
}
.coach-inline-md :deep(.katex-display),
.coach-math-witness :deep(.katex-display),
.coach-reply-bubble :deep(.katex-display),
.coach-mother-body :deep(.katex-display),
.coach-closing-reply :deep(.katex-display) {
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  margin: 0.45em 0;
}

.coach-intro p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--steel);
  overflow-wrap: anywhere;
}

.coach-starter-card,
.coach-card,
.coach-terminal-card {
  min-width: 0;
  padding: 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface, #faf9f5);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.coach-starter-card.disabled {
  background: var(--surface-soft);
  opacity: 0.85;
}

.coach-starter-head,
.coach-card-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.coach-starter-head svg,
.coach-card-head svg {
  flex: 0 0 auto;
  margin-top: 2px;
  color: var(--brand-accent-deep, #8a480d);
}
.coach-starter-head > div {
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.coach-starter-head h4,
.coach-card-head strong {
  margin: 0;
  font: 650 14px/1.45 var(--sans);
  color: var(--ink);
  overflow-wrap: anywhere;
}

.coach-mode-tag.quant {
  background: color-mix(in srgb, var(--brand-green) 14%, var(--canvas));
  color: var(--brand-green-deep);
}
.coach-mode-tag.arena {
  background: color-mix(in srgb, var(--brand-accent) 16%, var(--canvas));
  color: var(--brand-accent-deep, #7c3f09);
}
.coach-mode-tag.external {
  background: var(--surface-soft);
  color: var(--steel);
}
.coach-mode-tag.muted {
  background: var(--surface-soft);
  color: var(--stone, #78746d);
}

.coach-starter-section {
  margin: 0;
  font: 600 12.5px/1.45 var(--sans);
  color: var(--ink);
  overflow-wrap: anywhere;
}

.coach-starter-desc,
.coach-unavailable-reason,
.coach-card-copy {
  margin: 0;
  font-size: 12.8px;
  line-height: 1.6;
  color: var(--steel);
  overflow-wrap: anywhere;
}

.coach-cue-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.coach-cue-chip {
  max-width: 100%;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--canvas);
  border: 1px solid var(--hairline);
  font-size: 11.5px;
  color: var(--steel);
  overflow-wrap: anywhere;
}

.coach-starter-card textarea {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--canvas);
  color: var(--ink);
  font: 400 15px/1.55 var(--sans);
  resize: vertical;
}

.coach-starter-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.coach-primary-btn,
.coach-ghost-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 6px 13px;
  border-radius: 9px;
  font: 600 13px/1.35 var(--sans);
  cursor: pointer;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.coach-primary-btn {
  border: 1px solid var(--brand-green-deep);
  background: var(--brand-green-deep);
  color: #fff;
}
.coach-primary-btn:disabled {
  opacity: 0.48;
  cursor: default;
}
.coach-ghost-btn {
  border: 1px solid var(--line);
  background: var(--canvas);
  color: var(--ink);
}

.coach-patterns-drawer {
  border: 1px solid var(--hairline);
  border-radius: 10px;
  padding: 9px 11px;
  background: var(--canvas);
  font-size: 12.5px;
}
.coach-patterns-drawer summary {
  cursor: pointer;
  font-weight: 600;
  color: var(--steel);
}
.coach-patterns-drawer ul {
  margin: 8px 0 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.coach-pattern-kind {
  font-weight: 600;
  color: var(--brand-accent-deep, #7c3f09);
}
.coach-patterns-drawer p {
  margin: 2px 0 0;
  overflow-wrap: anywhere;
}

.coach-exchange {
  display: flex;
  flex-direction: column;
  gap: 7px;
  min-width: 0;
}
.coach-user-bubble {
  align-self: flex-end;
  max-width: min(92%, 38rem);
  padding: 8px 11px;
  border-radius: 12px 12px 3px 12px;
  background: color-mix(in srgb, var(--brand-green) 11%, var(--surface-soft));
  border: 1px solid color-mix(in srgb, var(--brand-green) 22%, var(--hairline));
  font-size: 13.5px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}
.coach-user-bubble p {
  margin: 0;
  white-space: pre-wrap;
}
.coach-direct-tag {
  display: inline-block;
  margin-bottom: 3px;
  font: 600 11px/1.3 var(--sans);
  color: var(--steel);
}
.coach-reply-bubble {
  min-width: 0;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--surface, #faf9f5);
  border: 1px solid var(--hairline);
  font-size: 13.8px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.coach-reply-bubble :deep(p:first-child),
.coach-closing-reply :deep(p:first-child) { margin-top: 0; }
.coach-reply-bubble :deep(p:last-child),
.coach-closing-reply :deep(p:last-child) { margin-bottom: 0; }
.coach-reply-bubble :deep(pre) {
  max-width: 100%;
  overflow-x: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.coach-mother-task-card {
  border-inline-start: 3px solid var(--brand-green-deep);
  background: color-mix(in srgb, var(--brand-green) 5%, var(--canvas));
}
.coach-mother-body,
.coach-arena-case {
  font-size: 13.5px;
  line-height: 1.62;
  overflow-wrap: anywhere;
}
.coach-arena-case {
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--hairline);
}
.coach-mother-body :deep(p:first-child),
.coach-arena-case :deep(p:first-child),
.coach-drill-prompt :deep(p:first-child) {
  margin-top: 0;
}
.coach-mother-body :deep(p:last-child),
.coach-arena-case :deep(p:last-child),
.coach-drill-prompt :deep(p:last-child) {
  margin-bottom: 0;
}

.coach-claim-quote {
  margin: 0;
  padding: 5px 9px;
  border-inline-start: 2px solid var(--line);
  background: var(--canvas);
  border-radius: 0 6px 6px 0;
  font-size: 12px;
  color: var(--steel);
  overflow-wrap: anywhere;
}
.coach-premises-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--steel);
}
.coach-premise-chip {
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--canvas);
  border: 1px solid var(--line);
  color: var(--ink);
  overflow-wrap: anywhere;
}
.coach-math-witness {
  margin: 0;
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--line);
  font-size: 12.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  overflow-x: auto;
}
.coach-math-witness :deep(p) {
  margin: 0;
}

.coach-drill-card {
  border: 1.5px solid color-mix(in srgb, var(--brand-accent) 55%, var(--line));
  background: color-mix(in srgb, var(--brand-accent) 7%, var(--canvas));
}
.coach-drill-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.coach-drill-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.coach-drill-title strong {
  font: 650 13.5px/1.4 var(--sans);
  overflow-wrap: anywhere;
}
.coach-streak-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--canvas);
  border: 1px solid var(--line);
}
.coach-streak-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--line);
}
.coach-streak-dot.hit {
  background: var(--brand-green-deep);
}
.coach-streak-badge small {
  margin-left: 3px;
  font: 600 11px/1 var(--sans);
  font-variant-numeric: tabular-nums;
  color: var(--steel);
}
.coach-drill-lock {
  margin: 0;
  font-size: 11.8px;
  color: var(--steel);
  overflow-wrap: anywhere;
}
.coach-drill-prompt {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--hairline);
  font: 600 13.5px/1.55 var(--sans);
  overflow-wrap: anywhere;
}

/* Reflection Gear styling */
.coach-reflection-head {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.coach-reflection-head > div {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.coach-reflection-tag {
  background: var(--canvas);
  border: 1px solid var(--hairline);
  color: var(--steel);
}
.coach-terminal-card.success {
  border-color: color-mix(in srgb, var(--brand-green) 45%, var(--line));
  background: color-mix(in srgb, var(--brand-green) 7%, var(--canvas));
}
.coach-terminal-card.halted {
  border-color: color-mix(in srgb, var(--reader-coral, #b84432) 45%, var(--line));
  background: color-mix(in srgb, var(--reader-coral, #b84432) 6%, var(--canvas));
}
.coach-closing-reply {
  font-size: 13px;
  line-height: 1.6;
  overflow-wrap: anywhere;
}

.coach-self-check {
  padding: 10px;
  border-radius: 9px;
  background: var(--canvas);
  border: 1px solid color-mix(in srgb, var(--brand-accent) 36%, var(--line));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.coach-self-check-title {
  margin: 0;
  font: 650 12.8px/1.45 var(--sans);
  color: var(--ink);
}
.coach-self-check-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.coach-attr-chip,
.coach-attr-skip {
  min-height: 32px;
  padding: 4px 10px;
  border-radius: 8px;
  font: 550 12px/1.35 var(--sans);
  cursor: pointer;
  text-align: left;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.coach-attr-chip {
  border: 1px solid var(--line);
  background: var(--surface, #faf9f5);
  color: var(--ink);
}
.coach-attr-chip:hover:not(:disabled) {
  border-color: var(--brand-accent);
  background: color-mix(in srgb, var(--brand-accent) 10%, var(--canvas));
}
.coach-attr-skip {
  border: 1px dashed var(--line);
  background: transparent;
  color: var(--steel);
}

.coach-engineering-log {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
}
.coach-calibration-banner {
  margin: 0;
  padding: 7px 10px;
  border-radius: 8px;
  font: 600 12.3px/1.5 var(--sans);
  overflow-wrap: anywhere;
}
.coach-calibration-banner.aligned {
  background: color-mix(in srgb, var(--brand-green) 14%, var(--canvas));
  color: var(--brand-green-deep);
}
.coach-calibration-banner.gap {
  background: color-mix(in srgb, var(--brand-accent) 15%, var(--canvas));
  color: var(--brand-accent-deep, #7c3f09);
}

.coach-section-label {
  display: block;
  font: 650 11.5px/1.4 var(--sans);
  color: var(--steel);
  margin-bottom: 5px;
}
.coach-muscle-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.coach-muscle-row {
  padding: 7px 9px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--hairline);
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.coach-muscle-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
.coach-muscle-top strong {
  font: 650 12.3px/1.4 var(--sans);
}
.coach-outcome-pill {
  background: var(--surface-soft);
  color: var(--steel);
}
.coach-outcome-pill[data-outcome="independent_hit"] {
  background: color-mix(in srgb, var(--brand-green) 16%, var(--canvas));
  color: var(--brand-green-deep);
}
.coach-outcome-pill[data-outcome="coached_recovery"] {
  background: color-mix(in srgb, var(--brand-accent) 16%, var(--canvas));
  color: var(--brand-accent-deep, #7c3f09);
}
.coach-outcome-pill[data-outcome="exposed_gap"] {
  background: color-mix(in srgb, var(--reader-coral, #b84432) 13%, var(--canvas));
  color: var(--reader-coral, #b84432);
}
.coach-muscle-note {
  margin: 0;
  font-size: 12.2px;
  line-height: 1.5;
  color: var(--steel);
  overflow-wrap: anywhere;
}

.coach-smoothing-box,
.coach-peer-box {
  margin-top: 6px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--canvas);
  border: 1px solid var(--hairline);
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.3px;
  line-height: 1.55;
}
.coach-smoothing-box p {
  margin: 0;
  overflow-wrap: anywhere;
}
.coach-peer-claims {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-wrap: anywhere;
}

.coach-card-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.coach-error-banner {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid color-mix(in srgb, var(--reader-coral, #b84432) 45%, var(--line));
  background: color-mix(in srgb, var(--reader-coral, #b84432) 6%, var(--canvas));
  font-size: 12.8px;
}
.coach-error-banner p {
  margin: 0 0 8px;
  overflow-wrap: anywhere;
}
.coach-error-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.coach-error-actions button {
  min-height: 34px;
  padding: 4px 11px;
  border: 1px solid var(--line);
  border-radius: 7px;
  background: var(--canvas);
  font: 600 12px/1.3 var(--sans);
  cursor: pointer;
}

.coach-loading,
.coach-thinking-status {
  margin: 0;
  font-size: 12.5px;
  color: var(--steel);
}

.coach-composer {
  flex: 0 0 auto;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  padding: 6px max(10px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left));
  border-top: 1px solid color-mix(in srgb, var(--brand-accent) 28%, var(--hairline));
  background: var(--canvas);
}

.coach-composer-idle {
  background: color-mix(in srgb, var(--brand-accent) 5%, var(--canvas));
}

.coach-idle-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.coach-idle-hint {
  min-width: 0;
  font: 500 11.5px/1.35 var(--sans);
  color: var(--steel);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.coach-compose-box {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 5px 7px;
  border: 1px solid color-mix(in srgb, var(--brand-accent) 42%, var(--line));
  border-radius: 14px;
  background: var(--surface-soft);
  min-width: 0;
  box-sizing: border-box;
}

.coach-input-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px;
  align-items: end;
  min-width: 0;
}

.coach-input-row textarea {
  width: 100%;
  min-width: 0;
  min-height: 36px;
  max-height: 96px;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 6px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--ink);
  font: 400 16px/1.45 var(--sans);
  resize: none;
}
.coach-input-row textarea:focus {
  outline: none;
}

.coach-send-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  min-height: 36px;
  padding: 0 11px;
  border: 0;
  border-radius: 10px;
  background: var(--brand-accent-deep, #8a480d);
  color: #fff;
  font: 600 13px/1 var(--sans);
  white-space: nowrap;
  cursor: pointer;
}
.coach-send-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.coach-escape-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.coach-escape-actions {
  margin-left: auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.coach-escape-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  min-height: 28px;
  padding: 2px 7px;
  border: 1px solid var(--hairline);
  border-radius: 7px;
  background: var(--canvas);
  color: var(--steel);
  font: 550 11.5px/1.2 var(--sans);
  white-space: nowrap;
  cursor: pointer;
}
.coach-escape-btn:hover:not(:disabled) {
  color: var(--ink);
  border-color: var(--line);
}
.coach-escape-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

@container thinking-coach (max-width: 360px) {
  .coach-scroll {
    padding: 9px 8px 12px;
    gap: 8px;
  }
  .coach-card,
  .coach-starter-card,
  .coach-terminal-card {
    padding: 10px;
  }
  .coach-escape-btn {
    padding: 2px 5px;
    font-size: 11px;
  }
}
</style>
