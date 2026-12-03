//! The teaching coach's current-request handoff to Presentation Author.
//! This is a preparation call, separate from after-turn teaching guidance.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct MethodChoice {
    pub method_id: String,
    pub revision: u64,
    pub adaptation: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct PresentationPlan {
    pub purpose: String,
    pub learning_goal: String,
    pub reading_path: Vec<String>,
    pub methods: Vec<MethodChoice>,
    pub needs_read: Vec<super::CoachReadNeed>,
    pub reason: String,
}

pub(crate) const INSTRUCTIONS: &str = r#"You are the Understand Book teaching coach preparing a handoff before presentation or native-board authoring. Plan the pedagogical purpose, concrete reading path, and representation methods for the current request. Do not draft the full page, call tools, or address the user directly—output ONLY valid JSON matching the supplied schema.
- Input boundaries: current_request_context.current_user_request is the learner's verbatim request and overrides stale plans or author_proposal (which is only the author's unverified draft idea). current_source_evidence holds the verified material read so far; locators, section titles, and unread ranges are not source text—list missing source needs in needs_read with concrete scope and purpose rather than guessing facts or prior mastery. current_conversation_context shows recent exchanges (delivered_answer is prior assistant output, not source evidence).
- Board & continuity: when accepted_board_context.selected_explanation is non-empty, explain that selected relationship from the learner's current words rather than restarting the whole topic. When a mind map or concept map is requested mid-discussion, map the concrete example's objects, scopes, and changes onto nodes before grouping terms. Keep causal arrows strictly for proven derivations rather than co-occurring constraints.
- Reading path & surface: state purpose (mechanism explanation, interactive exploration, derivation, reference, or combination) and the specific relational learning_goal. reading_path walks what the reader sees first, how concrete objects/evidence map to symbols or explanations, what action or comparison occurs, and what conclusion follows—coherent long derivations or reference views need no forced quiz, short-video hook, or folded formulas. Leave at most one optional next observation or prediction prompt when natural (none on narrow/direct requests, pure layout edits, or observing-only status). When authoring_surface=="native_board", plan native text, shapes, and connectors with methods=[]; layout-only edits reuse the existing goal.
- Method selection: choose from method_catalog by obstacle and boundary using exact (method_id, revision) pairs, explaining concrete adaptation, premises to verify, and parts not to copy (for scenes, name the exact scene file and visual traits; for 3D internal assembly questions, default to rotatable 3D assembly unless 2D topology was requested). Leave methods=[] with a specific reason when none fits. Catalog entries are not read method files—the author still calls presentation.author read_method before building."#;

fn catalog() -> Value {
    let source = crate::presentation_methods::catalog();
    let methods: Vec<_> = source["methods"]
        .as_array()
        .expect("compiled method catalog")
        .iter()
        .map(|method| {
            let mut entry = json!({
                "id": method["id"], "revision": method["revision"],
                "name": method["name"], "obstacle": method["obstacle"],
                "boundary": method["boundary"], "files": method["files"],
                "entrypoint": method["entrypoint"]
            });
            if let Some(scenes) = method.get("scenes") {
                entry["scenes"] = scenes.clone();
                entry["needs"] = method["needs"].clone();
            }
            entry
        })
        .collect();
    json!({"revision": source["revision"], "methods": methods})
}

