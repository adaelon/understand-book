//! Host-owned synchronous 4-slot / 4-muscle Thinking Coach endpoints (`ADR-0199`, `ADR-0200`).
//! `/tutor/thinking-coach` handles deterministic mode switching, readiness, draft,
//! pause/resume, stop-loss with deterministic reflection log, and zero-LLM reflection
//! self-attribution; `/tutor/coach-step` executes foreground model decisions outside
//! cloud user locks with full spend & optimistic-concurrency safety.
use super::*;
use memory::thinking_coach::{
    coach_error, coach_revision_conflict, CoachSessionStatus, ReadingInteractionMode,
    SelfAttributionChoice, StoredCoachSession, StoredMotherTaskSpec, ThinkingPatternEntry,
};
use read_tools::coach_readiness::{CoachChallengeReadiness, CoachChallengeTrack};
use runtime::{
    response_language::ResponseLanguage,
    thinking_coach::{execute_coach_turn, execute_design_book_task, CoachTurnInput},
    ModelAdapter,
};

fn store(state: &PrivateBookContext<'_>) -> Result<memory::learning::LearningStore, ToolError> {
    state
        .user
        .learning_store_for_source(state.learning_workspace_id, &state.book.base.book_id)
}

fn resolve_chat_key(state: &PrivateBookContext<'_>, requested: Option<&str>) -> Result<String, ToolError> {
    let raw = requested
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(state.selected_chat)
        .unwrap_or("default");
    if raw == "default" || raw.starts_with("coach:") {
        return Ok(format!("coach:{}", state.book.base.book_id));
    }
    if let Some(session) = state.user.agent_history.sessions.iter().find(|s| s.id == raw) {
        if !session.matches_scope(state.learning_workspace_id, &state.book.base.book_id) {
            return Err(invalid("请回到当前书籍或学习工作区的原对话"));
        }
        return Ok(raw.to_owned());
    }
    Ok(raw.to_owned())
}

fn requested_anchors(input: &Value) -> Vec<String> {
    let mut lids: Vec<String> = input["anchor_lids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if lids.is_empty() {
        if let Some(lid) = input["top_lid"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
            lids.push(lid.to_owned());
        }
    }
    lids
}

fn parse_now_ms(now: &str, input: &Value) -> Option<i64> {
    if let Some(ms) = input["timestamp_ms"].as_i64() {
        return Some(ms);
    }
    if let Ok(raw) = now.parse::<i64>() {
        return Some(if raw < 10_000_000_000 { raw * 1_000 } else { raw });
    }
    time::OffsetDateTime::parse(now, &time::format_description::well_known::Rfc3339)
        .ok()
        .map(|dt| (dt.unix_timestamp_nanos() / 1_000_000) as i64)
}

fn load_messages(
    store: &memory::learning::LearningStore,
    session: &StoredCoachSession,
) -> Result<Vec<Value>, ToolError> {
    let mut items = Vec::with_capacity(session.visible_turn_ids.len());
    for event_id in &session.visible_turn_ids {
        if let Ok(ev) = store.teaching_event(event_id) {
            items.push(json!({
                "id": ev.event_id,
                "user": ev.payload["user"],
                "answer": ev.payload["answer"],
                "explain_direct": ev.payload["explain_direct"].as_bool().unwrap_or(false),
                "scaffold_first_step": ev.payload["scaffold_first_step"].as_bool().unwrap_or(false),
                "status": ev.payload["status"],
            }));
        }
    }
    Ok(items)
}

fn collect_session_learner_corpus(
    store: &memory::learning::LearningStore,
    session: &StoredCoachSession,
) -> Result<Vec<String>, ToolError> {
    let msgs = load_messages(store, session)?;
    let mut corpus: Vec<String> = msgs
        .iter()
        .filter_map(|m| m["user"].as_str().map(str::to_owned))
        .filter(|s| !s.trim().is_empty())
        .collect();
    if let Some(stance) = &session.learner_stance {
        if !stance.trim().is_empty() && !corpus.iter().any(|c| c == stance) {
            corpus.push(stance.clone());
        }
    }
    if let Some(quote) = &session.completion_quote {
        if !quote.trim().is_empty() && !corpus.iter().any(|c| c.contains(quote.as_str())) {
            corpus.push(quote.clone());
        }
    }
    Ok(corpus)
}

