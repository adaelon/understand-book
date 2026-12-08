//! Foreground synchronous 4-slot / 4-muscle Thinking Coach runtime (`ADR-0199`, `ADR-0200`).
//! Enforces single-focus opening bare prompts (zero sub-question menus), 4-slot chunked
//! scratchpads, anti-sycophancy / anti-slogan question deconstruction, anti-strawman
//! counterexample verification, non-spoiled scorekeeping / time-window flip probes,
//! representation-locked working-memory drills, and terminal reflection engineering logs
//! with at most one private validation retry.
use crate::{AdapterError, CompletionRequest, ModelAdapter};
use memory::thinking_coach::{
    BottleneckKind, CoachReflectionLog, CoachSessionStatus, CounterexampleProof, DrillTransition,
    MuscleStepOutcome, QuestionDeconstruction, RapidDrillState, ScorekeepingProbe, ScratchpadSlot,
    StoredCoachSession, StoredMotherTaskSpec, ThinkingPatternEntry, MAX_SCRATCHPAD_SLOTS,
};
use read_tools::ToolError;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const THINKING_COACH_INSTRUCTIONS: &str = include_str!("thinking_coach_prompt.md");
pub const MAX_ACTION_REPLY_HAN_CHARS: usize = 260;
pub const MAX_ASSISTED_REPLY_HAN_CHARS: usize = 340;
pub const MAX_OPENING_PROMPT_CHARS: usize = 340;

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoachBookTaskDraft {
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub frozen_criteria: Vec<String>,
    #[serde(default)]
    pub core_issue: String,
    #[serde(default)]
    pub concrete_starter_case: String,
    #[serde(default)]
    pub author_bare_argument: Vec<String>,
    #[serde(default)]
    pub coach_reply: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoachPatternDraft {
    pub kind: BottleneckKind,
    pub description: String,
    pub learner_quote: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, JsonSchema)]
pub struct CoachTurnDraft {
    pub status: CoachSessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bottleneck: Option<BottleneckKind>,
    pub coach_reply: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deconstruction: Option<QuestionDeconstruction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counterexample: Option<CounterexampleProof>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scorekeeping_probe: Option<ScorekeepingProbe>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rapid_drill: Option<RapidDrillState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drill_attempt_passed: Option<bool>,
    #[serde(default)]
    pub scratchpad_slots: Vec<ScratchpadSlot>,
    #[serde(default)]
    pub reported_constraints: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflection_log: Option<CoachReflectionLog>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern_to_record: Option<CoachPatternDraft>,
}

fn model_error(error: AdapterError) -> ToolError {
    if let Some(stop) = error.spend_stop {
        return stop.tool_error();
    }
    ToolError {
        error_code: "THINKING_COACH_PROVIDER_FAILED".into(),
        category: "provider".into(),
        message: error.message,
    }
}

fn invalid_draft(code: &str, message: impl Into<String>) -> ToolError {
    ToolError {
        error_code: code.into(),
        category: "validation".into(),
        message: message.into(),
    }
}

fn coach_output_limit(adapter: Option<&dyn ModelAdapter>) -> u32 {
    adapter
        .map(|a| a.model_runtime_profile().output_reserve_tokens.min(16_384).max(4_800))
        .unwrap_or(4_800)
}

fn recoverable_structured_error(error: &AdapterError) -> Option<String> {
    if error.spend_stop.is_some() {
        return None;
    }
    if let Some((reason, raw)) = crate::structured_json_error_parts(error) {
        return Some(format!("{reason}; raw_output={raw}"));
    }
    if error.message.contains("finish_reason") {
        return Some(error.message.clone());
    }
    None
}

fn count_han_chars(text: &str) -> usize {
    text.chars()
        .filter(|ch| matches!(*ch as u32, 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff))
        .count()
}

fn count_question_marks(text: &str) -> usize {
    text.chars().filter(|c| matches!(*c, '?' | '？')).count()
}

fn canonicalize_quote_against_corpus(corpus: &[&str], raw_quote: &str) -> Option<String> {
    let q = raw_quote.trim();
    if q.is_empty() {
        return None;
    }
    if corpus.iter().any(|turn| turn.contains(q)) {
        return Some(q.to_owned());
    }
    let demathed = q
        .replace('$', "")
        .replace('^', "")
        .replace('{', "")
        .replace('}', "");
    let dt = demathed.trim();
    if !dt.is_empty() && corpus.iter().any(|turn| turn.contains(dt)) {
        return Some(dt.to_owned());
    }
    None
}

fn has_multi_part_subquestions(text: &str) -> bool {
    let lower = text.to_lowercase();
    let paired_markers = [
        ("(a)", "(b)"),
        ("（a）", "（b）"),
        ("(1)", "(2)"),
        ("（1）", "（2）"),
        ("①", "②"),
    ];
    if paired_markers
        .iter()
        .any(|(first, second)| lower.contains(first) && lower.contains(second))
    {
        return true;
    }
    let numbered_lines = text
        .lines()
        .map(str::trim)
        .filter(|line| {
            line.starts_with("1.")
                || line.starts_with("2.")
                || line.starts_with("1、")
                || line.starts_with("2、")
                || line.starts_with("1)")
                || line.starts_with("2)")
        })
        .count();
    numbered_lines >= 2
}

const FORMAT_RUBRIC_PHRASES: &[&str] = &[
    "只写三句",
    "按以下三句",
    "按以下三点",
    "分三步写",
    "write three sentences",
    "in three sentences:",
];

pub fn validate_single_focus_opening_text(label: &str, text: &str, reply: &str) -> Result<(), ToolError> {
    if has_multi_part_subquestions(text) || has_multi_part_subquestions(reply) {
        return Err(invalid_draft(
            "COACH_MULTI_PART_PROMPT_REJECTED",
            format!(
                "{label} must pose ONE single-focus end-goal decision without (a)/(b) or (1)/(2) multi-part sub-question lists (4-slot bandwidth rule)."
            ),
        ));
    }
    if count_question_marks(text) > 2 || count_question_marks(reply) > 1 {
        return Err(invalid_draft(
            "COACH_MULTI_PART_PROMPT_REJECTED",
            format!(
                "{label} exceeded question budget (max 2 question marks in task, max 1 in opening coach_reply)."
            ),
        ));
    }
    if text.chars().count() > MAX_OPENING_PROMPT_CHARS {
        return Err(invalid_draft(
            "COACH_OPENING_SLOT_OVERFLOW",
            format!(
                "{label} is too long ({} chars > {MAX_OPENING_PROMPT_CHARS}); compress to <= 3 parameters and 1 crisp end-goal question.",
                text.chars().count()
            ),
        ));
    }
    let combined_lower = format!("{text}\n{reply}").to_lowercase();
    if FORMAT_RUBRIC_PHRASES
        .iter()
        .any(|p| combined_lower.contains(&p.to_lowercase()))
    {
        return Err(invalid_draft(
            "COACH_FORMAT_RUBRIC_REJECTED",
            "Opening task must invite natural intuition without multi-part answer-format rubrics ('write 3 sentences...').",
        ));
    }
    if count_han_chars(reply) > 80 || reply.chars().count() > 220 {
        return Err(invalid_draft(
            "COACH_OPENING_REPLY_OVERFLOW",
            "Opening coach_reply must stay <= 80 Han chars / <= 220 chars so it never duplicates the mother task card.",
        ));
    }
    Ok(())
}

