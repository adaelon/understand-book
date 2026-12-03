use super::*;
use serde_json::{json, Value};

struct LinkedHistory<'a> {
    inner: BorrowedResidentState<'a>,
    reads: Vec<Value>,
}
impl ResidentStatePort for LinkedHistory<'_> {
    fn workspace_records_available(&self) -> bool { true }
    fn workspace_records(&mut self, request: Value) -> Result<Value, ToolError> {
        self.reads.push(request.clone());
        Ok(if request["operation"] == "list" {
            json!({"records":[{"selection":{"source_learning_workspace_id":null,"chat_session_id":"original-chat","turn_ids":["original-turn"]}}],"next":null})
        } else {
            assert_eq!(request["chat_session_id"], "original-chat");
            json!({"selection":{"source_learning_workspace_id":null,"chat_session_id":"original-chat"},"historical":true,"current_mastery":false,
                "records":[{"kind":"fact","record":{"event_id":"original-fact","learner_quote":"我能展开链式法则，但尚不会写反向传播"}}],"next":null})
        })
    }
    fn submit_private<R>(&mut self, operation: impl FnOnce(&mut MemoryStore) -> R) -> Result<R,ToolError> { self.inner.submit_private(operation) }
    fn read_live_reader<R>(&mut self, operation: impl FnOnce(&Reader) -> R) -> Result<R,ToolError> { self.inner.read_live_reader(operation) }
    fn apply_reader<R>(&mut self, operation: impl FnOnce(&mut MemoryStore,&mut Reader) -> R) -> Result<R,ToolError> { self.inner.apply_reader(operation) }
    fn reader_input(&mut self, book:&Book, question:&str)->crate::run_context::ReaderInputSnapshot { self.inner.reader_input(book,question) }
}

