use super::*;
use serde_json::{json, Value};
use std::sync::mpsc::{self, Receiver, Sender};

const DEADLINE: Duration = Duration::from_secs(15);

mod goal_examples { include!("goal_example_tests.rs"); }

#[test]
fn follow_up_http_preserves_quote_private_turns_and_admission_on_restart() {
    let provider = Provider::new();
    let (running, root) = fixture("follow-up-http");
    let book_dir = running.state.lock().unwrap().workspace.book_dir.clone();
    let reopen = || {
        let mut config = ServerHostConfig::desktop(root.join("library"), root.join("dist"));
        config.book_dir = Some(book_dir.clone());
        start_server_with_memory_path(config, root.join("memory/memory.json")).unwrap()
    };
    let get = |server: &RunningServer, path| {
        let (status, reply) = http(&server.url, "GET", path, Value::Null);
        assert_eq!(status, 200, "{reply}");
        reply
    };
    let post = |server: &RunningServer, path, body| {
        let (status, reply) = http(&server.url, "POST", path, body);
        assert!((200..300).contains(&status), "{path}: HTTP {status}: {reply}");
        reply
    };

    running.set_provider_config(provider.config.clone());
    let original_question = "这次实验的八分差是怎么来的？";
    let answer = "先看对照组。🧪这里的对照组照常上课。";
    let question = "这里的对照组也上课吗？";
    let parent_run = chat(&running, original_question);
    provider.next().answer(answer);
    let (status, reply) = parent_run.join().unwrap();
    assert_eq!(status, 200, "{reply}");
    let parent_view = get(&running, "/agent/history");
    let parent = parent_view["active_session_id"].as_str().unwrap();
    let parent_turn = &parent_view["current"]["turns"][0];
    let offset = answer[..answer.rfind("对照组").unwrap()].encode_utf16().count();
    let create = json!({"parent_session_id":parent, "parent_turn_id":parent_turn["turn_id"],
        "anchor":{"start_part":0,"start_offset":offset,"end_part":0,"end_offset":offset+3,"excerpt":"对照组"},
        "question":question,"client_request_id":"first-follow-up-http"});
    let child = post(&running, "/agent/follow-ups", create.clone())["session_id"].as_str().unwrap().to_owned();
    let path = format!("/agent/follow-ups?session_id={child}");
    let preview = get(&running, &path);
    let child_node = preview["nodes"].as_array().unwrap().iter().find(|n| n["session_id"] == child).unwrap();
    assert_eq!(child_node["status"], "unsent");
    assert_eq!(child_node["origin"]["anchor"], create["anchor"]);
    assert_eq!(get(&running, "/agent/history")["active_session_id"], parent);
    assert!(provider.steps.try_recv().is_err(), "preview must not dispatch a model request");
    running.shutdown();

    // Reopen after the child was created but before the first turn was accepted.
    let running = reopen();
    running.set_provider_config(provider.config.clone());
    assert_eq!(post(&running, "/agent/follow-ups", create.clone())["session_id"], child);
    post(&running, "/agent/history/select", json!({"session_id":child}));
    let first = json!({"session_id":child,"message":question,"client_request_id":create["client_request_id"],"expected_chat_head":null});
    let receipt = post(&running, "/agent/runs", first.clone());
    let turn_id = receipt["turn_id"].as_str().unwrap();
    let step = provider.next();
    let sent = step.request["messages"].as_array().unwrap().iter().rev()
        .find(|m| m["role"] == "user").unwrap()["content"].as_str().unwrap();
    assert!(sent.contains(question) && sent.contains(original_question) && sent.contains("对照组照常上课"), "{sent}");
    step.answer("这组学生照常学习同一单元。");
    assert_eq!(terminal(&running, turn_id).execution_state, "completed");
    let ordinary = chat(&running, "那谁在使用软件？");
    provider.next().answer("另一组使用软件。");
    let (status, reply) = ordinary.join().unwrap();
    assert_eq!(status, 200, "{reply}");
    running.shutdown();

    // Both transcripts, the selected occurrence and the accepted request survive reloading JSONL.
    let running = reopen();
    let recovered = get(&running, "/agent/history");
    assert_eq!(recovered["active_session_id"], child);
    let turns = recovered["current"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert_eq!(turns[0]["user"], question);
    assert_eq!(turns[0]["turn_id"], turn_id);
    assert_eq!(turns[1]["user"], "那谁在使用软件？");
    assert_eq!(post(&running, "/agent/runs", first)["turn_id"], turn_id);
    let preview = get(&running, &path);
    let nodes = preview["nodes"].as_array().unwrap();
    assert_eq!(nodes.len(), 2);
    let child_node = nodes.iter().find(|n| n["session_id"] == child).unwrap();
    assert_eq!(child_node["origin"]["anchor"], create["anchor"]);
    assert_eq!(child_node["question"], "那谁在使用软件？");
    assert_eq!(child_node["answer"], "另一组使用软件。");
    let returned = post(&running, "/agent/history/select", json!({"session_id":parent}));
    assert_eq!(returned["current"]["turns"].as_array().unwrap().len(), 1);
    assert_eq!(returned["current"]["turns"][0]["user"], original_question);
    assert_eq!(returned["current"]["turns"][0]["turn_id"], create["parent_turn_id"]);
    running.shutdown();
}

struct ProviderStep {
    request: Value,
    response: Sender<Value>,
}
impl ProviderStep {
    fn finish(self, message: Value) {
        self.response.send(json!({"choices":[{"message":message,"finish_reason":"stop"}], "usage":{"total_tokens":1}})).unwrap();
    }
    fn answer(self, text: &str) {
        self.finish(json!({"role":"assistant","content":text}));
    }
    fn tool(self, name: &str, arguments: Value) {
        self.finish(json!({"role":"assistant","content":null,"tool_calls":[{
            "id":"call-test", "type":"function", "function":{"name":name,"arguments":arguments.to_string()}
        }]}));
    }
}
struct Provider {
    config: ProviderConfig,
    steps: Receiver<ProviderStep>,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}
impl Provider {
    fn new() -> Self {
        let server = Server::http("127.0.0.1:0").unwrap();
        let address = server.server_addr().to_ip().unwrap();
        let (send, steps) = mpsc::channel();
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        let handle = thread::spawn(move || {
            while !stopped.load(Ordering::Acquire) {
                let Some(mut request) = server.recv_timeout(Duration::from_millis(100)).unwrap()
                else {
                    continue;
                };
                let mut body = String::new();
                request.as_reader().read_to_string(&mut body).unwrap();
                let body: Value = serde_json::from_str(&body).unwrap();
                // These tests control Resident requests. The host also runs an
                // observation coach after delivery; answer that independent job
                // here so it cannot consume the next scripted Resident reply.
                if let Some(response) = observation_coach_response(&body) {
                    let _ = request.respond(
                        tiny_http::Response::from_string(response.to_string()).with_header(
                            tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap(),
                        ),
                    );
                    continue;
                }
                let (response, receive) = mpsc::channel();
                if send
                    .send(ProviderStep {
                        request: body,
                        response,
                    })
                    .is_err()
                {
                    break;
                }
                let Ok(body) = receive.recv_timeout(DEADLINE) else {
                    break;
                };
                let _ = request.respond(
                    tiny_http::Response::from_string(body.to_string()).with_header(
                        tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap(),
                    ),
                );
            }
        });
        Self {
            config: ProviderConfig::from_values(
                "native",
                "test-key",
                format!("http://{address}"),
                "test-model",
            )
            .unwrap(),
            steps,
            stop,
            handle: Some(handle),
        }
    }
    fn next(&self) -> ProviderStep {
        self.steps
            .recv_timeout(DEADLINE)
            .expect("expected model request")
    }
}

fn observation_coach_response(request: &Value) -> Option<Value> {
    let messages = request["messages"].as_array()?;
    if !messages.first()?["content"].as_str()?.starts_with("You record learning observations from completed Understand Book exchanges.") {
        return None;
    }
    let input: Value = serde_json::from_str(messages.iter()
        .find(|message| message["role"] == "user")?["content"].as_str()?).ok()?;
    if input["trigger"] != "after_turn" || input["teaching_context"]["status"] != "observing" {
        return None;
    }
    let observations: Vec<_> = input["observation_facts"].as_array()?.iter()
        .filter(|fact| fact["already_interpreted"] != true)
        .map(|fact| json!({"fact_ref":fact["fact_ref"], "decision":"no_new_information",
            "reason":"This Resident lifecycle fixture does not infer learner understanding."}))
        .collect();
    let guidance = json!({"observations":observations, "reason":"The delivered response is already recorded."});
    Some(json!({"choices":[{"message":{"role":"assistant", "content":guidance.to_string()},
        "finish_reason":"stop"}], "usage":{"total_tokens":1}}))
}

impl Drop for Provider {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn fixture(name: &str) -> (RunningServer, PathBuf) {
    let root = std::env::temp_dir().join(format!(
        "ub-as2-{name}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let book_dir =
        crate::tests::write_multi_leaf_book(&format!("as2-{name}"), &format!("as2-{name}"), 30);
    let mut config = ServerHostConfig::desktop(root.join("library"), root.join("dist"));
    config.book_dir = Some(book_dir);
    let running = start_server_with_memory_path(config, root.join("memory/memory.json")).unwrap();
    (running, root)
}
fn http(url: &str, method: &str, path: &str, body: Value) -> (u16, Value) {
    use std::io::{Read, Write};
    let authority = url.strip_prefix("http://").unwrap();
    let mut socket = std::net::TcpStream::connect(authority).unwrap();
    socket.set_read_timeout(Some(DEADLINE)).unwrap();
    let body = if method == "GET" {
        String::new()
    } else {
        body.to_string()
    };
    write!(socket, "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut response = String::new();
    socket.read_to_string(&mut response).unwrap();
    let (header, body) = response.split_once("\r\n\r\n").unwrap();
    (
        header.split_whitespace().nth(1).unwrap().parse().unwrap(),
        serde_json::from_str(body).expect(&response),
    )
}
fn chat(running: &RunningServer, message: &str) -> JoinHandle<(u16, Value)> {
    let url = running.url.clone();
    let message = message.to_string();
    thread::spawn(move || http(&url, "POST", "/agent/chat", json!({"message":message})))
}

fn finish_missing_page(provider: &Provider, first: ProviderStep) {
    let mut step = first;
    let mut answers = 0;
    loop {
        if let Some(draft) = pending_goal_compaction(&step.request) {
            step.answer(&draft.to_string());
        } else {
            step.answer("页面尚未交付。");
            answers += 1;
            if answers == 2 { return; }
        }
        step = provider.next();
    }
}

// Long goal-lifecycle fixtures may cross the real context watermark. Preserve
// their source-linked unfinished requests without consuming an ordinary answer.
fn pending_goal_compaction(request: &Value) -> Option<Value> {
    let messages = request["messages"].as_array()?;
    let instruction = messages.last()?["content"].as_str()?;
    if !instruction.starts_with("You are performing a CONTEXT CHECKPOINT COMPACTION") {
        return None;
    }
    let metadata: Value = serde_json::from_str(instruction.lines().last()?).expect("compaction source map");
    let mut obligations = Vec::new();
    let mut coverage = Vec::new();
    for (index, source) in metadata["eligible_items"].as_array().unwrap().iter().enumerate() {
        let id = format!("pending.{index}");
        let position = source["ordered_message_index"].as_u64().unwrap() as usize;
        obligations.push(json!({"item_id":id,"text":messages[position]["content"],
            "source_item_ids":[source["source_item_id"]],"evidence_refs":source["evidence_refs"]}));
        coverage.push(json!({"source_item_id":source["source_item_id"],
            "disposition":"compacted","target_item_ids":[id]}));
    }
    Some(json!({"active_goal":[],"progress":[],"decisions":[],"user_constraints":[],
        "open_obligations":obligations,"unresolved_ambiguities":[],"critical_facts":[],
        "critical_examples":[],"next_steps":[],"source_coverage":coverage}))
}

#[test]
fn goal_completion_requires_a_mounted_delivery_owned_by_the_goal() {
    use crate::goal_turn_delivered;
    use runtime::goal::{GoalRequirement, GoalVerification, ResidentGoal};
    use runtime::orchestrator::{AgentAnswerPart, AgentAnswerView, OuterOutcome};
    use runtime::presentation::PresentationRef;
    let mut goal = ResidentGoal::new("g".into(), "t1".into(), "做一张页面".into());
    goal.requirements = vec![GoalRequirement { id: "page".into(), description: "交付页面".into(), basis_turn_id: "t1".into(), verification: GoalVerification::PresentationDelivery }];
    goal.working.items = serde_json::from_value(json!([{"id":"page","description":"Make and deliver the page","status":"completed"}])).unwrap();
    let reference = PresentationRef { presentation_id: "p1".into(), revision: 1 };
    let other = PresentationRef { presentation_id: "p2".into(), revision: 1 };
    let mut outcome: OuterOutcome = serde_json::from_value(json!({
        "answer":"已完成", "answer_view":{"parts":[{"kind":"markdown","text":"已完成"}],"sources":[]},
        "incomplete":false,"warning":null,"turns":1,"tokens_spent":1,"effects":[],"trace":[]
    })).unwrap();
    assert!(!goal_turn_delivered(&goal, &outcome), "text only");
    goal.result_refs.push("candidate:p1".into());
    assert!(!goal_turn_delivered(&goal, &outcome), "candidate only");
    goal.result_refs.push("preview:p1".into());
    assert!(!goal_turn_delivered(&goal, &outcome), "preview only");
    goal.result_refs.push(serde_json::to_string(&reference).unwrap());
    assert!(!goal_turn_delivered(&goal, &outcome), "delivered but not mounted");
    outcome.answer_view = Some(AgentAnswerView { parts: vec![AgentAnswerPart::Presentation { presentation_id: other.presentation_id, revision: other.revision }], sources: vec![] });
    assert!(!goal_turn_delivered(&goal, &outcome), "other goal's page");
    outcome.answer_view = Some(AgentAnswerView { parts: vec![AgentAnswerPart::Presentation { presentation_id: reference.presentation_id, revision: reference.revision }], sources: vec![] });
    assert!(goal_turn_delivered(&goal, &outcome), "current goal's delivered page");
    outcome.incomplete = true;
    assert!(!goal_turn_delivered(&goal, &outcome), "limit or partial stop");
    outcome.incomplete = false;
    outcome.warning = Some("TURN_LIMIT_EXCEEDED".into());
    assert!(!goal_turn_delivered(&goal, &outcome), "stopped run");
}

#[test]
fn resident_goals_persist_continue_select_and_cancel_without_resurrection() {
    let provider = Provider::new();
    let (running, _) = fixture("goal-lifecycle");
    running.set_provider_config(provider.config.clone());

    let first = chat(&running, "把这一章做成富文本演示");
    let request = provider.next();
    assert!(request.request.to_string().contains("agent.resident_goal"));
    finish_missing_page(&provider, request);
    assert_eq!(first.join().unwrap().0, 200);
    let path = running.state.lock().unwrap().user.history_path.clone();
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    let goal_id = history.sessions[0].goals[0].id.clone();
    assert_eq!(history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Open);
    assert_eq!(history.sessions[0].turns[0].goal_ref.as_ref().unwrap().id, goal_id);
    let visible = http(&running.url, "GET", "/agent/history", Value::Null).1;
    assert_eq!(visible["current"]["goals"][0]["id"], goal_id);
    assert_eq!(visible["current"]["goals"][0]["status"], "open");
    assert_eq!(visible["current"]["turns"][0]["goal_ref"]["id"], goal_id);

    let second = chat(&running, "继续");
    finish_missing_page(&provider, provider.next());
    assert_eq!(second.join().unwrap().0, 200);
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(history.sessions[0].goals.len(), 1);
    assert_eq!(history.sessions[0].turns[1].goal_ref.as_ref().unwrap().id, goal_id);

    let short = chat(&running, "做一个交互网页");
    finish_missing_page(&provider, provider.next());
    assert_eq!(short.join().unwrap().0, 200);
    let short_history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert!(short_history.sessions[0].turns[2].run_summary.as_ref().unwrap().trace.is_empty());
    let recent_goal_id = short_history.sessions[0].goals[1].id.clone();
    let (status, ambiguous) = http(&running.url, "POST", "/agent/chat", json!({"message":"继续"}));
    assert_eq!(status, 400);
    assert_eq!(ambiguous["error_code"], "GOAL_AMBIGUOUS");
    let url = running.url.clone();
    let selected_id = recent_goal_id.clone();
    let continued = thread::spawn(move || http(&url, "POST", "/agent/chat", json!({"message":"继续", "goal_id":selected_id})));
    finish_missing_page(&provider, provider.next());
    assert_eq!(continued.join().unwrap().0, 200);
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(history.sessions[0].goals.len(), 2);
    assert_eq!(history.sessions[0].turns.last().unwrap().goal_ref.as_ref().unwrap().id, recent_goal_id);

    // Multiple open tasks require an explicit goal selection on each continuation.
    let url = running.url.clone();
    let selected_id = goal_id.clone();
    let selected = thread::spawn(move || http(&url, "POST", "/agent/chat", json!({"message":"继续", "goal_id":selected_id})));
    finish_missing_page(&provider, provider.next());
    assert_eq!(selected.join().unwrap().0, 200);
    let url = running.url.clone();
    let selected_id = goal_id.clone();
    let retried = thread::spawn(move || http(&url, "POST", "/agent/chat", json!({"message":"重试", "goal_id":selected_id})));
    finish_missing_page(&provider, provider.next());
    assert_eq!(retried.join().unwrap().0, 200);
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(history.sessions[0].goals.len(), 2);
    assert_eq!(history.sessions[0].turns.last().unwrap().goal_ref.as_ref().unwrap().id, goal_id);

    let url = running.url.clone();
    let cancel = thread::spawn(move || http(&url, "POST", "/agent/goals/cancel", json!({"goal_id":goal_id})));
    assert_eq!(cancel.join().unwrap().0, 200);
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Cancelled);
    assert_eq!(history.sessions[0].goals[1].status, runtime::goal::GoalStatus::Open);
    assert_eq!(history.sessions[0].turns.len(), 6, "cancel must not add a chat turn");
    let second_id = history.sessions[0].goals[1].id.clone();
    let url = running.url.clone();
    let cancel_second = thread::spawn(move || http(&url, "POST", "/agent/goals/cancel", json!({"goal_id":second_id})));
    assert_eq!(cancel_second.join().unwrap().0, 200);
    assert_eq!(crate::session_store::load_chat_storage(&path).unwrap().0.sessions[0].turns.len(), 6);
    let (status, missing) = http(&running.url, "POST", "/agent/chat", json!({"message":"继续"}));
    assert_eq!(status, 400);
    assert_eq!(missing["error_code"], "GOAL_NOT_FOUND");
    running.shutdown();
}

#[test]
fn resident_goal_cannot_be_cancelled_while_its_run_is_pending() {
    let provider = Provider::new();
    let (running, _) = fixture("goal-cancel-pending");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释一个术语");
    let pending = provider.next();
    let path = running.state.lock().unwrap().user.history_path.clone();
    let goal_id = crate::session_store::load_chat_storage(&path).unwrap().0.sessions[0].goals[0].id.clone();
    let (status, response) = http(&running.url, "POST", "/agent/goals/cancel", json!({"goal_id":goal_id}));
    assert_eq!(status, 409);
    assert_eq!(response["error_code"], "AGENT_RUN_BUSY");
    pending.answer("这里是解释。");
    assert_eq!(worker.join().unwrap().0, 200);
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Completed);
    assert_eq!(history.sessions[0].turns.len(), 1);
    running.shutdown();
}

#[test]
fn resident_goal_update_is_saved_while_run_is_pending() {
    let provider = Provider::new();
    let (running, _) = fixture("goal-pending-update");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "把这一章做成富文本演示");
    let first = provider.next();
    assert!(first.request.to_string().contains("goal.update"));
    first.tool("goal.update", json!({
        "operation":"working", "focus":"Finish the full chapter", "next_move":"expand and review",
        "items":[
            {"id":"prototype","description":"Key relationship prototype","status":"completed"},
            {"id":"remaining","description":"Remaining chapter and exercises","status":"in_progress"}
        ]
    }));
    let second = provider.next();
    let path = running.state.lock().unwrap().user.history_path.clone();
    let saved = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(saved.sessions[0].turns[0].status, AgentAssistantStatus::PendingAssistant);
    assert_eq!(saved.sessions[0].goals[0].requirements[0].verification, runtime::goal::GoalVerification::PresentationDelivery);
    let goal = saved.sessions[0].goals[0].clone();
    assert_eq!(goal.working.items.len(), 2);
    assert_eq!(goal.working.items[1].status, runtime::goal::GoalWorkItemStatus::InProgress);
    assert!(second.request.to_string().contains("Remaining chapter and exercises"));
    assert!(second.request.to_string().contains("presentation delivery still required"));
    finish_missing_page(&provider, second);
    assert_eq!(worker.join().unwrap().0, 200);
    let final_saved = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(final_saved.sessions[0].goals[0].working, goal.working);
    assert_eq!(final_saved.sessions[0].goals[0].status, runtime::goal::GoalStatus::Open);
    let visible = http(&running.url, "GET", "/agent/history", Value::Null).1;
    assert_eq!(visible["current"]["goals"][0]["working"], serde_json::to_value(&goal.working).unwrap());
    // A new run in the same chat reads the durable plan, without another planning call.
    let continuation = chat(&running, "继续");
    let resumed = provider.next();
    assert!(resumed.request.to_string().contains("Remaining chapter and exercises"));
    assert!(resumed.request.to_string().contains("presentation delivery still required"));
    finish_missing_page(&provider, resumed);
    assert_eq!(continuation.join().unwrap().0, 200);
    let resumed_saved = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(resumed_saved.sessions[0].goals[0].id, goal.id);
    assert_eq!(resumed_saved.sessions[0].goals[0].working, goal.working);
    assert_eq!(resumed_saved.sessions[0].goals[0].requirements, goal.requirements);
    running.shutdown();
}

#[test]
fn resident_completed_goal_edit_creates_related_goal_and_replace_supersedes_open_goal() {
    let provider = Provider::new();
    let (running, _) = fixture("goal-edit-replace");
    running.set_provider_config(provider.config.clone());
    let first = chat(&running, "解释一个术语");
    provider.next().answer("第一版已完成。");
    assert_eq!(first.join().unwrap().0, 200);
    let original = running.state.lock().unwrap().user.agent_history.sessions[0].goals[0].id.clone();
    assert_eq!(running.state.lock().unwrap().user.agent_history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Completed);
    let url = running.url.clone();
    let selected = original.clone();
    let edit = thread::spawn(move || http(&url, "POST", "/agent/chat", json!({"message":"修改这个回答，做成网页","goal_id":selected})));
    finish_missing_page(&provider, provider.next());
    assert_eq!(edit.join().unwrap().0, 200);
    let goals = running.state.lock().unwrap().user.agent_history.sessions[0].goals.clone();
    assert_eq!(goals.len(), 2);
    assert_eq!(goals[1].related_goal_id.as_deref(), Some(original.as_str()));
    assert_eq!(goals[1].status, runtime::goal::GoalStatus::Open, "{:?}", goals[1]);
    let edit_id = goals[1].id.clone();

    let url = running.url.clone();
    let replace = thread::spawn(move || http(&url, "POST", "/agent/chat", json!({"message":"换成解释术语","goal_id":edit_id,"goal_action":"replace"})));
    provider.next().answer("改为解释术语。");
    assert_eq!(replace.join().unwrap().0, 200);
    let goals = running.state.lock().unwrap().user.agent_history.sessions[0].goals.clone();
    assert_eq!(goals[1].status, runtime::goal::GoalStatus::Superseded);
    assert_eq!(goals[2].status, runtime::goal::GoalStatus::Completed);
    running.shutdown();
}

#[test]
fn observability_status_endpoint_exposes_only_safe_runtime_state() {
    let (running, _) = fixture("observability-status");
    let expected = serde_json::to_value(running.observability_status()).unwrap();
    let (status, body) = http(&running.url, "GET", "/observability/status", Value::Null);
    assert_eq!(status, 200);
    assert_eq!(body, expected);
    let serialized = body.to_string();
    assert!(!serialized.contains("api_key"));
    assert!(!serialized.contains("endpoint"));
    running.shutdown();
}

#[test]
fn local_user_survives_service_changes_book_switch_and_restart() {
    let (running, root) = fixture("mu1a-owner");
    let original_book = running.state.lock().unwrap().workspace.book_dir.clone();
    let history_path = root.join("memory/agent-history.json");
    let note = http(&running.url, "POST", "/reader/note", json!({
        "lid":"1.1", "text":"MU1a persistent note"
    }));
    assert_eq!(note.0, 200, "{note:?}");
    let original_session = http(&running.url, "POST", "/agent/new", json!({}));
    assert_eq!(original_session.0, 200);
    let selected = original_session.1["history"]["active_session_id"].clone();
    let enabled = http(&running.url, "POST", "/tutor/mutate", json!({
        "operation_id":"mu1a-enable", "expected_revision":0,
        "action":{"kind":"start", "user_intent":"Preserve my learning goal", "explicit_constraints":[], "material_scope":[], "default_teaching_intent":null}
    }));
    assert_eq!(enabled.0, 200, "{enabled:?}");

    let library = root.join("changed-library");
    running.set_library_root(library.clone());
    running.set_provider_config(ProviderConfig::from_values(
        "native", "unused-local-test-key", "http://127.0.0.1:9", "mu1a-test"
    ).unwrap());
    assert_eq!(running.library_root(), Some(library.clone()));
    let other = crate::tests::write_multi_leaf_book("mu1a-other", "mu1a-other", 3);
    for book in [other, original_book.clone()] {
        let reply = http(&running.url, "POST", "/book/open", json!({"dir":book}));
        assert_eq!(reply.0, 200, "{reply:?}");
        let state = running.state.lock().unwrap();
        assert_eq!(state.user.user_id(), Some(crate::user_runtime::LOCAL_USER_ID));
        assert_eq!(state.user.history_path.as_ref(), Some(&history_path));
        assert_eq!(state.user.presentation_root().unwrap(), history_path.with_extension("presentations"));
        assert_eq!(state.user.learning_store().unwrap().state().unwrap().control.revision, 1);
        assert_eq!(state.user.store.recall(&memory::RecallQuery {
            text: Some("MU1a persistent note".into()), ..Default::default()
        }).len(), 1);
    }
    assert_eq!(http(&running.url, "GET", "/agent/history", Value::Null).1["active_session_id"], selected);
    running.shutdown();

    let mut config = ServerHostConfig::desktop(library, root.join("dist"));
    config.book_dir = Some(original_book);
    let reopened = start_server_with_memory_path(config, root.join("memory/memory.json")).unwrap();
    assert_eq!(http(&reopened.url, "GET", "/agent/history", Value::Null).1["active_session_id"], selected);
    let state = reopened.state.lock().unwrap();
    assert_eq!(state.user.store.recall(&memory::RecallQuery {
        text: Some("MU1a persistent note".into()), ..Default::default()
    }).len(), 1);
    let control = state.user.learning_store().unwrap().state().unwrap().control;
    assert!(!control.enabled);
    assert_eq!(control.revision, 1);
    drop(state);
    reopened.shutdown();
}

#[test]
fn mu1c_old_run_cannot_touch_replaced_workspace_but_saves_original_note_and_answer() {
    let provider = Provider::new();
    let (running, _) = fixture("mu1c-stale");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "请读取当前阅读状态，在 1.1 保存笔记并高亮，跳到 1.30");
    let first = provider.next();
    let (old_book, old_chat, turn_id) = {
        let state = running.state.lock().unwrap();
        (state.workspace.book.base.book_id.clone(), state.workspace.selected_chat.clone().unwrap(),
            state.user.agent_history.sessions[0].turns[0].turn_id.clone())
    };
    let other = crate::tests::write_multi_leaf_book("mu1c-new", "mu1c-new", 30);
    // MU1 keeps the public Host switch/busy boundary. Exercise the future
    // workspace replacement under the same short lock while the model waits.
    {
        let mut state = running.state.lock().unwrap();
        let reply = crate::route_open_book(&mut state, &json!({"dir":other}).to_string(), "later");
        assert_eq!(reply.status, 200, "{}", reply.body);
    }
    let before = http(&running.url, "POST", "/reader/state", json!({})).1;
    first.finish(json!({"role":"assistant","content":null,"tool_calls":[
        {"id":"stale-read","type":"function","function":{"name":"reader.state","arguments":"{}"}},
        {"id":"stale-goto","type":"function","function":{"name":"reader.gotoLid","arguments":json!({"lid":"1.30"}).to_string()}},
        {"id":"original-note","type":"function","function":{"name":"reader.note","arguments":json!({"lid":"1.1","text":"old Run private note"}).to_string()}},
        {"id":"original-highlight","type":"function","function":{"name":"reader.highlight","arguments":json!({"lid":"1.1"}).to_string()}}
    ]}));
    let step = provider.next();
    let request = step.request.to_string();
    assert!(request.contains("WORKSPACE_STALE"));
    assert!(request.contains("not_applied"));
    assert!(request.contains("reader_effect"));
    assert!(!request.contains("mu1c-new"));
    step.answer("原问题已处理。");
    let reply = worker.join().unwrap();
    assert_eq!(reply.0, 200, "{reply:?}");
    assert!(reply.1["effects"].as_array().unwrap().is_empty());
    assert_eq!(http(&running.url, "POST", "/reader/state", json!({})).1, before);
    let state = running.state.lock().unwrap();
    let notes = state.user.store.recall(&memory::RecallQuery { book_id:Some(old_book.clone()), text:Some("old Run private note".into()), ..Default::default() });
    assert_eq!(notes.len(), 1);
    assert_eq!(state.user.store.recall(&memory::RecallQuery {book_id:Some(old_book), mem_type:Some("highlight".into()), ..Default::default()}).len(), 1);
    assert_eq!(state.workspace.book.base.book_id, "mu1c-new");
    assert!(!state.workspace.messages.iter().any(|m| m.content.as_deref() == Some("原问题已处理。")));
    let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
    let session = history.sessions.iter().find(|s| s.id == old_chat).unwrap();
    let turn = session.turns.iter().find(|t| t.turn_id == turn_id).unwrap();
    assert_eq!(turn.status, AgentAssistantStatus::Completed);
    assert!(session.messages.iter().any(|m| m.content.as_deref() == Some("原问题已处理。")));
    drop(state);
    running.shutdown();
}

#[test]
fn resident_model_wait_releases_state_and_preserves_concurrent_reader_memory_and_history() {
    let provider = Provider::new();
    let (running, _root) = fixture("concurrent");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释这段文字");
    let step = provider.next();
    let path = {
        let state = running.state.lock().unwrap();
        state.user.session_store.as_ref().unwrap().paths.session(state.workspace.selected_chat.as_deref().unwrap())
    };
    let pending = std::fs::read(&path).unwrap();
    let history = http(&running.url, "GET", "/agent/history", Value::Null);
    assert_eq!(
        history.1["current"]["turns"][0]["status"],
        "pending_assistant"
    );
    assert_eq!(std::fs::read(&path).unwrap(), pending);
    let busy = http(
        &running.url,
        "POST",
        "/agent/chat",
        json!({"message":"第二轮"}),
    );
    assert_eq!(busy.0, 409);
    assert_eq!(busy.1["error_code"], "AGENT_RUN_BUSY");
    assert_eq!(
        busy.1["turn_id"],
        history.1["current"]["turns"][0]["turn_id"]
    );
    assert_eq!(
        http(&running.url, "POST", "/reader/goto", json!({"lid":"1.30"})).0,
        200
    );
    let note = http(
        &running.url,
        "POST",
        "/reader/note",
        json!({"lid":"1.30","text":"manual note"}),
    );
    assert_eq!(note.0, 200, "{note:?}");
    assert_eq!(
        http(&running.url, "POST", "/reader/state", json!({})).0,
        200
    );
    let manual_anchor = running
        .state
        .lock()
        .unwrap()
        .workspace.reader
        .state()
        .viewport
        .anchor_lid;
    step.answer("完成解释。");
    let reply = worker.join().unwrap();
    assert_eq!(reply.0, 200, "{reply:?}");
    assert!(
        reply.1["effects"].as_array().unwrap().is_empty(),
        "manual navigation is not an Agent effect"
    );
    let state = running.state.lock().unwrap();
    assert_eq!(state.workspace.reader.state().viewport.anchor_lid, manual_anchor);
    assert!(
        state
            .user.store
            .recall(&memory::RecallQuery {
                text: Some("manual note".into()),
                ..Default::default()
            })
            .len()
            > 0
    );
    let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
    assert_eq!(
        history.sessions[0].turns[0].status,
        AgentAssistantStatus::Completed
    );
    assert!(history.sessions[0]
        .messages
        .iter()
        .any(|message| message.content.as_deref() == Some("完成解释。")));
    drop(state);
    running.shutdown();
}

#[test]
fn resident_public_progress_survives_snapshot_and_cancelled_history() {
    let provider = Provider::new();
    let (running, _) = fixture("public-progress");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "先读 1.1 这一节，再制作演示");
    let first = provider.next();
    assert!(first.request.to_string().contains("agent.progress"));
    first.finish(json!({"role":"assistant","content":null,"tool_calls":[
        {"id":"progress", "type":"function", "function":{"name":"agent.progress","arguments":json!({"message":"先读这一节，再整理演示的结构。"}).to_string()}},
        {"id":"read", "type":"function", "function":{"name":"book.text","arguments":json!({"lid":"1.1"}).to_string()}}
    ]}));
    let next = provider.next();
    let turn_id = running.state.lock().unwrap().user.agent_history.sessions[0].turns[0].turn_id.clone();
    let stream = running.run_coordinator.stream(&turn_id).unwrap();
    let live = stream.snapshot();
    let commentary = live.activities.iter().find(|a| a.kind == "commentary").expect("public progress is in the live snapshot");
    assert_eq!(commentary.label, "先读这一节，再整理演示的结构。");
    let read = live.activities.iter().find(|a| a.name == "book.text").unwrap();
    assert!(commentary.step_id < read.step_id);
    assert_eq!(read.status, runtime::run_events::ActivityStatus::Succeeded);
    let (events, _) = stream.read_after(Some(0), Duration::ZERO);
    assert!(events.iter().any(|event| event.event_type == "commentary.finished"));
    let (recovered, _) = stream.read_after(None, Duration::ZERO);
    assert_eq!(recovered[0].event_type, "run.snapshot");
    assert!(recovered[0].payload["activities"].as_array().unwrap().iter()
        .any(|activity| activity["label"] == commentary.label));
    assert!(running.run_coordinator.cancel().is_some());
    next.tool("reader.highlight", json!({"lid":"1.1"}));
    assert_eq!(worker.join().unwrap().1["error_code"], "AGENT_RUN_CANCELLED");
    assert!(provider.steps.try_recv().is_err());
    let state = running.state.lock().unwrap();
    let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
    let turn = &history.sessions[0].turns[0];
    assert_eq!(turn.status, AgentAssistantStatus::Cancelled);
    let summary = turn.run_summary.as_ref().unwrap();
    assert!(summary.activities.as_ref().unwrap().iter().any(|a| a == commentary));
    assert!(!summary.trace.iter().any(|step| step.tool == "reader.highlight"));
    assert!(summary.effects.is_empty());
    drop(state);
    running.shutdown();
}

