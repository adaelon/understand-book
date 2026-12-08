use super::*;
use base_schema::{Direction, EdgeScope, GraphEdge, GraphNode, GraphNodeType};
use runtime::{AdapterError, AgentRequestPlan, AssistantTurn, CompletionRequest, ModelAdapter, ParsedResponse};

struct CoachStubAdapter {
    calls: Arc<Mutex<Vec<CompletionRequest>>>,
    outputs: Mutex<VecDeque<Value>>,
}

impl CoachStubAdapter {
    fn new(outputs: Vec<Value>) -> (Self, Arc<Mutex<Vec<CompletionRequest>>>) {
        let calls = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                calls: Arc::clone(&calls),
                outputs: Mutex::new(outputs.into()),
            },
            calls,
        )
    }
}

impl ModelAdapter for CoachStubAdapter {
    fn complete(&self, _: CompletionRequest) -> Result<ParsedResponse, AdapterError> {
        panic!("thinking_coach must use complete_structured")
    }
    fn chat(&self, _: &AgentRequestPlan) -> Result<AssistantTurn, AdapterError> {
        panic!("thinking_coach must not invoke Resident chat")
    }
    fn complete_structured(&self, req: CompletionRequest) -> Result<Value, AdapterError> {
        self.calls.lock().unwrap().push(req);
        Ok(self
            .outputs
            .lock()
            .unwrap()
            .pop_front()
            .expect("scripted coach output"))
    }
}

fn optimization_and_arena_book() -> (Book, &'static str) {
    const SOURCE: &str = "## 目录\n- [第 13 章 KKT 条件](#kkt)\n## KKT 最优性条件\n对于约束优化 $\\min f(x)$ 满足 $g_i(x) \\ge 0$，若 $x^*$ 满足 LICQ 线性无关约束品性，则存在 KKT 乘子 $\\lambda_i \\ge 0$ 使拉格朗日梯度为零。\n## 一万小时与刻意练习\n许多人以为只要每天重复踢球凑够一万小时就能成为巨星，但如果缺少精细动作切分、跳出舒适区与针对失误的即时纠偏反馈，单纯堆砌时长只会在舒适区重复旧习惯，因此反馈纠偏比盲目努力更关键。";
    let s1 = "## 目录\n- [第 13 章 KKT 条件](#kkt)";
    let s2 = "## KKT 最优性条件\n对于约束优化 $\\min f(x)$ 满足 $g_i(x) \\ge 0$，若 $x^*$ 满足 LICQ 线性无关约束品性，则存在 KKT 乘子 $\\lambda_i \\ge 0$ 使拉格朗日梯度为零。";
    let s3 = "## 一万小时与刻意练习\n许多人以为只要每天重复踢球凑够一万小时就能成为巨星，但如果缺少精细动作切分、跳出舒适区与针对失误的即时纠偏反馈，单纯堆砌时长只会在舒适区重复旧习惯，因此反馈纠偏比盲目努力更关键。";

    let u1 = s1.encode_utf16().count();
    let u2_start = u1 + 1;
    let u2_end = u2_start + s2.encode_utf16().count();
    let u3_start = u2_end + 1;
    let u3_end = u3_start + s3.encode_utf16().count();
    assert_eq!(u3_end, SOURCE.encode_utf16().count());

    let h1 = "## 目录".encode_utf16().count();
    let h2 = "## KKT 最优性条件".encode_utf16().count();
    let h3 = "## 一万小时与刻意练习".encode_utf16().count();

    let base = ReadOnlyBase {
        book_id: "opt-and-arena".into(),
        lid_nodes: vec![
            LidNode {
                lid: "1".into(),
                path: vec![1],
                kind: NodeKind::Section,
                span: Span { start: 0, end: u1 },
                children: vec!["1.1".into()],
            },
            LidNode {
                lid: "1.1".into(),
                path: vec![1, 1],
                kind: NodeKind::Paragraph,
                span: Span { start: h1 + 1, end: u1 },
                children: vec![],
            },
            LidNode {
                lid: "2".into(),
                path: vec![2],
                kind: NodeKind::Section,
                span: Span { start: u2_start, end: u2_end },
                children: vec!["2.1".into()],
            },
            LidNode {
                lid: "2.1".into(),
                path: vec![2, 1],
                kind: NodeKind::Paragraph,
                span: Span { start: u2_start + h2 + 1, end: u2_end },
                children: vec![],
            },
            LidNode {
                lid: "3".into(),
                path: vec![3],
                kind: NodeKind::Section,
                span: Span { start: u3_start, end: u3_end },
                children: vec!["3.1".into()],
            },
            LidNode {
                lid: "3.1".into(),
                path: vec![3, 1],
                kind: NodeKind::Paragraph,
                span: Span { start: u3_start + h3 + 1, end: u3_end },
                children: vec![],
            },
        ],
        graph_nodes: vec![
            GraphNode {
                identity: None,
                evidence: vec![],
                id: "claim:3.1:a".into(),
                node_type: GraphNodeType::Claim,
                name: "单纯堆满一万小时不能保证成为专家".into(),
                occurrences: vec![],
                source_lid: Some("3.1".into()),
            },
            GraphNode {
                identity: None,
                evidence: vec![],
                id: "claim:3.1:b".into(),
                node_type: GraphNodeType::Claim,
                name: "跳出舒适区与即时纠偏反馈是刻意练习成立的必要条件".into(),
                occurrences: vec![],
                source_lid: Some("3.1".into()),
            },
        ],
        graph_edges: vec![GraphEdge {
            evidence: vec![],
            source: "claim:3.1:a".into(),
            target: "claim:3.1:b".into(),
            edge_type: "supports".into(),
            direction: Direction::Directed,
            scope: EdgeScope::Local,
            weight: 0.9,
        }],
    };
    (Book::new(base, SOURCE), SOURCE)
}