#[test]
fn w6_selected_history_enters_actual_model_read_loop_without_enabling_teaching() {
    let book = book();
    let mut store = MemoryStore::open(tmp("w6-history-context")).unwrap();
    let mut reader = Reader::new(&book, DEFAULT_RADIUS);
    let snapshot = default_profile_snapshot(&book, &store, "t0");
    let adapter = RequestPlanRecordingAdapter::new(vec![
        turn_calls(vec![call("prior", "workspace.records.read", r#"{"operation":"read","chat_session_id":"original-chat","limit":8}"#)]),
        turn_final("原记录中你能展开链式法则，但还没有写过反向传播；这次先结合当前例子继续。"),
    ], vec![]);
    let mut context = RunContext::new(new_session(), OuterConfig::default(), adapter.model_runtime_profile());
    let mut port = LinkedHistory { inner: BorrowedResidentState { store: &mut store, reader: &mut reader }, reads:vec![] };
    let result = run_context(&book,&mut port,&adapter,&mut context,&snapshot,&ResidentTurnResources::default(),None,
        &mut EphemeralCompactionCheckpointSink::default(),"结合我带入的旧学习记录继续","t0").unwrap();
    assert!(!result.incomplete);
    assert_eq!(port.reads.len(),2);
    assert_eq!(port.reads[0]["operation"],"list");
    assert_eq!(port.reads[1]["operation"],"read");
    assert!(context.tutor.is_none(),"reading old records cannot resume the old stage");
    let requests = adapter.seen_plans.borrow();
    assert!(requests[0].tools.iter().any(|tool| tool.name == "workspace.records.read"));
    let first = json!(requests[0].ordered_messages()).to_string();
    assert!(first.contains("workspace_records.v1") && first.contains("original-chat"));
    assert!(first.contains("not current mastery"));
    let following = json!(requests[1].ordered_messages()).to_string();
    assert!(following.contains("我能展开链式法则，但尚不会写反向传播"));
    assert!(following.contains("original-fact") && following.contains("source_learning_workspace_id"));
}

fn observing_context(messages: Vec<Message>, adapter: &dyn ModelAdapter, question: &str) -> RunContext {
    let mut context = RunContext::new(messages, OuterConfig::default(), adapter.model_runtime_profile());
    context.goal = Some(crate::goal::ResidentGoal::new("goal".into(), "turn".into(), question.into()));
    context.tutor = Some(json!({"status":"observing"}));
    context
}

fn has_fragment(plan: &AgentRequestPlan, key: &str) -> bool {
    let header = format!("key={key}\n");
    plan.input.iter().filter_map(|message| message.content.as_deref()).any(|text| text.contains(&header))
}

#[test]
fn ordinary_reading_keeps_real_profile_data_and_drops_browsing_after_restore() {
    let book = book();
    let mut store = MemoryStore::open(tmp("reading-records-profile")).unwrap();
    let mut reader = Reader::new(&book, DEFAULT_RADIUS);
    let mut request = SnapshotRequest::current(SnapshotContext::default());
    request.pending_context.push(memory::PendingTurnRef {
        session_id:"other-chat".into(), turn_id:"unreviewed".into(), user_turn_ordinal:1,
        text:"UNRELATED_PENDING_QUESTION".into(),
    });
    request.profile_candidates.push(memory::SnapshotCandidate {
        fact_id:"seen-lid".into(), status:memory::FactStatus::Confirmed, source:FactSource::DeterministicBehavior,
        applicability:Applicability::Any, namespace:"technical_learning".into(),
        key:"concept_activity:lid:1.1".into(), value:"encountered".into(), updated_at:String::new(), reader_note:None,
    });
    let browsing_only = store.project_reader_profile_snapshot(&request);
    store.create_profile_fact(CreateProfileFact {
        scope: ProfileScope::Global, applicability: Applicability::Any,
        payload: ProfilePayload::ExplanationPreference(PreferenceClaim { key:"examples".into(), value:"examples about photography".into() }),
        source: FactSource::UserStated, evidence: vec![EvidenceRef::Turn { session_id:"old".into(), turn_id:"one".into() }],
        confidence:None, sensitivity:Sensitivity::Normal, valid_until:None,
    }, "t0").unwrap();
    let mixed = store.project_reader_profile_snapshot(&request);
    let adapter = RequestPlanRecordingAdapter::new(vec![
        turn_calls(vec![call("read", "book.text", r#"{"lid":"1.1"}"#)]), turn_final("读到了。"),
        turn_calls(vec![call("read-again", "book.text", r#"{"lid":"1.1"}"#)]), turn_final("继续。"),
    ], vec![]);
    let mut port = LinkedHistory { inner: BorrowedResidentState { store:&mut store, reader:&mut reader }, reads:vec![] };
    let mut context = observing_context(new_session(), &adapter, "这段怎样理解？");
    context.response_language = Some(crate::response_language::ResponseLanguage::SimplifiedChinese);
    let run = |context: &mut RunContext, port: &mut LinkedHistory<'_>, snapshot: &ReaderProfileSnapshot, question| {
        run_context(&book, port, &adapter, context, snapshot, &ResidentTurnResources::default(), None,
            &mut EphemeralCompactionCheckpointSink::default(), question, "t0").unwrap()
    };
    let first = run(&mut context, &mut port, &mixed, "这段怎样理解？");
    assert_eq!(first.profile_usage.injected_fact_ids, [mixed.global_core[0].fact_id.as_str()]);
    let previous = crate::active_projection::ActiveModelProjection::capture_request(
        adapter.seen_plans.borrow().last().unwrap(), context.messages.len()-1, Some("records-test"), None,
        &context.tool_declaration_history).unwrap().finish(&context.messages).unwrap();
    let mut restored = observing_context(context.messages, &adapter, "那下一段呢？");
    // The same relation is attached when a displayed comparison links this
    // new question to an earlier completed answer.
    let goal = restored.goal.as_mut().unwrap();
    goal.id = "follow-up".into();
    goal.related_goal_id = Some("goal".into());
    restored.restore_model_projection(Some(previous), Some("records-test"));
    assert!(restored.active_model_projection.is_some());
    let second = run(&mut restored, &mut port, &browsing_only, "那下一段呢？");
    assert!(second.profile_usage.injected_fact_ids.is_empty());
    assert!(port.reads.is_empty(), "book questions never scan the history index");
    let plans = adapter.seen_plans.borrow();
    assert_eq!(plans.len(), 4);
    let (first_wire, _) = crate::native_chat_request_projection("deepseek-flash", &plans[0]);
    let first_chars = first_wire.to_string().chars().count();
    assert!(first_chars < 10_000, "ordinary first provider request has {first_chars} characters");
    for (index, plan) in plans.iter().enumerate() {
        for key in ["agent.workspace_records", "agent.resident_goal", "agent.tool_loop_budget"] {
            assert!(!has_fragment(plan, key), "{key} appeared at sampling {index}");
        }
        assert!(!plan.tools.iter().any(|tool| tool.name == "goal.update"), "goal.update appeared at sampling {index}");
        assert!(!has_fragment(plan, READER_PROFILE_FRAGMENT_KEY));
        assert_eq!(has_fragment(plan, "agent.reader_note"), index < 2);
        let seen = json!(plan.input).to_string();
        assert!(!seen.contains("concept_activity") && !seen.contains("seen-lid"));
        assert!(!seen.contains("UNRELATED_PENDING_QUESTION"));
        assert_eq!(seen.contains("examples about photography"), index < 2);
        assert!(!seen.contains(&mixed.global_core[0].fact_id));
    }
}

#[test]
fn ordinary_reading_discovers_history_and_planned_work_independently() {
    let book = book();
    let mut store = MemoryStore::open(tmp("reading-history-discovery")).unwrap();
    let mut reader = Reader::new(&book, DEFAULT_RADIUS);
    let snapshot = default_profile_snapshot(&book, &store, "t0");
    let adapter = RequestPlanRecordingAdapter::new(vec![
        turn_calls(vec![call("find-history", "tool.search", r#"{"task":"workspace.records.read old chats","required_capabilities":["memory_read"],"scope":"corpus","operation":"explain","effect_mode":"read_only","max_results":3}"#)]),
        turn_calls(vec![call("read-history", "workspace.records.read", r#"{"operation":"read","chat_session_id":"original-chat"}"#)]),
        turn_final("你上次提到了链式法则。"),
        turn_calls(vec![call("find-plan", "tool.search", r#"{"task":"goal.update plan this comparison","required_capabilities":["goal_management"],"scope":"document","operation":"explain","effect_mode":"read_only","max_results":2}"#)]),
        turn_final("两章都讨论了这个问题。"), turn_final("从已经保存的第二步继续。"),
    ], vec![]);
    let mut port = LinkedHistory { inner: BorrowedResidentState { store:&mut store, reader:&mut reader }, reads:vec![] };
    let question = "上次我自己是怎么解释这个过程的？";
    let mut history = observing_context(new_session(), &adapter, question);
    run_context(&book, &mut port, &adapter, &mut history, &snapshot, &ResidentTurnResources::default(), None,
        &mut EphemeralCompactionCheckpointSink::default(), question, "t0").unwrap();
    let comparison = "比较两章的论证，整理各自的条件，再给出一个共同的例子。";
    let mut planning = observing_context(history.messages, &adapter, comparison);
    run_context(&book, &mut port, &adapter, &mut planning, &snapshot, &ResidentTurnResources::default(), None,
        &mut EphemeralCompactionCheckpointSink::default(), comparison, "t1").unwrap();
    let mut continued = observing_context(planning.messages, &adapter, "继续这个任务");
    let goal = continued.goal.as_mut().unwrap();
    goal.apply_update(crate::goal::GoalUpdate::Working {
        focus:"compare chapter results".into(), open_questions:vec![], next_move:"write the comparison".into(), items:None,
    }, "turn", "继续这个任务").unwrap();
    run_context(&book, &mut port, &adapter, &mut continued, &snapshot, &ResidentTurnResources::default(), None,
        &mut EphemeralCompactionCheckpointSink::default(), "继续这个任务", "t1").unwrap();
    assert_eq!(port.reads.iter().map(|r| r["operation"].as_str().unwrap()).collect::<Vec<_>>(), ["list","read"]);
    let plans = adapter.seen_plans.borrow();
    assert_eq!(plans.len(), 6);
    assert!(!has_fragment(&plans[0], "agent.workspace_records"));
    assert!(has_fragment(&plans[1], "agent.workspace_records"));
    assert!(json!(plans[2].input).to_string().contains("original-fact"));
    for plan in &plans[..3] {
        assert!(!has_fragment(plan, "agent.resident_goal"));
        assert!(!has_fragment(plan, "agent.tool_loop_budget"));
    }
    assert!(!has_fragment(&plans[3], "agent.resident_goal"));
    for plan in &plans[4..] {
        assert!(!has_fragment(plan, "agent.workspace_records"));
        assert!(has_fragment(plan, "agent.resident_goal") && has_fragment(plan, "agent.tool_loop_budget"));
        assert!(plan.tools.iter().any(|tool| tool.name == "goal.update"));
    }
    assert!(json!(plans[5].input).to_string().contains("write the comparison"));
}