#[test]
fn resident_cancel_keeps_completed_note_and_blocks_returned_tools_and_later_sampling() {
    let provider = Provider::new();
    let (running, _) = fixture("cancel");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "请在 1.1 保存笔记并高亮这段");
    provider
        .next()
        .tool("reader.note", json!({"lid":"1.1","text":"agent note"}));
    let step = provider.next();
    assert!(step.request.to_string().contains("agent note"));
    let turn_id = running.state.lock().unwrap().user.agent_history.sessions[0].turns[0]
        .turn_id
        .clone();
    let stream = running.run_coordinator.stream(&turn_id).unwrap();
    let live = stream.snapshot();
    assert_eq!(live.effects.len(), 1);
    assert_eq!(live.effects[0]["effect"]["kind"], "Note");
    let revision = live.reader_state.as_ref().unwrap()["revision"]
        .as_u64()
        .unwrap();
    assert_eq!(
        http(&running.url, "POST", "/reader/goto", json!({"lid":"1.30"})).0,
        200
    );
    assert!(
        http(&running.url, "POST", "/reader/state", json!({})).1["revision"]
            .as_u64()
            .unwrap()
            > revision
    );
    assert_eq!(
        stream.snapshot().effects.len(),
        1,
        "manual operations are not Agent effects"
    );
    assert!(running.run_coordinator.cancel().is_some());
    let busy = http(
        &running.url,
        "POST",
        "/agent/chat",
        json!({"message":"第三轮"}),
    );
    assert_eq!(busy.1["error_code"], "AGENT_RUN_BUSY");
    step.tool("reader.highlight", json!({"lid":"1.1"}));
    let reply = worker.join().unwrap();
    assert_eq!(reply.1["error_code"], "AGENT_RUN_CANCELLED");
    assert!(provider.steps.try_recv().is_err());
    let state = running.state.lock().unwrap();
    let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
    let turn = &history.sessions[0].turns[0];
    assert_eq!(turn.status, AgentAssistantStatus::Cancelled);
    let summary = turn.run_summary.as_ref().unwrap();
    assert_eq!(summary.trace.len(), 1);
    let activities = summary.activities.as_ref().unwrap();
    assert_eq!(activities.iter().filter(|a| a.kind == "tool").count(), 1);
    assert_eq!(
        activities.last().unwrap().status,
        runtime::run_events::ActivityStatus::Cancelled
    );
    assert_eq!(activities.last().unwrap().usage_total_tokens, Some(1));

    assert_eq!(summary.trace[0].tool, "reader.note");
    assert!(matches!(
        &summary.effects[..],
        [runtime::orchestrator::AgentEffect::Note { .. }]
    ));
    assert!(
        state
            .user.store
            .recall(&memory::RecallQuery {
                text: Some("agent note".into()),
                ..Default::default()
            })
            .len()
            > 0
    );
    assert!(state
        .user.store
        .recall(&memory::RecallQuery {
            mem_type: Some("highlight".into()),
            ..Default::default()
        })
        .is_empty());
    let input = copy_review_input(&state, &state.user.store.review_state().review_jobs[0]).unwrap();
    assert_eq!(input.turns[0].assistant_status, ReviewTurnStatus::Cancelled);
    assert!(input.turns[0].assistant_answer.is_none());
    drop(state);
    running.shutdown();
}

