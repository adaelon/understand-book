use super::{BookToolId, ToolHandlerId, ToolRegistry, ToolSpec};
use serde_json::json;

pub(super) fn on_demand(handler: ToolHandlerId) -> bool {
    matches!(
        handler,
        ToolHandlerId::TutorStep
            | ToolHandlerId::GoalUpdate
            | ToolHandlerId::WorkspaceGoalUpdate
            | ToolHandlerId::WorkspaceRecordsRead
            | ToolHandlerId::WorkspaceNotes
            | ToolHandlerId::AgentProgress
            | ToolHandlerId::Book(
                BookToolId::Query
                    | BookToolId::Synthesize
                    | BookToolId::SearchText
                    | BookToolId::Context
                    | BookToolId::Concept
            )
    )
}

/// Keep the canonical input fields and limits. Only the examples and long
/// catalog descriptions are omitted from a reader's everyday tool menu.
pub(crate) fn reading_specs(registry: &ToolRegistry, preview_available: bool) -> Vec<ToolSpec> {
    [
        ("book.search", "Find relevant passages in this book by topic or wording, then read the returned LIDs with book.text."),
        ("book.structure", "Read the table of contents, or give a known LID in at to inspect that section. Use the returned LIDs to read the relevant chapters."),
        ("book.text", "Read a located passage from lid through end_lid, inclusive. To continue, pass next_start_utf16 as start_utf16."),
        ("book.text_batch", "Read several located ranges together. Each range uses the book.text fields and its own continuation."),
        ("tool.search", "Discover exact search or web verification. Practice: memory_write/document/explain. Prior turns: memory_read/corpus/explain. Plans: goal_management. Progress: progress_reporting."),
    ].into_iter().filter_map(|(name, description)| {
        let mut spec = registry.registration(name)?.spec.clone();
        spec.description = description.to_owned();
        if name == "tool.search" {
            if preview_available && registry.registration("presentation.author").is_some() {
                spec.description.push_str(" Visuals: presentation_authoring/passage/explain.");
            } else {
                spec.description.push_str(" Interactive visuals are unavailable here.");
            }
        }
        let schema = spec.parameters.as_object_mut()?;
        schema.remove("examples");
        schema.remove("description");
        if name == "book.text_batch" {
            if let Some(item) = spec.parameters.pointer_mut("/properties/ranges/items").and_then(|v| v.as_object_mut()) {
                item.remove("examples");
            }
        }
        Some(spec)
    }).collect()
}

