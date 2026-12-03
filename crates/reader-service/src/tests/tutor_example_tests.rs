//! TO3: execute published requests against real Tutor storage and dispatch.
use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

pub fn example_step(state:&PrivateBookContext<'_>,turn:&AgentTurnRef,mut request:Value,evidence:&[SourceBinding],ranges:&[EvidenceRange]) -> Result<Value,read_tools::ToolError> {
    if request["operation"]=="select" && request["move"]["design_ref"]=="design:accepted-speed" {
        request["move"].as_object_mut().unwrap().remove("design_ref");
    }
    step_with_design(state,turn,request,evidence,ranges)
}

pub fn discrimination(state: &mut AppState) {
    let run = prepare(state);
    example_step(&state.private_context(), &run.turn_ref, json!({"operation":"material","object_id":"speed"}), &[], &[]).unwrap();
    example_step(&state.private_context(), &run.turn_ref, json!({"operation":"select","move":{
        "move_id":"discriminate","object_ids":["speed"],"capability":"evaluation","kind":"source_focus",
        "interaction_intent":"neutral","intent_origin":"neutral","prompt":"Which quantities does this source support?","actions":["submit"]}}), &[], &[range()]).unwrap();
    finish(state, &run.turn_ref, &outcome(None));
    let id = format!("delivery:{}:discriminate", run.turn_ref.turn_id);
    json_post(state, "/tutor/display", json!({"delivery_ref":id}));
    json_post(state, "/tutor/action", json!({"operation_id":"to3-discrimination","delivery_ref":id,
        "action":"submit","response":"The source supports total distance; colour is not supported."}));
}

// A model must resolve sample placeholders from the current runtime data, not
// treat a tool definition as the identity of the learner's latest expression.
pub fn resolve_example_references(plan: &AgentRequestPlan, input: &mut Value) {
    let field = if input["operation"] == "assess" {
        assert_eq!(input["action_ref"], "<pending_assessment_action_ref>");
        "pending_assessment_refs"
    } else if input["nature"] == "hypothesis" {
        assert_eq!(input["fact_refs"], json!(["<learner_expression_fact_ref>"]));
        "uninterpreted_fact_refs"
    } else { return; };
    let view = sampled_learner_view(plan);
    let reference = view[field].as_array().and_then(|refs| refs.first())
        .expect("the advertised example requires an actual current reference").clone();
    if input["operation"] == "assess" { input["action_ref"] = reference; }
    else { input["fact_refs"] = json!([reference]); }
}

pub fn sampled_learner_view(plan: &AgentRequestPlan) -> Value {
    plan.input.iter().rev()
        .filter_map(|message| message.content.as_deref())
        .flat_map(str::lines)
        .find_map(|line| line.starts_with("Current learner view (")
            .then(|| serde_json::from_str(line.split_once(": ").unwrap().1).unwrap()))
        .expect("the sampled request must carry the actual current learner view")
}

pub fn sampled_execution_guidance(plan: &AgentRequestPlan) -> Value {
    plan.input.iter().rev().filter_map(|message| message.content.as_deref())
        .flat_map(str::lines).find_map(|line| line.starts_with("Current Tutor execution constraints.")
            .then(|| serde_json::from_str(&line[line.find('{').unwrap()..]).unwrap()))
        .expect("the sampled request carries current execution constraints")
}