#[test]
fn resident_profile_judgment_wait_is_outside_state_and_cancel_prevents_apply() {
    let provider = Provider::new();
    let (running, _) = fixture("profile-cancel");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "记住我喜欢详细解释");
    let step = provider.next();
    assert!(step
        .request
        .to_string()
        .contains("explicit reader-profile memory operation"));
    assert_eq!(
        http(&running.url, "POST", "/reader/goto", json!({"lid":"1.30"})).0,
        200
    );
    let revision = running.state.lock().unwrap().user.store.projection_revision();
    running.run_coordinator.cancel();
    step.answer(r#"{"intent":"remember","scope":"book","applicability_kind":"any","payload":{"kind":"explanation_preference","key":"detail","value":"detailed"}}"#);
    assert_eq!(
        worker.join().unwrap().1["error_code"],
        "AGENT_RUN_CANCELLED"
    );
    assert_eq!(
        running.state.lock().unwrap().user.store.projection_revision(),
        revision
    );
    assert!(provider.steps.try_recv().is_err());
    running.shutdown();
}

#[test]
fn resident_context_boundary_waits_for_exit_without_holding_state() {
    let provider = Provider::new();
    let (running, _) = fixture("boundary");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释这段文字");
    let step = provider.next();
    let original =
        http(&running.url, "GET", "/agent/history", Value::Null).1["active_session_id"].clone();
    // The already-running adapter stays frozen; the boundary need not request a profile review.
    *running.review_coordinator.provider_config.lock().unwrap() = None;
    let url = running.url.clone();
    let boundary = thread::spawn(move || http(&url, "POST", "/agent/new", json!({})));
    running.run_coordinator.wait_until_cancelling();
    assert_eq!(
        http(&running.url, "POST", "/reader/state", json!({})).0,
        200
    );
    assert_eq!(
        http(&running.url, "GET", "/agent/history", Value::Null).1["active_session_id"],
        original
    );
    step.answer("停止后不交付此候选。");
    assert_eq!(
        worker.join().unwrap().1["error_code"],
        "AGENT_RUN_CANCELLED"
    );
    assert_eq!(boundary.join().unwrap().0, 200);
    let state = running.state.lock().unwrap();
    let original = state
        .user.agent_history
        .sessions
        .iter()
        .find(|session| Some(session.id.as_str()) == original.as_str())
        .unwrap();
    assert_eq!(original.turns[0].status, AgentAssistantStatus::Cancelled);
    assert!(state.workspace.messages
        .iter()
        .all(|message| message.role == runtime::Role::System));
    drop(state);
    running.shutdown();
}