/// Each source target is a branch of the registered contract. Cross-book
/// quotes carry the publication identity established by a real read.
pub(crate) fn source_spec(
    registered: &ToolSpec,
    reference_text: bool,
    video: bool,
    music: bool,
) -> ToolSpec {
    let fields = &registered.parameters["properties"];
    let mut quote = fields["quote"].clone();
    quote.as_object_mut().unwrap().remove("description");
    let mut parameters = json!({
        "type": "object", "properties": {"quote":quote},
        "required":["quote"], "additionalProperties":false
    });
    if reference_text {
        parameters["properties"]["published_book_ref"] = fields["published_book_ref"].clone();
        parameters["properties"]["published_book_ref"]["description"] = json!(
            "For another book, copy the published_book_ref from the read that supplied the quote."
        );
    }
    let mut description = "Copy a continuous passage from the text already read to create a clickable source. Put [[source:<source_ref_id>]] after the closing punctuation of the paragraph it supports.".to_owned();
    let mut branches = vec![json!({"required":["quote"]})];
    for (include, field, help) in [
        (video, "target", " For video use the observed frame's source_target or the audio review's target. Use joint for combined evidence."),
        (music, "music_target", " For music copy sources[].target from music.read into music_target."),
    ] {
        if include {
            parameters["properties"][field] = fields[field].clone();
            branches.push(json!({"required":[field]}));
            description.push_str(help);
        }
    }
    if branches.len() > 1 {
        parameters.as_object_mut().unwrap().remove("required");
        parameters["oneOf"] = json!(branches);
    }
    ToolSpec {
        name: registered.name.clone(),
        description,
        parameters,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tool_exposure::{
        search_and_activate, ArtifactExposureContext, EvidenceState, ToolExposureContext,
        ToolExposurePlan, ToolExposureState, ToolPermissions,
    };

    #[test]
    fn ordinary_reading_declarations_and_next_sampling_discovery() {
        let tutor = json!({"status":"observing"});
        let registry = crate::orchestrator::resident_tool_registry()
            .without_board_authoring()
            .with_tutor_context(Some(&tutor));
        let model =
            crate::ModelRuntimeProfile::fallback("test", crate::ProviderToolProtocol::Native);
        let mut context = ToolExposureContext {
            content_profile: read_tools::ContentProfileId::TechnicalLearning,
            permissions: ToolPermissions::default(),
            evidence_state: EvidenceState::Unlocated,
            artifact: ArtifactExposureContext::no_overlay(),
        };
        let mut state = ToolExposureState::default();
        let mut specs = reading_specs(&registry, true);
        assert!(specs.iter().find(|s| s.name == "tool.search").unwrap().description.contains("presentation_authoring/passage/explain"));
        let text_only = reading_specs(&registry, false);
        assert!(text_only.iter().find(|s| s.name == "tool.search").unwrap().description.contains("Interactive visuals are unavailable here"));
        specs.push(source_spec(
            &registry.registration("source.present").unwrap().spec,
            false,
            false,
            false,
        ));
        let sample = |ctx: &ToolExposureContext, state: &ToolExposureState| {
            ToolExposurePlan::build_for_sampling(&registry, &model, ctx, state, &specs, true)
        };
        let wire_chars = |plan: &ToolExposurePlan| {
            let request = crate::AgentRequestPlan::for_agent_turn(
                model.clone(),
                &[crate::Message::user("这段怎么理解？")],
                &plan.visible_tools,
            );
            crate::native_chat_request_projection("test", &request).0["tools"]
                .to_string()
                .chars()
                .count()
        };
        let first = sample(&context, &state);
        assert_eq!(
            first
                .visible_tools
                .iter()
                .map(|tool| tool.name.as_str())
                .collect::<Vec<_>>(),
            ["book.search", "book.text", "tool.search", "book.structure"]
        );
        context.evidence_state = EvidenceState::KnownLids;
        let observed = sample(&context, &state);
        assert!(observed.is_visible("source.present"));
        state.activate("book.text_batch");
        let batch = sample(&context, &state);
        assert!(batch.is_visible("book.text_batch"));
        let counts = [
            wire_chars(&first),
            wire_chars(&observed),
            wire_chars(&batch),
        ];
        eprintln!(
            "ordinary reading serialized tools (initial, source, source + batch): {counts:?}"
        );
        assert!(counts.into_iter().all(|count| count <= 6000));

        for (tool, capability, scope, operation) in [
            ("presentation.author", "presentation_authoring", "passage", "explain"),
            ("tutor.step", "memory_write", "document", "explain"),
            ("goal.update", "goal_management", "document", "explain"),
            ("workspace.records.read", "memory_read", "corpus", "explain"),
            (
                "agent.progress",
                "progress_reporting",
                "document",
                "explain",
            ),
            (
                "book.search_text",
                "lexical_locate",
                "document",
                "locate_literal",
            ),
            ("memory.recall", "memory_read", "document", "explain"),
        ] {
            let mut state = ToolExposureState::default();
            let current = sample(&context, &state);
            assert!(!current.is_visible(tool), "{tool}");
            let search = json!({"task":tool,"required_capabilities":[capability],"scope":scope,
                "operation":operation,"effect_mode":"read_only","max_results":3});
            let receipt = search_and_activate(
                &search.to_string(),
                &context,
                &current,
                &registry,
                &mut state,
            )
            .unwrap();
            assert!(
                receipt.activated.iter().any(|name| name == tool),
                "{tool}: {receipt:?}"
            );
            assert!(sample(&context, &state).is_visible(tool), "{tool}");
        }
    }

    #[test]
    fn ordinary_reading_sources_follow_material_and_publication() {
        let registry = crate::orchestrator::resident_tool_registry();
        let registered = &registry.registration("source.present").unwrap().spec;
        let local = source_spec(registered, false, false, false);
        assert_eq!(local.parameters["properties"].as_object().unwrap().len(), 1);
        assert_eq!(local.parameters["required"], json!(["quote"]));
        assert_eq!(
            source_spec(registered, true, false, false).parameters["properties"]
                ["published_book_ref"]["required"],
            json!(["book_id", "publication_id"])
        );
        for (video, music) in [(true, false), (false, true), (true, true)] {
            let schema = source_spec(registered, true, video, music).parameters;
            assert_eq!(schema["properties"].get("target").is_some(), video);
            assert_eq!(schema["properties"].get("music_target").is_some(), music);
            assert_eq!(
                schema["oneOf"].as_array().unwrap().len(),
                1 + usize::from(video) + usize::from(music)
            );
        }
    }
}