pub struct PublishedExample {
    pub example: Value,
    pub previous_design_ref: Option<String>,
    pub stage: AtomicUsize,
    pub observed: Arc<std::sync::Mutex<Vec<Value>>>,
}
impl ModelAdapter for PublishedExample {
    fn complete(&self, _: CompletionRequest) -> Result<ParsedResponse, AdapterError> { unreachable!() }
    fn complete_structured(&self, request: CompletionRequest) -> Result<Value, AdapterError> {
        if let Some(guidance)=fixture_coach_guidance(&request) { return Ok(guidance); }
        if let Some(review)=fixture_delivery_review(&request) { return Ok(review); }
        unreachable!()
    }
    fn chat(&self, plan: &AgentRequestPlan) -> Result<AssistantTurn, AdapterError> {
        let selecting=self.example["operation"]=="select";
        match self.stage.fetch_add(1, Ordering::SeqCst) {
            0 => {
                let mut turn = call("book.text", json!({"lid":"1.1","end_lid":"1.1"}));
                if !plan.tools.iter().any(|t| t.name == "tutor.step") {
                    turn.tool_calls.push(runtime::ToolCall {
                        id: "discover-tutor".into(),
                        name: "tool.search".into(),
                        arguments: json!({"task":"tutor.step","required_capabilities":["memory_write"],"scope":"document","operation":"explain","effect_mode":"read_only","max_results":3}).to_string(),
                    });
                }
                Ok(turn)
            }
            1 if selecting => {
                let spec=plan.tools.iter().find(|t|t.name=="tutor.step").unwrap();
                let mut design=spec.parameters["examples"].as_array().unwrap().iter().find(|e|e["operation"]=="design").unwrap().clone();
                design["design"]["previous_ref"]=json!(self.previous_design_ref);
                Ok(call("tutor.step",design))
            }
            stage if stage==1 || selecting && stage==2 => {
                let spec = plan.tools.iter().find(|t| t.name == "tutor.step").unwrap();
                // Explicit evidence updates use the reference example and the
                // actual expression IDs; ordinary turns no longer advertise an
                // automatic manual-capture example alongside background capture.
                let mut explicit=self.example.clone();
                if explicit["nature"]=="hypothesis" { explicit["fact_refs"]=json!(["<learner_expression_fact_ref>"]); }
                let explicit_examples=json!([explicit]);
                let examples = if self.example["nature"] == "hypothesis" {
                    &explicit_examples
                } else { &spec.parameters["examples"] };
                let mut input = examples.as_array().unwrap().iter().find(|e| {
                    e["operation"] == self.example["operation"] && e["move"]["move_id"] == self.example["move"]["move_id"]
                        && e["nature"] == self.example["nature"]
                }).cloned().or_else(|| {
                    // The compact model contract omits repeated select examples.
                    // Execute those public reference examples through the same real dispatch.
                    selecting.then(|| self.example.clone())
                }).expect("non-selection examples must survive the actual sampled state");
                if selecting {
                    let reference=plan.input.iter().rev().filter(|message|message.role==runtime::Role::Tool)
                        .filter_map(|message|message.content.as_deref().and_then(|text|serde_json::from_str::<Value>(text).ok()))
                        .find_map(|value|value["model_body"]["design_ref"].as_str().map(str::to_owned)).expect("use the actually accepted design result");
                    input["move"]["design_ref"]=json!(reference);
                    // The stable example vocabulary does not override current action constraints.
                    for field in sampled_execution_guidance(plan)["move_forbidden"].as_array().unwrap() {
                        input["move"].as_object_mut().unwrap().remove(field.as_str().unwrap());
                    }
                }
                resolve_example_references(plan, &mut input);
                self.observed.lock().unwrap().push(input.clone());
                Ok(call("tutor.step", input))
            }
            2 if self.example["operation"] != "select" && self.example["operation"] != "outside"
                && plan.tools.iter().find(|t| t.name == "tutor.step").is_some_and(|t| t.parameters["properties"].get("move").is_some()) =>
                Ok(call("tutor.step", json!({"operation":"outside"}))),
            _ => Ok(answer("Average speed uses total distance divided by total time.")),
        }
    }
}

