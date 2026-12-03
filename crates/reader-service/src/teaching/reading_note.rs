use super::*;
use runtime::teach_back::{TeachBackComparison, TeachBackStatus};
use runtime::tutor::reading_observation_fits;
mod understanding;

fn best(query: &str, texts: &[impl AsRef<str>]) -> Option<usize> {
    if texts.is_empty() {
        return None;
    }
    read_tools::LexicalTextIndex::new(texts.iter().map(AsRef::as_ref))
        .search(query, 1, |_| true)
        .first()
        .map(|(index, _)| *index)
}

pub(super) fn observations(
    state: &PrivateBookContext<'_>,
    binding: &TeachingBinding,
    request: &Value,
    incoming: &[TeachingEvent],
) -> Result<Vec<String>, ToolError> {
    let store = state
        .user
        .learning_store_for_workspace(state.learning_workspace_id)?;
    let question = request["message"].as_str().unwrap_or_default();
    let referred_turn = request
        .pointer("/answer_ref/turn_id")
        .and_then(Value::as_str);
    let referred_round = request
        .pointer("/teach_back_reply/round_id")
        .and_then(Value::as_str);
    let deliveries = store.recent_reading_events(
        binding,
        TeachingFact::TeachBackDelivered,
        referred_round.or(referred_turn),
    )?;
    // question_anchor_lid is the reading viewport even when the reader has
    // selected nothing. Only the checked quote ranges can narrow this exchange.
    let selection: Option<crate::AskQuote> = request
        .get("question_quote")
        .and_then(|quote| serde_json::from_value(quote.clone()).ok());
    let mut selected_spans: Vec<_> = selection
        .as_ref()
        .filter(|quote| !crate::verified_question_evidence(state.book, Some(quote)).is_empty())
        .and_then(|quote| quote.ranges.as_ref())
        .into_iter()
        .flatten()
        .filter_map(|part| {
            let node = state.book.source_span(&part.lid)?;
            Some(base_schema::Span {
                start: node.start + part.range.start as usize,
                end: node.start + part.range.end as usize,
            })
        })
        .collect();
    if selected_spans.is_empty() {
        selected_spans.extend(
            request["knowledge_focus"]["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|source| source["kind"] == "text")
                .filter_map(|source| source["lid"].as_str())
                .filter_map(|lid| state.book.source_span(lid).cloned()),
        );
    }
    let mut lines = Vec::new();
    let mut cards = Vec::new();
    for event in deliveries {
        let card: TeachBackComparison = serde_json::from_value(event.payload["comparison"].clone())
            .map_err(|e| invalid(e.to_string()))?;
        if !selected_spans.is_empty()
            && !card
                .book_graph
                .nodes
                .iter()
                .flat_map(|node| &node.evidence)
                .chain(card.book_graph.edges.iter().flat_map(|edge| &edge.evidence))
                .any(|quote| {
                    let Some(node) = state.book.source_span(&quote.lid) else {
                        return false;
                    };
                    if selected_spans
                        .iter()
                        .any(|s| s.start <= node.start && node.end <= s.end)
                    {
                        return true;
                    }
                    selected_spans
                        .iter()
                        .any(|s| s.start < node.end && node.start < s.end)
                        && state
                            .book
                            .search_text_exact(&quote.quote, Some(node.clone()))
                            .is_ok_and(|found| {
                                found.occurrences.iter().any(|hit| {
                                    selected_spans.iter().any(|s| {
                                        hit.source_range_utf16.start < s.end
                                            && s.start < hit.source_range_utf16.end
                                    })
                                })
                            })
                })
        {
            continue;
        }
        let evidence_id = format!("interpretation:{}", card.round_id);
        let text = std::iter::once(
            event.payload["original_question"]
                .as_str()
                .unwrap_or_default(),
        )
        .chain(card.rows.iter().map(|row| row.summary.as_str()))
        .chain(
            card.student_graph
                .nodes
                .iter()
                .flat_map(|node| node.quotes.iter().map(|quote| quote.text.as_str())),
        )
        .collect::<Vec<_>>()
        .join(" ");
        cards.push((event, card, evidence_id, text));
    }
    let preceding_turn = state
        .user
        .agent_history
        .sessions
        .iter()
        .find(|s| s.id == binding.chat_session_id)
        .and_then(|s| {
            s.turns
                .iter()
                .rev()
                .find(|turn| turn.turn_id != binding.turn_id)
        });
    let topic = understanding::topic_query(question);
    let adjacent_card = preceding_turn.and_then(|turn| {
        cards
            .iter()
            .position(|(event, _, _, _)| event.binding.turn_id == turn.turn_id)
    });
    let selected = if let Some(round) = referred_round {
        cards
            .iter()
            .position(|(event, _, _, _)| event.event_id == round)
    } else if let Some(turn) = referred_turn {
        cards.iter().position(|(event, _, _, _)| {
            event.binding.turn_id == turn || event.payload["origin_turn_id"] == turn
        })
    } else {
        best(
            &topic,
            &cards
                .iter()
                .map(|(_, _, _, text)| text.clone())
                .collect::<Vec<_>>(),
        )
        .or_else(|| adjacent_card.filter(|_| topic.is_empty() || !selected_spans.is_empty()))
    };
    let explicitly_referred = referred_round.is_some() || referred_turn.is_some();
    let current_card = selected.is_some() && (explicitly_referred || selected == adjacent_card);
    if !explicitly_referred && !current_card {
        lines = understanding::related(
            &store,
            state.book,
            binding,
            request,
            &selected_spans,
            preceding_turn.map(|turn| turn.turn_id.as_str()),
        )?;
    }
    if let Some(index) = selected.filter(|_| lines.is_empty()) {
        let (event, card, id, _) = &cards[index];
        // An older delivery may precede the derived evidence row. Its graph still
        // retains the original reader quotes and the source revision it checked.
        let derived = match store.evidence(id) {
            Ok(evidence) if store.evidence_is_superseded(id)? => {
                Some(store.evidence(&store.latest_replacement_id(&evidence.evidence_id)?)?)
            }
            Ok(evidence) => Some(evidence),
            Err(error) if error.error_code == "TEACHING_INVALID" => None,
            Err(error) => return Err(error),
        };
        let support = derived
            .as_ref()
            .map(|e| e.support_delivery_refs.as_slice())
            .or(card.support_delivery_refs.as_deref())
            .unwrap_or_default();
        let quote = derived
            .as_ref()
            .map(|e| e.learner_quote.as_str())
            .filter(|s| !s.is_empty())
            .or_else(|| {
                card.student_graph
                    .nodes
                    .iter()
                    .flat_map(|node| &node.quotes)
                    .next()
                    .map(|q| q.text.as_str())
            });
        let correction = derived.as_ref().and_then(|e| e.correction.as_deref()).map(|correction| {
            format!("The reader later corrected the interpretation of their words: “{correction}”")
        });
        if let Some(quote) = quote.filter(|_| correction.as_ref().is_none_or(|line| reading_observation_fits(line))) {
            let timing = if support.iter().any(|id| id.starts_with("tb:")) {
                "After seeing an earlier comparison, "
            } else if !support.is_empty() {
                "After receiving the original explanation, "
            } else {
                ""
            };
            lines.push(format!("{timing}the reader previously explained: “{quote}”"));
        }
        if let Some(correction) = correction.filter(|line| reading_observation_fits(line)) {
            lines.push(correction);
        }
        let agreed = |row: &runtime::teach_back::TeachBackRow| {
            matches!(
                row.status,
                TeachBackStatus::Consistent
                    | TeachBackStatus::AlternativeValid
                    | TeachBackStatus::Clarified
            )
        };
        let same_interpretation = derived.as_ref().is_none_or(|e| e.evidence_id == *id);
        if let Some(row) = card
            .rows
            .iter()
            .find(|row| same_interpretation && agreed(row))
        {
            lines.push(format!(
                "The previous model comparison found this consistent: {}",
                row.summary
            ));
        }
        let selected_row = request
            .pointer("/teach_back_reply/row_id")
            .and_then(Value::as_str)
            .or_else(|| card.follow_up.as_ref().map(|follow| follow.row_id.as_str()));
        let mut open_rows = card
            .rows
            .iter()
            .filter(|row| same_interpretation && !agreed(row));
        let open_row = open_rows
            .clone()
            .find(|row| Some(row.row_id.as_str()) == selected_row)
            .or_else(|| open_rows.next());
        if let Some(row) = open_row {
            let summary = row.divergence_condition.as_deref().unwrap_or(&row.summary);
            lines.push(format!(
                "The previous model comparison identified an open point: {}",
                summary
            ));
        }
        if store
            .teaching_event_sequence(&format!("display:{}", event.event_id))?
            .is_some()
        {
            lines.push("The reader subsequently opened that comparison.".into());
        }
    }
    lines.retain(|line| reading_observation_fits(line));
    if explicitly_referred || !selected_spans.is_empty() {
        return Ok(lines);
    }
    let mut previous = store.recent_reading_events(binding, TeachingFact::UsageObserved, None)?;
    // Older chats acquire their usage events on the next admission. Include the
    // currently admitted facts without mixing other chats, sources or revisions.
    previous.extend(
        incoming
            .iter()
            .filter(|event| {
                event.kind == TeachingFact::UsageObserved
                    && event.binding.chat_session_id == binding.chat_session_id
                    && event.binding.source_id == binding.source_id
                    && event.binding.source_revision == binding.source_revision
                    && event.binding.turn_id != binding.turn_id
                    && event.payload["usage"]["kind"] == "user_message"
            })
            .cloned(),
    );
    let expressions: Vec<_> = previous
        .iter()
        .filter_map(|event| Some((event, event.payload["response"].as_str()?)))
        .filter(|(_, text)| !text.trim().is_empty() && *text != question)
        .collect();
    let latest = preceding_turn.and_then(|turn| {
        expressions.iter().copied().find(|(event, text)| {
            event.binding.turn_id == turn.turn_id && (topic.is_empty() || best(&topic, &[*text]).is_some())
        })
    });
    let fallback = if latest.is_none() && lines.is_empty() {
        let words: Vec<_> = expressions.iter().map(|(_, text)| *text).collect();
        best(&topic, &words).map(|i| expressions[i])
    } else {
        None
    };
    if let Some((event, quote)) = latest.or(fallback) {
        if !lines.iter().any(|line| line.contains(quote)) {
            // The raw fact can bridge a pending observer. Once the reader has
            // corrected its interpretation, only the corrected projection can
            // present it, including when that projection cannot fit the note.
            if store.teaching_expression_interpretations(&event.event_id)?.iter().any(|e| e.correction.is_some()) {
                return Ok(lines);
            }
            let label = if quote.trim_end().ends_with(['?', '？']) {
                "The reader previously asked in this chat"
            } else {
                "The reader previously wrote in this chat"
            };
            let line = format!("{label}: “{quote}”");
            if !reading_observation_fits(&line) {
                return Ok(lines);
            }
            if latest.is_some() && !current_card {
                lines.insert(0, line);
            } else {
                lines.push(line);
            }
        }
    }
    Ok(lines)
}
