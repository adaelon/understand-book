use super::{TeachingBinding, ToolError, Value};
use memory::learning::LearningStore;
use memory::learning_evidence::{EvidenceNature, LearningEvidence};
use memory::teaching::{TeachingFact, TeachingTarget};
use read_tools::reading_support::ReadingPremise;
use read_tools::{Book, LexicalTextIndex};
use std::collections::HashSet;

/// Remove conversational scaffolding before matching private words from another
/// conversation. A purely referential question can still use the preceding turn.
pub(super) fn topic_query(raw: &str) -> String {
    let mut words = raw.to_lowercase();
    for phrase in [
        "我刚才讲的",
        "接下来",
        "接着讲",
        "接下去",
        "说下去",
        "然后呢",
        "接着呢",
        "哪一步",
        "需要补上",
        "讲到哪",
        "为什么",
        "是什么",
        "怎么",
        "如何",
        "为何",
        "继续",
        "请问",
        "解释一下",
        "帮我",
        "这个",
        "那个",
        "一下",
        "作者说",
    ] {
        words = words.replace(phrase, " ");
    }
    const FILLER: &[&str] = &[
        "could", "did", "explain", "me", "my", "next", "please", "say", "should", "so", "then",
        "us", "we", "would", "go", "continue", "呀", "嗯", "好", "好的", "会",
    ];
    let query = words
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty() && !FILLER.contains(word))
        .collect::<Vec<_>>()
        .join(" ");
    if LexicalTextIndex::query_terms(&query).is_empty() {
        String::new()
    } else {
        query
    }
}

fn overlaps(book: &Book, selected: &[base_schema::Span], target: &TeachingTarget) -> bool {
    target.source_bindings.iter().any(|range| {
        let (Some(start), Some(end)) = (
            book.source_span(&range.start_lid),
            book.source_span(&range.end_lid),
        ) else {
            return false;
        };
        selected
            .iter()
            .any(|span| start.start < span.end && span.start < end.end)
    })
}

fn when_spoken(observation: &LearningEvidence) -> &'static str {
    let mut help = observation
        .support_delivery_refs
        .iter()
        .chain(&observation.assistance_refs);
    if help.any(|id| id.starts_with("display:tb:")) {
        " after seeing a comparison"
    } else if !observation.support_delivery_refs.is_empty()
        || !observation.assistance_refs.is_empty()
    {
        " after earlier help"
    } else {
        ""
    }
}

pub(super) fn related(
    store: &LearningStore,
    book: &Book,
    binding: &TeachingBinding,
    request: &Value,
    selected_spans: &[base_schema::Span],
    previous_turn: Option<&str>,
) -> Result<Vec<String>, ToolError> {
    let query = topic_query(request["message"].as_str().unwrap_or_default());
    if !query.is_empty() && !store.has_reading_focus(binding)? {
        return Ok(Vec::new());
    }
    let targets = if query.is_empty() && selected_spans.is_empty() {
        let Some(turn) = previous_turn else {
            return Ok(Vec::new());
        };
        store
            .evidence_for_expression(&binding.chat_session_id, turn)?
            .into_iter()
            .filter(|e| {
                e.source_id == binding.source_id && e.source_revision == binding.source_revision
            })
            .filter_map(|e| e.target)
            .collect()
    } else {
        store.related_reading_focuses(
            binding,
            &LexicalTextIndex::query_terms(&query),
            !selected_spans.is_empty(),
            |t| overlaps(book, selected_spans, t),
        )?
    };
    let direct = project(
        store,
        book,
        binding,
        targets,
        &query,
        selected_spans,
        previous_turn,
        &[],
    )?;
    if !direct.is_empty() || query.is_empty() {
        return Ok(direct);
    }
    let premises = book.reading_premises_at(&query, selected_spans);
    if premises.is_empty() {
        return Ok(Vec::new());
    }
    let mut terms: Vec<_> = premises
        .iter()
        .flat_map(|p| p.topics.iter().cloned())
        .collect();
    terms.sort();
    terms.dedup();
    let targets = store.related_reading_focuses(binding, &terms, true, |t| {
        premises
            .iter()
            .any(|p| overlaps(book, std::slice::from_ref(&p.span), t))
    })?;
    project(store, book, binding, targets, &query, &[], None, &premises)
}

