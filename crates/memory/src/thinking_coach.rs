//! Explicit dual-gear Thinking Coach state projection, 4-slot cognitive bandwidth
//! guardrails, public/private projection separation, and 4-muscle relay + reflection
//! engineering log (`ADR-0199`, revised by `ADR-0200`).
//! Backed by append-only `teaching_trace` events so existing private databases require
//! zero destructive schema migration.
use crate::{
    learning::{storage, LearningStore},
    teaching::{invalid, TeachingBinding, TeachingEvent, TeachingFact},
};
use read_tools::ToolError;
use rusqlite::{params, OptionalExtension};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const MAX_SCRATCHPAD_SLOTS: usize = 4;
pub const MAX_SCRATCHPAD_LABEL_CHARS: usize = 12;
pub const MAX_SCRATCHPAD_VALUE_CHARS: usize = 36;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum ReadingInteractionMode {
    Answer,
    Coach,
}

impl Default for ReadingInteractionMode {
    fn default() -> Self {
        Self::Answer
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum CoachSessionStatus {
    SelectingTask,
    ExecutingTask,
    DeconstructingQuestion,
    InterrogatingContext,
    CounterexampleHalt,
    RapidDrill,
    SynthesisBridge,
    ScorekeepingChallenge,
    PremiseMismatchHalted,
    AssistedComplete,
    IndependentComplete,
    AbortedOrDeferred,
    Paused,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum BottleneckKind {
    IllPosedQuestion,
    TermAlignment,
    SlotOverload,
    RuleInterference,
    ScorekeepingBlindspot,
    RandomThrashing,
    SynthesisGap,
    PremiseMismatch,
    TimeBudgetExceeded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum InferenceFlawKind {
    MissingCondition,
    ConverseFallacy,
    HastyInduction,
    InvalidAnalogy,
}

/// Four core thinking muscles trained across chapters (`ADR-0200`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum CoachMuscle {
    SyntaxDeconstruction,
    ImplementationLanding,
    ScorekeepingFlip,
    FineGrainedAttribution,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum MuscleStepOutcome {
    IndependentHit,
    CoachedRecovery,
    AssistedStep,
    ExposedGap,
    NotTriggered,
}

/// Chunked external working-memory handle (`<= 4` active slots on screen).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct ScratchpadSlot {
    pub label: String,
    pub compact_value: String,
}

impl ScratchpadSlot {
    pub fn validate(&self) -> Result<(), ToolError> {
        let label = self.label.trim();
        let val = self.compact_value.trim();
        if label.is_empty() || val.is_empty() {
            return Err(coach_error(
                "COACH_SCRATCHPAD_EMPTY",
                "validation",
                "4 槽草稿黑板条目的键与值均不能为空。",
            ));
        }
        if label.chars().count() > MAX_SCRATCHPAD_LABEL_CHARS
            || val.chars().count() > MAX_SCRATCHPAD_VALUE_CHARS
        {
            return Err(coach_error(
                "COACH_SCRATCHPAD_OVERFLOW",
                "validation",
                format!(
                    "草稿黑板单条必须压缩为极短句柄（label <= {MAX_SCRATCHPAD_LABEL_CHARS} 字，compact_value <= {MAX_SCRATCHPAD_VALUE_CHARS} 字），禁止堆砌长句。"
                ),
            ));
        }
        Ok(())
    }
}

/// Private Muscle-3 verification payload: proves a genuine scoreboard / time-window flip
/// exists before asking the learner to construct one (`hidden_flip_anchor` is never leaked in Action Gear).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct ScorekeepingProbe {
    pub default_scoreboard: String,
    pub default_time_window: String,
    pub hidden_flip_anchor: String,
}

impl ScorekeepingProbe {
    pub fn validate(&self) -> Result<(), ToolError> {
        let sb = self.default_scoreboard.trim();
        let tw = self.default_time_window.trim();
        let flip = self.hidden_flip_anchor.trim();
        if sb.is_empty() || tw.is_empty() || flip.is_empty() {
            return Err(coach_error(
                "COACH_SCOREKEEPING_PROBE_INVALID",
                "validation",
                "记分牌翻转追问必须在私有载荷中写明默认记分指标、默认截取时间窗与可使结论翻转的边界锚点。",
            ));
        }
        if sb.eq_ignore_ascii_case(flip) || sb == flip {
            return Err(coach_error(
                "COACH_SCOREKEEPING_FLIP_IDENTICAL",
                "validation",
                "记分牌翻转锚点必须与默认记分牌不同。",
            ));
        }
        Ok(())
    }
}

/// Learner's 5-second zero-LLM self-attribution tap in Reflection Gear (`ADR-0200`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "snake_case")]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum SelfAttributionChoice {
    FellForPackedTerm,
    MissedImplementation,
    SingleScoreboardBlind,
    SynthesisOrJump,
    CleanPass,
    SkippedSelfCheck,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct MuscleLogItem {
    pub muscle: CoachMuscle,
    pub outcome: MuscleStepOutcome,
    pub evidence_note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub learner_quote: Option<String>,
}

/// Post-round fine-grained engineering log revealed exclusively in Reflection Gear (`ADR-0200`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct CoachReflectionLog {
    pub muscle_outcomes: Vec<MuscleLogItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub primary_bottleneck: Option<BottleneckKind>,
    #[serde(default)]
    pub historical_occurrence_count: u32,
    pub next_training_focus: String,
}

const CHICKEN_SOUP_PHRASES: &[&str] = &[
    "允许糟糕的进步",
    "允许不完美",
    "重在参与",
    "已经很棒了",
    "不要气馁",
];

impl CoachReflectionLog {
    pub fn validate(
        &self,
        learner_corpus: &[&str],
        require_scorekeeping_covered: bool,
        session_assisted: bool,
    ) -> Result<(), ToolError> {
        if self.muscle_outcomes.is_empty() {
            return Err(coach_error(
                "COACH_REFLECTION_LOG_EMPTY",
                "validation",
                "反思挡细颗粒工程 Log 必须包含各块思维肌肉的表现记录。",
            ));
        }
        let focus = self.next_training_focus.trim();
        if focus.is_empty() {
            return Err(coach_error(
                "COACH_REFLECTION_FOCUS_MISSING",
                "validation",
                "反思挡工程 Log 必须给出下一步具体训练焦点（单项或衔接）。",
            ));
        }
        if CHICKEN_SOUP_PHRASES.iter().any(|p| focus.contains(p)) {
            return Err(coach_error(
                "COACH_REFLECTION_PLATITUDE_REJECTED",
                "validation",
                "反思挡严禁使用“允许糟糕的进步／重在参与”等粗颗粒安慰词，必须按证据归因。",
            ));
        }
        let mut seen_muscles = std::collections::BTreeSet::new();
        let mut has_m1 = false;
        let mut has_m2 = false;
        let mut m3_outcome = None;
        for item in &self.muscle_outcomes {
            let muscle_tag = match item.muscle {
                CoachMuscle::SyntaxDeconstruction => 1u8,
                CoachMuscle::ImplementationLanding => 2u8,
                CoachMuscle::ScorekeepingFlip => 3u8,
                CoachMuscle::FineGrainedAttribution => 4u8,
            };
            if !seen_muscles.insert(muscle_tag) {
                return Err(coach_error(
                    "COACH_REFLECTION_DUPLICATE_MUSCLE",
                    "validation",
                    "反思挡肌肉 Log 中同一块思维肌肉不得重复出现多条记录。",
                ));
            }
            if !session_assisted && item.outcome == MuscleStepOutcome::AssistedStep {
                return Err(coach_error(
                    "COACH_REFLECTION_UNASSISTED_STEP_MISMATCH",
                    "validation",
                    "本轮未触发拆第一步或直接讲透，肌肉表现不得标记为 assisted_step。",
                ));
            }
            let note = item.evidence_note.trim();
            if note.is_empty() {
                return Err(coach_error(
                    "COACH_REFLECTION_NOTE_EMPTY",
                    "validation",
                    "每项肌肉 Log 必须包含一句话客观证据说明。",
                ));
            }
            if CHICKEN_SOUP_PHRASES.iter().any(|p| note.contains(p)) {
                return Err(coach_error(
                    "COACH_REFLECTION_PLATITUDE_REJECTED",
                    "validation",
                    "肌肉表现证据禁止出现粗颗粒心灵鸡汤措辞。",
                ));
            }
            if let Some(q) = &item.learner_quote {
                let qt = q.trim();
                if !qt.is_empty() && !learner_corpus.iter().any(|turn| turn.contains(qt)) {
                    return Err(coach_error(
                        "COACH_REFLECTION_QUOTE_UNVERIFIED",
                        "validation",
                        "反思挡肌肉 Log 引用的原话必须逐字匹配本轮读者的真实表达。",
                    ));
                }
            }
            match item.muscle {
                CoachMuscle::SyntaxDeconstruction => has_m1 = true,
                CoachMuscle::ImplementationLanding => has_m2 = true,
                CoachMuscle::ScorekeepingFlip => m3_outcome = Some(item.outcome),
                CoachMuscle::FineGrainedAttribution => {}
            }
        }
        if !has_m1 || !has_m2 || m3_outcome.is_none() {
            return Err(coach_error(
                "COACH_REFLECTION_MUSCLES_INCOMPLETE",
                "validation",
                "反思挡工程 Log 必须完整记录肌肉①（语法拆词）、肌肉②（底层实现）与肌肉③（记分牌/时间窗翻转）三项状态。",
            ));
        }
        if require_scorekeeping_covered
            && !matches!(
                m3_outcome,
                Some(MuscleStepOutcome::IndependentHit | MuscleStepOutcome::CoachedRecovery)
            )
        {
            return Err(coach_error(
                "COACH_SCOREKEEPING_NOT_EXERCISED",
                "validation",
                "尚未检验或划清记分牌与时间截取窗口边界（肌肉③）前，不得直接判定为独立通关，应先进入 scorekeeping_challenge 追问。",
            ));
        }
        Ok(())
    }
}

/// Minimal premise-check drawer projected during Action Gear `CounterexampleHalt`
/// so the learner can verify no strawman was used without duplicate card walls or meta-labels.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct CounterexampleVerifyView {
    pub learner_claim_quote: String,
    pub satisfied_premises: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub math_witness: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[serde(deny_unknown_fields)]
pub enum StoredMotherTaskSpec {
    QuantitativeChallenge {
        anchor_lids: Vec<String>,
        prompt: String,
        frozen_criteria: Vec<String>,
    },
    ArgumentationArena {
        anchor_lids: Vec<String>,
        core_issue: String,
        concrete_starter_case: String,
        author_bare_argument: Vec<String>,
    },
    ExternalCase {
        initial_statement: String,
        reported_constraints: Vec<String>,
        candidate_book_lids: Vec<String>,
    },
}

/// Public UI projection: private grading criteria stay server-only, and `author_bare_argument`
/// stays strictly concealed until terminal Reflection Gear (`ADR-0200` §1–§2) so it never
/// competes for the learner's 4 working-memory slots mid-battle.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[serde(deny_unknown_fields)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum MotherTaskView {
    QuantitativeChallenge {
        anchor_lids: Vec<String>,
        prompt: String,
    },
    ArgumentationArena {
        anchor_lids: Vec<String>,
        core_issue: String,
        concrete_starter_case: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        revealed_author_argument: Option<Vec<String>>,
    },
    ExternalCase {
        initial_statement: String,
        reported_constraints: Vec<String>,
        candidate_book_lids: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct CounterexampleProof {
    pub learner_claim_quote: String,
    pub satisfied_premises: Vec<String>,
    pub flawed_inference_kind: InferenceFlawKind,
    pub concrete_case: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub math_witness: Option<String>,
    pub contradiction_exposed: String,
}

impl CounterexampleProof {
    pub fn validate(&self, learner_corpus: &[&str], requires_math_witness: bool) -> Result<(), ToolError> {
        let quote = self.learner_claim_quote.trim();
        if quote.is_empty() || !learner_corpus.iter().any(|text| text.contains(quote)) {
            return Err(coach_error(
                "COACH_COUNTEREXAMPLE_QUOTE_UNVERIFIED",
                "validation",
                "归谬反例必须逐字引用读者在当前任务中真实表达过的主张。",
            ));
        }
        if self.satisfied_premises.is_empty()
            || self.satisfied_premises.iter().any(|p| p.trim().is_empty())
        {
            return Err(coach_error(
                "COACH_COUNTEREXAMPLE_STRAWMAN_REJECTED",
                "validation",
                "归谬反例必须先逐条核验并满足读者已声明的原前提，禁止篡改前提打稻草人。",
            ));
        }
        if self.concrete_case.trim().is_empty() || self.contradiction_exposed.trim().is_empty() {
            return Err(coach_error(
                "COACH_COUNTEREXAMPLE_INCOMPLETE",
                "validation",
                "归谬反例缺少具体情境或导出的矛盾说明。",
            ));
        }
        if let Some(witness) = &self.math_witness {
            if !has_math_relation(witness) {
                return Err(coach_error(
                    "COACH_MATH_WITNESS_INVALID",
                    "validation",
                    "数学反例的验算式必须包含明确的等式或不等关系检验。",
                ));
            }
        } else if requires_math_witness {
            return Err(coach_error(
                "COACH_MATH_WITNESS_REQUIRED",
                "validation",
                "定量/推导型母题的归谬反例必须附带可核对的代数或数值验算式。",
            ));
        }
        Ok(())
    }

    pub fn to_verify_view(&self) -> CounterexampleVerifyView {
        CounterexampleVerifyView {
            learner_claim_quote: self.learner_claim_quote.clone(),
            satisfied_premises: self.satisfied_premises.clone(),
            math_witness: self.math_witness.clone(),
        }
    }
}

fn has_math_relation(text: &str) -> bool {
    let trimmed = text.trim();
    !trimmed.is_empty()
        && ["=", "!=", "≠", "<=", ">=", "≤", "≥", "<", ">"]
            .iter()
            .any(|op| trimmed.contains(op))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct QuestionDeconstruction {
    pub packed_term_quote: String,
    pub unpacked_observable_actions: Vec<String>,
    pub implementation_branches: Vec<String>,
    pub scorekeeping_question: String,
}

impl QuestionDeconstruction {
    pub fn validate(&self, reference_corpus: &[&str]) -> Result<(), ToolError> {
        let quote = self.packed_term_quote.trim();
        if quote.is_empty() || !reference_corpus.iter().any(|text| text.contains(quote)) {
            return Err(coach_error(
                "COACH_DECONSTRUCTION_QUOTE_UNVERIFIED",
                "validation",
                "审题消解必须逐字引用读者原话或靶题中的打包大词表述。",
            ));
        }
        if self.unpacked_observable_actions.is_empty()
            || self
                .unpacked_observable_actions
                .iter()
                .any(|a| a.trim().is_empty())
        {
            return Err(coach_error(
                "COACH_DECONSTRUCTION_ACTIONS_MISSING",
                "validation",
                "审题消解必须在私有校验中将抽象大词还原为至少一项具体可观察动作。",
            ));
        }
        let distinct_branches: std::collections::BTreeSet<&str> = self
            .implementation_branches
            .iter()
            .map(|b| b.trim())
            .filter(|b| !b.is_empty())
            .collect();
        if distinct_branches.len() < 2 {
            return Err(coach_error(
                "COACH_DECONSTRUCTION_BRANCHES_INSUFFICIENT",
                "validation",
                "审题消解必须在私有校验中确认至少两条使结论发生实质反转的具体实现条件分支。",
            ));
        }
        if self.scorekeeping_question.trim().is_empty() {
            return Err(coach_error(
                "COACH_DECONSTRUCTION_SCOREKEEPING_MISSING",
                "validation",
                "审题消解必须包含聚焦变量的追问。",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct RapidDrillState {
    pub sub_skill_focus: String,
    pub representation_lock: String,
    pub target_streak: u8,
    pub current_streak: u8,
    pub total_attempts: u8,
    pub current_prompt: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DrillTransition {
    Continue,
    GraduatedToMotherTask,
    BudgetExceeded,
}

impl RapidDrillState {
    pub const MAX_ATTEMPTS: u8 = 6;

    pub fn validate(&self) -> Result<(), ToolError> {
        if self.sub_skill_focus.trim().is_empty()
            || self.representation_lock.trim().is_empty()
            || self.current_prompt.trim().is_empty()
        {
            return Err(coach_error(
                "COACH_RAPID_DRILL_INVALID",
                "validation",
                "快问快答微靶场必须明确单一子技能、锁定问法表征与当前短题。",
            ));
        }
        if !(3..=4).contains(&self.target_streak) {
            return Err(coach_error(
                "COACH_RAPID_DRILL_STREAK_INVALID",
                "validation",
                "快问快答连中目标须在 3 到 4 发之间。",
            ));
        }
        if self.total_attempts > Self::MAX_ATTEMPTS {
            return Err(coach_error(
                "COACH_RAPID_DRILL_BUDGET_EXCEEDED",
                "validation",
                "单子项快问快答已超过 6 次上限，应触发降维重拆或止损。",
            ));
        }
        Ok(())
    }

    pub fn record_attempt(&mut self, passed: bool, next_prompt: Option<String>) -> DrillTransition {
        self.total_attempts = self.total_attempts.saturating_add(1);
        if passed {
            self.current_streak = self.current_streak.saturating_add(1);
            if self.current_streak >= self.target_streak {
                return DrillTransition::GraduatedToMotherTask;
            }
        } else {
            self.current_streak = 0;
        }
        if self.total_attempts >= Self::MAX_ATTEMPTS {
            return DrillTransition::BudgetExceeded;
        }
        if let Some(prompt) = next_prompt.filter(|p| !p.trim().is_empty()) {
            self.current_prompt = prompt;
        }
        DrillTransition::Continue
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct ThinkingPatternEntry {
    pub pattern_id: String,
    pub kind: BottleneckKind,
    pub description: String,
    pub chat_session_id: String,
    pub turn_id: String,
    pub learner_quote: String,
    pub source_id: String,
    pub occurred_at: String,
}

impl ThinkingPatternEntry {
    pub fn validate(&self, observed_learner_text: &str) -> Result<(), ToolError> {
        self.validate_against_corpus(&[observed_learner_text])
    }

    pub fn validate_against_corpus(&self, learner_corpus: &[&str]) -> Result<(), ToolError> {
        let quote = self.learner_quote.trim();
        if self.pattern_id.trim().is_empty()
            || self.description.trim().is_empty()
            || self.chat_session_id.trim().is_empty()
            || self.turn_id.trim().is_empty()
            || self.source_id.trim().is_empty()
        {
            return Err(coach_error(
                "COACH_PATTERN_INVALID",
                "validation",
                "跨段落思维瓶颈记录缺少必要标识或描述。",
            ));
        }
        if quote.is_empty() || !learner_corpus.iter().any(|text| text.contains(quote)) {
            return Err(coach_error(
                "COACH_PATTERN_QUOTE_UNVERIFIED",
                "validation",
                "跨段落思维瓶颈记录必须携带读者真实输入或提问句的逐字非空子串。",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredCoachSession {
    pub id: String,
    pub chat_session_id: String,
    pub source_id: String,
    pub source_revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_revision: Option<u32>,
    pub revision: u32,
    pub mode: ReadingInteractionMode,
    pub status: CoachSessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_bottleneck: Option<BottleneckKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task: Option<StoredMotherTaskSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub learner_stance: Option<String>,
    #[serde(default)]
    pub scratchpad_slots: Vec<ScratchpadSlot>,
    /// Legacy field retained for zero-migration reading of ADR-0199 trace records.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_intermediates: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deconstruction: Option<QuestionDeconstruction>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub counterexample: Option<CounterexampleProof>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scorekeeping_probe: Option<ScorekeepingProbe>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rapid_drill: Option<RapidDrillState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reflection_log: Option<CoachReflectionLog>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_attribution: Option<SelfAttributionChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_coach_reply: Option<String>,
    pub assisted: bool,
    pub halted_or_aborted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_submission_ms: Option<i64>,
    #[serde(default)]
    pub thrash_count: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completion_reason: Option<String>,
    #[serde(default)]
    pub visible_turn_ids: Vec<String>,
    #[serde(default)]
    pub draft: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct CoachSessionView {
    pub id: String,
    pub chat_session_id: String,
    pub source_id: String,
    pub source_revision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub goal_revision: Option<u32>,
    pub revision: u32,
    pub mode: ReadingInteractionMode,
    pub status: CoachSessionStatus,
    pub can_resume: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub active_bottleneck: Option<BottleneckKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task: Option<MotherTaskView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub learner_stance: Option<String>,
    pub scratchpad_slots: Vec<ScratchpadSlot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub counterexample_verify: Option<CounterexampleVerifyView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rapid_drill: Option<RapidDrillState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reflection_log: Option<CoachReflectionLog>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub self_attribution: Option<SelfAttributionChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub latest_coach_reply: Option<String>,
    pub assisted: bool,
    pub halted_or_aborted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub completion_quote: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub completion_reason: Option<String>,
    pub visible_turn_ids: Vec<String>,
    pub draft: String,
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_owned();
    }
    let mut out: String = trimmed.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

impl StoredCoachSession {
    pub fn new(
        id: impl Into<String>,
        chat_session_id: impl Into<String>,
        source_id: impl Into<String>,
        source_revision: impl Into<String>,
        goal_revision: Option<u32>,
        mode: ReadingInteractionMode,
    ) -> Self {
        Self {
            id: id.into(),
            chat_session_id: chat_session_id.into(),
            source_id: source_id.into(),
            source_revision: source_revision.into(),
            goal_revision,
            revision: 0,
            mode,
            status: CoachSessionStatus::SelectingTask,
            active_bottleneck: None,
            task: None,
            learner_stance: None,
            scratchpad_slots: vec![],
            pinned_intermediates: vec![],
            deconstruction: None,
            counterexample: None,
            scorekeeping_probe: None,
            rapid_drill: None,
            reflection_log: None,
            self_attribution: None,
            latest_coach_reply: None,
            assisted: false,
            halted_or_aborted: false,
            last_submission_ms: None,
            thrash_count: 0,
            completion_quote: None,
            completion_reason: None,
            visible_turn_ids: vec![],
            draft: String::new(),
        }
    }

    pub fn clear_round(&mut self) {
        self.status = CoachSessionStatus::SelectingTask;
        self.active_bottleneck = None;
        self.task = None;
        self.learner_stance = None;
        self.scratchpad_slots.clear();
        self.pinned_intermediates.clear();
        self.deconstruction = None;
        self.counterexample = None;
        self.scorekeeping_probe = None;
        self.rapid_drill = None;
        self.reflection_log = None;
        self.self_attribution = None;
        self.latest_coach_reply = None;
        self.assisted = false;
        self.halted_or_aborted = false;
        self.thrash_count = 0;
        self.completion_quote = None;
        self.completion_reason = None;
        self.visible_turn_ids.clear();
        self.draft.clear();
    }

    pub fn binding(&self, turn: &str) -> TeachingBinding {
        TeachingBinding {
            tutor_session_id: self.id.clone(),
            session_revision: self.revision,
            control_revision: 0,
            source_id: self.source_id.clone(),
            source_revision: self.source_revision.clone(),
            map_revision: None,
            chat_session_id: self.chat_session_id.clone(),
            turn_id: turn.into(),
        }
    }

    pub fn is_in_flight(&self) -> bool {
        matches!(
            self.status,
            CoachSessionStatus::ExecutingTask
                | CoachSessionStatus::DeconstructingQuestion
                | CoachSessionStatus::InterrogatingContext
                | CoachSessionStatus::CounterexampleHalt
                | CoachSessionStatus::RapidDrill
                | CoachSessionStatus::SynthesisBridge
                | CoachSessionStatus::ScorekeepingChallenge
        )
    }

    pub fn is_terminal(&self) -> bool {
        matches!(
            self.status,
            CoachSessionStatus::IndependentComplete
                | CoachSessionStatus::AssistedComplete
                | CoachSessionStatus::PremiseMismatchHalted
                | CoachSessionStatus::AbortedOrDeferred
        )
    }

    /// Switching back to Answer mode automatically pauses an unfinished mother task
    /// so ordinary Q&A runs cleanly without losing progress.
    pub fn set_mode(&mut self, mode: ReadingInteractionMode) {
        self.mode = mode;
        if mode == ReadingInteractionMode::Answer && self.is_in_flight() {
            self.status = CoachSessionStatus::Paused;
        }
    }

    /// Detect sub-2.5s rapid-fire guessing (`RandomThrashing`, Death Cause C).
    pub fn observe_submission_timing(&mut self, now_ms: i64) -> bool {
        let thrashed = if let Some(prev) = self.last_submission_ms {
            if now_ms >= prev && (now_ms - prev) < 2_500 {
                self.thrash_count = self.thrash_count.saturating_add(1);
                self.thrash_count >= 2
            } else {
                self.thrash_count = 0;
                false
            }
        } else {
            self.thrash_count = 0;
            false
        };
        self.last_submission_ms = Some(now_ms);
        if thrashed {
            self.active_bottleneck = Some(BottleneckKind::RandomThrashing);
        }
        thrashed
    }

    /// Synthesize a factual deterministic `CoachReflectionLog` when a round terminates via
    /// host-side stop-loss (`abort` or `RapidDrill` budget cap) without an extra LLM call.
    pub fn synthesize_host_stop_reflection_log(&self, historical_count: u32, is_en: bool) -> CoachReflectionLog {
        let m1 = if self.deconstruction.is_some() {
            MuscleLogItem {
                muscle: CoachMuscle::SyntaxDeconstruction,
                outcome: MuscleStepOutcome::ExposedGap,
                evidence_note: if is_en {
                    "Triggered packed-term unpacking before stopping.".into()
                } else {
                    "本轮已定位到打包抽象词，结束前尚未完成变量拆解。".into()
                },
                learner_quote: self
                    .deconstruction
                    .as_ref()
                    .map(|d| d.packed_term_quote.clone()),
            }
        } else {
            MuscleLogItem {
                muscle: CoachMuscle::SyntaxDeconstruction,
                outcome: MuscleStepOutcome::NotTriggered,
                evidence_note: if is_en {
                    "Round ended before syntax-illusion testing.".into()
                } else {
                    "本轮提前收束，未触及打包大词消解关。".into()
                },
                learner_quote: None,
            }
        };

        let m2 = if self.counterexample.is_some() || self.rapid_drill.is_some() {
            MuscleLogItem {
                muscle: CoachMuscle::ImplementationLanding,
                outcome: MuscleStepOutcome::ExposedGap,
                evidence_note: if is_en {
                    "Paused on underlying condition or notation conversion.".into()
                } else {
                    "在底层成立前提或前置符号换算处暂存止损。".into()
                },
                learner_quote: self
                    .counterexample
                    .as_ref()
                    .map(|c| c.learner_claim_quote.clone()),
            }
        } else if self.assisted {
            MuscleLogItem {
                muscle: CoachMuscle::ImplementationLanding,
                outcome: MuscleStepOutcome::AssistedStep,
                evidence_note: if is_en {
                    "Used step scaffolding during implementation check.".into()
                } else {
                    "借助拆步或讲透查看了底层机制切入点。".into()
                },
                learner_quote: None,
            }
        } else {
            MuscleLogItem {
                muscle: CoachMuscle::ImplementationLanding,
                outcome: MuscleStepOutcome::NotTriggered,
                evidence_note: if is_en {
                    "Stopped before full implementation verification.".into()
                } else {
                    "在完成底层约束闭环前主动跳过收束。".into()
                },
                learner_quote: None,
            }
        };

        let m3 = MuscleLogItem {
            muscle: CoachMuscle::ScorekeepingFlip,
            outcome: if self.scorekeeping_probe.is_some() {
                MuscleStepOutcome::ExposedGap
            } else {
                MuscleStepOutcome::NotTriggered
            },
            evidence_note: if is_en {
                "Scoreboard / time-window flip boundary left for next round.".into()
            } else {
                "记分牌与时间截取窗口翻转留待下一轮继续检验。".into()
            },
            learner_quote: None,
        };

        let focus = match self.active_bottleneck {
            Some(BottleneckKind::SlotOverload | BottleneckKind::TimeBudgetExceeded) => {
                if is_en {
                    "Automate the single notation conversion first, then retry the full task."
                } else {
                    "先把单步符号或单位转换练熟释放槽位，再回完整靶题。"
                }
            }
            Some(BottleneckKind::RuleInterference) => {
                if is_en {
                    "Check holding premises before applying the chapter rule."
                } else {
                    "调用本章定理或类比前，先核对成立前提是否满足。"
                }
            }
            Some(BottleneckKind::IllPosedQuestion) => {
                if is_en {
                    "Replace the abstract noun with two concrete measurable variables."
                } else {
                    "先删掉静态大词，指认两个具体可测的变化量。"
                }
            }
            _ => {
                if is_en {
                    "Use Answer mode to clear unfamiliar prerequisites, or pick a fresh challenge."
                } else {
                    "可先切「答疑」扫清生疏前置概念，再回靶场独立出招。"
                }
            }
        };

        CoachReflectionLog {
            muscle_outcomes: vec![m1, m2, m3],
            primary_bottleneck: self.active_bottleneck,
            historical_occurrence_count: historical_count,
            next_training_focus: focus.into(),
        }
    }

    pub fn to_view(&self, current_source_revision: &str, current_goal_revision: Option<u32>) -> CoachSessionView {
        let in_reflection_gear = self.is_terminal();
        let task = self.task.as_ref().map(|spec| match spec {
            StoredMotherTaskSpec::QuantitativeChallenge {
                anchor_lids,
                prompt,
                ..
            } => MotherTaskView::QuantitativeChallenge {
                anchor_lids: anchor_lids.clone(),
                prompt: prompt.clone(),
            },
            StoredMotherTaskSpec::ArgumentationArena {
                anchor_lids,
                core_issue,
                concrete_starter_case,
                author_bare_argument,
            } => MotherTaskView::ArgumentationArena {
                anchor_lids: anchor_lids.clone(),
                core_issue: core_issue.clone(),
                concrete_starter_case: concrete_starter_case.clone(),
                // ADR-0200: strictly conceal author bare argument during Action Gear so it
                // never competes with counterexample fixing for the learner's 4 slots.
                revealed_author_argument: in_reflection_gear.then(|| author_bare_argument.clone()),
            },
            StoredMotherTaskSpec::ExternalCase {
                initial_statement,
                reported_constraints,
                candidate_book_lids,
            } => MotherTaskView::ExternalCase {
                initial_statement: initial_statement.clone(),
                reported_constraints: reported_constraints.clone(),
                candidate_book_lids: candidate_book_lids.clone(),
            },
        });

        let projected_slots = if !self.scratchpad_slots.is_empty() {
            self.scratchpad_slots
                .iter()
                .take(MAX_SCRATCHPAD_SLOTS)
                .cloned()
                .collect()
        } else {
            self.pinned_intermediates
                .iter()
                .take(MAX_SCRATCHPAD_SLOTS)
                .enumerate()
                .map(|(idx, raw)| ScratchpadSlot {
                    label: format!("要点 {}", idx + 1),
                    compact_value: truncate_chars(raw, MAX_SCRATCHPAD_VALUE_CHARS),
                })
                .collect()
        };

        let counterexample_verify = (self.status == CoachSessionStatus::CounterexampleHalt)
            .then(|| self.counterexample.as_ref().map(CounterexampleProof::to_verify_view))
            .flatten();

        let can_resume = self.source_revision == current_source_revision
            && self.goal_revision == current_goal_revision
            && self.task.is_some()
            && !in_reflection_gear
            && self.status != CoachSessionStatus::Ended;

        CoachSessionView {
            id: self.id.clone(),
            chat_session_id: self.chat_session_id.clone(),
            source_id: self.source_id.clone(),
            source_revision: self.source_revision.clone(),
            goal_revision: self.goal_revision,
            revision: self.revision,
            mode: self.mode,
            status: self.status,
            can_resume,
            // ADR-0200: zero meta-diagnostic badges while learner is in Action Gear!
            active_bottleneck: in_reflection_gear.then_some(self.active_bottleneck).flatten(),
            task,
            learner_stance: self.learner_stance.clone(),
            scratchpad_slots: projected_slots,
            counterexample_verify,
            rapid_drill: self.rapid_drill.clone(),
            reflection_log: in_reflection_gear.then(|| self.reflection_log.clone()).flatten(),
            self_attribution: in_reflection_gear.then_some(self.self_attribution).flatten(),
            latest_coach_reply: self.latest_coach_reply.clone(),
            assisted: self.assisted,
            halted_or_aborted: self.halted_or_aborted,
            completion_quote: self.completion_quote.clone(),
            completion_reason: self.completion_reason.clone(),
            visible_turn_ids: self.visible_turn_ids.clone(),
            draft: self.draft.clone(),
        }
    }

    pub fn validate(
        &self,
        learner_corpus: &[&str],
        verified_unassisted_turn_text: Option<&str>,
    ) -> Result<(), ToolError> {
        if self.id.trim().is_empty()
            || self.chat_session_id.trim().is_empty()
            || self.source_id.trim().is_empty()
            || self.source_revision.trim().is_empty()
        {
            return Err(invalid("教练会话缺少必要来源或对话身份"));
        }

        let mut extended_corpus: Vec<&str> = learner_corpus.to_vec();
        if let Some(task) = &self.task {
            match task {
                StoredMotherTaskSpec::QuantitativeChallenge {
                    anchor_lids,
                    prompt,
                    frozen_criteria,
                } => {
                    if anchor_lids.is_empty()
                        || prompt.trim().is_empty()
                        || frozen_criteria.is_empty()
                        || frozen_criteria.iter().any(|c| c.trim().is_empty())
                    {
                        return Err(coach_error(
                            "COACH_TASK_INVALID",
                            "validation",
                            "定量/推导母题必须包含锚点段落、题干与私有判定条件。",
                        ));
                    }
                    extended_corpus.push(prompt.as_str());
                }
                StoredMotherTaskSpec::ArgumentationArena {
                    anchor_lids,
                    core_issue,
                    concrete_starter_case,
                    author_bare_argument,
                } => {
                    if anchor_lids.is_empty()
                        || core_issue.trim().is_empty()
                        || concrete_starter_case.trim().is_empty()
                        || author_bare_argument.is_empty()
                    {
                        return Err(coach_error(
                            "COACH_TASK_INVALID",
                            "validation",
                            "议题立论场必须包含核心议题、具体起手情境与私有原书裸论证链。",
                        ));
                    }
                    extended_corpus.push(core_issue.as_str());
                    extended_corpus.push(concrete_starter_case.as_str());
                }
                StoredMotherTaskSpec::ExternalCase {
                    initial_statement, ..
                } => {
                    if initial_statement.trim().is_empty() {
                        return Err(coach_error(
                            "COACH_TASK_INVALID",
                            "validation",
                            "自带外部问题必须包含初始问题陈述。",
                        ));
                    }
                    extended_corpus.push(initial_statement.as_str());
                }
            }
        } else if !matches!(
            self.status,
            CoachSessionStatus::SelectingTask | CoachSessionStatus::Ended | CoachSessionStatus::Paused
        ) {
            return Err(coach_error(
                "COACH_TASK_MISSING",
                "validation",
                "尚未选定母任务时不能进入执行、训练或完成状态。",
            ));
        }

        if self.scratchpad_slots.len() > MAX_SCRATCHPAD_SLOTS {
            return Err(coach_error(
                "COACH_SCRATCHPAD_OVERFLOW",
                "validation",
                format!("4 槽草稿黑板最多保留 {MAX_SCRATCHPAD_SLOTS} 条合并短句柄，请将下级步骤合并入上级结论。"),
            ));
        }
        for slot in &self.scratchpad_slots {
            slot.validate()?;
        }

        if let Some(deconstruction) = &self.deconstruction {
            deconstruction.validate(&extended_corpus)?;
        }
        if let Some(counterexample) = &self.counterexample {
            let requires_math = matches!(
                self.task,
                Some(StoredMotherTaskSpec::QuantitativeChallenge { .. })
            );
            counterexample.validate(learner_corpus, requires_math)?;
        }
        if let Some(probe) = &self.scorekeeping_probe {
            probe.validate()?;
        }
        if self.status == CoachSessionStatus::ScorekeepingChallenge && self.scorekeeping_probe.is_none() {
            return Err(coach_error(
                "COACH_SCOREKEEPING_PROBE_REQUIRED",
                "validation",
                "进入 scorekeeping_challenge 状态时必须同时提交私有 scorekeeping_probe 校验载荷。",
            ));
        }
        if let Some(drill) = &self.rapid_drill {
            drill.validate()?;
        }

        if matches!(
            self.status,
            CoachSessionStatus::PremiseMismatchHalted | CoachSessionStatus::AbortedOrDeferred
        ) && !self.halted_or_aborted
        {
            return Err(coach_error(
                "COACH_ABORT_FLAG_REQUIRED",
                "validation",
                "止损或前提不适用状态必须显式标记 halted_or_aborted。",
            ));
        }

        if let Some(log) = &self.reflection_log {
            let require_m3 = self.status == CoachSessionStatus::IndependentComplete;
            log.validate(learner_corpus, require_m3, self.assisted)?;
        } else if matches!(
            self.status,
            CoachSessionStatus::IndependentComplete
                | CoachSessionStatus::AssistedComplete
                | CoachSessionStatus::PremiseMismatchHalted
        ) {
            return Err(coach_error(
                "COACH_REFLECTION_LOG_REQUIRED",
                "validation",
                "进入收官反思挡（独立走通、受助收束或前提冲突止损）时必须附带细颗粒 reflection_log。",
            ));
        }

        if self.status == CoachSessionStatus::AssistedComplete && !self.assisted {
            return Err(coach_error(
                "COACH_ASSISTED_COMPLETE_MISMATCH",
                "validation",
                "未发生受助的会话不应标记为 assisted_complete，应使用 independent_complete。",
            ));
        }

        if self.status == CoachSessionStatus::IndependentComplete {
            if self.assisted {
                return Err(coach_error(
                    "COACH_COMPLETION_ASSISTED",
                    "validation",
                    "本轮已请求拆步或直接讲透（受助），不能标记为独立完成；应进入 assisted_complete 或在新任务上独立收口。",
                ));
            }
            if self.halted_or_aborted {
                return Err(coach_error(
                    "COACH_COMPLETION_ABORTED",
                    "validation",
                    "已中止、跳过或判定前提冲突的任务不能标记为独立完成。",
                ));
            }
            let quote = self
                .completion_quote
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    coach_error(
                        "COACH_COMPLETION_QUOTE_MISSING",
                        "validation",
                        "独立完成必须引用读者本轮无代答的真实收口表达。",
                    )
                })?;
            let _reason = self
                .completion_reason
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    coach_error(
                        "COACH_COMPLETION_REASON_MISSING",
                        "validation",
                        "独立完成必须记录具体判定依据。",
                    )
                })?;
            let turn_text = verified_unassisted_turn_text.ok_or_else(|| {
                coach_error(
                    "COACH_COMPLETION_TURN_UNVERIFIED",
                    "validation",
                    "缺少本轮无代答的读者原话证据，无法标记为独立完成。",
                )
            })?;
            if !turn_text.contains(quote) {
                return Err(coach_error(
                    "COACH_COMPLETION_QUOTE_MISMATCH",
                    "validation",
                    "独立完成引用的原话必须逐字匹配本轮读者的真实表达。",
                ));
            }
        }
        Ok(())
    }
}

pub fn coach_error(code: &str, category: &str, message: impl Into<String>) -> ToolError {
    ToolError {
        error_code: code.into(),
        category: category.into(),
        message: message.into(),
    }
}

pub fn coach_revision_conflict() -> ToolError {
    coach_error(
        "THINKING_COACH_REVISION_CONFLICT",
        "conflict",
        "教练状态已更新，请刷新后重试。",
    )
}

impl LearningStore {
    pub fn coach_session_operation(
        &self,
        operation: &str,
    ) -> Result<Option<StoredCoachSession>, ToolError> {
        let raw: Option<String> = self
            .connection
            .query_row(
                "SELECT json_extract(event,'$.payload') FROM teaching_trace
                 WHERE learning_workspace_id=?1 AND event_id=?2
                   AND json_extract(event,'$.kind')='thinking_coach_changed'",
                params![self.workspace_scope, format!("thinking-coach:{operation}")],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?;
        raw.map(|r| serde_json::from_str(&r).map_err(storage))
            .transpose()
    }

    pub fn coach_session(
        &self,
        chat: &str,
        source: &str,
    ) -> Result<Option<StoredCoachSession>, ToolError> {
        let raw: Option<String> = self
            .connection
            .query_row(
                "SELECT json_extract(event,'$.payload') FROM teaching_trace
                 WHERE learning_workspace_id=?1
                   AND json_extract(event,'$.kind')='thinking_coach_changed'
                   AND json_extract(event,'$.binding.chat_session_id')=?2
                   AND json_extract(event,'$.binding.source_id')=?3
                 ORDER BY seq DESC LIMIT 1",
                params![self.workspace_scope, chat, source],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?;
        raw.map(|r| serde_json::from_str(&r).map_err(storage))
            .transpose()
    }

    /// Deterministically count how many times a given `BottleneckKind` has been recorded
    /// across this book in `ThinkingPatternLog`, enabling noise-vs-habit smoothing (`ADR-0200`).
    pub fn thinking_pattern_kind_count(
        &self,
        source_id: &str,
        kind: BottleneckKind,
    ) -> Result<u32, ToolError> {
        let patterns = self.thinking_patterns(Some(source_id), 200)?;
        Ok(patterns.iter().filter(|p| p.kind == kind).count() as u32)
    }

    pub fn save_coach_session(
        &mut self,
        mut value: StoredCoachSession,
        learner_corpus: &[&str],
        verified_unassisted_turn_text: Option<&str>,
        operation: &str,
        now: &str,
    ) -> Result<StoredCoachSession, ToolError> {
        if let Some(previous) = self.coach_session_operation(operation)? {
            if previous.id != value.id
                || previous.chat_session_id != value.chat_session_id
                || previous.source_id != value.source_id
            {
                return Err(invalid("教练操作标识已绑定至另一会话或来源"));
            }
            return Ok(previous);
        }
        value.validate(learner_corpus, verified_unassisted_turn_text)?;
        let current = self.coach_session(&value.chat_session_id, &value.source_id)?;
        if current.as_ref().map_or(0, |v| v.revision) != value.revision {
            return Err(coach_revision_conflict());
        }
        value.revision += 1;
        let id = format!("thinking-coach:{operation}");
        self.append_teaching(&TeachingEvent {
            event_id: id,
            binding: value.binding(operation),
            kind: TeachingFact::ThinkingCoachChanged,
            causal_refs: vec![],
            payload: serde_json::to_value(&value).map_err(storage)?,
            occurred_at: now.into(),
        })?;
        Ok(value)
    }

    pub fn commit_coach_turn(
        &mut self,
        mut value: StoredCoachSession,
        exchange_payload: serde_json::Value,
        pattern: Option<(ThinkingPatternEntry, &str)>,
        learner_corpus: &[&str],
        verified_unassisted_turn_text: Option<&str>,
        operation: &str,
        now: &str,
    ) -> Result<StoredCoachSession, ToolError> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(storage)?;
        let session_event_id = format!("thinking-coach:{operation}");
        let existing_raw: Option<String> = tx
            .query_row(
                "SELECT json_extract(event,'$.payload') FROM teaching_trace
                 WHERE learning_workspace_id=?1 AND event_id=?2
                   AND json_extract(event,'$.kind')='thinking_coach_changed'",
                params![self.workspace_scope, &session_event_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?;
        if let Some(raw) = existing_raw {
            let previous: StoredCoachSession = serde_json::from_str(&raw).map_err(storage)?;
            if previous.id != value.id
                || previous.chat_session_id != value.chat_session_id
                || previous.source_id != value.source_id
            {
                return Err(invalid("教练操作标识已绑定至另一会话或来源"));
            }
            return Ok(previous);
        }

        let current_raw: Option<String> = tx
            .query_row(
                "SELECT json_extract(event,'$.payload') FROM teaching_trace
                 WHERE learning_workspace_id=?1
                   AND json_extract(event,'$.kind')='thinking_coach_changed'
                   AND json_extract(event,'$.binding.chat_session_id')=?2
                   AND json_extract(event,'$.binding.source_id')=?3
                 ORDER BY seq DESC LIMIT 1",
                params![self.workspace_scope, &value.chat_session_id, &value.source_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?;
        let current_rev = match current_raw {
            Some(raw) => serde_json::from_str::<StoredCoachSession>(&raw)
                .map_err(storage)?
                .revision,
            None => 0,
        };
        if current_rev != value.revision {
            return Err(coach_revision_conflict());
        }

        if let Some((ref entry, observed_text)) = pattern {
            if learner_corpus.is_empty() {
                entry.validate(observed_text)?;
            } else {
                entry.validate_against_corpus(learner_corpus)?;
            }
        }

        // Populate deterministic historical_occurrence_count on terminal reflection_log
        // from actual SQLite ThinkingPatternLog entries (+1 if recorded in this turn).
        if let Some(ref mut log) = value.reflection_log {
            let mut round_turn_ids: std::collections::BTreeSet<String> = value
                .visible_turn_ids
                .iter()
                .filter_map(|id| id.strip_prefix("coach-exchange:").map(str::to_owned))
                .collect();
            round_turn_ids.insert(operation.to_owned());

            let mut round_recorded_kind = None;
            if let Ok(mut stmt) = tx.prepare(
                "SELECT json_extract(event,'$.binding.turn_id'), json_extract(event,'$.payload.kind')
                 FROM teaching_trace
                 WHERE learning_workspace_id=?1
                   AND json_extract(event,'$.kind')='thinking_pattern_recorded'
                   AND json_extract(event,'$.binding.chat_session_id')=?2
                   AND json_extract(event,'$.binding.source_id')=?3
                 ORDER BY seq DESC",
            ) {
                if let Ok(rows) = stmt.query_map(
                    params![self.workspace_scope, &value.chat_session_id, &value.source_id],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                ) {
                    for row in rows.flatten() {
                        if round_turn_ids.contains(&row.0) {
                            round_recorded_kind = serde_json::from_value::<BottleneckKind>(
                                serde_json::Value::String(row.1),
                            )
                            .ok();
                            if round_recorded_kind.is_some() {
                                break;
                            }
                        }
                    }
                }
            }

            let target_kind = log
                .primary_bottleneck
                .or_else(|| pattern.as_ref().map(|(e, _)| e.kind))
                .or(value.active_bottleneck)
                .or(round_recorded_kind);
            if let Some(kind) = target_kind {
                let kind_str = serde_json::to_value(kind)
                    .ok()
                    .and_then(|v| v.as_str().map(str::to_owned))
                    .unwrap_or_default();
                let mut prior_other_rounds: i64 = 0;
                if let Ok(mut stmt) = tx.prepare(
                    "SELECT json_extract(event,'$.binding.turn_id') FROM teaching_trace
                     WHERE learning_workspace_id=?1
                       AND json_extract(event,'$.kind')='thinking_pattern_recorded'
                       AND json_extract(event,'$.binding.source_id')=?2
                       AND json_extract(event,'$.payload.kind')=?3",
                ) {
                    if let Ok(rows) = stmt.query_map(
                        params![self.workspace_scope, &value.source_id, kind_str],
                        |r| r.get::<_, String>(0),
                    ) {
                        for turn_id in rows.flatten() {
                            if !round_turn_ids.contains(&turn_id) {
                                prior_other_rounds += 1;
                            }
                        }
                    }
                }
                log.historical_occurrence_count = (prior_other_rounds + 1).max(1) as u32;
                log.primary_bottleneck = Some(kind);
            } else {
                log.historical_occurrence_count = 0;
            }
        }

        value.validate(learner_corpus, verified_unassisted_turn_text)?;

        let ex_id = format!("coach-exchange:{operation}");
        if !value.visible_turn_ids.iter().any(|id| id == &ex_id) {
            value.visible_turn_ids.push(ex_id.clone());
        }
        value.revision += 1;
        let binding = value.binding(operation);

        crate::teaching::append_in(
            &tx,
            &self.workspace_scope,
            &TeachingEvent {
                event_id: ex_id,
                binding: binding.clone(),
                kind: TeachingFact::ThinkingCoachExchange,
                causal_refs: vec![],
                payload: exchange_payload,
                occurred_at: now.into(),
            },
        )?;

        if let Some((entry, _)) = pattern {
            crate::teaching::append_in(
                &tx,
                &self.workspace_scope,
                &TeachingEvent {
                    event_id: format!("thinking-pattern:{operation}"),
                    binding: binding.clone(),
                    kind: TeachingFact::ThinkingPatternRecorded,
                    causal_refs: vec![],
                    payload: serde_json::to_value(&entry).map_err(storage)?,
                    occurred_at: now.into(),
                },
            )?;
        }

        crate::teaching::append_in(
            &tx,
            &self.workspace_scope,
            &TeachingEvent {
                event_id: session_event_id,
                binding,
                kind: TeachingFact::ThinkingCoachChanged,
                causal_refs: vec![],
                payload: serde_json::to_value(&value).map_err(storage)?,
                occurred_at: now.into(),
            },
        )?;

        tx.commit().map_err(storage)?;
        Ok(value)
    }

    pub fn record_thinking_pattern(
        &mut self,
        binding: &TeachingBinding,
        entry: ThinkingPatternEntry,
        observed_learner_text: &str,
        operation: &str,
        now: &str,
    ) -> Result<ThinkingPatternEntry, ToolError> {
        let event_id = format!("thinking-pattern:{operation}");
        let existing: Option<String> = self
            .connection
            .query_row(
                "SELECT json_extract(event,'$.payload') FROM teaching_trace
                 WHERE learning_workspace_id=?1 AND event_id=?2
                   AND json_extract(event,'$.kind')='thinking_pattern_recorded'",
                params![self.workspace_scope, &event_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(storage)?;
        if let Some(raw) = existing {
            let saved: ThinkingPatternEntry = serde_json::from_str(&raw).map_err(storage)?;
            if saved.pattern_id != entry.pattern_id || saved.turn_id != entry.turn_id {
                return Err(invalid("思维瓶颈记录操作标识已用于其他回合"));
            }
            return Ok(saved);
        }
        entry.validate(observed_learner_text)?;
        self.append_teaching(&TeachingEvent {
            event_id,
            binding: binding.clone(),
            kind: TeachingFact::ThinkingPatternRecorded,
            causal_refs: vec![],
            payload: serde_json::to_value(&entry).map_err(storage)?,
            occurred_at: now.into(),
        })?;
        Ok(entry)
    }

    pub fn thinking_patterns(
        &self,
        source_id: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ThinkingPatternEntry>, ToolError> {
        let mut stmt = self
            .connection
            .prepare(
                "SELECT json_extract(event,'$.payload') FROM teaching_trace
                 WHERE learning_workspace_id=?1
                   AND json_extract(event,'$.kind')='thinking_pattern_recorded'
                   AND (?2 IS NULL OR json_extract(event,'$.binding.source_id')=?2)
                 ORDER BY seq DESC LIMIT ?3",
            )
            .map_err(storage)?;
        let rows = stmt
            .query_map(
                params![self.workspace_scope, source_id, limit as i64],
                |row| row.get::<_, String>(0),
            )
            .map_err(storage)?;
        let mut out = Vec::new();
        for raw in rows {
            out.push(serde_json::from_str(&raw.map_err(storage)?).map_err(storage)?);
        }
        out.reverse();
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_store() -> (tempfile::TempDir, LearningStore) {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("learning.db");
        let store = LearningStore::open(&db, false)
            .unwrap()
            .with_workspace(Some("ws-opt"));
        (dir, store)
    }

    fn sample_complete_reflection_log(quote: &str) -> CoachReflectionLog {
        CoachReflectionLog {
            muscle_outcomes: vec![
                MuscleLogItem {
                    muscle: CoachMuscle::SyntaxDeconstruction,
                    outcome: MuscleStepOutcome::IndependentHit,
                    evidence_note: "未顺着打包大词站队，直接落到具体退出成本讨论。".into(),
                    learner_quote: None,
                },
                MuscleLogItem {
                    muscle: CoachMuscle::ImplementationLanding,
                    outcome: MuscleStepOutcome::CoachedRecovery,
                    evidence_note: "经反例碰撞后补齐了可迁移技能与健康损耗约束。".into(),
                    learner_quote: Some(quote.into()),
                },
                MuscleLogItem {
                    muscle: CoachMuscle::ScorekeepingFlip,
                    outcome: MuscleStepOutcome::IndependentHit,
                    evidence_note: "对比了签约当天帕累托改进与 5 年窗口议价权锁死两张记分牌。".into(),
                    learner_quote: Some(quote.into()),
                },
            ],
            primary_bottleneck: Some(BottleneckKind::RuleInterference),
            historical_occurrence_count: 1,
            next_training_focus: "使用跨领域类比前，先逐项核对时间窗口与资源折旧条件是否同构。".into(),
        }
    }

    #[test]
    fn conceals_author_argument_and_meta_labels_throughout_action_gear_until_reflection_gear() {
        let (_dir, mut store) = open_store();
        let mut session = StoredCoachSession::new(
            "coach-1",
            "chat-1",
            "justin-sun",
            "rev-1",
            Some(1),
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::CounterexampleHalt;
        session.active_bottleneck = Some(BottleneckKind::RuleInterference);
        session.task = Some(StoredMotherTaskSpec::ArgumentationArena {
            anchor_lids: vec!["40.2".into()],
            core_issue: "双方自愿签的低薪合同，是不是天然正当、没有剥削？".into(),
            concrete_starter_case: "附近可选岗位极少时，工人自愿签约低薪工厂。".into(),
            author_bare_argument: vec![
                "前提：自愿且不侵犯同等自由 -> 结论：利润来自交易而非剥削".into(),
            ],
        });
        let stance = "我觉得就像短跑前十米拼命就能赢马拉松一样，先忍受低薪就行。";
        session.learner_stance = Some(stance.into());
        session.counterexample = Some(CounterexampleProof {
            learner_claim_quote: "短跑前十米拼命就能赢马拉松".into(),
            satisfied_premises: vec!["自愿签约且前五年全力投入重复工序".into()],
            flawed_inference_kind: InferenceFlawKind::InvalidAnalogy,
            concrete_case: "五年后产线自动化，无迁移技能导致总收益倒挂".into(),
            math_witness: None,
            contradiction_exposed: "短跑冲刺策略在长周期折旧窗口下翻转".into(),
        });

        let saved = store
            .save_coach_session(session, &[stance], None, "op-mid-battle", "2026-12-07T12:00:00Z")
            .unwrap();
        let action_view = saved.to_view("rev-1", Some(1));
        assert!(
            action_view.active_bottleneck.is_none(),
            "Action Gear must hide meta-diagnostic bottleneck pills"
        );
        assert!(
            action_view.counterexample_verify.is_some(),
            "Action Gear keeps compact premise-check drawer during CounterexampleHalt"
        );
        match &action_view.task {
            Some(MotherTaskView::ArgumentationArena {
                revealed_author_argument,
                ..
            }) => assert!(
                revealed_author_argument.is_none(),
                "author bare argument MUST remain concealed during Action Gear counterexample fixing"
            ),
            other => panic!("unexpected view: {other:?}"),
        }

        // Entering terminal Reflection Gear unlocks author argument, reflection log & bottleneck!
        let final_turn = "如果把时间窗口拉到 5 年且技能不可迁移，签约当天的自愿改善会翻转成议价锁死。";
        let mut completed = saved.clone();
        completed.status = CoachSessionStatus::IndependentComplete;
        completed.completion_quote = Some("时间窗口拉到 5 年且技能不可迁移".into());
        completed.completion_reason = Some("补齐类比成立前提并切出 5 年截取窗口翻转边界".into());
        completed.reflection_log = Some(sample_complete_reflection_log("时间窗口拉到 5 年"));
        let terminal = store
            .save_coach_session(
                completed,
                &[stance, final_turn],
                Some(final_turn),
                "op-finish",
                "2026-12-07T12:02:00Z",
            )
            .unwrap();
        let reflection_view = terminal.to_view("rev-1", Some(1));
        assert_eq!(
            reflection_view.active_bottleneck,
            Some(BottleneckKind::RuleInterference)
        );
        assert!(reflection_view.reflection_log.is_some());
        match reflection_view.task {
            Some(MotherTaskView::ArgumentationArena {
                revealed_author_argument: Some(args),
                ..
            }) => assert_eq!(args.len(), 1),
            other => panic!("expected revealed author argument in Reflection Gear, got {other:?}"),
        }
    }

    #[test]
    fn enforces_four_slot_scratchpad_limit_and_legacy_pinned_fallback() {
        let mut session = StoredCoachSession::new(
            "coach-slot",
            "chat-slot",
            "ai-infra",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::ExecutingTask;
        session.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["3.6.3.14".into()],
            prompt: "买 160GB 双倍算力新卡（带宽不变），单步生成能快一倍吗？".into(),
            frozen_criteria: vec!["读下界 20.9ms 远大于算下界 0.14ms".into()],
        });

        // 5 scratchpad slots -> deterministically rejected!
        session.scratchpad_slots = (1..=5)
            .map(|i| ScratchpadSlot {
                label: format!("槽位{i}"),
                compact_value: format!("值{i}"),
            })
            .collect();
        assert_eq!(
            session.validate(&[], None).unwrap_err().error_code,
            "COACH_SCRATCHPAD_OVERFLOW"
        );

        // Overlong sentence stuffed into a single slot -> deterministically rejected!
        session.scratchpad_slots = vec![ScratchpadSlot {
            label: "单步读取时间下界结论".into(),
            compact_value: "纯权重读取时间下界等于七十除以三千三百五十约等于二十点九零毫秒所以与显存容量完全无关".into(),
        }];
        assert_eq!(
            session.validate(&[], None).unwrap_err().error_code,
            "COACH_SCRATCHPAD_OVERFLOW"
        );

        // Legacy ADR-0199 JSON payload with 6 pinned_intermediates deserializes cleanly and truncates to 4 slots in view!
        session.scratchpad_slots.clear();
        session.pinned_intermediates = (1..=6).map(|i| format!("旧版长中间结论条目第 {i} 条")).collect();
        session.validate(&[], None).unwrap();
        let view = session.to_view("rev-1", None);
        assert_eq!(view.scratchpad_slots.len(), 4);
    }

    #[test]
    fn enforces_anti_strawman_scorekeeping_gate_and_reflection_smoothing() {
        let (_dir, mut store) = open_store();
        let mut session = StoredCoachSession::new(
            "coach-opt",
            "chat-opt",
            "optimization",
            "rev-opt",
            None,
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::ExecutingTask;
        session.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["13.1".into()],
            prompt: "局部极小点是否一定无条件存在 KKT 乘子？".into(),
            frozen_criteria: vec!["需 LICQ/Slater，且需区分必要条件与凸规划充分条件记分牌".into()],
        });
        let session = store
            .save_coach_session(session, &[], None, "op-init", "t0")
            .unwrap();

        let learner_turn = "只要 x* 是局部极小点，就一定存在 KKT 乘子；另外换到凸问题上 KKT 记分牌变成充分条件。";

        // 1. Strawman counterexample with empty satisfied_premises MUST be rejected.
        let mut bad_ce = session.clone();
        bad_ce.status = CoachSessionStatus::CounterexampleHalt;
        bad_ce.counterexample = Some(CounterexampleProof {
            learner_claim_quote: "只要 x* 是局部极小点，就一定存在 KKT 乘子".into(),
            satisfied_premises: vec![],
            flawed_inference_kind: InferenceFlawKind::MissingCondition,
            concrete_case: "min x s.t. x^2 <= 0".into(),
            math_witness: Some("1 + lambda * 0 = 1 != 0".into()),
            contradiction_exposed: "无乘子".into(),
        });
        assert_eq!(
            store
                .save_coach_session(bad_ce, &[learner_turn], None, "op-bad-ce", "t1")
                .unwrap_err()
                .error_code,
            "COACH_COUNTEREXAMPLE_STRAWMAN_REJECTED"
        );

        // 2. ScorekeepingChallenge without ScorekeepingProbe MUST be rejected.
        let mut missing_probe = session.clone();
        missing_probe.status = CoachSessionStatus::ScorekeepingChallenge;
        assert_eq!(
            store
                .save_coach_session(missing_probe, &[learner_turn], None, "op-no-probe", "t1")
                .unwrap_err()
                .error_code,
            "COACH_SCOREKEEPING_PROBE_REQUIRED"
        );

        // 3. IndependentComplete where Muscle 3 (ScorekeepingFlip) was NotTriggered MUST be rejected!
        let mut skipped_m3 = session.clone();
        skipped_m3.status = CoachSessionStatus::IndependentComplete;
        skipped_m3.completion_quote = Some("存在 KKT 乘子".into());
        skipped_m3.completion_reason = Some("仅答对一阶式".into());
        skipped_m3.reflection_log = Some(CoachReflectionLog {
            muscle_outcomes: vec![
                MuscleLogItem {
                    muscle: CoachMuscle::SyntaxDeconstruction,
                    outcome: MuscleStepOutcome::IndependentHit,
                    evidence_note: "直接审题".into(),
                    learner_quote: None,
                },
                MuscleLogItem {
                    muscle: CoachMuscle::ImplementationLanding,
                    outcome: MuscleStepOutcome::IndependentHit,
                    evidence_note: "算出驻点".into(),
                    learner_quote: None,
                },
                MuscleLogItem {
                    muscle: CoachMuscle::ScorekeepingFlip,
                    outcome: MuscleStepOutcome::NotTriggered,
                    evidence_note: "未检验翻转边界".into(),
                    learner_quote: None,
                },
            ],
            primary_bottleneck: None,
            historical_occurrence_count: 0,
            next_training_focus: "补检验记分牌翻转条件".into(),
        });
        assert_eq!(
            store
                .save_coach_session(
                    skipped_m3,
                    &[learner_turn],
                    Some(learner_turn),
                    "op-skip-m3",
                    "t1"
                )
                .unwrap_err()
                .error_code,
            "COACH_SCOREKEEPING_NOT_EXERCISED"
        );

        // 4. Record one prior RuleInterference pattern, then commit a terminal turn with another
        // RuleInterference -> deterministic historical_occurrence_count MUST equal 2!
        let binding = session.binding("turn-prior");
        store
            .record_thinking_pattern(
                &binding,
                ThinkingPatternEntry {
                    pattern_id: "pat-prior".into(),
                    kind: BottleneckKind::RuleInterference,
                    description: "前序章节漏检约束品性".into(),
                    chat_session_id: "chat-opt".into(),
                    turn_id: "turn-prior".into(),
                    learner_quote: "一定存在 KKT 乘子".into(),
                    source_id: "optimization".into(),
                    occurred_at: "t0".into(),
                },
                learner_turn,
                "op-prior-pat",
                "t0",
            )
            .unwrap();

        let mut valid_complete = session.clone();
        valid_complete.status = CoachSessionStatus::IndependentComplete;
        valid_complete.completion_quote = Some("换到凸问题上 KKT 记分牌变成充分条件".into());
        valid_complete.completion_reason = Some("完整覆盖实现条件与记分牌翻转".into());
        valid_complete.reflection_log = Some(sample_complete_reflection_log("一定存在 KKT 乘子"));
        let committed = store
            .commit_coach_turn(
                valid_complete,
                serde_json::json!({"user": learner_turn, "answer": "收官", "status": "independent_complete"}),
                Some((
                    ThinkingPatternEntry {
                        pattern_id: "pat-cur".into(),
                        kind: BottleneckKind::RuleInterference,
                        description: "本轮首句漏检 LICQ".into(),
                        chat_session_id: "chat-opt".into(),
                        turn_id: "turn-cur".into(),
                        learner_quote: "只要 x* 是局部极小点，就一定存在 KKT 乘子".into(),
                        source_id: "optimization".into(),
                        occurred_at: "t2".into(),
                    },
                    learner_turn,
                )),
                &[learner_turn],
                Some(learner_turn),
                "op-commit-win",
                "t2",
            )
            .unwrap();
        assert_eq!(
            committed
                .reflection_log
                .as_ref()
                .unwrap()
                .historical_occurrence_count,
            2,
            "SQLite pattern smoothing must count 1 prior + 1 current = 2 recurring occurrences"
        );
    }

    #[test]
    fn blocks_fake_independent_completion_allows_assisted_complete_and_graduates_rapid_drill() {
        let (_dir, mut store) = open_store();
        let mut session = StoredCoachSession::new(
            "coach-drill",
            "chat-2",
            "optimization",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        session.status = CoachSessionStatus::RapidDrill;
        session.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["13.2".into()],
            prompt: "带 g_i(x) >= 0 约束时拉格朗日函数乘子项符号怎么定？".into(),
            frozen_criteria: vec!["使用减号 f(x) - sum lambda_i g_i(x)，lambda_i >= 0".into()],
        });
        let mut drill = RapidDrillState {
            sub_skill_focus: "不等号方向与乘子正负号".into(),
            representation_lock: "给定 min f(x) 与不等式约束，答 -lambda*g 或 +lambda*g".into(),
            target_streak: 3,
            current_streak: 0,
            total_attempts: 0,
            current_prompt: "min f(x) s.t. x_1 - 2 >= 0".into(),
        };
        assert_eq!(drill.record_attempt(true, Some("min f(x) s.t. 5 - x_2 >= 0".into())), DrillTransition::Continue);
        assert_eq!(drill.record_attempt(false, Some("min f(x) s.t. x_1 + x_2 <= 1".into())), DrillTransition::Continue);
        assert_eq!(drill.record_attempt(true, Some("min f(x) s.t. 2x_1 >= 3".into())), DrillTransition::Continue);
        assert_eq!(drill.record_attempt(true, Some("min f(x) s.t. x_2 <= 0".into())), DrillTransition::Continue);
        assert_eq!(drill.record_attempt(true, None), DrillTransition::GraduatedToMotherTask);

        session.rapid_drill = Some(drill);
        let saved = store
            .save_coach_session(session, &[], None, "op-drill", "t0")
            .unwrap();

        let turn = "因为满足 LICQ 且换到最大化问题时乘子符号翻转";
        let mut fake_indep = saved.clone();
        fake_indep.assisted = true;
        fake_indep.status = CoachSessionStatus::IndependentComplete;
        fake_indep.completion_quote = Some("乘子符号翻转".into());
        fake_indep.completion_reason = Some("已回答".into());
        fake_indep.reflection_log = Some(sample_complete_reflection_log("乘子符号翻转"));
        assert_eq!(
            store
                .save_coach_session(fake_indep, &[turn], Some(turn), "op-fake-complete", "t1")
                .unwrap_err()
                .error_code,
            "COACH_COMPLETION_ASSISTED"
        );

        // Honest AssistedComplete succeeds and allows zero-LLM self-attribution in Reflection Gear!
        let mut honest_assisted = saved.clone();
        honest_assisted.assisted = true;
        honest_assisted.status = CoachSessionStatus::AssistedComplete;
        honest_assisted.reflection_log = Some(sample_complete_reflection_log("乘子符号翻转"));
        let finished = store
            .save_coach_session(honest_assisted, &[turn], None, "op-assisted-done", "t1")
            .unwrap();
        let mut with_attr = finished.clone();
        with_attr.self_attribution = Some(SelfAttributionChoice::MissedImplementation);
        let saved_attr = store
            .save_coach_session(with_attr, &[turn], None, "op-self-attr", "t2")
            .unwrap();
        assert_eq!(
            saved_attr.to_view("rev-1", None).self_attribution,
            Some(SelfAttributionChoice::MissedImplementation)
        );
    }

    #[test]
    fn clean_pass_after_clear_round_does_not_inherit_prior_round_bottleneck_and_counts_unrecorded_repeat() {
        let (_dir, mut store) = open_store();
        let mut round1 = StoredCoachSession::new(
            "coach-r1",
            "chat-same",
            "ai-infra",
            "rev-1",
            None,
            ReadingInteractionMode::Coach,
        );
        round1.status = CoachSessionStatus::ExecutingTask;
        round1.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["3.6.3.14".into()],
            prompt: "算力翻倍能否压到 10ms？".into(),
            frozen_criteria: vec!["读取下界 20.90ms".into()],
        });
        let r1_saved = store
            .save_coach_session(round1, &[], None, "op-r1-init", "t0")
            .unwrap();
        let t1 = "显存扩到 160GB 延迟就会减半";
        let mut r1_halt = r1_saved.clone();
        r1_halt.status = CoachSessionStatus::CounterexampleHalt;
        r1_halt.active_bottleneck = Some(BottleneckKind::RuleInterference);
        r1_halt.counterexample = Some(CounterexampleProof {
            learner_claim_quote: t1.into(),
            satisfied_premises: vec!["70GB 权重，3350GB/s 带宽".into()],
            flawed_inference_kind: InferenceFlawKind::MissingCondition,
            concrete_case: "160GB 下读取仍需 20.90ms".into(),
            math_witness: Some("70/3350 = 20.90 != 10.45".into()),
            contradiction_exposed: "下界未变".into(),
        });
        let r1_after = store
            .commit_coach_turn(
                r1_halt,
                serde_json::json!({"user": t1, "answer": "反例", "status": "counterexample_halt"}),
                Some((
                    ThinkingPatternEntry {
                        pattern_id: "pat-r1".into(),
                        kind: BottleneckKind::RuleInterference,
                        description: "混淆容量与带宽".into(),
                        chat_session_id: "chat-same".into(),
                        turn_id: "op-r1-turn1".into(),
                        learner_quote: t1.into(),
                        source_id: "ai-infra".into(),
                        occurred_at: "t1".into(),
                    },
                    t1,
                )),
                &[t1],
                Some(t1),
                "op-r1-turn1",
                "t1",
            )
            .unwrap();

        // Start Round 2 via clear_round() in the SAME chat_session_id -> 100% clean pass!
        let mut round2 = r1_after.clone();
        round2.clear_round();
        round2.status = CoachSessionStatus::IndependentComplete;
        round2.task = Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["3.6.3.15".into()],
            prompt: "位宽减半能否压到 10.45ms？".into(),
            frozen_criteria: vec!["35/3350 ≈ 10.45ms".into()],
        });
        let t2 = "位宽减半后单步下界降到 10.45ms，换到精度敏感记分牌时低位宽量化损失翻转结论";
        round2.completion_quote = Some("精度敏感记分牌时低位宽量化损失翻转结论".into());
        round2.completion_reason = Some("一次走通".into());
        let mut clean_log = sample_complete_reflection_log("精度敏感记分牌");
        clean_log.primary_bottleneck = None;
        round2.reflection_log = Some(clean_log);
        let r2_committed = store
            .commit_coach_turn(
                round2,
                serde_json::json!({"user": t2, "answer": "收官", "status": "independent_complete"}),
                None,
                &[t2],
                Some(t2),
                "op-r2-clean",
                "t2",
            )
            .unwrap();
        let r2_log = r2_committed.reflection_log.as_ref().unwrap();
        assert_eq!(r2_log.primary_bottleneck, None, "Clean pass must not inherit Round 1 bottleneck");
        assert_eq!(r2_log.historical_occurrence_count, 0);

        // Round 3 hits RuleInterference in reflection_log WITHOUT emitting pattern_to_record -> count MUST be 2!
        let mut round3 = r2_committed.clone();
        round3.clear_round();
        round3.status = CoachSessionStatus::IndependentComplete;
        round3.task = round1_task_stub();
        round3.completion_quote = Some("精度敏感记分牌时低位宽量化损失翻转结论".into());
        round3.completion_reason = Some("追问后补齐".into());
        round3.reflection_log = Some(sample_complete_reflection_log("精度敏感记分牌"));
        let r3_committed = store
            .commit_coach_turn(
                round3,
                serde_json::json!({"user": t2, "answer": "收官", "status": "independent_complete"}),
                None,
                &[t2],
                Some(t2),
                "op-r3-repeat",
                "t3",
            )
            .unwrap();
        assert_eq!(
            r3_committed.reflection_log.unwrap().historical_occurrence_count,
            2
        );
    }

    fn round1_task_stub() -> Option<StoredMotherTaskSpec> {
        Some(StoredMotherTaskSpec::QuantitativeChallenge {
            anchor_lids: vec!["3.6.3.14".into()],
            prompt: "算力翻倍能否压到 10ms？".into(),
            frozen_criteria: vec!["读取下界 20.90ms".into()],
        })
    }
}