#[test]
fn tutor_to3_published_examples_execute_through_resident_dispatch() {
    let canonical = runtime::tutor::spec();
    let examples = canonical.parameters["examples"].as_array().unwrap();
    let mut executed = 0;
    // revise requires a real unaccepted draft; host-failure recovery is covered by Runtime teaching_patch_tests.
    for example in examples.iter().filter(|e| !["assess", "revise"].contains(&e["operation"].as_str().unwrap())) {
        let (_root, mut state) = fixture();
        if example["operation"] == "evidence" { discrimination(&mut state); }
        let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let previous_design_ref={
            let store=state.user.learning_store().unwrap();
            store.state().unwrap().control.current_tutor_session_id.as_deref().and_then(|session|
                store.current_teaching_design(session,&state.workspace.book.base.book_id,state.workspace.book.source_fingerprint()).unwrap().map(|event|event.event_id))
        };
        let request = example["move"]["intent_quote"].as_str().unwrap_or("Help me examine average speed.");
        let run=prepare_practice_chat(&mut state,&json!({"message":request}).to_string(),"now").unwrap();
        let previous_design_ref=run.tutor.as_ref().unwrap()["current_design"]["design_ref"].as_str().map(str::to_owned).or(previous_design_ref);
        let owner=run.tutor.as_ref().unwrap()["binding"]["tutor_session_id"].as_str().unwrap().to_owned();
        let adapter=PublishedExample { example:example.clone(), previous_design_ref, stage:AtomicUsize::new(0), observed:observed.clone() };
        let report=agent_run::execute_prepared(&agent_run::BorrowedAppPort(RefCell::new(&mut state)),&adapter,run,Default::default());
        assert_eq!(report.reply.status,200,"{}",report.reply.body);
        let result:Value=serde_json::from_str(&report.reply.body).unwrap();
        let mut published = observed.lock().unwrap()[0].clone();
        if example["operation"]=="select" {
            if let Some(reference)=example["move"].get("design_ref") { published["move"]["design_ref"]=reference.clone(); }
            else { published["move"].as_object_mut().unwrap().remove("design_ref"); }
        }
        if example["nature"] != "hypothesis" { assert_eq!(fixture_model_input(published), fixture_model_input(example.clone())); }
        assert_ne!(result["incomplete"], true, "{example}: {result}");
        let trace = result["trace"].as_array().unwrap();
        let tool = trace.iter().find(|t| t["tool"] == "tutor.step" || t["name"] == "tutor.step");
        // The durable records, not the model's final text, establish acceptance.
        let store = state.user.learning_store().unwrap();
        let turn = state.user.agent_history.sessions[0].turns.last().unwrap();
        let events = store.teaching_turn_events(&owner, &turn.turn_id).unwrap();
        match example["operation"].as_str().unwrap() {
            "select" => {
                let saved = events.iter().find(|e| e.kind == TeachingFact::MoveSelected).expect("selected example persisted");
                assert_eq!(saved.payload["move"]["move_id"], example["move"]["move_id"]);
                assert_eq!(saved.payload["move"]["target"]["source_bindings"][0]["source_id"], state.workspace.book.base.book_id);
                assert!(!store.teaching_deliveries(&state.user.agent_history.sessions[0].id, &turn.turn_id).unwrap().is_empty());
            }
            "evidence" => { store.evidence(&format!("interpretation:{}", example["operation_id"].as_str().unwrap())).unwrap(); }
            "outside" => assert!(events.iter().any(|e| e.payload["outside"] == true)),
            _ => assert!(tool.is_some(), "read operation must appear in trace: {result}"),
        }
        executed += 1;
    }
    assert_eq!(executed, examples.iter().filter(|e|!["assess", "revise"].contains(&e["operation"].as_str().unwrap())).count());
}