fn state_envelope(
    state: &PrivateBookContext<'_>,
    store: &memory::learning::LearningStore,
    saved: Option<&StoredCoachSession>,
    anchors: &[String],
) -> Result<Value, ToolError> {
    let readiness = state.book.coach_challenge_readiness(anchors)?;
    let goal_rev = store.state()?.workspace_goal_revision;
    let view = saved.map(|s| s.to_view(state.book.source_fingerprint(), goal_rev));
    let messages = match saved {
        Some(s) => load_messages(store, s)?,
        None => vec![],
    };
    let patterns = store.thinking_patterns(Some(&state.book.base.book_id), 12)?;
    Ok(json!({
        "session": view,
        "messages": messages,
        "readiness": readiness,
        "patterns": patterns,
    }))
}

pub(super) fn route(
    state: &PrivateBookContext<'_>,
    input: &Value,
    now: &str,
) -> Result<Value, ToolError> {
    let anchors = requested_anchors(input);
    let action = input["action"].as_str().unwrap_or("state");
    if action == "readiness" {
        return Ok(json!(state.book.coach_challenge_readiness(&anchors)?));
    }
    let chat = resolve_chat_key(state, input["chat_session_id"].as_str())?;
    let mut store = store(state)?;
    let previous = store.coach_session(&chat, &state.book.base.book_id)?;
    if action == "state" {
        return state_envelope(state, &store, previous.as_ref(), &anchors);
    }

    let operation = input["operation_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("缺少教练操作标识 operation_id"))?;
    if let Some(replayed) = store.coach_session_operation(operation)? {
        if replayed.chat_session_id != chat || replayed.source_id != state.book.base.book_id {
            return Err(invalid("教练操作标识已绑定至其他对话或书籍"));
        }
        return state_envelope(state, &store, Some(&replayed), &anchors);
    }

    let expected_revision = input["revision"].as_u64().unwrap_or(0) as u32;
    if previous.as_ref().map_or(0, |s| s.revision) != expected_revision {
        return Err(coach_revision_conflict());
    }
    let goal_rev = store.state()?.workspace_goal_revision;
    let is_en = matches!(
        serde_json::from_value::<ResponseLanguage>(
            input.get("locale").cloned().unwrap_or_else(|| json!("zh-CN"))
        ),
        Ok(ResponseLanguage::English)
    );

    let mut current = match previous {
        Some(mut saved) => {
            if saved.source_revision != state.book.source_fingerprint()
                || saved.goal_revision != goal_rev
            {
                let mut fresh = StoredCoachSession::new(
                    format!("coach-{}", operation),
                    chat.clone(),
                    state.book.base.book_id.clone(),
                    state.book.source_fingerprint(),
                    goal_rev,
                    saved.mode,
                );
                fresh.revision = saved.revision;
                saved = fresh;
            }
            saved
        }
        None => StoredCoachSession::new(
            format!("coach-{}", operation),
            chat.clone(),
            state.book.base.book_id.clone(),
            state.book.source_fingerprint(),
            goal_rev,
            ReadingInteractionMode::Answer,
        ),
    };

    match action {
        "set_mode" => {
            let mode: ReadingInteractionMode = serde_json::from_value(input["mode"].clone())
                .map_err(|_| invalid("无效的阅读/教练挡位"))?;
            current.set_mode(mode);
            if mode == ReadingInteractionMode::Coach
                && (current.is_terminal() || current.status == CoachSessionStatus::Ended)
            {
                current.clear_round();
            }
        }
        "reset_task" => {
            current.mode = ReadingInteractionMode::Coach;
            current.clear_round();
        }
        "pause" => {
            if current.task.is_some() && !current.is_terminal() {
                current.status = CoachSessionStatus::Paused;
            }
        }
        "resume" => {
            if current.task.is_none()
                || current.is_terminal()
                || current.status == CoachSessionStatus::Ended
            {
                return Err(invalid("当前没有可恢复的未结训练任务，请新开母任务"));
            }
            current.mode = ReadingInteractionMode::Coach;
            current.status = if current.rapid_drill.is_some() {
                CoachSessionStatus::RapidDrill
            } else if current.scorekeeping_probe.is_some() {
                CoachSessionStatus::ScorekeepingChallenge
            } else if current.counterexample.is_some() {
                CoachSessionStatus::CounterexampleHalt
            } else if current.deconstruction.is_some() {
                CoachSessionStatus::DeconstructingQuestion
            } else {
                CoachSessionStatus::ExecutingTask
            };
        }
        "abort" => {
            current.status = CoachSessionStatus::AbortedOrDeferred;
            current.halted_or_aborted = true;
            current.rapid_drill = None;
            let hist_count = match current.active_bottleneck {
                Some(kind) => store
                    .thinking_pattern_kind_count(&state.book.base.book_id, kind)?
                    .max(1),
                None => 0,
            };
            current.reflection_log = Some(current.synthesize_host_stop_reflection_log(hist_count, is_en));
        }
        "submit_reflection" => {
            if !current.is_terminal() {
                return Err(coach_error(
                    "COACH_REFLECTION_NOT_READY",
                    "validation",
                    "当前训练回合尚未进入收官反思挡。",
                ));
            }
            let choice: SelfAttributionChoice = serde_json::from_value(input["choice"].clone())
                .map_err(|_| invalid("无效的反思体感自归因选项"))?;
            current.self_attribution = Some(choice);
        }
        "draft" => {
            current.draft = input["draft"].as_str().unwrap_or("").to_owned();
        }
        other => return Err(invalid(format!("不支持的教练控制动作: {other}"))),
    }

    let corpus_owned = collect_session_learner_corpus(&store, &current)?;
    let corpus_refs: Vec<&str> = corpus_owned.iter().map(String::as_str).collect();
    let unassisted_quote = (current.status == CoachSessionStatus::IndependentComplete)
        .then(|| current.completion_quote.as_deref())
        .flatten()
        .map(str::to_owned);
    let saved = store.save_coach_session(
        current,
        &corpus_refs,
        unassisted_quote.as_deref(),
        operation,
        now,
    )?;
    state_envelope(state, &store, Some(&saved), &anchors)
}

pub(crate) enum CoachWork {
    Cached(Value),
    Thrashed {
        operation: String,
        anchors: Vec<String>,
        session: StoredCoachSession,
        learner_input: String,
        locale: ResponseLanguage,
    },
    DesignBookTask {
        operation: String,
        anchors: Vec<String>,
        track: &'static str,
        heading: Option<String>,
        passages: Vec<Value>,
        response_language: String,
        base_session: StoredCoachSession,
    },
    EvaluateTurn {
        chat: String,
        operation: String,
        anchors: Vec<String>,
        turn_input: CoachTurnInput,
    },
}

enum CoachExecutionResult {
    Cached(Value),
    Thrashed,
    Designed {
        task: StoredMotherTaskSpec,
        coach_reply: String,
    },
    Evaluated {
        next_session: StoredCoachSession,
        coach_reply: String,
        recorded_pattern: Option<runtime::thinking_coach::CoachPatternDraft>,
    },
}

fn collect_bounded_passages(book: &Book, anchors: &[String]) -> Result<Vec<Value>, ToolError> {
    let resolved = if anchors.is_empty() {
        match book.coach_challenge_readiness(&[])?.decision {
            CoachChallengeTrack::QuantitativeChallenge { anchor_lids, .. }
            | CoachChallengeTrack::ArgumentationArena { anchor_lids, .. } => anchor_lids,
            CoachChallengeTrack::Unavailable { .. } => vec![],
        }
    } else {
        anchors.to_vec()
    };
    if resolved.is_empty() {
        return Ok(vec![]);
    }
    let evidence = book.teach_back_evidence(&resolved)?;
    Ok(evidence
        .passages
        .into_iter()
        .take(6)
        .map(|p| {
            let text: String = p.text.chars().take(2_400).collect();
            json!({ "lid": p.lid, "text": text })
        })
        .collect())
}

fn collect_external_case_passages(
    book: &Book,
    query: &str,
    fallback_anchors: &[String],
) -> Result<(Vec<Value>, Vec<String>), ToolError> {
    let mut passages = Vec::new();
    let mut seen_lids = std::collections::BTreeSet::new();
    let bounded_query: String = query.trim().chars().take(2_000).collect();
    if !bounded_query.is_empty() {
        if let Ok(ranked) = book.search_ranked(&bounded_query, None, 6) {
            for hit in ranked.hits {
                if seen_lids.insert(hit.start_lid.clone()) {
                    let heading = hit
                        .heading_path
                        .iter()
                        .map(|h| h.title.trim())
                        .filter(|t| !t.is_empty())
                        .collect::<Vec<_>>()
                        .join(" / ");
                    let excerpt: String = hit.excerpt.chars().take(1_800).collect();
                    passages.push(json!({
                        "lid": hit.start_lid,
                        "heading": heading,
                        "text": excerpt,
                    }));
                    if passages.len() >= 5 {
                        break;
                    }
                }
            }
        }
    }
    if passages.len() < 6 {
        if let Ok(anchor_passages) = collect_bounded_passages(book, fallback_anchors) {
            for p in anchor_passages {
                if let Some(lid) = p["lid"].as_str().map(str::to_owned) {
                    if seen_lids.insert(lid) {
                        passages.push(p);
                        if passages.len() >= 7 {
                            break;
                        }
                    }
                }
            }
        }
    }
    let lids: Vec<String> = passages
        .iter()
        .filter_map(|p| p["lid"].as_str().map(str::to_owned))
        .collect();
    Ok((passages, lids))
}

impl CoachWork {
    pub(crate) fn prepare(
        state: &PrivateBookContext<'_>,
        input: &Value,
        now: &str,
    ) -> Result<Self, ToolError> {
        let anchors = requested_anchors(input);
        let chat = resolve_chat_key(state, input["chat_session_id"].as_str())?;
        let operation = input["operation_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| invalid("缺少教练回合 operation_id"))?
            .to_owned();
        let locale = serde_json::from_value::<ResponseLanguage>(
            input
                .get("locale")
                .cloned()
                .unwrap_or_else(|| json!("zh-CN")),
        )
        .unwrap_or(ResponseLanguage::SimplifiedChinese);
        let response_language = match locale {
            ResponseLanguage::English => "English",
            ResponseLanguage::SimplifiedChinese => {
                "Simplified Chinese (natural spoken Chinese, active voice, zero rubric labels)"
            }
        }
        .to_owned();

        let store = store(state)?;
        if let Some(replayed) = store.coach_session_operation(&operation)? {
            if replayed.chat_session_id != chat || replayed.source_id != state.book.base.book_id {
                return Err(invalid("教练回合 operation_id 已绑定至其他对话"));
            }
            return Ok(Self::Cached(state_envelope(
                state,
                &store,
                Some(&replayed),
                &anchors,
            )?));
        }

        let previous = store.coach_session(&chat, &state.book.base.book_id)?;
        let expected_revision = input["revision"].as_u64().unwrap_or(0) as u32;
        if previous.as_ref().map_or(0, |s| s.revision) != expected_revision {
            return Err(coach_revision_conflict());
        }
        let goal_rev = store.state()?.workspace_goal_revision;

        let mut base = match previous {
            Some(saved)
                if saved.source_revision == state.book.source_fingerprint()
                    && saved.goal_revision == goal_rev =>
            {
                saved
            }
            Some(old) => {
                let mut fresh = StoredCoachSession::new(
                    format!("coach-{}", operation),
                    chat.clone(),
                    state.book.base.book_id.clone(),
                    state.book.source_fingerprint(),
                    goal_rev,
                    ReadingInteractionMode::Coach,
                );
                fresh.revision = old.revision;
                fresh
            }
            None => StoredCoachSession::new(
                format!("coach-{}", operation),
                chat.clone(),
                state.book.base.book_id.clone(),
                state.book.source_fingerprint(),
                goal_rev,
                ReadingInteractionMode::Coach,
            ),
        };
        base.mode = ReadingInteractionMode::Coach;

        let step_kind = input["step_kind"].as_str().unwrap_or("respond");
        match step_kind {
            "start_book_challenge" => {
                let readiness: CoachChallengeReadiness =
                    state.book.coach_challenge_readiness(&anchors)?;
                let (track, resolved_lids, heading) = match readiness.decision {
                    CoachChallengeTrack::QuantitativeChallenge {
                        anchor_lids,
                        heading,
                        ..
                    } => ("quantitative_challenge", anchor_lids, heading),
                    CoachChallengeTrack::ArgumentationArena {
                        anchor_lids,
                        heading,
                        ..
                    } => ("argumentation_arena", anchor_lids, heading),
                    CoachChallengeTrack::Unavailable { reason } => {
                        return Err(coach_error(
                            "COACH_CHALLENGE_UNAVAILABLE",
                            "validation",
                            reason,
                        ));
                    }
                };
                let passages = collect_bounded_passages(state.book, &resolved_lids)?;
                base.clear_round();
                base.status = CoachSessionStatus::ExecutingTask;
                Ok(Self::DesignBookTask {
                    operation,
                    anchors: resolved_lids,
                    track,
                    heading,
                    passages,
                    response_language,
                    base_session: base,
                })
            }
            "start_external_case" => {
                let statement = input["text"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| invalid("请先说一下或写下你手头的具体真问题"))?
                    .to_owned();
                let (passages, candidate_lids) =
                    collect_external_case_passages(state.book, &statement, &anchors)?;
                base.clear_round();
                base.status = CoachSessionStatus::ExecutingTask;
                base.task = Some(StoredMotherTaskSpec::ExternalCase {
                    initial_statement: statement.clone(),
                    reported_constraints: vec![],
                    candidate_book_lids: candidate_lids,
                });
                base.learner_stance = Some(statement.clone());
                let prior_patterns = store.thinking_patterns(Some(&state.book.base.book_id), 8)?;
                Ok(Self::EvaluateTurn {
                    chat,
                    operation,
                    anchors,
                    turn_input: CoachTurnInput {
                        session: base,
                        learner_input: statement,
                        learner_history: vec![],
                        dialogue_history: vec![],
                        explain_direct: false,
                        scaffold_first_step: false,
                        passages,
                        prior_patterns,
                        response_language,
                    },
                })
            }
            "respond" | "explain_direct" | "scaffold_first_step" => {
                if base.task.is_none() {
                    return Err(coach_error(
                        "COACH_TASK_MISSING",
                        "validation",
                        "请先选择「本章实战试刀」或输入「手头真问题」开始。",
                    ));
                }
                if base.is_terminal() || base.status == CoachSessionStatus::Ended {
                    return Err(coach_error(
                        "COACH_SESSION_TERMINAL",
                        "validation",
                        "当前实战任务已结束，请新开试刀后再继续。",
                    ));
                }
                let explain_direct = step_kind == "explain_direct";
                let scaffold_first_step = step_kind == "scaffold_first_step";
                let learner_input = if scaffold_first_step {
                    let default_scaffold = match locale {
                        ResponseLanguage::English => {
                            "Give me only the first small entry step without spoiling the final answer."
                        }
                        ResponseLanguage::SimplifiedChinese => {
                            "我还没找到切入点，请只帮我拆出第一步（别直接给最终结论）。"
                        }
                    };
                    input["text"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(default_scaffold)
                        .to_owned()
                } else if explain_direct {
                    let default_direct = match locale {
                        ResponseLanguage::English => {
                            "Explain the specific step I am stuck on directly."
                        }
                        ResponseLanguage::SimplifiedChinese => "请把当前卡住的这一步直接讲透。",
                    };
                    input["text"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(default_direct)
                        .to_owned()
                } else {
                    input["text"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| invalid("请输入你的判断、推导或想法"))?
                        .to_owned()
                };

                if !explain_direct && !scaffold_first_step {
                    if let Some(now_ms) = parse_now_ms(now, input) {
                        if base.observe_submission_timing(now_ms) {
                            return Ok(Self::Thrashed {
                                operation,
                                anchors,
                                session: base,
                                learner_input,
                                locale,
                            });
                        }
                    }
                }

                let existing_msgs = load_messages(&store, &base)?;
                let learner_history: Vec<String> = existing_msgs
                    .iter()
                    .filter_map(|m| m["user"].as_str().map(str::to_owned))
                    .filter(|s| !s.trim().is_empty())
                    .collect();
                let dialogue_history: Vec<Value> = existing_msgs
                    .iter()
                    .map(|m| {
                        json!({
                            "learner": m["user"].as_str().unwrap_or_default(),
                            "coach": m["answer"].as_str().unwrap_or_default(),
                            "status": m["status"],
                        })
                    })
                    .collect();
                let passages = match &mut base.task {
                    Some(StoredMotherTaskSpec::QuantitativeChallenge { anchor_lids, .. })
                    | Some(StoredMotherTaskSpec::ArgumentationArena { anchor_lids, .. }) => {
                        collect_bounded_passages(state.book, anchor_lids)?
                    }
                    Some(StoredMotherTaskSpec::ExternalCase {
                        initial_statement,
                        candidate_book_lids,
                        ..
                    }) => {
                        let combined_query = format!("{learner_input}\n{initial_statement}");
                        let (fresh_passages, fresh_lids) = collect_external_case_passages(
                            state.book,
                            &combined_query,
                            candidate_book_lids,
                        )?;
                        for lid in fresh_lids {
                            if candidate_book_lids.len() < 8 && !candidate_book_lids.contains(&lid) {
                                candidate_book_lids.push(lid);
                            }
                        }
                        fresh_passages
                    }
                    None => collect_bounded_passages(state.book, &anchors)?,
                };
                let prior_patterns = store.thinking_patterns(Some(&state.book.base.book_id), 8)?;
                Ok(Self::EvaluateTurn {
                    chat,
                    operation,
                    anchors,
                    turn_input: CoachTurnInput {
                        session: base,
                        learner_input,
                        learner_history,
                        dialogue_history,
                        explain_direct,
                        scaffold_first_step,
                        passages,
                        prior_patterns,
                        response_language,
                    },
                })
            }
            other => Err(invalid(format!("不支持的教练执行步骤: {other}"))),
        }
    }

    pub(crate) fn execute(&self, adapter: &dyn ModelAdapter) -> Result<Value, ToolError> {
        let outcome = match self {
            Self::Cached(v) => CoachExecutionResult::Cached(v.clone()),
            Self::Thrashed { .. } => CoachExecutionResult::Thrashed,
            Self::DesignBookTask {
                anchors,
                track,
                heading,
                passages,
                response_language,
                ..
            } => {
                let (task, coach_reply) = execute_design_book_task(
                    adapter,
                    track,
                    anchors,
                    heading.as_deref(),
                    passages,
                    response_language,
                )?;
                CoachExecutionResult::Designed { task, coach_reply }
            }
            Self::EvaluateTurn { turn_input, .. } => {
                let verified = execute_coach_turn(adapter, turn_input)?;
                CoachExecutionResult::Evaluated {
                    next_session: verified.next_session,
                    coach_reply: verified.coach_reply,
                    recorded_pattern: verified.recorded_pattern,
                }
            }
        };
        Ok(match outcome {
            CoachExecutionResult::Cached(v) => json!({ "kind": "cached", "value": v }),
            CoachExecutionResult::Thrashed => json!({ "kind": "thrashed" }),
            CoachExecutionResult::Designed { task, coach_reply } => {
                json!({ "kind": "designed", "task": task, "coach_reply": coach_reply })
            }
            CoachExecutionResult::Evaluated {
                next_session,
                coach_reply,
                recorded_pattern,
            } => json!({
                "kind": "evaluated",
                "next_session": next_session,
                "coach_reply": coach_reply,
                "recorded_pattern": recorded_pattern,
            }),
        })
    }

    pub(crate) fn finish(
        &self,
        state: &PrivateBookContext<'_>,
        raw_result: Value,
        now: &str,
    ) -> Result<Value, ToolError> {
        if raw_result["kind"] == "cached" {
            return Ok(raw_result["value"].clone());
        }
        let mut store = store(state)?;
        match self {
            Self::Cached(v) => Ok(v.clone()),
            Self::Thrashed {
                operation,
                anchors,
                session,
                learner_input,
                locale,
            } => {
                let mut next = session.clone();
                let halt_reply = match locale {
                    ResponseLanguage::English => "Pause 3 seconds—rapid guessing will wipe out the step you already got right. Return to your last verified condition and change one thing at a time.".to_owned(),
                    ResponseLanguage::SimplifiedChinese => "先停 3 秒别急着乱试——高频盲猜会把刚才对的那一步也冲掉。回到你上一条确定的条件，只改一处再试。".to_owned(),
                };
                let existing_msgs = load_messages(&store, &next)?;
                let mut corpus: Vec<String> = existing_msgs
                    .iter()
                    .filter_map(|m| m["user"].as_str().map(str::to_owned))
                    .collect();
                corpus.push(learner_input.clone());
                if let Some(stance) = &next.learner_stance {
                    corpus.push(stance.clone());
                }
                let refs: Vec<&str> = corpus.iter().map(String::as_str).collect();
                next.latest_coach_reply = Some(halt_reply.clone());
                next.draft.clear();
                let ex_payload = json!({
                    "action": "thinking_coach_exchange",
                    "user": learner_input,
                    "answer": halt_reply,
                    "explain_direct": false,
                    "scaffold_first_step": false,
                    "status": next.status,
                });
                let saved = store.commit_coach_turn(
                    next,
                    ex_payload,
                    None,
                    &refs,
                    None,
                    operation,
                    now,
                )?;
                state_envelope(state, &store, Some(&saved), anchors)
            }
            Self::DesignBookTask {
                operation,
                anchors,
                base_session,
                ..
            } => {
                let task: StoredMotherTaskSpec =
                    serde_json::from_value(raw_result["task"].clone())
                        .map_err(|e| invalid(e.to_string()))?;
                let coach_reply = raw_result["coach_reply"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let mut next = base_session.clone();
                next.task = Some(task);
                next.latest_coach_reply = (!coach_reply.trim().is_empty()).then_some(coach_reply.clone());
                let saved = if coach_reply.trim().is_empty() {
                    store.save_coach_session(next, &[], None, operation, now)?
                } else {
                    let ex_payload = json!({
                        "action": "thinking_coach_exchange",
                        "user": "",
                        "answer": coach_reply,
                        "explain_direct": false,
                        "scaffold_first_step": false,
                        "status": next.status,
                    });
                    store.commit_coach_turn(next, ex_payload, None, &[], None, operation, now)?
                };
                state_envelope(state, &store, Some(&saved), anchors)
            }
            Self::EvaluateTurn {
                chat,
                operation,
                anchors,
                turn_input,
            } => {
                let mut next: StoredCoachSession =
                    serde_json::from_value(raw_result["next_session"].clone())
                        .map_err(|e| invalid(e.to_string()))?;
                let coach_reply = raw_result["coach_reply"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let recorded_pattern: Option<runtime::thinking_coach::CoachPatternDraft> =
                    serde_json::from_value(raw_result["recorded_pattern"].clone())
                        .unwrap_or(None);

                next.draft.clear();
                let ex_payload = json!({
                    "action": "thinking_coach_exchange",
                    "user": turn_input.learner_input,
                    "answer": coach_reply,
                    "explain_direct": turn_input.explain_direct,
                    "scaffold_first_step": turn_input.scaffold_first_step,
                    "status": next.status,
                });
                let pattern_arg = recorded_pattern.map(|pat| {
                    (
                        ThinkingPatternEntry {
                            pattern_id: format!("pat:{operation}"),
                            kind: pat.kind,
                            description: pat.description,
                            chat_session_id: chat.clone(),
                            turn_id: operation.clone(),
                            learner_quote: pat.learner_quote,
                            source_id: state.book.base.book_id.clone(),
                            occurred_at: now.to_owned(),
                        },
                        turn_input.learner_input.as_str(),
                    )
                });

                let mut corpus_owned = turn_input.learner_history.clone();
                corpus_owned.push(turn_input.learner_input.clone());
                if let Some(stance) = &next.learner_stance {
                    corpus_owned.push(stance.clone());
                }
                let refs: Vec<&str> = corpus_owned.iter().map(String::as_str).collect();
                let unassisted_text = (!next.assisted
                    && !turn_input.explain_direct
                    && !turn_input.scaffold_first_step)
                    .then_some(turn_input.learner_input.as_str());
                let saved = store.commit_coach_turn(
                    next,
                    ex_payload,
                    pattern_arg,
                    &refs,
                    unassisted_text,
                    operation,
                    now,
                )?;
                state_envelope(state, &store, Some(&saved), anchors)
            }
        }
    }
}