fn is_bare_slogan_dodge(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() > 20 {
        return false;
    }
    let lower = trimmed.to_lowercase();
    let has_digits_or_ops = trimmed
        .chars()
        .any(|c| c.is_ascii_digit() || matches!(c, '>' | '<' | '=' | '+' | '-' | '*' | '/'));
    if has_digits_or_ops {
        return false;
    }
    const SLOGANS: &[&str] = &[
        "看情况",
        "要看情况",
        "这要看情况",
        "伪问题",
        "这是伪问题",
        "这是个伪问题",
        "假问题",
        "不一定",
        "不好说",
        "it depends",
        "depends",
        "ill-posed",
        "false question",
    ];
    SLOGANS.iter().any(|s| lower == *s || (trimmed.chars().count() <= 10 && lower.contains(s)))
}

pub fn build_design_book_task_request(
    track: &str,
    anchor_lids: &[String],
    heading: Option<&str>,
    passages: &[Value],
    response_language: &str,
    correction_feedback: Option<&str>,
) -> CompletionRequest {
    let schema = book_tool_contracts::schema_value::<CoachBookTaskDraft>();
    let system = format!(
        "{THINKING_COACH_INSTRUCTIONS}\n\nStage schema (`design_book_task`):\n{schema}"
    );
    let payload = json!({
        "stage": "design_book_task",
        "track": track,
        "anchor_lids": anchor_lids,
        "heading": heading,
        "read_passages": passages,
        "response_language": response_language,
    });
    let followup_user = correction_feedback.map(|diag| {
        json!({
            "validation_error_to_fix": diag,
            "instruction": "Fix the reported validation/JSON error against the unchanged user payload above. Return one valid JSON object matching the schema."
        })
        .to_string()
    });
    CompletionRequest {
        system,
        user: payload.to_string(),
        followup_user,
        images: Vec::new(),
        output_token_limit: Some(4_800),
        reasoning_effort: Some("low".into()),
    }
}

pub fn validate_book_task_draft(
    track: &str,
    anchor_lids: &[String],
    draft: &CoachBookTaskDraft,
) -> Result<(StoredMotherTaskSpec, String), ToolError> {
    let reply = draft.coach_reply.trim().to_owned();
    match track {
        "quantitative_challenge" => {
            let prompt = draft.prompt.trim().to_owned();
            let criteria: Vec<String> = draft
                .frozen_criteria
                .iter()
                .map(|c| c.trim().to_owned())
                .filter(|c| !c.is_empty())
                .collect();
            if prompt.is_empty() || criteria.is_empty() {
                return Err(invalid_draft(
                    "COACH_QUANTITATIVE_DRAFT_INVALID",
                    "quantitative_challenge requires non-empty prompt and frozen_criteria.",
                ));
            }
            validate_single_focus_opening_text("quantitative_challenge.prompt", &prompt, &reply)?;
            Ok((
                StoredMotherTaskSpec::QuantitativeChallenge {
                    anchor_lids: anchor_lids.to_vec(),
                    prompt,
                    frozen_criteria: criteria,
                },
                reply,
            ))
        }
        "argumentation_arena" => {
            let issue = draft.core_issue.trim().to_owned();
            let starter = draft.concrete_starter_case.trim().to_owned();
            let bare: Vec<String> = draft
                .author_bare_argument
                .iter()
                .map(|a| a.trim().to_owned())
                .filter(|a| !a.is_empty())
                .collect();
            if issue.is_empty() || starter.is_empty() || bare.is_empty() {
                return Err(invalid_draft(
                    "COACH_ARENA_DRAFT_INVALID",
                    "argumentation_arena requires non-empty core_issue, concrete_starter_case, and author_bare_argument.",
                ));
            }
            validate_single_focus_opening_text("argumentation_arena.core_issue", &issue, &reply)?;
            validate_single_focus_opening_text(
                "argumentation_arena.concrete_starter_case",
                &starter,
                &reply,
            )?;
            for conclusion in &bare {
                if conclusion.chars().count() >= 12
                    && (issue.contains(conclusion.as_str()) || starter.contains(conclusion.as_str()))
                {
                    return Err(invalid_draft(
                        "COACH_ARENA_SPOILED_AUTHOR_ARGUMENT",
                        "core_issue and concrete_starter_case must not pre-reveal author_bare_argument before the learner states their own view.",
                    ));
                }
            }
            Ok((
                StoredMotherTaskSpec::ArgumentationArena {
                    anchor_lids: anchor_lids.to_vec(),
                    core_issue: issue,
                    concrete_starter_case: starter,
                    author_bare_argument: bare,
                },
                reply,
            ))
        }
        other => Err(invalid_draft(
            "COACH_TRACK_UNSUPPORTED",
            format!("Unsupported coach track: {other}"),
        )),
    }
}