#[test]
fn tutor_to3_assess_example_uses_original_open_response() {
    struct AssessmentExample(ChatStubAdapter);
    impl ModelAdapter for AssessmentExample {
        fn complete(&self, _: CompletionRequest) -> Result<ParsedResponse, AdapterError> { unreachable!() }
        fn complete_structured(&self, request: CompletionRequest) -> Result<Value, AdapterError> {
            self.0.complete_structured(request)
        }
        fn chat(&self, plan: &AgentRequestPlan) -> Result<AssistantTurn, AdapterError> {
            let mut turn = self.0.chat(plan)?;
            for tool in &mut turn.tool_calls {
                let request: Value = serde_json::from_str(&tool.arguments).unwrap();
                if tool.name == "tutor.step" && request["operation"] == "assess" {
                    let spec = plan.tools.iter().find(|tool| tool.name == "tutor.step").unwrap();
                    assert!(spec.parameters["examples"].as_array().unwrap().iter().all(|e| e["operation"] != "assess"));
                    let mut actual = sampled_learner_view(plan)["tool_input_examples"]["examples"].as_array().unwrap().iter()
                        .find(|example| example["operation"] == "assess").unwrap().clone();
                    resolve_example_references(plan, &mut actual);
                    tool.arguments = actual.to_string();
                }
            }
            Ok(turn)
        }
    }
    let (_root, mut state) = fixture();
    let spec = runtime::tutor::spec();
    let examples = spec.parameters["examples"].as_array().unwrap();
    let scored = examples.iter().find(|e| e["move"]["assessment"].is_object()).unwrap();
    let explanation = scored["move"]["explanation"].as_str().unwrap();
    let run = prepare(&mut state);
    let mut invalid = scored.clone();
    invalid["move"]["actions"] = json!([]);
    assert!(example_step(&state.private_context(), &run.turn_ref, invalid, &[], &[range()]).unwrap_err().message.contains("允许提交"));
    example_step(&state.private_context(), &run.turn_ref, scored.clone(), &[], &[range()]).unwrap();
    finish(&mut state, &run.turn_ref, &outcome(None));
    let id = format!("delivery:{}:compare-journey-times", run.turn_ref.turn_id);
    let public = json_post(&mut state, "/tutor/activities",
        json!({"session_id":run.turn_ref.session_id,"turn_id":run.turn_ref.turn_id}));
    assert_eq!(public["activities"].as_array().unwrap().len(), 1);
    assert!(public["activities"][0]["move"].get("explanation").is_none());
    assert!(!public.to_string().contains(explanation));
    let displayed = json_post(&mut state, "/tutor/display", json!({"delivery_ref":id}));
    assert!(!displayed.to_string().contains(explanation));
    let response = "A's claim is wrong: the stop makes A's total time 15 minutes, versus B's 12. For the same distance, B takes less total time and has the greater average speed.";
    json_post(&mut state, "/tutor/action", json!({"operation_id":"to3-open","delivery_ref":id,"action":"submit","response":response}));
    let example = examples.iter().find(|e| e["operation"] == "assess").unwrap();
    state.services.adapter = Box::new(AssessmentExample(ChatStubAdapter::scripted(vec![
        call("tutor.step", example.clone()),
        answer(&json!({"items":[{"id":"total-time","verdict":"supported","response_quote":response,
            "sources":[{"lid":"1.1","quote":"total time"}],"reason":"The response includes the stop and uses the equal distances and total times to reject A's claim."}]}).to_string()),
        call("tutor.step", json!({"operation":"outside"})), answer("The response meets the frozen criterion."),
    ])));
    json_post(&mut state, "/agent/chat", json!({"message":"Evaluate my response","teaching_ref":"action:to3-open"}));
    assert_eq!(state.user.learning_store().unwrap().assessment("action:to3-open").unwrap().unwrap().status, memory::assessment::AssessmentStatus::Correct);
    let reveal = json_post(&mut state, "/tutor/action",
        json!({"operation_id":"to3-open-reveal","delivery_ref":id,"action":"reveal"}));
    assert_eq!(reveal["help"]["text"], explanation);
    let help_ref = reveal["help"]["event_id"].as_str().unwrap();
    let offered = state.user.learning_store().unwrap().teaching_event(help_ref).unwrap();
    assert_eq!(offered.kind, TeachingFact::HelpDelivered);
    assert_eq!(offered.payload["text"], explanation);
    assert!(!state.user.learning_store().unwrap().teaching_activity_events(&id).unwrap()
        .iter().any(|e| e.kind == TeachingFact::HelpDisplayed));
    let displayed = json_post(&mut state, "/tutor/help-displayed", json!({"help_ref":help_ref}));
    let store = state.user.learning_store().unwrap();
    let help = store.teaching_event(displayed["event_id"].as_str().unwrap()).unwrap();
    assert_eq!(help.kind, TeachingFact::HelpDisplayed);
    assert_eq!(help.payload["delivery_ref"], id);
    assert_eq!(help.payload["action"], "reveal");
    assert_eq!(help.payload["text"], explanation);
    assert_eq!(help.causal_refs, vec![help_ref.to_string()]);
    // Later explanation does not become help for the earlier, original response.
    let original = store.teaching_event("action:to3-open").unwrap();
    assert_eq!(original.payload["response"], response);
    assert_eq!(original.payload["assistance_refs"], json!([]));
}