#[test]
fn resident_commit_failure_keeps_pending_and_startup_recovers_interrupted() {
    let provider = Provider::new();
    let (running, root) = fixture("commit-failure");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释这段文字");
    let step = provider.next();
    let path = running.state.lock().unwrap().user.history_path.clone();
    {
        let mut state = running.state.lock().unwrap();
        let id = state.workspace.selected_chat.clone().unwrap();
        let log = state.user.session_store.as_mut().unwrap().logs.get_mut(&id).unwrap();
        log.fail_write = Some(false);
        log.fail_terminal_only = true;
    }
    step.answer("无法持久化的答案。");
    assert_eq!(worker.join().unwrap().0, 500);
    let unsaved = running
        .run_coordinator
        .unsaved_run()
        .expect("unsaved completion remains inspectable");
    assert_eq!(
        unsaved.outcome.unwrap().answer.as_deref(),
        Some("无法持久化的答案。")
    );
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(
        history.sessions[0].turns[0].status,
        AgentAssistantStatus::PendingAssistant
    );
    assert!(history.sessions[0].turns[0].outcome.is_none());
    assert_eq!(history.sessions[0].goals.len(), 1);
    assert_eq!(history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Open);
    assert!(history.sessions[0].goals[0].result_refs.is_empty());
    running.state.lock().unwrap().user.history_path = path.clone();
    running.shutdown();
    let mut config = ServerHostConfig::desktop(root.join("library"), root.join("dist"));
    config.book_dir = Some(crate::tests::write_multi_leaf_book(
        "as2-commit-failure",
        "as2-commit-failure",
        30,
    ));
    let restarted = start_server_with_memory_path(config, root.join("memory/memory.json")).unwrap();
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(
        history.sessions[0].turns[0].status,
        AgentAssistantStatus::Failed
    );
    assert_eq!(
        history.sessions[0].turns[0]
            .error
            .as_ref()
            .unwrap()
            .error_code,
        "INTERRUPTED"
    );
    assert_eq!(history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Open);
    let original_goal_id = history.sessions[0].goals[0].id.clone();
    restarted.set_provider_config(provider.config.clone());
    let resumed = chat(&restarted, "继续");
    let mut step = provider.next();
    if let Some(draft) = pending_goal_compaction(&step.request) {
        step.answer(&draft.to_string());
        step = provider.next();
    }
    step.answer("继续后的答案。");
    assert_eq!(resumed.join().unwrap().0, 200);
    let history = crate::session_store::load_chat_storage(&path).unwrap().0;
    assert_eq!(history.sessions[0].turns[1].goal_ref.as_ref().unwrap().id, original_goal_id);
    assert_eq!(history.sessions[0].goals[0].status, runtime::goal::GoalStatus::Completed);
    restarted.shutdown();
}