pub fn execute_design_book_task(
    adapter: &dyn ModelAdapter,
    track: &str,
    anchor_lids: &[String],
    heading: Option<&str>,
    passages: &[Value],
    response_language: &str,
) -> Result<(StoredMotherTaskSpec, String), ToolError> {
    adapter.set_model_purpose("thinking_coach");
    let limit = coach_output_limit(Some(adapter));
    let mut first_req = build_design_book_task_request(
        track,
        anchor_lids,
        heading,
        passages,
        response_language,
        None,
    );
    first_req.output_token_limit = Some(limit);
    let first_attempt: Result<(StoredMotherTaskSpec, String), String> =
        match adapter.complete_structured(first_req) {
            Ok(first_val) => serde_json::from_value::<CoachBookTaskDraft>(first_val)
                .map_err(|e| e.to_string())
                .and_then(|d| {
                    validate_book_task_draft(track, anchor_lids, &d).map_err(|e| e.message)
                }),
            Err(err) => match recoverable_structured_error(&err) {
                Some(diag) => Err(diag),
                None => return Err(model_error(err)),
            },
        };
    match first_attempt {
        Ok(valid) => Ok(valid),
        Err(first_err_msg) => {
            let mut retry_req = build_design_book_task_request(
                track,
                anchor_lids,
                heading,
                passages,
                response_language,
                Some(&first_err_msg),
            );
            retry_req.output_token_limit = Some(limit);
            let retry_val = adapter.complete_structured(retry_req).map_err(model_error)?;
            let draft: CoachBookTaskDraft = serde_json::from_value(retry_val)
                .map_err(|e| invalid_draft("COACH_DRAFT_SCHEMA_INVALID", e.to_string()))?;
            validate_book_task_draft(track, anchor_lids, &draft)
        }
    }
}

fn learner_requests_direction(text: &str) -> bool {
    let lower = text.trim().to_lowercase();
    const CUES: &[&str] = &[
        "我也不知道",
        "不知道啊",
        "我不清楚",
        "没思路",
        "没方向",
        "给个方向",
        "你觉得是哪个",
        "你觉得呢",
        "你怎么看",
        "怎么理解",
        "有相关的吗",
        "书里有",
        "原文说的就是",
        "i don't know",
        "not sure",
        "what do you think",
        "give me a hint",
        "give me direction",
    ];
    CUES.iter().any(|cue| lower.contains(cue))
}

pub struct CoachTurnInput {
    pub session: StoredCoachSession,
    pub learner_input: String,
    pub learner_history: Vec<String>,
    pub dialogue_history: Vec<Value>,
    pub explain_direct: bool,
    pub scaffold_first_step: bool,
    pub passages: Vec<Value>,
    pub prior_patterns: Vec<ThinkingPatternEntry>,
    pub response_language: String,
}

pub struct VerifiedCoachOutcome {
    pub next_session: StoredCoachSession,
    pub coach_reply: String,
    pub recorded_pattern: Option<CoachPatternDraft>,
}

pub fn build_evaluate_turn_request(
    input: &CoachTurnInput,
    correction_feedback: Option<&str>,
) -> CompletionRequest {
    let schema = book_tool_contracts::schema_value::<CoachTurnDraft>();
    let system = format!(
        "{THINKING_COACH_INSTRUCTIONS}\n\nStage schema (`evaluate_turn`):\n{schema}"
    );
    let payload = json!({
        "stage": "evaluate_turn",
        "session_status": input.session.status,
        "assisted": input.session.assisted || input.explain_direct || input.scaffold_first_step,
        "explain_direct": input.explain_direct,
        "scaffold_first_step": input.scaffold_first_step,
        "learner_requests_direction": learner_requests_direction(&input.learner_input),
        "mother_task": input.session.task,
        "learner_stance": input.session.learner_stance,
        "active_rapid_drill": input.session.rapid_drill,
        "scratchpad_slots": input.session.scratchpad_slots,
        "dialogue_history": input.dialogue_history,
        "learner_history": input.learner_history,
        "learner_input": input.learner_input,
        "prior_thinking_patterns": input.prior_patterns,
        "read_passages": input.passages,
        "response_language": input.response_language,
    });
    let followup_user = correction_feedback.map(|diag| {
        json!({
            "validation_error_to_fix": diag,
            "instruction": "Fix the reported validation/JSON error against the unchanged user payload above. Return one valid JSON object matching the schema."
        })
        .to_string()
    });
    CompletionRequest {
        system,
        user: payload.to_string(),
        followup_user,
        images: Vec::new(),
        output_token_limit: Some(6_400),
        reasoning_effort: Some("medium".into()),
    }
}