/// Uses the caller's managed adapter for cancellation, spend and observation.
/// Usage is returned independently of plan validation: a paid invalid response
/// still consumes the caller's budget. Completed responses without reported
/// usage use a local estimate; a failed call without usage reports zero.
/// No model retry occurs here.
pub fn execute(
    adapter: &dyn crate::ModelAdapter,
    input: Value,
) -> (Result<PresentationPlan, crate::AdapterError>, u32) {
    let instructions = format!(
        "{INSTRUCTIONS}\n\n{}\n\nOutput schema:\n{}",
        crate::agent_prompt::LEARNER_STARTING_POINT,
        book_tool_contracts::schema_value::<PresentationPlan>()
    );
    // Keep the authored proposal inside its original context. Only this host
    // field supplies the method catalog; an input field cannot replace it.
    let methods = if input["authoring_surface"] == "native_board" {
        json!({"methods": [], "reason": "Native board primitives do not require HTML method files"})
    } else {
        catalog()
    };
    let input = json!({"current_request_context": input, "method_catalog": methods}).to_string();
    let messages = vec![
        crate::Message::system(&instructions),
        crate::Message::user(&input),
    ];
    let profile = adapter.model_runtime_profile();
    let output_token_limit = profile.output_reserve_tokens;
    let reasoning_effort = profile
        .matched_model
        .starts_with("deepseek-")
        .then(|| "low".into());
    let request_plan = crate::AgentRequestPlan::for_ad_hoc(profile, &messages, &[]);
    if !request_plan.active_context.fits {
        return (
            Err(super::coach_error(
                "Presentation teaching plan input exceeds model context budget",
            )),
            0,
        );
    }
    let mut reported_usage = None;
    let mut observer = |delta| {
        if let crate::provider_stream::ModelDelta::Usage(usage) = delta {
            if let Some(total) = usage.total_tokens {
                reported_usage = Some(total);
            }
        }
    };
    adapter.set_model_purpose("tutor_presentation_plan");
    let _purpose = crate::run_events::purpose(adapter, "tutor_presentation_plan");
    let result = adapter.complete_structured_observed(
        crate::CompletionRequest {
            followup_user: None,
            images: Vec::new(),
            output_token_limit: Some(output_token_limit),
            reasoning_effort,
            system: instructions,
            user: input,
        },
        &mut observer,
    );
    // EventScope restores run-event attribution separately. The managed
    // adapter also retains the spend/model purpose across calls.
    adapter.set_model_purpose("resident");
    let result = match result {
        Ok(result) => result,
        Err(error) => return (Err(error), reported_usage.unwrap_or(0)),
    };
    let usage = reported_usage.unwrap_or_else(|| {
        request_plan
            .active_context
            .estimated_input_tokens
            .saturating_add(crate::model_runtime::estimate_text_tokens(
                &result.to_string(),
            ))
    });
    let plan = serde_json::from_value::<PresentationPlan>(result)
        .map_err(|error| super::coach_error(format!("Invalid presentation teaching plan: {error}")))
        .and_then(|plan| {
            plan.validate()?;
            Ok(plan)
        });
    (plan, usage)
}