#[test]
fn thinking_coach_end_to_end_covers_readiness_arena_concealment_thrash_guard_and_assisted_gate() {
    let (book, source) = optimization_and_arena_book();
    let (_root, mut state) = super::tutor_loop_tests::fixture_with_book(false, book, source);

    // 1. TOC section ("1.1") is deterministically rejected before any model call!
    let (adapter, calls) = CoachStubAdapter::new(vec![]);
    state.services.adapter = Box::new(adapter);
    let toc_reply = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "start_book_challenge",
            "anchor_lids": ["1.1"],
            "revision": 0,
            "operation_id": "op-toc",
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(toc_reply.status, 400, "{}", toc_reply.body);
    assert!(toc_reply.body.contains("COACH_CHALLENGE_UNAVAILABLE"));
    assert_eq!(calls.lock().unwrap().len(), 0);

    // 2. ArgumentationArena ("3.1") conceals author_bare_argument until learner commits stance!
    let (adapter, calls) = CoachStubAdapter::new(vec![
        json!({
            "core_issue": "在规则不断变化的现实创业中，每天刻苦训练 10 小时能否保证成功？",
            "concrete_starter_case": "小王每天下班打 5 小时低分段路人局，打了三年段位没变。你认为卡住他的最核心条件是什么？先说说你的看法和理由。",
            "author_bare_argument": ["切分子技能 -> 跳出舒适区 -> 外部即时纠偏反馈；仅适用于评价标准清晰的竞争领域"],
            "coach_reply": "我们先不看书里孙宇晨怎么说。看这个日常例子：小王每天打 5 小时路人局却三年白银，你觉得问题出在哪？先亮出你的判断和理由。"
        }),
        json!({
            "status": "counterexample_halt",
            "bottleneck": "rule_interference",
            "coach_reply": "你提出「只要自己足够认真就能突破」，那看下面这个完全满足你前提的具体场景：",
            "counterexample": {
                "learner_claim_quote": "只要自己足够认真就能突破",
                "satisfied_premises": ["练习者每天极度认真投入 6 小时，没有任何偷懒敷衍"],
                "flawed_inference_kind": "missing_condition",
                "concrete_case": "一位围棋爱好者每天极其认真地和比自己更弱的邻居下 6 小时棋，从不复盘也无人指出错着，十年后遇到业余初段仍必败。",
                "contradiction_exposed": "高度认真完全满足，但在舒适区内缺乏外部纠偏反馈时，错误定式反而被固化。"
            },
            "pattern_to_record": {
                "kind": "rule_interference",
                "description": "将主观努力程度当成技能突破的充分条件，遗漏外部纠偏反馈前提",
                "learner_quote": "只要自己足够认真就能突破"
            }
        }),
    ]);
    state.services.adapter = Box::new(adapter);

    let start_arena = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "start_book_challenge",
            "anchor_lids": ["3.1"],
            "revision": 0,
            "operation_id": "op-arena-start",
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(start_arena.status, 200, "{}", start_arena.body);
    let arena_env: Value = serde_json::from_str(&start_arena.body).unwrap();
    assert_eq!(arena_env["session"]["revision"], 1);
    assert!(
        arena_env["session"]["task"]["revealed_author_argument"].is_null(),
        "author bare argument MUST remain concealed on opening round"
    );

    // Replay with same operation_id is idempotent without calling model again!
    let replay = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "start_book_challenge",
            "anchor_lids": ["3.1"],
            "revision": 0,
            "operation_id": "op-arena-start",
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(replay.status, 200);
    assert_eq!(calls.lock().unwrap().len(), 1);

    // Learner submits stance -> triggers Gettier-style counterexample while STILL concealing author bare argument & meta-labels in Action Gear (`ADR-0200`)!
    let respond_arena = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "respond",
            "anchor_lids": ["3.1"],
            "revision": 1,
            "operation_id": "op-arena-r1",
            "text": "我觉得只要自己足够认真就能突破瓶颈。",
            "timestamp_ms": 1_000_000,
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(respond_arena.status, 200, "{}", respond_arena.body);
    let r1_env: Value = serde_json::from_str(&respond_arena.body).unwrap();
    assert_eq!(r1_env["session"]["status"], "counterexample_halt");
    assert!(
        r1_env["session"]["active_bottleneck"].is_null(),
        "Action Gear must hide meta-diagnostic bottleneck labels"
    );
    assert!(
        r1_env["session"]["task"]["revealed_author_argument"].is_null(),
        "Action Gear must conceal author bare argument during counterexample fixing"
    );
    assert!(r1_env["session"]["counterexample_verify"].is_object());
    assert_eq!(r1_env["patterns"].as_array().unwrap().len(), 1);

    // 3. Rapid-fire thrashing (< 2.5s twice) short-circuits deterministically WITHOUT calling the LLM!
    let calls_before_thrash = calls.lock().unwrap().len();
    let (adapter2, calls2) = CoachStubAdapter::new(vec![json!({
        "status": "executing_task",
        "coach_reply": "继续补充你的修正条件。"
    })]);
    state.services.adapter = Box::new(adapter2);
    let fast1 = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "respond",
            "anchor_lids": ["3.1"],
            "revision": 2,
            "operation_id": "op-fast-1",
            "text": "随便猜一个A",
            "timestamp_ms": 1_001_000,
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(fast1.status, 200);
    assert_eq!(calls2.lock().unwrap().len(), 1);

    let fast2 = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "respond",
            "anchor_lids": ["3.1"],
            "revision": 3,
            "operation_id": "op-fast-2",
            "text": "再乱点一个B",
            "timestamp_ms": 1_002_000,
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(fast2.status, 200, "{}", fast2.body);
    let thrash_env: Value = serde_json::from_str(&fast2.body).unwrap();
    assert!(
        thrash_env["session"]["latest_coach_reply"]
            .as_str()
            .unwrap()
            .contains("先停 3 秒")
    );
    assert_eq!(
        calls2.lock().unwrap().len(),
        1,
        "thrashed submission must NOT invoke the LLM"
    );
    let _ = calls_before_thrash;

    // 4. Requesting `scaffold_first_step` or `explain_direct` marks `assisted = true`!
    let (adapter3, calls3) = CoachStubAdapter::new(vec![json!({
        "status": "executing_task",
        "coach_reply": "只拆第一步：先对比「自己低头重复」和「有人指出错处」这两个动作的区别。"
    })]);
    state.services.adapter = Box::new(adapter3);
    let direct = post(
        &mut state,
        "/tutor/coach-step",
        &json!({
            "step_kind": "scaffold_first_step",
            "anchor_lids": ["3.1"],
            "revision": 4,
            "operation_id": "op-direct",
            "locale": "zh-CN"
        })
        .to_string(),
    );
    assert_eq!(direct.status, 200, "{}", direct.body);
    let direct_env: Value = serde_json::from_str(&direct.body).unwrap();
    assert_eq!(direct_env["session"]["assisted"], true);
    assert_eq!(calls3.lock().unwrap().len(), 1);

    // Mode switch back to Answer pauses the unfinished coach session cleanly.
    let switched = post(
        &mut state,
        "/tutor/thinking-coach",
        &json!({
            "action": "set_mode",
            "mode": "answer",
            "anchor_lids": ["3.1"],
            "revision": 5,
            "operation_id": "op-switch-answer"
        })
        .to_string(),
    );
    assert_eq!(switched.status, 200, "{}", switched.body);
    let sw_env: Value = serde_json::from_str(&switched.body).unwrap();
    assert_eq!(sw_env["session"]["mode"], "answer");
    assert_eq!(sw_env["session"]["status"], "paused");
    assert_eq!(sw_env["session"]["can_resume"], true);

    // 5. Stopping into Reflection Gear (`abort`) deterministically generates `reflection_log`,
    // unlocks `revealed_author_argument`, and accepts `submit_reflection` with ZERO LLM calls!
    let aborted = post(
        &mut state,
        "/tutor/thinking-coach",
        &json!({
            "action": "abort",
            "anchor_lids": ["3.1"],
            "revision": 6,
            "operation_id": "op-abort-reflect"
        })
        .to_string(),
    );
    assert_eq!(aborted.status, 200, "{}", aborted.body);
    let ab_env: Value = serde_json::from_str(&aborted.body).unwrap();
    assert_eq!(ab_env["session"]["status"], "aborted_or_deferred");
    assert!(ab_env["session"]["reflection_log"].is_object());
    assert!(ab_env["session"]["task"]["revealed_author_argument"].is_array());

    let reflected = post(
        &mut state,
        "/tutor/thinking-coach",
        &json!({
            "action": "submit_reflection",
            "choice": "missed_implementation",
            "anchor_lids": ["3.1"],
            "revision": 7,
            "operation_id": "op-self-attr"
        })
        .to_string(),
    );
    assert_eq!(reflected.status, 200, "{}", reflected.body);
    let ref_env: Value = serde_json::from_str(&reflected.body).unwrap();
    assert_eq!(
        ref_env["session"]["self_attribution"],
        "missed_implementation"
    );
    assert_eq!(
        calls3.lock().unwrap().len(),
        1,
        "abort and submit_reflection must invoke ZERO model calls"
    );
}