fn apply_and_validate_turn_draft(
    input: &CoachTurnInput,
    draft: CoachTurnDraft,
) -> Result<VerifiedCoachOutcome, ToolError> {
    let reply = draft.coach_reply.trim().to_owned();
    if reply.is_empty() {
        return Err(invalid_draft(
            "COACH_TURN_EMPTY_REPLY",
            "coach_reply must not be empty.",
        ));
    }

    let is_en = input.response_language.starts_with("English");
    let assisted_this_turn = input.explain_direct || input.scaffold_first_step;

    let mut next = input.session.clone();
    // Clear transient intervention payloads from earlier turns so stale verification drawers never linger.
    next.deconstruction = None;
    next.counterexample = None;
    next.scorekeeping_probe = None;
    if assisted_this_turn {
        next.assisted = true;
    }

    let mut corpus_owned: Vec<String> = input.learner_history.clone();
    if !input.learner_input.trim().is_empty() {
        corpus_owned.push(input.learner_input.clone());
    }
    if let Some(stance) = &next.learner_stance {
        corpus_owned.push(stance.clone());
    }
    let corpus_refs: Vec<&str> = corpus_owned.iter().map(String::as_str).collect();

    // Anti-slogan gate (Muscle 1): learner cannot dodge `deconstructing_question` by merely saying "看情况 / 伪问题"!
    if input.session.status == CoachSessionStatus::DeconstructingQuestion && !assisted_this_turn {
        if is_bare_slogan_dodge(&input.learner_input) {
            if !matches!(
                draft.status,
                CoachSessionStatus::DeconstructingQuestion
                    | CoachSessionStatus::AbortedOrDeferred
                    | CoachSessionStatus::PremiseMismatchHalted
            ) {
                return Err(invalid_draft(
                    "COACH_SLOGAN_DODGE_REJECTED",
                    "Learner only gave a bare slogan ('it depends / ill-posed') without naming concrete variables; keep status=deconstructing_question and ask for the concrete measurable quantities.",
                ));
            }
        } else if draft.status == CoachSessionStatus::DeconstructingQuestion {
            return Err(invalid_draft(
                "COACH_DECONSTRUCTION_LOOP_FORBIDDEN",
                "DeconstructingQuestion is strictly capped at 1 turn. The learner already answered or asked for direction: give a 1-2 sentence factual/book foothold now, update scratchpad_slots, and advance status to executing_task, counterexample_halt, or scorekeeping_challenge (NEVER repeat deconstructing_question).",
            ));
        }
    }

    // Record initial stance in ArgumentationArena once learner speaks substantively.
    if matches!(
        next.task,
        Some(StoredMotherTaskSpec::ArgumentationArena { .. })
    ) && next.learner_stance.is_none()
        && !assisted_this_turn
        && !input.learner_input.trim().is_empty()
        && draft.status != CoachSessionStatus::DeconstructingQuestion
    {
        next.learner_stance = Some(input.learner_input.trim().to_owned());
    }

    // Merge newly elicited learner_reported constraints on ExternalCase.
    if let Some(StoredMotherTaskSpec::ExternalCase {
        reported_constraints,
        ..
    }) = &mut next.task
    {
        for item in &draft.reported_constraints {
            let trimmed = item.trim();
            if !trimmed.is_empty() && !reported_constraints.iter().any(|c| c == trimmed) {
                reported_constraints.push(trimmed.to_owned());
            }
        }
    }

    // Chunked 4-slot scratchpad update: replace with verified compact snapshot when supplied.
    if !draft.scratchpad_slots.is_empty() {
        if draft.scratchpad_slots.len() > MAX_SCRATCHPAD_SLOTS {
            return Err(invalid_draft(
                "COACH_SCRATCHPAD_OVERFLOW",
                format!(
                    "scratchpad_slots must contain at most {MAX_SCRATCHPAD_SLOTS} chunked handles; merge lower steps into higher-level conclusions."
                ),
            ));
        }
        let mut cleaned = Vec::with_capacity(draft.scratchpad_slots.len());
        for slot in &draft.scratchpad_slots {
            let item = ScratchpadSlot {
                label: slot.label.trim().to_owned(),
                compact_value: slot.compact_value.trim().to_owned(),
            };
            item.validate()?;
            cleaned.push(item);
        }
        next.scratchpad_slots = cleaned;
        next.pinned_intermediates.clear();
    }

    if assisted_this_turn
        && matches!(
            draft.status,
            CoachSessionStatus::IndependentComplete | CoachSessionStatus::AssistedComplete
        )
    {
        return Err(invalid_draft(
            "COACH_DIRECT_EXPLAIN_CANNOT_COMPLETE",
            "explain_direct or scaffold_first_step supplies teacher assistance on the current step and must keep status=executing_task (never complete on the assistance turn itself).",
        ));
    }

    // Handle active RapidDrill progression deterministically: representation_lock MUST NOT drift!
    if let Some(mut active_drill) = next.rapid_drill.take() {
        if assisted_this_turn {
            next.rapid_drill = Some(active_drill);
            next.status = CoachSessionStatus::RapidDrill;
        } else if matches!(
            draft.status,
            CoachSessionStatus::AbortedOrDeferred | CoachSessionStatus::PremiseMismatchHalted
        ) {
            next.status = draft.status;
            next.halted_or_aborted = true;
            next.reflection_log = draft
                .reflection_log
                .or_else(|| Some(next.synthesize_host_stop_reflection_log(1, is_en)));
        } else {
            let passed = draft.drill_attempt_passed.ok_or_else(|| {
                invalid_draft(
                    "COACH_DRILL_VERDICT_MISSING",
                    "When active_rapid_drill is present, drill_attempt_passed (true/false) is required.",
                )
            })?;
            if let Some(proposed) = &draft.rapid_drill {
                if proposed.representation_lock.trim() != active_drill.representation_lock.trim() {
                    return Err(invalid_draft(
                        "COACH_DRILL_REPRESENTATION_CHANGED",
                        "representation_lock must stay identical throughout an active RapidDrill (never switch metaphors mid-drill).",
                    ));
                }
            }
            let previous_prompt = active_drill.current_prompt.trim().to_owned();
            let next_prompt = draft
                .rapid_drill
                .as_ref()
                .map(|d| d.current_prompt.trim().to_owned())
                .filter(|s| !s.is_empty());
            if passed && active_drill.current_streak + 1 < active_drill.target_streak {
                match &next_prompt {
                    Some(np) if np != &previous_prompt => {}
                    _ => {
                        return Err(invalid_draft(
                            "COACH_DRILL_NEXT_PROMPT_REQUIRED",
                            "When drill_attempt_passed=true and target_streak is not yet reached, rapid_drill.current_prompt must provide a new distinct drill prompt.",
                        ));
                    }
                }
            }
            match active_drill.record_attempt(passed, next_prompt) {
                DrillTransition::GraduatedToMotherTask => {
                    next.rapid_drill = None;
                    next.active_bottleneck = None;
                    next.status = CoachSessionStatus::ExecutingTask;
                }
                DrillTransition::BudgetExceeded => {
                    next.rapid_drill = None;
                    next.active_bottleneck = Some(BottleneckKind::TimeBudgetExceeded);
                    next.status = CoachSessionStatus::AbortedOrDeferred;
                    next.halted_or_aborted = true;
                    next.reflection_log = Some(next.synthesize_host_stop_reflection_log(1, is_en));
                }
                DrillTransition::Continue => {
                    next.rapid_drill = Some(active_drill);
                    next.active_bottleneck = Some(BottleneckKind::SlotOverload);
                    next.status = CoachSessionStatus::RapidDrill;
                }
            }
        }
    } else {
        next.status = draft.status;
        next.active_bottleneck = draft.bottleneck;
        match draft.status {
            CoachSessionStatus::DeconstructingQuestion => {
                let mut dec = draft.deconstruction.ok_or_else(|| {
                    invalid_draft(
                        "COACH_DECONSTRUCTION_REQUIRED",
                        "status=deconstructing_question requires the private deconstruction object.",
                    )
                })?;
                if let Some(canon) = canonicalize_quote_against_corpus(&corpus_refs, &dec.packed_term_quote) {
                    dec.packed_term_quote = canon;
                }
                next.deconstruction = Some(dec);
                next.active_bottleneck = Some(BottleneckKind::IllPosedQuestion);
            }
            CoachSessionStatus::CounterexampleHalt => {
                let mut ce = draft.counterexample.ok_or_else(|| {
                    invalid_draft(
                        "COACH_COUNTEREXAMPLE_REQUIRED",
                        "status=counterexample_halt requires the counterexample object.",
                    )
                })?;
                if let Some(canon) = canonicalize_quote_against_corpus(&corpus_refs, &ce.learner_claim_quote) {
                    ce.learner_claim_quote = canon;
                }
                let requires_math = matches!(
                    next.task,
                    Some(StoredMotherTaskSpec::QuantitativeChallenge { .. })
                );
                ce.validate(&corpus_refs, requires_math)?;
                next.counterexample = Some(ce);
                next.active_bottleneck = Some(BottleneckKind::RuleInterference);
            }
            CoachSessionStatus::ScorekeepingChallenge => {
                let probe = draft.scorekeeping_probe.ok_or_else(|| {
                    invalid_draft(
                        "COACH_SCOREKEEPING_PROBE_REQUIRED",
                        "status=scorekeeping_challenge requires the private scorekeeping_probe object.",
                    )
                })?;
                probe.validate()?;
                let flip = probe.hidden_flip_anchor.trim();
                if flip.chars().count() >= 10 && reply.contains(flip) {
                    return Err(invalid_draft(
                        "COACH_SCOREKEEPING_SPOILED_FLIP",
                        "Do not spoil hidden_flip_anchor verbatim inside coach_reply; ask the learner to identify the flipping scoreboard or time window.",
                    ));
                }
                next.scorekeeping_probe = Some(probe);
                next.active_bottleneck = Some(BottleneckKind::ScorekeepingBlindspot);
            }
            CoachSessionStatus::RapidDrill => {
                let mut drill = draft.rapid_drill.ok_or_else(|| {
                    invalid_draft(
                        "COACH_RAPID_DRILL_REQUIRED",
                        "status=rapid_drill requires the rapid_drill object.",
                    )
                })?;
                drill.current_streak = 0;
                drill.total_attempts = 0;
                if !(3..=4).contains(&drill.target_streak) {
                    drill.target_streak = 3;
                }
                drill.validate()?;
                next.rapid_drill = Some(drill);
                next.active_bottleneck = Some(BottleneckKind::SlotOverload);
            }
            CoachSessionStatus::PremiseMismatchHalted => {
                next.halted_or_aborted = true;
                next.active_bottleneck = Some(BottleneckKind::PremiseMismatch);
                next.reflection_log = draft.reflection_log;
            }
            CoachSessionStatus::AbortedOrDeferred => {
                next.halted_or_aborted = true;
                next.reflection_log = draft
                    .reflection_log
                    .or_else(|| Some(next.synthesize_host_stop_reflection_log(1, is_en)));
            }
            CoachSessionStatus::IndependentComplete | CoachSessionStatus::AssistedComplete => {
                let latest_slice = [input.learner_input.as_str()];
                next.completion_quote = draft.completion_quote.map(|cq| {
                    canonicalize_quote_against_corpus(&latest_slice, &cq).unwrap_or(cq)
                });
                next.completion_reason = draft.completion_reason;
                next.reflection_log = draft.reflection_log;
            }
            _ => {}
        }
    }

    // Enforce 4-slot single-focus reply budget whenever still in Action Gear (`is_in_flight`).
    if next.is_in_flight() {
        let han_limit = if assisted_this_turn {
            MAX_ASSISTED_REPLY_HAN_CHARS
        } else {
            MAX_ACTION_REPLY_HAN_CHARS
        };
        let char_limit = if assisted_this_turn { 720 } else { 560 };
        let han_count = count_han_chars(&reply);
        if han_count > han_limit || reply.chars().count() > char_limit {
            return Err(invalid_draft(
                "COACH_REPLY_SLOT_OVERFLOW",
                format!(
                    "Action Gear coach_reply exceeded 4-slot single-focus budget ({han_count} Han chars > {han_limit}, or {} total chars > {char_limit}); compress to ONE focus without wall-of-text lectures.",
                    reply.chars().count()
                ),
            ));
        }
        if count_question_marks(&reply) > 2 {
            return Err(invalid_draft(
                "COACH_REPLY_MULTI_QUESTION_OVERFLOW",
                "Action Gear coach_reply must ask at most ONE focused next-step question (<= 2 question marks), never competing tasks.",
            ));
        }
    }

    let recorded_pattern = if assisted_this_turn {
        None
    } else if let Some(mut pat) = draft.pattern_to_record {
        let Some(canon) = canonicalize_quote_against_corpus(&corpus_refs, &pat.learner_quote) else {
            return Err(invalid_draft(
                "COACH_PATTERN_QUOTE_MISMATCH",
                "pattern_to_record.learner_quote must be a non-empty verbatim substring of learner_input or learner_history.",
            ));
        };
        if pat.description.trim().is_empty() {
            return Err(invalid_draft(
                "COACH_PATTERN_QUOTE_MISMATCH",
                "pattern_to_record.description must not be empty.",
            ));
        }
        pat.learner_quote = canon;
        let q = pat.learner_quote.trim();
        let already_recorded = input.prior_patterns.iter().any(|prior| {
            let pq = prior.learner_quote.trim();
            prior.kind == pat.kind && !pq.is_empty() && (pq.contains(q) || q.contains(pq))
        });
        if already_recorded {
            None
        } else {
            Some(pat)
        }
    } else {
        None
    };

    if next.is_in_flight() {
        next.reflection_log = None;
    } else if let Some(ref mut log) = next.reflection_log {
        let mut seen = std::collections::BTreeSet::new();
        log.muscle_outcomes.retain(|item| {
            let key = serde_json::to_string(&item.muscle).unwrap_or_default();
            seen.insert(key)
        });
        for item in &mut log.muscle_outcomes {
            if !next.assisted && item.outcome == MuscleStepOutcome::AssistedStep {
                item.outcome = MuscleStepOutcome::CoachedRecovery;
            }
            if let Some(q) = &item.learner_quote {
                item.learner_quote = canonicalize_quote_against_corpus(&corpus_refs, q);
            }
        }
    }

    let unassisted_text =
        (!next.assisted && !assisted_this_turn).then_some(input.learner_input.as_str());
    next.latest_coach_reply = Some(reply.clone());
    next.validate(&corpus_refs, unassisted_text)?;

    Ok(VerifiedCoachOutcome {
        next_session: next,
        coach_reply: reply,
        recorded_pattern,
    })
}