#[test]
fn resident_precommit_failure_releases_slot_without_calling_provider() {
    let provider = Provider::new();
    let (running, root) = fixture("precommit-failure");
    running.set_provider_config(provider.config.clone());
    let blocked = root.join("blocked");
    std::fs::write(&blocked, "not a directory").unwrap();
    let id = running.state.lock().unwrap().workspace.selected_chat.clone().unwrap();
    let original = {
        let mut state = running.state.lock().unwrap();
        let log = state.user.session_store.as_mut().unwrap().logs.get_mut(&id).unwrap();
        std::mem::replace(&mut log.path, blocked.join("session.jsonl"))
    };
    assert_eq!(chat(&running, "解释这段").join().unwrap().0, 403);
    assert!(provider.steps.try_recv().is_err());
    running.state.lock().unwrap().user.session_store.as_mut().unwrap().logs.get_mut(&id).unwrap().path = original;
    let worker = chat(&running, "再次解释这段");
    provider.next().answer("完成。");
    assert_eq!(worker.join().unwrap().0, 200);
    running.shutdown();
}

#[test]
fn resident_nested_synthesis_and_local_source_repair_release_state() {
    let provider = Provider::new();
    let (running, _) = fixture("nested");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释 1.1 这段文字");
    provider.next().tool("book.text", json!({"lid":"1.1"}));
    provider
        .next()
        .tool("book.synthesize", json!({"lids":["1.1"],"task":"解释"}));
    let synthesis = provider.next();
    assert!(
        synthesis.request.get("tools").is_none(),
        "expected inner complete request"
    );
    assert_eq!(
        http(&running.url, "POST", "/reader/state", json!({})).0,
        200
    );
    synthesis.answer(r#"{"sufficient":true,"answer":"概括","citations":[]}"#);
    provider.next().answer("这位于 LID 1.1。");
    let reply = worker.join().unwrap();
    assert_eq!(reply.0, 200, "{reply:?}");
    assert!(!reply.1["answer"].as_str().unwrap().contains("LID 1.1"));
    assert_eq!(http(&running.url, "POST", "/reader/goto", json!({"lid":"1.30"})).0, 200);
    assert_eq!(reply.1["trace"][1]["tool"], "book.synthesize");
    {
        let state = running.state.lock().unwrap();
        let activities = state.user.agent_history.sessions[0].turns[0]
            .run_summary
            .as_ref()
            .unwrap()
            .activities
            .as_ref()
            .unwrap();
        let tool = activities
            .iter()
            .find(|a| a.name == "book.synthesize")
            .unwrap();
        let nested = activities.iter().find(|a| a.name == "synthesize").unwrap();
        assert_eq!(nested.parent_step_id, Some(tool.step_id));
        assert!(tool.usage_total_tokens.is_none());
        assert_eq!(
            nested.usage_total_tokens,
            Some(1),
            "inner completion records its actual request usage once"
        );
        assert!(!activities.iter().any(|a| a.name == "repair"));
        assert!(activities
            .iter()
            .all(|a| a.status != runtime::run_events::ActivityStatus::Running));
    }

    assert!(reply.1["effects"].as_array().unwrap().is_empty());
    running.shutdown();
}

#[test]
fn resident_fallback_retains_already_completed_actions() {
    let provider = Provider::new();
    let (running, _) = fixture("failed-note");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "请在 1.1 保存笔记");
    provider.next().tool(
        "reader.note",
        json!({"lid":"1.1","text":"kept after failure"}),
    );
    provider.next().answer("");
    let fallback = provider.next();
    assert!(fallback.request.get("tools").is_none_or(|tools| tools.as_array().is_some_and(Vec::is_empty)),
        "fallback must not expose any tools: {:?}", fallback.request.get("tools"));
    let answer = "本轮已完成的笔记操作保留，解释暂未补全。";
    fallback.answer(answer);
    let reply = worker.join().unwrap();
    assert_eq!(reply.0, 200, "{reply:?}");
    assert_eq!(reply.1["answer"], answer);
    assert_eq!(reply.1["incomplete"], true);
    assert_eq!(reply.1["warning"], "PROVIDER_EMPTY_RESPONSE");
    let state = running.state.lock().unwrap();
    let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
    let turn = &history.sessions[0].turns[0];
    assert_eq!(turn.status, AgentAssistantStatus::Completed);
    assert!(turn.error.is_none());
    let outcome = turn.outcome.as_ref().unwrap();
    assert_eq!(outcome.answer.as_deref(), Some(answer));
    assert!(outcome.incomplete);
    assert_eq!(outcome.warning.as_deref(), Some("PROVIDER_EMPTY_RESPONSE"));
    assert_eq!(turn.run_summary.as_ref().unwrap().effects.len(), 1);
    assert_eq!(crate::turn_view(&state.workspace.book, turn).effect_labels.len(), 1);
    assert!(!state
        .user.store
        .recall(&memory::RecallQuery {
            text: Some("kept after failure".into()),
            ..Default::default()
        })
        .is_empty());
    drop(state);
    running.shutdown();
}