#[test]
fn tutor_to3_observing_examples_keep_teaching_disabled() {
    let spec = runtime::tutor::spec();
    for example in spec.parameters["examples"].as_array().unwrap().iter().filter(|e|
        e["operation"] == "trace" || e["operation"] == "understanding" || e["nature"] == "hypothesis") {
        let (_root, mut state) = fixture();
        discrimination(&mut state);
        let revision = state.user.learning_store().unwrap().state().unwrap().control.revision;
        legacy_control(&mut state,  json!({"operation_id":"to3-off","expected_revision":revision,"action":{"kind":"set_enabled","enabled":false}}));
        let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
        state.services.adapter = Box::new(PublishedExample { example:example.clone(), previous_design_ref:None, stage:AtomicUsize::new(0), observed:observed.clone() });
        let result = json_post(&mut state, "/agent/chat", json!({"message":"I am asking about the denominator."}));
        let published = observed.lock().unwrap()[0].clone();
        if example["nature"] != "hypothesis" { assert_eq!(published, *example); }
        assert_eq!(result["incomplete"], false);
        let store = state.user.learning_store().unwrap();
        assert!(!store.state().unwrap().control.enabled);
        if example["nature"] == "hypothesis" {
            let evidence = store.evidence("interpretation:to3-hypothesis").unwrap();
            assert_eq!(evidence.fact_refs, vec![published["fact_refs"][0].as_str().unwrap().to_string()]);
            assert_eq!(evidence.learner_quote, "I am asking about the denominator.");
        }
        let chat = &state.user.agent_history.sessions[0];
        assert!(store.teaching_deliveries(&chat.id, &chat.turns.last().unwrap().turn_id).unwrap().is_empty());
    }
}

#[test]
fn tutor_to3_examples_keep_source_fact_help_and_pause_preconditions() {
    let (_root, mut state) = fixture();
    discrimination(&mut state);
    let run = prepare(&mut state);
    let spec = runtime::tutor::spec();
    let examples = spec.parameters["examples"].as_array().unwrap();
    let select = examples.iter().find(|e| e["move"]["hint"].is_string()).unwrap();
    assert!(example_step(&state.private_context(), &run.turn_ref, select.clone(), &[], &[]).is_err());
    example_step(&state.private_context(), &run.turn_ref, select.clone(), &[], &[range()]).unwrap();
    finish(&mut state, &run.turn_ref, &outcome(None));
    let delivery = format!("delivery:{}:compare-times", run.turn_ref.turn_id);
    json_post(&mut state, "/tutor/display", json!({"delivery_ref":delivery}));
    for action in ["request_hint", "reveal"] {
        let result = json_post(&mut state, "/tutor/action", json!({"operation_id":format!("to3-{action}"),"delivery_ref":delivery,"action":action}));
        let key = if action == "request_hint" { "hint" } else { "explanation" };
        assert_eq!(result["help"]["text"], select["move"][key]);
    }
    let hypothesis = examples.iter().find(|e| e["nature"] == "hypothesis").unwrap();
    let mut false_fact = hypothesis.clone();
    false_fact["fact_refs"] = json!([delivery]);
    assert!(example_step(&state.private_context(), &run.turn_ref, false_fact, &[], &[range()]).is_err());
    let revision = state.user.learning_store().unwrap().state().unwrap().control.revision;
    legacy_control(&mut state,  json!({"operation_id":"to3-pause","expected_revision":revision,"action":{"kind":"set_enabled","enabled":false}}));
    assert!(example_step(&state.private_context(), &run.turn_ref, select.clone(), &[], &[range()]).is_ok());
}