pub fn execute_coach_turn(
    adapter: &dyn ModelAdapter,
    input: &CoachTurnInput,
) -> Result<VerifiedCoachOutcome, ToolError> {
    adapter.set_model_purpose("thinking_coach");
    let limit = coach_output_limit(Some(adapter));
    let mut first_req = build_evaluate_turn_request(input, None);
    first_req.output_token_limit = Some(limit);
    let first_attempt: Result<VerifiedCoachOutcome, String> =
        match adapter.complete_structured(first_req) {
            Ok(first_val) => serde_json::from_value::<CoachTurnDraft>(first_val)
                .map_err(|e| e.to_string())
                .and_then(|d| apply_and_validate_turn_draft(input, d).map_err(|e| e.message)),
            Err(err) => match recoverable_structured_error(&err) {
                Some(diag) => Err(diag),
                None => return Err(model_error(err)),
            },
        };
    match first_attempt {
        Ok(valid) => Ok(valid),
        Err(first_err_msg) => {
            let mut retry_req = build_evaluate_turn_request(input, Some(&first_err_msg));
            retry_req.output_token_limit = Some(limit);
            let retry_val = adapter.complete_structured(retry_req).map_err(model_error)?;
            let draft: CoachTurnDraft = serde_json::from_value(retry_val)
                .map_err(|e| invalid_draft("COACH_TURN_SCHEMA_INVALID", e.to_string()))?;
            apply_and_validate_turn_draft(input, draft)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use memory::thinking_coach::ReadingInteractionMode;
    use std::sync::Mutex;

    struct ScriptedAdapter {
        calls: Mutex<Vec<CompletionRequest>>,
        responses: Mutex<Vec<Value>>,
    }

    impl ScriptedAdapter {
        fn new(responses: Vec<Value>) -> Self {
            Self {
                calls: Mutex::new(Vec::new()),
                responses: Mutex::new(responses),
            }
        }
    }

    impl ModelAdapter for ScriptedAdapter {
        fn complete(&self, _: CompletionRequest) -> Result<crate::ParsedResponse, AdapterError> {
            panic!("thinking_coach uses complete_structured")
        }
        fn chat(&self, _: &crate::AgentRequestPlan) -> Result<crate::AssistantTurn, AdapterError> {
            panic!("thinking_coach uses complete_structured")
        }
        fn complete_structured(&self, req: CompletionRequest) -> Result<Value, AdapterError> {
            self.calls.lock().unwrap().push(req);
            Ok(self.responses.lock().unwrap().remove(0))
        }
    }

    #[test]
    fn thinking_coach_prompt_stays_within_english_and_character_budget() {
        let chars = THINKING_COACH_INSTRUCTIONS.chars().count();
        assert!(
            chars <= 5_600,
            "thinking_coach_prompt.md exceeded 5600 character budget: {chars}"
        );
        let has_han = THINKING_COACH_INSTRUCTIONS.chars().any(|ch| {
            matches!(
                ch as u32,
                0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff
            )
        });
        assert!(
            !has_han,
            "thinking_coach_prompt.md must contain zero Han characters"
        );
    }

    #[test]
    fn rejects_multi_part_opening_checklist_and_accepts_repaired_bare_decision() {
        let adapter = ScriptedAdapter::new(vec![
            json!({
                "prompt": "已知读权重 70GB（带宽 3350GB/s），计算 140GFLOPs（算力 989400GFLOP/s）。请计算：(1) 读取时间下界；(2) 计算时间下界；(3) 算力翻倍后下界是多少？",
                "frozen_criteria": ["读下界 20.9ms >> 算 0.14ms"],
                "coach_reply": "请依次算出上面 (1)(2)(3) 三问。"
            }),
            json!({
                "prompt": "单步生成需读权重 $70\\ \\mathrm{GB}$（带宽 $3350\\ \\mathrm{GB/s}$），算矩阵 $140\\ \\mathrm{GFLOPs}$（算力 $989400\\ \\mathrm{GFLOP/s}$）。老板提议花钱买「算力翻倍、带宽不变」的新卡让单步延迟减半——这笔钱花得值吗？",
                "frozen_criteria": ["读下界 20.90ms 远大于算下界 0.1415ms，算力翻倍不降单步下界"],
                "coach_reply": "拿这节下界算个数拍板。"
            }),
        ]);

        let (spec, reply) = execute_design_book_task(
            &adapter,
            "quantitative_challenge",
            &["3.6.3.14".into()],
            Some("1.3.2 计算与读取分别需要多久"),
            &[json!({"lid": "3.6.3.14", "text": "权重读取下界约 20.90ms"})],
            "zh-CN",
        )
        .unwrap();
        assert_eq!(adapter.calls.lock().unwrap().len(), 2);
        match spec {
            StoredMotherTaskSpec::QuantitativeChallenge { prompt, .. } => {
                assert!(prompt.contains("这笔钱花得值吗"));
                assert!(!prompt.contains("(1)"));
            }
            other => panic!("unexpected spec: {other:?}"),
        }
        assert_eq!(reply, "拿这节下界算个数拍板。");
    }

    #[test]
    fn rejects_strawman_counterexample_then_accepts_repaired_kkt_witness() {
        let mut session = StoredCoachSession::new(
            "c1",
            "chat-opt",
            "optimization",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::ExecutingTask;
        session.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["13.1".into()],
            prompt: "约束局部极小点是否必存在 KKT 乘子？".into(),
            frozen_criteria: vec!["需要 LICQ 或 Slater 等约束品性".into()],
        });
        let input = CoachTurnInput {
            session,
            learner_input: "只要 x* 是局部极小点，就一定存在 KKT 乘子使拉格朗日梯度等于 0。".into(),
            learner_history: vec![],
            dialogue_history: vec![],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![json!({"lid": "13.1", "text": "在 LICQ 下局部极小点满足 KKT 条件。"})],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };

        let adapter = ScriptedAdapter::new(vec![
            json!({
                "status": "counterexample_halt",
                "bottleneck": "rule_interference",
                "coach_reply": "不对，看这个反例。",
                "counterexample": {
                    "learner_claim_quote": "只要 x* 是局部极小点，就一定存在 KKT 乘子",
                    "satisfied_premises": [],
                    "flawed_inference_kind": "missing_condition",
                    "concrete_case": "min x s.t. x^2 <= 0",
                    "contradiction_exposed": "无乘子"
                }
            }),
            json!({
                "status": "counterexample_halt",
                "bottleneck": "rule_interference",
                "coach_reply": "把 $x^*=0$ 代进 $\\min x\\ \\text{s.t.}\\ x^2\\le 0$：它是唯一极小点，但一阶驻点式给出 $1+\\lambda\\cdot 0=1\\neq 0$。漏了哪条成立条件？",
                "counterexample": {
                    "learner_claim_quote": "只要 x* 是局部极小点，就一定存在 KKT 乘子",
                    "satisfied_premises": ["可行集仅 {0}，x*=0 是严格极小点"],
                    "flawed_inference_kind": "missing_condition",
                    "concrete_case": "min x, s.t. x^2 <= 0",
                    "math_witness": "1 + lambda * 0 = 1 != 0",
                    "contradiction_exposed": "约束梯度在 0 处退化为 0，KKT 方程无解"
                },
                "pattern_to_record": {
                    "kind": "rule_interference",
                    "description": "使用 KKT 必要性时漏检 LICQ 约束品性",
                    "learner_quote": "只要 x* 是局部极小点，就一定存在 KKT 乘子"
                }
            }),
        ]);

        let outcome = execute_coach_turn(&adapter, &input).unwrap();
        assert_eq!(adapter.calls.lock().unwrap().len(), 2);
        assert_eq!(
            outcome.next_session.status,
            CoachSessionStatus::CounterexampleHalt
        );
        assert!(outcome.recorded_pattern.is_some());
    }

    #[test]
    fn enforces_representation_lock_during_rapid_drill_and_graduates_after_three_hits() {
        let mut session = StoredCoachSession::new(
            "c2",
            "chat-opt",
            "optimization",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::RapidDrill;
        session.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["1.1".into()],
            prompt: "写出原问题的拉格朗日函数并求对偶。".into(),
            frozen_criteria: vec!["g_i(x)>=0 对应减号 -lambda_i g_i(x)".into()],
        });
        session.rapid_drill = Some(RapidDrillState {
            sub_skill_focus: "不等式方向与拉格朗日乘子正负号".into(),
            representation_lock: "给定 min f(x) 与不等式约束，回答乘子项符号".into(),
            target_streak: 3,
            current_streak: 2,
            total_attempts: 2,
            current_prompt: "min f(x) s.t. 3x - 1 >= 0 (lambda >= 0)".into(),
        });

        let input = CoachTurnInput {
            session,
            learner_input: "减号，写成 f(x) - lambda*(3x - 1)".into(),
            learner_history: vec![],
            dialogue_history: vec![],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };

        let adapter = ScriptedAdapter::new(vec![
            json!({
                "status": "rapid_drill",
                "coach_reply": "换个弹簧比喻再试一题！",
                "drill_attempt_passed": true,
                "rapid_drill": {
                    "sub_skill_focus": "不等式方向",
                    "representation_lock": "换成弹簧拉力比喻提问",
                    "target_streak": 3,
                    "current_streak": 3,
                    "total_attempts": 3,
                    "current_prompt": "弹簧推力..."
                }
            }),
            json!({
                "status": "executing_task",
                "coach_reply": "连对 3 发，符号稳了！回到原题写出拉格朗日函数。",
                "drill_attempt_passed": true
            }),
        ]);

        let outcome = execute_coach_turn(&adapter, &input).unwrap();
        assert_eq!(adapter.calls.lock().unwrap().len(), 2);
        assert_eq!(
            outcome.next_session.status,
            CoachSessionStatus::ExecutingTask
        );
        assert!(outcome.next_session.rapid_drill.is_none());
    }

    #[test]
    fn enforces_anti_slogan_dodge_scorekeeping_non_spoiler_and_terminal_reflection_log() {
        // 1. Bare slogan dodge ("看情况") cannot advance out of DeconstructingQuestion!
        let mut s_dec = StoredCoachSession::new(
            "c-dec",
            "chat-dec",
            "ai-infra",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        s_dec.status = CoachSessionStatus::DeconstructingQuestion;
        s_dec.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["3.6".into()],
            prompt: "大显存卡推理是不是更快？".into(),
            frozen_criteria: vec!["区分容量与带宽".into()],
        });
        let dodge_input = CoachTurnInput {
            session: s_dec,
            learner_input: "要看情况".into(),
            learner_history: vec![],
            dialogue_history: vec![],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };
        let adapter_dodge = ScriptedAdapter::new(vec![
            json!({
                "status": "executing_task",
                "coach_reply": "说得对，确实看情况。"
            }),
            json!({
                "status": "deconstructing_question",
                "coach_reply": "光说「看情况」还没拆开：在单 token 读取和长上下文装载里，分别是哪两个硬件指标在卡脖子？",
                "deconstruction": {
                    "packed_term_quote": "更快",
                    "unpacked_observable_actions": ["单步权重搬运耗时", "最大可容纳批次容量"],
                    "implementation_branches": ["单并发 decode 受限于带宽 GB/s", "超大 batch 受限于显存容量 GB"],
                    "scorekeeping_question": "具体是哪两个硬件指标？"
                }
            }),
        ]);
        let dodge_out = execute_coach_turn(&adapter_dodge, &dodge_input).unwrap();
        assert_eq!(adapter_dodge.calls.lock().unwrap().len(), 2);
        assert_eq!(
            dodge_out.next_session.status,
            CoachSessionStatus::DeconstructingQuestion
        );

        // 1b. Once the learner picks an angle or says "我也不知道，你觉得是哪个", looping in DeconstructingQuestion is FORBIDDEN!
        let unsure_input = CoachTurnInput {
            session: dodge_out.next_session.clone(),
            learner_input: "我也不知道啊，这里原文说的就是掌握，你觉得是哪个".into(),
            learner_history: vec!["掌握债权的人掌控规则".into()],
            dialogue_history: vec![json!({"learner": "掌握债权", "coach": "持有债券还是定利率？"})],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };
        let adapter_no_loop = ScriptedAdapter::new(vec![
            json!({
                "status": "deconstructing_question",
                "coach_reply": "请继续指出一个可观察动作：持有债券还是定利率？",
                "deconstruction": {
                    "packed_term_quote": "掌握",
                    "unpacked_observable_actions": ["持有债券", "定利率"],
                    "implementation_branches": ["债券持有人收息", "央行定利率"],
                    "scorekeeping_question": "你指哪一个？"
                }
            }),
            json!({
                "status": "executing_task",
                "coach_reply": "原文故意把两拨人缝成了一个词：拿国债收息的是养老金和银行，定基准利率的是央行。顺着书里债券价格与利率反比这一条想：央行加息那天，手握旧国债的银行账面是赚还是亏？",
                "scratchpad_slots": [
                    {"label": "收息方", "compact_value": "养老金/银行（持旧国债）"},
                    {"label": "定利率方", "compact_value": "中央银行（调基准利率）"}
                ]
            }),
        ]);
        let unstuck = execute_coach_turn(&adapter_no_loop, &unsure_input).unwrap();
        assert_eq!(adapter_no_loop.calls.lock().unwrap().len(), 2);
        assert_eq!(unstuck.next_session.status, CoachSessionStatus::ExecutingTask);

        // 2. ScorekeepingChallenge rejects spoiling `hidden_flip_anchor`, then transitions to terminal reflection log!
        let mut s_sk = dodge_out.next_session;
        s_sk.status = CoachSessionStatus::ExecutingTask;
        let sk_input = CoachTurnInput {
            session: s_sk,
            learner_input: "单步读 70/3350=20.9ms 远大于计算 0.14ms，卡在带宽，扩容没快。".into(),
            learner_history: vec![],
            dialogue_history: vec![],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };
        let adapter_sk = ScriptedAdapter::new(vec![
            json!({
                "status": "scorekeeping_challenge",
                "coach_reply": "换到高并发大批量吞吐与超长KV缓存记分牌下，160GB就划算了，对吧？",
                "scorekeeping_probe": {
                    "default_scoreboard": "单并发单 token 延迟",
                    "default_time_window": "单步 decode 瞬时",
                    "hidden_flip_anchor": "高并发大批量吞吐与超长KV缓存"
                }
            }),
            json!({
                "status": "scorekeeping_challenge",
                "coach_reply": "单步延迟账算准了。现在换张记分牌：在什么业务负载指标或请求阶段下，买 160GB + 双倍算力这笔钱反而花对了？",
                "scratchpad_slots": [
                    {"label": "单步瓶颈", "compact_value": "读 20.9ms >> 算 0.14ms (卡带宽)"}
                ],
                "scorekeeping_probe": {
                    "default_scoreboard": "单并发单 token 延迟",
                    "default_time_window": "单步 decode 瞬时",
                    "hidden_flip_anchor": "高并发大批量吞吐与超长KV缓存"
                }
            }),
        ]);
        let sk_out = execute_coach_turn(&adapter_sk, &sk_input).unwrap();
        assert_eq!(adapter_sk.calls.lock().unwrap().len(), 2);
        assert_eq!(
            sk_out.next_session.status,
            CoachSessionStatus::ScorekeepingChallenge
        );
        assert_eq!(sk_out.next_session.scratchpad_slots.len(), 1);

        // 3. ExternalCase premise mismatch stop-loss attaches mandatory reflection_log!
        let mut s_ext = StoredCoachSession::new(
            "c3",
            "chat-ext",
            "optimization",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        s_ext.status = CoachSessionStatus::ExecutingTask;
        s_ext.task = Some(StoredMotherTaskSpec::ExternalCase {
            initial_statement: "我的离散排班变量全是 0-1 整数，想套光滑凸函数梯度等于零求全局最优。".into(),
            reported_constraints: vec!["变量属于 {0,1}^n 离散集合".into()],
            candidate_book_lids: vec!["16.3".into()],
        });
        let ext_input = CoachTurnInput {
            session: s_ext,
            learner_input: "直接套梯度等于零求全局最优可以吗？".into(),
            learner_history: vec![],
            dialogue_history: vec![],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };
        let adapter_ext = ScriptedAdapter::new(vec![json!({
            "status": "premise_mismatch_halted",
            "bottleneck": "premise_mismatch",
            "coach_reply": "当场止损：梯度等于零要求开集可微与连续扰动，你的 0-1 整数可行域非凸，硬套无最优性含义。",
            "reported_constraints": ["0-1 整数非凸可行域"],
            "reflection_log": {
                "muscle_outcomes": [
                    {"muscle": "syntax_deconstruction", "outcome": "independent_hit", "evidence_note": "问题约束陈述明确"},
                    {"muscle": "implementation_landing", "outcome": "exposed_gap", "evidence_note": "忽略了 0-1 离散域违背连续可微扰动前提"},
                    {"muscle": "scorekeeping_flip", "outcome": "not_triggered", "evidence_note": "前提冲突提前止损"}
                ],
                "primary_bottleneck": "premise_mismatch",
                "next_training_focus": "套用连续优化定理前，先核对变量定义域是否连续可微。"
            }
        })]);
        let ext_out = execute_coach_turn(&adapter_ext, &ext_input).unwrap();
        assert_eq!(
            ext_out.next_session.status,
            CoachSessionStatus::PremiseMismatchHalted
        );
        assert!(ext_out.next_session.reflection_log.is_some());
    }

    #[test]
    fn accepts_history_scoped_pattern_quote_deduplicates_prior_pattern_and_ignores_extra_json_keys() {
        let mut session = StoredCoachSession::new(
            "coach-pat",
            "chat-pat",
            "ai-infra",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::CounterexampleHalt;
        session.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["3.6.3.14".into()],
            prompt: "算力翻倍能否让单步 decode 延迟减半？".into(),
            frozen_criteria: vec!["读取下界 20.90 ms".into()],
        });
        let prior_turn = "只要把单卡显存容量从 80GB 扩到 160GB，每个 token 生成延迟就会减半吧？";
        let input = CoachTurnInput {
            session: session.clone(),
            learner_input: "明白了，单步读 70GB 权重受限于 3350GB/s 带宽，约 20.90ms。".into(),
            learner_history: vec![prior_turn.into()],
            dialogue_history: vec![],
            explain_direct: false,
            scaffold_first_step: false,
            passages: vec![],
            prior_patterns: vec![],
            response_language: "zh-CN".into(),
        };
        let payload = json!({
            "status": "scorekeeping_challenge",
            "bottleneck": "scorekeeping_blindspot",
            "coach_reply": "读取下界 20.90 ms 算准了。保持 160GB 扩容与双倍算力不变，换到哪张工作负载记分牌时它反而会翻盘生效？",
            "coach_reply_language": "zh-CN",
            "scorekeeping_probe": {
                "default_scoreboard": "单并发单步 decode 延迟",
                "default_time_window": "单步生成",
                "hidden_flip_anchor": "高并发大 Batch 批内复用吞吐或 Prefill 算力密集阶段"
            },
            "pattern_to_record": {
                "kind": "rule_interference",
                "description": "混淆显存容量与带宽",
                "learner_quote": "把单卡显存容量从 80GB 扩到 160GB，每个 token 生成延迟就会减半"
            }
        });
        let adapter = ScriptedAdapter::new(vec![payload.clone()]);
        let out = execute_coach_turn(&adapter, &input).unwrap();
        assert_eq!(out.next_session.status, CoachSessionStatus::ScorekeepingChallenge);
        assert!(out.recorded_pattern.is_some());

        let mut input_dup = input;
        input_dup.prior_patterns = vec![ThinkingPatternEntry {
            pattern_id: "pat:1".into(),
            kind: BottleneckKind::RuleInterference,
            description: "混淆显存容量与带宽".into(),
            chat_session_id: "chat-pat".into(),
            turn_id: "turn-1".into(),
            learner_quote: prior_turn.into(),
            source_id: "ai-infra".into(),
            occurred_at: "t1".into(),
        }];
        let adapter_dup = ScriptedAdapter::new(vec![payload]);
        let out_dup = execute_coach_turn(&adapter_dup, &input_dup).unwrap();
        assert!(out_dup.recorded_pattern.is_none());
    }
}