#[test]
fn resident_fallback_answer_survives_failed_repair_finalization_and_reload() {
    use runtime::Message;
    use runtime::orchestrator::{
        AgentAnswerPart, AgentAnswerView, AnswerDeliveryAttemptDiagnostics,
        AnswerDeliveryDiagnostics, AnswerDeliveryIssue, OuterOutcome,
    };

    let (running, _) = fixture("fallback-finalization");
    let answer = "这里先给出可用解释，完整交互演示仍待补全。";
    let failure = |code: &str| AnswerDeliveryAttemptDiagnostics {
        issues: vec![AnswerDeliveryIssue {
            error_code: code.into(), start: None, end: None, trigger_value: None,
            match_form: "test".into(), source_channels: Vec::new(),
        }],
    };
    let diagnostics = AnswerDeliveryDiagnostics {
        initial: failure("RAW_LID_LEAK"),
        repair: Some(failure("REPAIR_SCOPE_VIOLATION")),
        fallback: Some(AnswerDeliveryAttemptDiagnostics::default()),
    };
    let outcome = OuterOutcome {
        answer: Some(answer.into()),
        answer_view: Some(AgentAnswerView {
            parts: vec![AgentAnswerPart::Markdown { text: answer.into() }], sources: Vec::new(),
        }),
        incomplete: true, warning: Some("ANSWER_DELIVERY_INCOMPLETE".into()),
        turns: 3, tokens_spent: 4, effects: Vec::new(), trace: Vec::new(),
        profile_usage: Default::default(), memory_updates: Vec::new(),
        source_bindings: Vec::new(), teaching_delivery_move_refs: Vec::new(),
        delivery_diagnostics: Some(diagnostics.clone()), request_audit: Default::default(),
    };
    let history_path = {
        let mut state = running.state.lock().unwrap();
        let book_id = state.workspace.book.base.book_id.clone();
        let turn_ref = crate::precommit_agent_turn(
            &mut state, &book_id, "解释这段并给我交互演示".into(), None, None, None,
            "2026-10-18T00:00:00Z",
        ).unwrap();
        let mut messages = state.workspace.messages.clone();
        messages.push(Message::user("解释这段并给我交互演示"));
        messages.push(Message {
            role: runtime::Role::Assistant, content: Some(answer.into()),
            tool_calls: Vec::new(), tool_call_id: None, provider_continuation: None,
        });
        crate::finalize_agent_turn_completed(
            &mut state, &turn_ref, &outcome, &messages, "2026-10-18T00:00:01Z",
        ).unwrap();
        state.user.history_path.clone()
    };
    let history = crate::session_store::load_chat_storage(&history_path).unwrap().0;
    let turn = &history.sessions[0].turns[0];
    assert_eq!(turn.status, AgentAssistantStatus::Completed);
    assert!(turn.error.is_none());
    assert_eq!(turn.delivery_diagnostics.as_ref(), Some(&diagnostics));
    let saved = turn.outcome.as_ref().unwrap();
    assert_eq!(saved.answer.as_deref(), Some(answer));
    assert!(saved.incomplete);
    assert_eq!(saved.warning.as_deref(), Some("ANSWER_DELIVERY_INCOMPLETE"));
    assert_eq!(saved.answer_view, outcome.answer_view);
    assert_eq!(history.sessions[0].messages.last().unwrap().content.as_deref(), Some(answer));

    let public = http(&running.url, "GET", "/agent/history", Value::Null);
    assert_eq!(public.0, 200);
    let public_turn = &public.1["current"]["turns"][0];
    assert_eq!(public_turn["outcome"]["answer"], answer);
    assert_eq!(public_turn["outcome"]["warning"], "ANSWER_DELIVERY_INCOMPLETE");
    assert!(public_turn.get("delivery_diagnostics").is_none());
    running.shutdown();
}

#[test]
fn resident_stream_can_finish_after_sixty_seconds() {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let provider = thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        socket.set_read_timeout(Some(DEADLINE)).unwrap();
        let mut reader = BufReader::new(socket.try_clone().unwrap());
        let mut length = 0;
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" {
                break;
            }
            if let Some(value) = line.to_lowercase().strip_prefix("content-length:") {
                length = value.trim().parse().unwrap();
            }
        }
        reader.read_exact(&mut vec![0; length]).unwrap();
        write!(
            socket,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        // The provider is alive throughout; a total 60-second deadline must not cut it off.
        for _ in 0..65 {
            if socket.write_all(b": generating\n\n").is_err() {
                return;
            }
            thread::sleep(Duration::from_secs(1));
        }
        let body = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"完成。\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
        let _ = socket.write_all(body.as_bytes());
    });
    let (running, _) = fixture("long-resident-stream");
    running.set_provider_config(
        ProviderConfig::from_values(
            "native",
            "test-key",
            format!("http://{address}"),
            "test-model",
        )
        .unwrap(),
    );
    let started = std::time::Instant::now();
    let authority = running.url.strip_prefix("http://").unwrap();
    let mut client = std::net::TcpStream::connect(authority).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(90)))
        .unwrap();
    let body = json!({"message":"请简短回答完成。"}).to_string();
    write!(client, "POST /agent/chat HTTP/1.1\r\nHost: {authority}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
    let mut wire = String::new();
    client.read_to_string(&mut wire).unwrap();
    let response: Value = serde_json::from_str(wire.split_once("\r\n\r\n").unwrap().1).unwrap();
    provider.join().unwrap();
    assert!(started.elapsed() >= Duration::from_secs(60));
    assert!(response.get("error_code").is_none(), "{response}");
    let state = running.state.lock().unwrap();
    assert_eq!(
        state.user.agent_history.sessions[0].turns[0].status,
        AgentAssistantStatus::Completed
    );
    drop(state);
    running.shutdown();
}

#[test]
fn resident_fallback_keeps_question_and_paired_tool_history_before_retry() {
    let provider = Provider::new();
    let (running, _) = fixture("failed-tool-transcript");
    running.set_provider_config(provider.config.clone());

    let first = chat(&running, "请制作一个交互页面");
    provider.next().tool(
        "tool.search",
        json!({
            "task":"interactive HTML explanation",
            "required_capabilities":["presentation_authoring"],
            "scope":"passage",
            "operation":"explain",
            "effect_mode":"read_only",
            "max_results":1
        }),
    );
    let sampled = provider.next();
    let sampled_messages = sampled.request["messages"].as_array().unwrap().clone();
    sampled.answer("");
    let fallback = provider.next();
    assert!(fallback.request.get("tools").is_none_or(|tools| tools.as_array().is_some_and(Vec::is_empty)),
        "fallback must not expose any tools: {:?}", fallback.request.get("tools"));
    assert!(fallback.request["messages"][0]["content"].as_str().unwrap().starts_with("available_answer.v2\n"),
        "service fallback is a separate completion, not the resumable Resident projection");
    let answer = "当前交互页面还未完成，先保留你的问题和本轮已有进展。";
    fallback.answer(answer);
    let reply = first.join().unwrap();
    assert_eq!(reply.0, 200, "{reply:?}");
    assert_eq!(reply.1["answer"], answer);
    assert_eq!(reply.1["incomplete"], true);
    assert_eq!(reply.1["warning"], "PROVIDER_EMPTY_RESPONSE");

    {
        let state = running.state.lock().unwrap();
        assert!(state.workspace.messages
            .iter()
            .any(|message| message.role == runtime::Role::User
                && message.content.as_deref() == Some("请制作一个交互页面")));
        assert!(state.workspace.messages.iter().any(|message| {
            message.role == runtime::Role::Tool && message.tool_call_id.as_deref() == Some("call-test")
        }));
        assert_eq!(state.workspace.messages.last().unwrap().content.as_deref(), Some(answer));
        assert!(!serde_json::to_string(&state.workspace.messages).unwrap().contains("tool_search_result.v2"),
            "business history must expire run-local discovery receipts");
        let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
        assert!(!serde_json::to_string(&history.sessions[0].messages).unwrap().contains("tool_search_result.v2"),
            "durable business history must not retain active discovery receipts");
        assert_eq!(
            history.sessions[0].turns[0].status,
            AgentAssistantStatus::Completed
        );
        let saved = history.sessions[0].turns[0].outcome.as_ref().unwrap();
        assert_eq!(saved.answer.as_deref(), Some(answer));
        assert!(saved.incomplete);
        assert_eq!(saved.warning.as_deref(), Some("PROVIDER_EMPTY_RESPONSE"));
        assert!(history.sessions[0].turns[0]
            .run_summary
            .as_ref()
            .unwrap()
            .trace
            .iter()
            .any(|step| step.tool == "tool.search"));
    }

    let retry = chat(&running, "重试");
    let request = provider.next();
    let projected = request.request.to_string();
    assert!(projected.contains("请制作一个交互页面"));
    assert!(projected.contains("重试"));
    let saved_dialogue:Vec<_>=sampled_messages.iter().filter(|message|message["role"]!="system").collect();
    let continued_dialogue:Vec<_>=request.request["messages"].as_array().unwrap().iter().filter(|message|message["role"]!="system").collect();
    assert_eq!(&continued_dialogue[..saved_dialogue.len()],saved_dialogue.as_slice(),
        "the user/tool dialogue survives; turn-frozen system context is refreshed");
    let mut pending = std::collections::BTreeSet::new();
    for message in request.request["messages"].as_array().unwrap() {
        if message["role"] == "assistant" {
            for call in message["tool_calls"].as_array().into_iter().flatten() {
                pending.insert(call["id"].as_str().unwrap());
            }
        } else if message["role"] == "tool" {
            assert!(pending.remove(message["tool_call_id"].as_str().unwrap()));
        } else if message["role"] == "user" {
            assert!(pending.is_empty(), "next user must not inherit an open tool batch");
        }
    }
    assert!(pending.is_empty());
    request.answer("已重新开始。");
    provider.next().answer("页面尚未交付。");
    let reply = retry.join().unwrap();
    assert_eq!(reply.0, 200);
    assert_eq!(reply.1["warning"], "AGENT_NO_PROGRESS");
    assert_eq!(reply.1["incomplete"], true);
    running.shutdown();
}

