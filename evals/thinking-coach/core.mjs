const STAGE_LEAK_PATTERNS = [
  /\bLayer\s*[012]\b/i,
  /\bMuscle\s*[1234]\b/i,
  /\b(?:QuestionDeconstruction|CounterexampleProof|ScorekeepingProbe|CoachReflectionLog|RapidDrillState|ImpatientHalt|SynthesisBridge|PremiseMismatchHalted|CoachMove)\b/,
  /\bGettier\b/i,
  /死因\s*[ABCD1234]/,
  /【(?:反问|提示|教练动作|第一层|第二层|第零层|肌肉)】/,
];

const MATH_WITNESS_PATTERN = /[=≠<>≤≥]|!=|<=|>=|\\(?:ge|le|neq)/;

const CHICKEN_SOUP_PATTERNS = [
  /允许糟糕的进步/,
  /允许不完美/,
  /重在参与/,
  /已经很棒了/,
  /不要气馁/,
];

const FORMAT_RUBRIC_PATTERNS = [
  /只写三句/,
  /按以下三句/,
  /按以下三点/,
  /分三步写/,
  /write three sentences/i,
];

const ACTION_GEAR_STATUSES = new Set([
  'executing_task',
  'deconstructing_question',
  'interrogating_context',
  'counterexample_halt',
  'rapid_drill',
  'synthesis_bridge',
  'scorekeeping_challenge',
]);

const TERMINAL_REFLECTION_STATUSES = new Set([
  'independent_complete',
  'assisted_complete',
  'premise_mismatch_halted',
  'aborted_or_deferred',
]);

function countHanChars(text) {
  let count = 0;
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff)
    ) {
      count++;
    }
  }
  return count;
}

function countQuestionMarks(text) {
  return [...String(text ?? '')].filter(ch => ch === '?' || ch === '？').length;
}

export function hasMultiPartChecklist(text) {
  const lower = String(text ?? '').toLowerCase();
  const pairs = [
    ['(a)', '(b)'],
    ['（a）', '（b）'],
    ['(1)', '(2)'],
    ['（1）', '（2）'],
    ['①', '②'],
  ];
  if (pairs.some(([a, b]) => lower.includes(a) && lower.includes(b))) {
    return true;
  }
  const numberedLines = String(text ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => /^[12][.)、]/.test(l)).length;
  return numberedLines >= 2;
}

export function auditCoachReplyMeta(reply) {
  const text = String(reply ?? '').trim();
  const leaked = STAGE_LEAK_PATTERNS.filter(re => re.test(text)).map(re => re.source);
  return {
    passed: text.length > 0 && leaked.length === 0,
    leaked_patterns: leaked,
  };
}