fn project(
    store: &LearningStore,
    book: &Book,
    binding: &TeachingBinding,
    targets: Vec<TeachingTarget>,
    query: &str,
    selected_spans: &[base_schema::Span],
    previous_turn: Option<&str>,
    premises: &[ReadingPremise],
) -> Result<Vec<String>, ToolError> {
    let focuses: Vec<_> = targets
        .iter()
        .filter_map(|t| {
            if let [object] = &t.object_refs[..] {
                Some(format!(
                    "object:{}:{}",
                    object.object_id, object.object_revision
                ))
            } else {
                t.focus_ref.clone()
            }
        })
        .collect();
    if focuses.is_empty() {
        return Ok(Vec::new());
    }
    let mut known = store.understanding_summaries_for(
        &binding.source_id,
        &binding.source_revision,
        &focuses,
    )?;
    known.retain(|s| {
        s.nature == EvidenceNature::Hypothesis
            && s.later_evidence_ref.is_none()
            && !(s.source_session_id.as_deref() == Some(&binding.chat_session_id)
                && s.source_turn_id.as_deref() == Some(&binding.turn_id))
            && (selected_spans.is_empty()
                || s.target
                    .as_ref()
                    .is_some_and(|t| overlaps(book, selected_spans, t)))
            && (premises.is_empty()
                || s.target.as_ref().is_some_and(|target| {
                    premises.iter().any(|p| {
                        overlaps(book, std::slice::from_ref(&p.span), target)
                            && p.discussed_in(s.correction.as_deref().unwrap_or(&s.learner_quote))
                    })
                }))
    });
    let search: Vec<_> = known
        .iter()
        .map(|s| {
            format!(
                "{} {} {}",
                s.target
                    .as_ref()
                    .map(|t| t.learning_focus.as_str())
                    .unwrap_or(&s.label),
                s.correction.as_deref().unwrap_or(&s.learner_quote),
                s.difficulties.join(" ")
            )
        })
        .collect();
    let mut matches: Vec<_> = LexicalTextIndex::new(search.iter().map(String::as_str))
        .search(&query, known.len(), |_| true)
        .into_iter()
        .map(|(index, _)| index)
        .collect();
    let ranked: HashSet<_> = matches.iter().copied().collect();
    for (i, s) in known.iter().enumerate() {
        if !ranked.contains(&i)
            && (!premises.is_empty()
                || query.is_empty()
                    && (!selected_spans.is_empty()
                        || s.source_session_id.as_deref() == Some(&binding.chat_session_id)
                            && s.source_turn_id.as_deref() == previous_turn))
        {
            matches.push(i);
        }
    }
    for index in matches {
        let state = &known[index];
        let observed = store.evidence(&state.evidence_ref)?;
        if observed.delivery_ref.is_some() {
            continue;
        } // Formal comparisons retain their own card and source scope.
        let action = store.teaching_event(&observed.action_ref)?;
        if !(action.kind == TeachingFact::UsageObserved
            && action.payload["usage"]["kind"] == "user_message"
            || action.kind == TeachingFact::LearnerAction
                && action.payload["action"] == "chat_response")
        {
            continue;
        }
        let timing = when_spoken(&observed);
        let mut quote = format!("The reader previously said{timing}: “{}”", state.learner_quote);
        if !runtime::tutor::reading_observation_fits(&quote) {
            quote = format!("Reader said{timing}: “{}”", state.learner_quote);
        }
        let mut lines = Vec::new();
        if runtime::tutor::reading_observation_fits(&quote) {
            lines.push(quote);
        }
        if let Some(correction) = &state.correction {
            let corrected = format!("The reader corrected that interpretation: “{correction}”");
            if !runtime::tutor::reading_observation_fits(&corrected) {
                continue;
            }
            lines.push(corrected);
            return Ok(lines);
        }
        if lines.is_empty() {
            continue;
        }
        if let Some(relation) = state.demonstrated.first() {
            lines.push(format!(
                "The reader's explanation supported: {}",
                relation
            ));
        }
        if let Some(gap) = state.difficulties.first() {
            lines.push(format!("Open in that explanation: {gap}"));
        }
        if let Some(previous) = &state.previous {
            let old = store.evidence(&previous.evidence_ref)?;
            let timing = when_spoken(&old);
            lines.push(format!(
                "Earlier, on the same relationship{timing}: “{}”",
                previous.learner_quote
            ));
        }
        // Older jobs sometimes filled this required field with general teaching
        // advice. Only project a possible connection tied to this actual focus.
        let implication = LexicalTextIndex::new([observed.teaching_implication.as_str()]);
        let topic = topic_query(
            state
                .target
                .as_ref()
                .map(|t| t.learning_focus.as_str())
                .unwrap_or(&state.label),
        );
        if !implication.search(&topic, 1, |_| true).is_empty() {
            lines.push(format!(
                "A possible connection for this topic: {}",
                observed.teaching_implication
            ));
        }
        return Ok(lines);
    }
    Ok(Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use memory::learning_evidence::LearningEvidence;
    use memory::teaching::{TeachingEvent, TeachingFact};
    use serde_json::json;

    fn bind(book: &Book, chat: &str, turn: &str) -> TeachingBinding {
        TeachingBinding {
            source_id: book.base.book_id.clone(),
            source_revision: book.source_fingerprint().into(),
            chat_session_id: chat.into(),
            turn_id: turn.into(),
            tutor_session_id: "observing".into(),
            session_revision: 1,
            control_revision: 1,
            map_revision: None,
        }
    }

    fn say(store: &mut LearningStore, binding: &TeachingBinding, words: &str, when: &str) {
        store
            .append_teaching(&TeachingEvent {
                event_id: binding.turn_id.clone(),
                binding: binding.clone(),
                occurred_at: when.into(),
                kind: TeachingFact::UsageObserved,
                causal_refs: vec![],
                payload: json!({"usage":{"kind":"user_message"},"response":words}),
            })
            .unwrap();
    }

    fn record(
        store: &mut LearningStore,
        binding: &TeachingBinding,
        quote: &str,
        focus: &str,
        observation: Value,
    ) {
        record_at(store, binding, quote, focus, "1.1", observation)
    }

    fn record_at(
        store: &mut LearningStore,
        binding: &TeachingBinding,
        quote: &str,
        focus: &str,
        lid: &str,
        observation: Value,
    ) {
        let evidence:LearningEvidence = serde_json::from_value(json!({"evidence_id":format!("ev:{}",binding.turn_id),
            "action_ref":binding.turn_id, "session_id":binding.tutor_session_id, "source_id":binding.source_id,
            "source_revision":binding.source_revision,"nature":"hypothesis","attempt":0,"status":"unassessed",
            "target":{"focus_ref":focus,"learning_focus":focus,
                "expected_performance":"choose a time interval","capability":"explanation",
                "source_bindings":[{"source_id":binding.source_id,"source_revision":binding.source_revision,"start_lid":lid,"end_lid":lid}]},
            "fact_refs":[binding.turn_id], "label":"timing","capability":"explanation","assistance_refs":[],
            "interpretation":"time interval with a stop","understanding":observation,"learner_quote":quote,
            "teaching_implication":"Use the interval the reader mentioned.","interpreter_version":"test","source_quotes":[]
        })).unwrap();
        store.append_evidence(&evidence).unwrap();
    }

    #[test]
    #[ignore = "offline replay requires UB_READING_CONTINUATION_BOOK"]
    fn reading_note_uses_a_published_premise_that_the_reader_actually_discussed() {
        let book = Book::load(&std::env::var("UB_READING_CONTINUATION_BOOK").unwrap()).unwrap();
        let root = tempfile::tempdir().unwrap();
        let mut store = LearningStore::open(&root.path().join("understanding.db"), false).unwrap();
        let now = bind(&book, "new-chat", "next-day");
        let note = |store: &LearningStore, message: &str, selection: Option<&str>| {
            let spans: Vec<_> = selection.map(|lid| book.source_span(lid).unwrap().clone()).into_iter().collect();
            related(store, &book, &now, &json!({"message":message}), &spans, None)
                .unwrap()
                .join("\n")
        };
        let question = "为什么作者说金本位会导致通缩？";
        let aid = "马歇尔计划给欧洲的援助以美元支付，资金主要用于重建。";
        let radar = "雷达零件的模具费可以摊到每一件产品上。";
        for (id, words, focus, lid) in [
            ("rebuilding", aid, "战后重建资金", "34.16"),
            ("radar", radar, "摊销成本", "35.8"),
        ] {
            let b = bind(&book, "earlier", id);
            say(&mut store, &b, words, "2026-11-26");
            record_at(&mut store, &b, words, focus, lid, json!({}));
        }
        assert!(note(&store, question, None).is_empty());
        let reader = "我刚才说美国可以一直发美元，这不对。各国之间用美元付款，金条不用搬；但美国答应按固定比价兑金，黄金储备是有限的。";
        let payment = bind(&book, "earlier", "redemption");
        say(&mut store, &payment, reader, "2026-11-26");
        record_at(
            &mut store,
            &payment,
            reader,
            "布林顿森林体系为什么会取代黄金呢",
            "34.17",
            json!({}),
        );
        for selection in [None, Some("35.2")] {
            let next_day = note(&store, question, selection);
            assert!(next_day.contains(reader), "{next_day}");
            assert!(!next_day.contains(aid) && !next_day.contains(radar));
        }
        assert!(note(&store, question, Some("35.8")).is_empty());
        assert!(note(&store, "咖啡豆的烘焙深浅有什么区别？", None).is_empty());
        assert!(!note(&store, "马歇尔计划如何资助战后重建？", None).contains(reader));
        for selection in [None, Some("35.8")] {
            let switched = note(&store, "雷达模具的成本要如何分摊？", selection);
            assert!(switched.contains(radar) && !switched.contains(reader), "{switched}");
        }
    }

    #[test]
    fn reading_note_recalls_only_an_interpreted_related_expression_and_its_latest_correction() {
        let (root, state) = crate::tests::tutor_continuation_tests::fixture(false);
        let book = &state.workspace.book;
        let path = root.path().join("ordinary-observations.db");
        let mut store = LearningStore::open(&path, false)
            .unwrap()
            .with_workspace(Some("clock"));
        let first = bind(book, "old-chat", "first");
        let second = bind(book, "old-chat", "second");
        let raw = "I would subtract all stops.";
        let later = "The journey's full duration includes my stop.";
        say(&mut store, &first, raw, "2026-11-01");
        say(&mut store, &second, later, "2026-11-03");
        let pending = bind(book, "old-chat", "pending");
        say(
            &mut store,
            &pending,
            "My secret coffee recipe is unrelated.",
            "2026-11-05",
        );
        // A slow worker can finish the older expression last.
        record(
            &mut store,
            &second,
            later,
            "Elapsed time and stops",
            json!({"demonstrated":["Used total trip duration."]}),
        );
        record(
            &mut store,
            &first,
            raw,
            "Elapsed time and stops",
            json!({"difficulties":["Subtracted stopped time."]}),
        );
        let now = bind(book, "new-chat", "current");
        let note = |s: &LearningStore,
                    b: &TeachingBinding,
                    q: &str,
                    spans: &[base_schema::Span],
                    previous: Option<&str>| {
            related(s, book, b, &json!({"message":q}), spans, previous)
                .unwrap()
                .join("\n")
        };
        let read = note(&store, &now, "How do stops affect a journey?", &[], None);
        assert!(
            read.contains(later)
                && read.contains(raw)
                && read.contains("Used total trip duration.")
        );
        assert!(!read.contains("Subtracted stopped time."));
        assert!(note(&store, &now, "How do I roast coffee?", &[], Some("second")).is_empty());
        assert!(note(&store, &now, "嗯，接下去呢？", &[], Some("second")).is_empty());
        assert!(note(
            &store,
            &bind(book, "old-chat", "next"),
            "What next?",
            &[],
            Some("second")
        )
        .contains(later));
        assert!(note(
            &store,
            &now,
            "Continue.",
            &[book.source_span("1.1").unwrap().clone()],
            None
        )
        .contains(later));
        assert!(note(
            &store,
            &now,
            "Elapsed time",
            &[book.source_span("1.2").unwrap().clone()],
            None
        )
        .is_empty());
        // More than a page of unrelated later relationships cannot evict a
        // genuinely matching earlier one before the keyword lookup happens.
        for i in 0..14 {
            let later = bind(book, "newer-chat", &format!("unrelated-{i}"));
            let subject = format!("Unrelated topic {i}");
            say(&mut store, &later, &subject, "2026-11-06");
            record(&mut store, &later, &subject, &subject, json!({}));
        }
        assert!(note(&store, &now, "How do stops affect a journey?", &[], None).contains(later));
        let mut other_revision = now.clone();
        other_revision.source_revision = "old-edition".into();
        assert!(note(&store, &other_revision, "Elapsed time", &[], None).is_empty());
        let other = LearningStore::open(&path, false)
            .unwrap()
            .with_workspace(Some("private-other"));
        assert!(note(&other, &now, "Elapsed time", &[], None).is_empty());
        store
            .correct_evidence(
                "ev:second",
                "reader-corrected",
                "I was describing the moving vehicle.",
            )
            .unwrap();
        let corrected = note(&store, &now, "Elapsed time", &[], None);
        assert!(
            corrected.contains("I was describing the moving vehicle.")
                && !corrected.contains("Used total trip duration.")
        );
        let long_correction = format!("{} My earlier explanation was incorrect.", "At first I agreed. ".repeat(10));
        store.correct_evidence("correction:reader-corrected", "reader-corrected-again", &long_correction).unwrap();
        assert!(note(&store, &now, "Elapsed time", &[], None).is_empty(),
            "when a correction cannot fit, its superseded explanation must not stand alone");
        assert_eq!(topic_query("为什么？"), "");
        assert_eq!(topic_query("How? Why? The?"), "");
    }
}