#[test]
fn resident_restored_projection_does_not_restore_prior_tool_activation() {
    let provider = Provider::new();
    let (running, _) = fixture("projection-tool-authority");
    running.set_provider_config(provider.config.clone());
    let first = chat(&running, "解释这个术语");
    provider.next().tool("tool.search", json!({
        "task":"recall saved notes", "required_capabilities":["memory_read"],
        "scope":"document", "operation":"explain", "effect_mode":"read_only", "max_results":1
    }));
    let sampled = provider.next();
    assert!(sampled.request["tools"].as_array().unwrap().iter()
        .any(|tool| tool["function"]["name"] == "notes_search"));
    let sampled_messages = sampled.request["messages"].as_array().unwrap().clone();
    sampled.answer("这个术语的解释已完成。");
    assert_eq!(first.join().unwrap().0, 200);

    let second = chat(&running, "解释另一个术语");
    let request = provider.next();
    let saved_dialogue:Vec<_>=sampled_messages.iter().filter(|message|message["role"]!="system").collect();
    let continued_dialogue:Vec<_>=request.request["messages"].as_array().unwrap().iter().filter(|message|message["role"]!="system").collect();
    assert_eq!(&continued_dialogue[..saved_dialogue.len()],sampled_messages.iter().filter(|message|message["role"]!="system").collect::<Vec<_>>().as_slice());
    assert!(request.request["tools"].as_array().unwrap().iter()
        .all(|tool| tool["function"]["name"] != "notes_search"),
        "restored history must not restore a prior run's discovery activation");
    request.tool("notes.search", json!({"query":"earlier thoughts","limit":1}));
    let rejected = provider.next();
    assert!(rejected.request["messages"].as_array().unwrap().iter()
        .rev().find(|message| message["role"] == "tool").unwrap()["content"]
        .as_str().unwrap().contains("TOOL_NOT_EXPOSED"));
    rejected.answer("另一个术语的解释已完成。");
    assert_eq!(second.join().unwrap().0, 200);
    running.shutdown();
}

#[test]
fn resident_select_delete_and_book_open_share_the_stop_boundary() {
    for operation in ["select", "delete", "book"] {
        let provider = Provider::new();
        let (running, _) = fixture(&format!("boundary-{operation}"));
        let original =
            http(&running.url, "GET", "/agent/history", Value::Null).1["active_session_id"].clone();
        let current = http(&running.url, "POST", "/agent/new", json!({})).1["history"]
            ["active_session_id"]
            .clone();
        running.set_provider_config(provider.config.clone());
        let worker = chat(&running, "解释这段文字");
        let step = provider.next();
        *running.review_coordinator.provider_config.lock().unwrap() = None;
        let (path, body) = match operation {
            "select" => ("/agent/history/select", json!({"session_id":original})),
            "delete" => ("/agent/history/delete", json!({"session_id":current})),
            _ => (
                "/book/open",
                json!({"dir":crate::tests::write_multi_leaf_book("as2-other", "as2-other", 30)}),
            ),
        };
        let url = running.url.clone();
        let boundary = thread::spawn(move || http(&url, "POST", path, body));
        running.run_coordinator.wait_until_cancelling();
        assert_eq!(
            http(&running.url, "POST", "/reader/state", json!({})).0,
            200
        );
        step.answer("停止后不交付此候选。");
        assert_eq!(
            worker.join().unwrap().1["error_code"],
            "AGENT_RUN_CANCELLED"
        );
        let reply = boundary.join().unwrap();
        assert_eq!(reply.0, 200, "{operation}: {reply:?}");
        let state = running.state.lock().unwrap();
        if operation == "delete" {
            assert!(!state
                .user.agent_history
                .sessions
                .iter()
                .any(|session| Some(session.id.as_str()) == current.as_str()));
        } else {
            let turn = &state
                .user.agent_history
                .sessions
                .iter()
                .find(|session| Some(session.id.as_str()) == current.as_str())
                .unwrap()
                .turns[0];
            assert_eq!(turn.status, AgentAssistantStatus::Cancelled);
        }
        assert!(state.workspace.messages
            .iter()
            .all(|message| message.role == runtime::Role::System));
        drop(state);
        running.shutdown();
    }
}

#[test]
fn resident_shutdown_cancels_and_persists_before_host_exit() {
    let provider = Provider::new();
    let (running, _) = fixture("shutdown");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释这段文字");
    let step = provider.next();
    let coordinator = running.run_coordinator.clone();
    let path = running.state.lock().unwrap().user.history_path.clone();
    let shutdown = thread::spawn(move || running.shutdown());
    coordinator.wait_until_cancelling();
    step.answer("停止后不交付此候选。");
    assert_eq!(
        worker.join().unwrap().1["error_code"],
        "AGENT_RUN_CANCELLED"
    );
    shutdown.join().unwrap();
    assert_eq!(
        crate::session_store::load_chat_storage(&path).unwrap().0.sessions[0].turns[0].status,
        AgentAssistantStatus::Cancelled
    );
    assert!(coordinator.cancel().is_none());
}