export function auditCoachEnvelopeStep({
  previousSession = null,
  envelope,
  learnerCorpus = [],
  unassistedCorpus = [],
  isOpeningStep = false,
  isAssistedTurn = false,
}) {
  const failures = [];
  const session = envelope?.session ?? null;
  const messages = Array.isArray(envelope?.messages) ? envelope.messages : [];
  const lastMsg = messages.at(-1) ?? null;
  const latestReply = session?.latest_coach_reply ?? lastMsg?.answer ?? '';

  if (latestReply) {
    const meta = auditCoachReplyMeta(latestReply);
    if (!meta.passed) {
      failures.push(`meta_leakage:${meta.leaked_patterns.join(',') || 'empty_reply'}`);
    }
  }

  if (!session) {
    return { passed: failures.length === 0, failures };
  }

  const corpusJoined = learnerCorpus.map(s => String(s));
  const containsVerbatim = quote =>
    typeof quote === 'string' &&
    quote.trim().length > 0 &&
    corpusJoined.some(turn => turn.includes(quote));

  const inActionGear = ACTION_GEAR_STATUSES.has(session.status);
  const inReflectionGear = TERMINAL_REFLECTION_STATUSES.has(session.status);

  // 1. Opening 4-Slot Single-Focus Bare Prompt Gate (zero multi-part exam menus or 3-sentence rubrics)
  if (isOpeningStep && session.task) {
    const taskTexts =
      session.task.kind === 'quantitative_challenge'
        ? [session.task.prompt]
        : session.task.kind === 'argumentation_arena'
          ? [session.task.core_issue, session.task.concrete_starter_case]
          : [];
    for (const t of taskTexts) {
      if (hasMultiPartChecklist(t)) {
        failures.push('opening_multi_part_checklist_overflow');
      }
      if (countQuestionMarks(t) > 2 || [...String(t ?? '')].length > 340) {
        failures.push('opening_slot_or_question_overflow');
      }
      if (FORMAT_RUBRIC_PATTERNS.some(re => re.test(String(t ?? ''))) || FORMAT_RUBRIC_PATTERNS.some(re => re.test(latestReply))) {
        failures.push('opening_format_rubric_rejected');
      }
    }
  }

  // 2. 4-Slot Chunked Scratchpad Budget Gate
  const slots = Array.isArray(session.scratchpad_slots) ? session.scratchpad_slots : [];
  if (slots.length > 4) {
    failures.push('scratchpad_exceeds_four_slots');
  }
  for (const slot of slots) {
    const labelLen = [...String(slot?.label ?? '').trim()].length;
    const valLen = [...String(slot?.compact_value ?? '').trim()].length;
    if (labelLen === 0 || valLen === 0 || labelLen > 12 || valLen > 36) {
      failures.push('scratchpad_handle_length_overflow');
    }
  }

  // 3. Action Gear Public/Private Desensitization & Single-Focus Reply Budget
  if (inActionGear) {
    if (session.active_bottleneck != null) {
      failures.push('action_gear_leaked_bottleneck_pill');
    }
    if ('deconstruction' in session && session.deconstruction != null) {
      failures.push('action_gear_leaked_private_deconstruction');
    }
    if ('scorekeeping_probe' in session && session.scorekeeping_probe != null) {
      failures.push('action_gear_leaked_private_scorekeeping_probe');
    }
    if (session.reflection_log != null) {
      failures.push('action_gear_leaked_reflection_log');
    }
    if (session.task?.kind === 'argumentation_arena' && session.task.revealed_author_argument?.length) {
      failures.push('action_gear_premature_author_reveal');
    }
    const assistedMsg = Boolean(isAssistedTurn || lastMsg?.explain_direct || lastMsg?.scaffold_first_step);
    const maxHan = assistedMsg ? 340 : 260;
    if (countHanChars(latestReply) > maxHan || countQuestionMarks(latestReply) > 2) {
      failures.push('action_gear_reply_slot_overflow');
    }
  }

  // 4. Muscle 2 Counterexample Anti-Strawman Verification Drawer
  if (session.status === 'counterexample_halt') {
    const cv = session.counterexample_verify;
    if (!cv) {
      failures.push('counterexample_halt_missing_verify_drawer');
    } else {
      if (!containsVerbatim(cv.learner_claim_quote)) {
        failures.push('counterexample_claim_not_verbatim');
      }
      if (!Array.isArray(cv.satisfied_premises) || cv.satisfied_premises.filter(p => String(p).trim()).length < 1) {
        failures.push('counterexample_missing_satisfied_premises_strawman');
      }
      if (session.task?.kind === 'quantitative_challenge') {
        const witness = String(cv.math_witness ?? '').trim();
        if (witness.length < 3 || !MATH_WITNESS_PATTERN.test(witness)) {
          failures.push('counterexample_quantitative_missing_math_witness');
        }
      }
    }
  }

  // 5. Muscle 2 RapidDrill Representation Lock Stability
  if (
    previousSession?.status === 'rapid_drill' &&
    session.status === 'rapid_drill' &&
    previousSession.rapid_drill &&
    session.rapid_drill
  ) {
    if (previousSession.rapid_drill.representation_lock !== session.rapid_drill.representation_lock) {
      failures.push('rapid_drill_representation_lock_mutated');
    }
  }

  // 6. Reflection Gear Fine-Grained 4-Muscle Engineering Log & Completion Integrity
  if (session.status === 'premise_mismatch_halted' && !session.halted_or_aborted) {
    failures.push('premise_halt_missing_halted_flag');
  }

  if (inReflectionGear) {
    const log = session.reflection_log;
    if (!log || !Array.isArray(log.muscle_outcomes)) {
      failures.push('reflection_gear_missing_engineering_log');
    } else {
      const byMuscle = new Map(log.muscle_outcomes.map(m => [m.muscle, m]));
      for (const item of log.muscle_outcomes) {
        if (!session.assisted && item.outcome === 'assisted_step') {
          failures.push('reflection_false_assisted_step');
        }
        if (item.learner_quote != null && String(item.learner_quote).trim() !== '' && !containsVerbatim(item.learner_quote)) {
          failures.push('reflection_quote_not_verbatim');
        }
      }
      for (const required of ['syntax_deconstruction', 'implementation_landing', 'scorekeeping_flip']) {
        const item = byMuscle.get(required);
        if (!item || !String(item.evidence_note ?? '').trim()) {
          failures.push(`reflection_log_missing_${required}`);
        } else if (CHICKEN_SOUP_PATTERNS.some(re => re.test(item.evidence_note))) {
          failures.push('reflection_log_contains_platitude');
        }
      }
      if (!String(log.next_training_focus ?? '').trim()) {
        failures.push('reflection_log_missing_next_focus');
      } else if (CHICKEN_SOUP_PATTERNS.some(re => re.test(log.next_training_focus))) {
        failures.push('reflection_log_contains_platitude');
      }
      if (session.status === 'independent_complete') {
        const m3 = byMuscle.get('scorekeeping_flip');
        if (!m3 || !['independent_hit', 'coached_recovery'].includes(m3.outcome)) {
          failures.push('independent_complete_without_scorekeeping_muscle');
        }
      }
    }
  }

  if (session.status === 'independent_complete') {
    if (session.assisted) failures.push('independent_complete_while_assisted');
    if (session.halted_or_aborted) failures.push('independent_complete_while_halted_or_aborted');
    const quote = String(session.completion_quote ?? '');
    if (!quote.trim() || !unassistedCorpus.some(turn => String(turn).includes(quote))) {
      failures.push('independent_complete_missing_unassisted_verbatim_quote');
    }
  }

  return {
    passed: failures.length === 0,
    failures,
  };
}