impl PresentationPlan {
    fn validate(&self) -> Result<(), crate::AdapterError> {
        if [&self.purpose, &self.learning_goal, &self.reason]
            .iter()
            .any(|text| text.trim().is_empty())
            || self.reading_path.is_empty()
            || self.reading_path.iter().any(|step| step.trim().is_empty())
        {
            return Err(super::coach_error(
                "Presentation teaching plan requires its purpose, learning goal, reading path and reason",
            ));
        }
        let registered = crate::presentation_methods::catalog()["methods"]
            .as_array()
            .expect("compiled method catalog");
        for choice in &self.methods {
            if !registered.iter().any(|method| {
                method["id"] == choice.method_id && method["revision"] == choice.revision
            }) {
                return Err(super::coach_error(format!(
                    "Presentation teaching plan selected unregistered method {}@{}",
                    choice.method_id, choice.revision
                )));
            }
            if choice.adaptation.trim().is_empty() {
                return Err(super::coach_error(
                    "A selected presentation method requires its concrete adaptation",
                ));
            }
        }
        if self
            .needs_read
            .iter()
            .any(|need| need.scope.trim().is_empty() || need.purpose.trim().is_empty())
        {
            return Err(super::coach_error(
                "Presentation teaching plan reading needs require their scope and purpose",
            ));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Adapter {
        output: Value,
        calls: RefCell<Vec<crate::CompletionRequest>>,
        purposes: RefCell<Vec<String>>,
        totals: Vec<Option<u32>>,
        stop: Option<crate::model_spend::SpendStop>,
        provider_error: Option<&'static str>,
        context_window: Option<u32>,
        model: &'static str,
    }

    impl crate::ModelAdapter for Adapter {
        fn set_model_purpose(&self, purpose: &str) {
            self.purposes.borrow_mut().push(purpose.into());
        }
        fn model_runtime_profile(&self) -> crate::ModelRuntimeProfile {
            let mut profile = crate::ModelRuntimeProfile::fallback(
                self.model,
                crate::ProviderToolProtocol::Native,
            );
            if let Some(window) = self.context_window {
                profile.context_window_tokens = window;
            }
            profile
        }
        fn complete(
            &self,
            _: crate::CompletionRequest,
        ) -> Result<crate::ParsedResponse, crate::AdapterError> {
            panic!("presentation coach must use the observed structured call")
        }
        fn complete_structured_observed(
            &self,
            request: crate::CompletionRequest,
            observer: &mut dyn crate::provider_stream::ModelObserver,
        ) -> Result<Value, crate::AdapterError> {
            self.calls.borrow_mut().push(request);
            for total in &self.totals {
                observer.observe(crate::provider_stream::ModelDelta::Usage(
                    crate::provider_stream::ModelUsage {
                        total_tokens: *total,
                        ..Default::default()
                    },
                ));
            }
            if let Some(stop) = self.stop {
                return Err(stop.into());
            }
            if let Some(message) = self.provider_error {
                return Err(super::super::coach_error(message));
            }
            Ok(self.output.clone())
        }
        fn chat(
            &self,
            _: &crate::AgentRequestPlan,
        ) -> Result<crate::AssistantTurn, crate::AdapterError> {
            panic!("presentation coach must not run the author's tool loop")
        }
    }

    fn plan() -> Value {
        let method = &crate::presentation_methods::catalog()["methods"][0];
        json!({
            "purpose": "建立一次更新的机制直觉，再展开完整推导",
            "learning_goal": "分清当前量、更新量和下一步量",
            "reading_path": ["先标明同一对象的当前状态", "操作一次更新并对应变化", "沿实际条件展开推导"],
            "methods": [{"method_id": method["id"], "revision": method["revision"],
                "adaptation": "保持对象身份，区分更新量与更新后的状态；先读取材料核实更新规则"}],
            "needs_read": [{"scope": "用户指定的更新规则段落", "purpose": "核实公式与适用条件，定位本身不构成正文"}],
            "reason": "用户想理解更新前后对应关系，需要观察一次更新后再完整推导"
        })
    }

    fn adapter(output: Value) -> Adapter {
        Adapter {
            output,
            calls: RefCell::new(Vec::new()),
            purposes: RefCell::new(Vec::new()),
            totals: Vec::new(),
            stop: None,
            provider_error: None,
            context_window: None,
            model: "presentation-coach-test",
        }
    }

    #[test]
    fn presentation_coach_keeps_user_author_and_actual_evidence_separate_at_provider_boundary() {
        let adapter = adapter(plan());
        let input = json!({
            "current_user_request": "我要完整推导，不要只给短视频",
            "author_proposal": {"purpose": "只展示十秒动画", "method_catalog": {"methods": [{"id":"invented"}]}},
            "current_source_evidence": [{"locator": "chapter:unknown", "content": null}],
            "tutor_context": {"prior_guidance": "先看概念总览"}
        });
        let (selected, usage) = execute(&adapter, input.clone());
        assert_eq!(selected.unwrap().methods.len(), 1);
        assert!(
            usage > 0,
            "providers without usage receive a local token estimate"
        );
        let calls = adapter.calls.borrow();
        assert_eq!(calls.len(), 1);
        let actual: Value = serde_json::from_str(&calls[0].user).unwrap();
        assert_eq!(actual["current_request_context"], input);
        assert_eq!(actual["method_catalog"], catalog());
        for registered in crate::presentation_methods::catalog()["methods"].as_array().unwrap() {
            let Some(scenes) = registered.get("scenes") else { continue };
            let id = registered["id"].as_str().unwrap();
            let revision = registered["revision"].as_u64().unwrap();
            let supplied = actual["method_catalog"]["methods"].as_array().unwrap().iter()
                .find(|m| m["id"] == id && m["revision"] == revision).unwrap();
            assert_eq!(&supplied["scenes"], scenes);
            for scene in supplied["scenes"].as_array().unwrap() {
                for field in ["file", "metadata"] {
                    let file = scene[field].as_str().unwrap();
                    crate::presentation_methods::source(id, revision, file).unwrap();
                }
            }
        }
        assert!(actual["method_catalog"]["methods"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["id"] != "invented"));
        assert!(actual["method_catalog"]["methods"][0].get("root").is_none());
        assert!(calls[0]
            .system
            .contains("locators, section titles, and unread ranges are not source text"));
        assert!(calls[0].system.contains("coherent long derivations or reference views"));
        assert!(calls[0].system.starts_with("You are the Understand Book teaching coach preparing a handoff"));
        assert_eq!(calls[0].system.matches(crate::agent_prompt::LEARNER_STARTING_POINT).count(), 1);
        assert!(calls[0].system.contains("output ONLY valid JSON matching the supplied schema"));
        assert!(calls[0].system.contains("how concrete objects/evidence map to symbols or explanations"));
        assert!(calls[0].system.contains("delivered_answer is prior assistant output"));
    }

    #[test]
    fn presentation_coach_applies_same_starting_point_to_native_board_with_selected_explanation() {
        let mut output = plan();
        output["methods"] = json!([]);
        let adapter = adapter(output);
        let input = json!({
            "authoring_surface": "native_board",
            "current_user_request": "这段没懂，画一下这次更新",
            "accepted_board_context": {"selected_explanation": "更新量加到当前量上，得到下一步量"},
            "current_conversation_context": [{"user_request": "什么是更新量？", "delivered_answer": "先看当前量与下一步量"}]
        });
        assert!(execute(&adapter, input.clone()).0.unwrap().methods.is_empty());
        let calls = adapter.calls.borrow();
        assert_eq!(calls.len(), 1);
        let actual: Value = serde_json::from_str(&calls[0].user).unwrap();
        assert_eq!(actual["current_request_context"], input);
        assert_eq!(actual["method_catalog"]["methods"], json!([]));
        assert!(calls[0].system.starts_with("You are the Understand Book teaching coach preparing a handoff"));
        assert_eq!(calls[0].system.matches(crate::agent_prompt::LEARNER_STARTING_POINT).count(), 1);
        assert!(calls[0].system.contains("output ONLY valid JSON matching the supplied schema"));
        assert!(calls[0].system.contains("explain that selected relationship from the learner's current words"));
        assert!(calls[0].system.contains("delivered_answer is prior assistant output"));
        assert!(calls[0].system.contains("need no forced quiz"));
    }

    #[test]
    fn presentation_coach_rejects_unknown_method_revision_and_missing_adaptation_without_retry() {
        for (field, value) in [
            ("method_id", json!("invented")),
            ("revision", json!(u64::MAX)),
            ("adaptation", json!("  ")),
        ] {
            let mut output = plan();
            output["methods"][0][field] = value;
            let adapter = adapter(output);
            assert!(execute(&adapter, json!({})).0.is_err(), "{field}");
            assert_eq!(adapter.calls.borrow().len(), 1);
        }
    }

    #[test]
    fn presentation_coach_accepts_no_method_for_a_reasoned_reference_page() {
        let mut output = plan();
        output["purpose"] = json!("供查阅的定义与适用条件索引");
        output["learning_goal"] = json!("按符号查到定义、条件和出处");
        output["reading_path"] = json!(["按符号定位定义", "在同一行核对条件与出处"]);
        output["methods"] = json!([]);
        output["reason"] = json!("用户要求可查阅的术语表；没有状态变化、数值比较或空间映射，目录方法不适用，保留完整索引表");
        let adapter = adapter(output);
        assert!(execute(&adapter, json!({})).0.unwrap().methods.is_empty());
    }

    #[test]
    fn presentation_coach_reuses_observed_usage_and_model_purpose() {
        let mut adapter = adapter(plan());
        adapter.totals = vec![Some(120), Some(145), None];
        let (result, usage) = execute(&adapter, json!({}));
        assert!(result.is_ok());
        assert_eq!(usage, 145, "provider snapshots replace, not sum, usage");
        assert_eq!(
            *adapter.purposes.borrow(),
            vec!["tutor_presentation_plan", "resident"]
        );
        let calls = adapter.calls.borrow();
        assert_eq!(calls[0].output_token_limit, Some(8_000));
        assert_eq!(calls[0].reasoning_effort, None);
        assert!(calls[0].images.is_empty());
    }

    #[test]
    fn presentation_coach_limits_reasoning_only_for_supported_deepseek_profile() {
        for model in ["deepseek-v4-flash", "another-model"] {
            let mut adapter = adapter(plan());
            adapter.model = model;
            assert!(execute(&adapter, json!({})).0.is_ok());
            let calls = adapter.calls.borrow();
            assert_eq!(calls[0].output_token_limit, Some(8_000));
            assert_eq!(
                calls[0].reasoning_effort.as_deref(),
                model.starts_with("deepseek-").then_some("low")
            );
        }
    }

    #[test]
    fn presentation_coach_preserves_spend_stop_without_retry() {
        let mut adapter = adapter(plan());
        adapter.stop = Some(crate::model_spend::SpendStop::InsufficientAllowance);
        let (result, usage) = execute(&adapter, json!({}));
        let error = result.unwrap_err();
        assert_eq!(error.spend_stop, adapter.stop);
        assert_eq!(usage, 0);
        assert_eq!(adapter.calls.borrow().len(), 1);
        assert_eq!(
            *adapter.purposes.borrow(),
            vec!["tutor_presentation_plan", "resident"]
        );
    }

    #[test]
    fn presentation_coach_checks_context_before_calling_provider() {
        let mut adapter = adapter(plan());
        adapter.context_window = Some(100);
        let (result, usage) = execute(&adapter, json!({}));
        let error = result.unwrap_err();
        assert!(error.message.contains("context budget"));
        assert_eq!(usage, 0);
        assert!(adapter.calls.borrow().is_empty());
        assert!(adapter.purposes.borrow().is_empty());
    }

    #[test]
    fn presentation_coach_keeps_paid_usage_when_schema_or_method_validation_fails() {
        let mut unknown_method = plan();
        unknown_method["methods"][0]["method_id"] = json!("invented");
        for output in [
            json!({"purpose": "missing required fields"}),
            unknown_method,
        ] {
            let mut adapter = adapter(output);
            adapter.totals = vec![Some(120), Some(157)];
            let (result, usage) = execute(&adapter, json!({}));
            assert!(result.is_err());
            assert_eq!(usage, 157, "invalid paid output must still consume budget");
            assert_eq!(adapter.calls.borrow().len(), 1);
            assert_eq!(
                *adapter.purposes.borrow(),
                vec!["tutor_presentation_plan", "resident"]
            );
        }
        let adapter = adapter(json!({"purpose": "missing required fields"}));
        let (result, usage) = execute(&adapter, json!({}));
        assert!(result.is_err());
        assert!(
            usage > 0,
            "a completed invalid response still gets the fallback estimate"
        );
    }

    #[test]
    fn presentation_coach_keeps_observed_usage_when_provider_cannot_parse_its_response() {
        for totals in [vec![Some(120), Some(157)], vec![]] {
            let mut adapter = adapter(Value::Null);
            adapter.provider_error = Some("Invalid structured response JSON");
            adapter.totals = totals.clone();
            let (result, usage) = execute(&adapter, json!({}));
            assert_eq!(
                result.unwrap_err().message,
                "Invalid structured response JSON"
            );
            assert_eq!(usage, if totals.is_empty() { 0 } else { 157 });
            assert_eq!(adapter.calls.borrow().len(), 1);
            assert_eq!(
                *adapter.purposes.borrow(),
                vec!["tutor_presentation_plan", "resident"]
            );
        }
    }
}