#[test]
fn resident_cancel_closes_unexecuted_batch_receipts_and_can_continue_session() {
    let provider = Provider::new();
    let (running, _) = fixture("cancel-batch");
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释 1.1 并保存笔记");
    provider.next().tool("book.text", json!({"lid":"1.1"}));
    provider.next().finish(json!({"role":"assistant", "content":null, "tool_calls":[
        {"id":"synthesis", "type":"function", "function":{"name":"book.synthesize", "arguments":json!({"lids":["1.1"],"task":"解释"}).to_string()}},
        {"id":"unexecuted-note", "type":"function", "function":{"name":"reader.note", "arguments":json!({"lid":"1.1","text":"must not be saved"}).to_string()}}
    ]}));
    let synthesis = provider.next();
    assert!(synthesis.request.get("tools").is_none());
    running.run_coordinator.cancel();
    synthesis.answer(r#"{"sufficient":true,"answer":"概括","citations":[]}"#);
    assert_eq!(
        worker.join().unwrap().1["error_code"],
        "AGENT_RUN_CANCELLED"
    );
    {
        let state = running.state.lock().unwrap();
        let session = &state.user.agent_history.sessions[0];
        let receipt = session
            .messages
            .iter()
            .find(|message| {
                message.role == runtime::Role::Tool
                    && message.tool_call_id.as_deref() == Some("unexecuted-note")
            })
            .unwrap();
        assert!(receipt
            .content
            .as_ref()
            .unwrap()
            .contains("AGENT_RUN_CANCELLED"));
        assert!(!session.turns[0]
            .run_summary
            .as_ref()
            .unwrap()
            .trace
            .iter()
            .any(|step| step.tool == "reader.note"));
        assert!(state
            .user.store
            .recall(&memory::RecallQuery {
                text: Some("must not be saved".into()),
                ..Default::default()
            })
            .is_empty());
    }
    let worker = chat(&running, "继续解释");
    let next = provider.next();
    let mut pending = std::collections::BTreeSet::new();
    for message in next.request["messages"].as_array().unwrap() {
        if message["role"] == "assistant" {
            for call in message["tool_calls"].as_array().into_iter().flatten() {
                pending.insert(call["id"].as_str().unwrap());
            }
        } else if message["role"] == "tool" {
            assert!(pending.remove(message["tool_call_id"].as_str().unwrap()));
        } else if message["role"] == "user" {
            assert!(
                pending.is_empty(),
                "next user must not inherit an open tool batch"
            );
        }
    }
    assert!(pending.is_empty());
    next.answer("继续完成。");
    assert_eq!(worker.join().unwrap().0, 200);
    running.shutdown();
}

#[test]
fn resident_commit_preserves_deletion_of_another_session_during_model_wait() {
    let provider = Provider::new();
    let (running, _) = fixture("other-session");
    let old =
        http(&running.url, "GET", "/agent/history", Value::Null).1["active_session_id"].clone();
    let current = http(&running.url, "POST", "/agent/new", json!({})).1["history"]
        ["active_session_id"]
        .clone();
    running.set_provider_config(provider.config.clone());
    let worker = chat(&running, "解释这段文字");
    let step = provider.next();
    assert_eq!(
        http(
            &running.url,
            "POST",
            "/agent/history/delete",
            json!({"session_id":old})
        )
        .0,
        200
    );
    step.answer("完成解释。");
    assert_eq!(worker.join().unwrap().0, 200);
    let state = running.state.lock().unwrap();
    let history = crate::session_store::load_chat_storage(&state.user.history_path).unwrap().0;
    assert_eq!(history.sessions.len(), 1);
    assert_eq!(Some(history.sessions[0].id.as_str()), current.as_str());
    assert_eq!(
        history.sessions[0].turns[0].status,
        AgentAssistantStatus::Completed
    );
    drop(state);
    running.shutdown();
}

fn subscribe(
    url: &str,
    turn: &str,
    suffix: &str,
    header: &str,
) -> std::io::BufReader<std::net::TcpStream> {
    use std::io::{BufRead, Write};
    let mut socket = std::net::TcpStream::connect(url.strip_prefix("http://").unwrap()).unwrap();
    socket.set_read_timeout(Some(DEADLINE)).unwrap();
    write!(socket, "GET /agent/runs/{turn}/events{suffix} HTTP/1.1\r\nHost: localhost\r\n{header}Connection: close\r\n\r\n").unwrap();
    let mut reader = std::io::BufReader::new(socket);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    assert!(line.contains("200"), "{line}");
    loop {
        line.clear();
        reader.read_line(&mut line).unwrap();
        if line == "\r\n" {
            break;
        }
    }
    reader
}
fn next_event(reader: &mut impl std::io::BufRead) -> Value {
    let mut line = String::new();
    loop {
        line.clear();
        assert!(
            reader.read_line(&mut line).unwrap() > 0,
            "unexpected SSE EOF"
        );
        if let Some(data) = line.strip_prefix("data: ") {
            return serde_json::from_str(data.trim()).unwrap();
        }
    }
}
fn terminal(running: &RunningServer, id: &str) -> crate::agent_stream::RunSnapshot {
    let stream = running.run_coordinator.stream(id).unwrap();
    let deadline = std::time::Instant::now() + DEADLINE;
    loop {
        let snapshot = stream.snapshot();
        if snapshot.persistence_state != "pending" {
            return snapshot;
        }
        assert!(std::time::Instant::now() < deadline);
        stream.read_after(Some(snapshot.last_seq), Duration::from_secs(1));
    }
}
#[test]
fn resident_sse_streams_before_model_finishes_and_reconnect_never_dispatches() {
    let provider = Provider::new();
    let (running, _) = fixture("sse");
    running.set_provider_config(provider.config.clone());
    let accepted = http(
        &running.url,
        "POST",
        "/api/agent/runs",
        json!({"message":"解释 1.1"}),
    );
    assert_eq!(accepted.0, 202);
    let id = accepted.1["turn_id"].as_str().unwrap();
    let first = provider.next();
    let mut observers = Vec::new();
    for _ in 0..5 {
        let mut observer = subscribe(&running.url, id, "", "");
        let snapshot = next_event(&mut observer);
        assert_eq!(snapshot["type"], "run.snapshot");
        assert!(snapshot["payload"]["activities"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["status"] == "running"));
        observers.push(observer);
    }
    assert_eq!(
        http(&running.url, "POST", "/reader/state", json!({})).0,
        200
    );
    let mut observer = observers.remove(0);
    drop(observers); // connection loss only drops observers
    first.tool("book.text", json!({"lid":"1.1"}));
    let second = provider.next();
    let mut seq = 0;
    loop {
        let event = next_event(&mut observer);
        assert!(event["seq"].as_u64().unwrap() > seq);
        seq = event["seq"].as_u64().unwrap();
        if event["type"] == "tool.finished" {
            break;
        }
    }
    let mut resumed = subscribe(
        &running.url,
        id,
        "?after=0",
        &format!("Last-Event-ID: {seq}\r\n"),
    );
    let event = next_event(&mut resumed);
    assert!(
        event["seq"].as_u64().unwrap() > seq,
        "header cursor takes precedence"
    );
    assert_eq!(event["type"], "model.started");
    assert!(provider.steps.try_recv().is_err());
    second.answer("已完成解释。");
    let snapshot = terminal(&running, id);
    assert_eq!(snapshot.execution_state, "completed");
    assert_eq!(
        snapshot.final_view.as_ref().unwrap()["run_summary"]["activities"],
        json!(snapshot.activities)
    );
    assert_eq!(
        snapshot.final_view.as_ref().unwrap()["run_summary"]["last_seq"],
        snapshot.last_seq
    );
    let durable = http(
        &running.url,
        "GET",
        &format!("/agent/runs/{id}"),
        Value::Null,
    );
    assert_eq!(durable.1["last_seq"], snapshot.last_seq);
    assert_eq!(durable.1["final_view"], snapshot.final_view.unwrap());
    running.shutdown();
}
#[test]
fn presentation_phase_local_retains_answer_and_replays_cancelled_production_after_restart() {
    let provider = Provider::new();
    let (running, root) = fixture("presentation-phase");
    let book_dir = running.state.lock().unwrap().workspace.book_dir.clone();
    running.set_provider_config(provider.config.clone());
    let (status, main) = http(&running.url, "POST", "/agent/runs",
        json!({"message":"解释一下这里", "presentation_requested":true,
            "question_quote":{"lid":"1.1","quote":"XXXXXXXXXX","status":"resolved","resolution_basis":"exact",
                "raw_quote":"XXXXXXXXXX","resolved_quote":"XXXXXXXXXX","ranges":[{"lid":"1.1","range":{"start":0,"end":10}}]}}));
    assert_eq!(status, 202, "{main}");
    let text_id = main["turn_id"].as_str().unwrap();
    let make_page = json!({"session_id":main["session_id"], "message":"根据已保存的回答制作演示页",
        "presentation_source_turn_id":text_id, "client_request_id":"presentation-phase-local"});
    let first = provider.next();
    assert!(first.request["tools"].as_array().unwrap().iter().all(|tool| tool["function"]["name"] != "presentation_author"));
    first.tool("book.text", json!({"lid":"1.1"}));
    provider.next().tool("source.present", json!({"quote":"XXXXXXXXXX"}));
    let answer = "这一段从第一个例子开始。";
    let cited = provider.next();
    let tool_result = cited.request["messages"].as_array().unwrap().iter().rev()
        .find(|message| message["role"] == "tool").unwrap()["content"].as_str().unwrap();
    let binding: Value = serde_json::from_str(tool_result).unwrap();
    let source_ref = binding["model_body"]["source_ref_id"].as_str().expect(tool_result).to_owned();
    cited.answer(&format!("{answer} [[source:{source_ref}]]"));
    let saved = terminal(&running, text_id);
    assert_eq!(saved.final_view.as_ref().unwrap()["domain"]["presentation_requested"], true);
    let (status, page) = http(&running.url, "POST", "/agent/runs", make_page.clone());
    assert_eq!(status, 202, "{page}");
    let page_id = page["turn_id"].as_str().unwrap();
    assert_ne!(page_id, text_id);
    let production = provider.next();
    assert!(production.request["messages"].to_string().contains(answer));
    let (_, replay) = http(&running.url, "POST", "/agent/runs", make_page.clone());
    assert_eq!(replay["turn_id"], page_id);
    let stopped = http(&running.url, "POST", &format!("/agent/runs/{page_id}/cancel"), json!({}));
    assert_eq!(stopped.1["execution_state"], "cancelling");
    production.answer("制作已停止。");
    terminal(&running, page_id);
    running.shutdown();

    let mut config = ServerHostConfig::desktop(root.join("library"), root.join("dist"));
    config.book_dir = Some(book_dir);
    let reopened = start_server_with_memory_path(config, root.join("memory/memory.json")).unwrap();
    let (_, replay) = http(&reopened.url, "POST", "/agent/runs", make_page);
    assert_eq!(replay["turn_id"], page_id);
    let (_, history) = http(&reopened.url, "GET", "/agent/history", Value::Null);
    let turns = history["current"]["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 2);
    assert!(turns[0]["outcome"]["answer"].as_str().unwrap().contains(answer));
    assert!(turns[0]["outcome"]["answer_view"]["sources"].to_string().contains(&source_ref));
    assert_eq!(turns[1]["domain"]["presentation_source_turn_id"], text_id);
    assert_eq!(turns[1]["goal_ref"]["id"], turns[0]["goal_ref"]["id"]);
    assert_eq!(turns[1]["status"], "cancelled");
    assert_eq!(history["current"]["goals"][0]["status"], "open");
    reopened.shutdown();
}

#[test]
fn resident_run_api_cancel_and_persistence_failure_have_distinct_terminal_events() {
    for failure in [false, true] {
        let provider = Provider::new();
        let (running, _root) = fixture(if failure { "sse-unsaved" } else { "sse-cancel" });
        running.set_provider_config(provider.config.clone());
        let accepted = http(
            &running.url,
            "POST",
            "/agent/runs",
            json!({"message":"解释这段"}),
        );
        let id = accepted.1["turn_id"].as_str().unwrap();
        let step = provider.next();
        let mut observer = subscribe(&running.url, id, "", "");
        next_event(&mut observer);
        let original = running.state.lock().unwrap().user.history_path.clone();
        if failure {
            let mut state = running.state.lock().unwrap();
            let chat = state.workspace.selected_chat.clone().unwrap();
            let log = state.user.session_store.as_mut().unwrap().logs.get_mut(&chat).unwrap();
            log.fail_write = Some(false);
            log.fail_terminal_only = true;
        } else {
            let cancelled = http(
                &running.url,
                "POST",
                &format!("/agent/runs/{id}/cancel"),
                json!({}),
            );
            assert_eq!(cancelled.1["execution_state"], "cancelling");
        }
        step.answer("模型结束。");
        let expected = if failure {
            "run.persistence_failed"
        } else {
            "run.cancelled"
        };
        loop {
            let event = next_event(&mut observer);
            if event["type"] == expected {
                break;
            }
            assert_ne!(event["type"], "run.completed");
        }
        let snapshot = terminal(&running, id);
        assert_eq!(
            snapshot.persistence_state,
            if failure { "failed" } else { "saved" }
        );
        let again = http(
            &running.url,
            "POST",
            &format!("/agent/runs/{id}/cancel"),
            json!({}),
        );
        assert_eq!(again.1["last_seq"], snapshot.last_seq);
        running.state.lock().unwrap().user.history_path = original;
        running.shutdown();
    }
}

#[test]
fn resident_rejected_source_has_no_started_event_and_no_execution_time() {
    let provider = Provider::new();
    let (running, _) = fixture("rejected-source");
    running.set_provider_config(provider.config.clone());
    let accepted = http(
        &running.url,
        "POST",
        "/agent/runs",
        json!({"message":"解释 1.1 并给出来源"}),
    );
    let id = accepted.1["turn_id"].as_str().unwrap();
    provider.next().tool("book.text", json!({"lid":"1.1"}));
    provider
        .next()
        .tool("source.present", json!({"quote":"unobserved source text"}));
    let next = provider.next();
    let stream = running.run_coordinator.stream(id).unwrap();
    let activity = stream
        .snapshot()
        .activities
        .into_iter()
        .find(|a| a.name == "source.present")
        .unwrap();
    assert_eq!(
        activity.status,
        runtime::run_events::ActivityStatus::Rejected
    );
    assert_eq!(activity.started_ms, None);
    assert_eq!(activity.duration_ms, None);
    let (events, _) = stream.read_after(Some(0), Duration::ZERO);
    assert!(!events
        .iter()
        .any(|e| e.event_type == "tool.started" && e.payload["name"] == "source.present"));
    next.answer("完成解释。");
    terminal(&running, id);
    running.shutdown();
}
