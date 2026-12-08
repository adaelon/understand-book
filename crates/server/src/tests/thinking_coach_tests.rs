use super::mu5_tests::Fixture;
use super::*;
use crate::multi_user_host::{self, Site};
use std::io::Read;
use std::time::Duration;

fn post_http(base: &str, token: &str, path: &str, input: Value) -> (u16, Value) {
    let r = ureq::post(&format!("{base}{path}"))
        .timeout(Duration::from_secs(15))
        .set("Host", "reader.example")
        .set("Origin", "https://reader.example")
        .set("Cookie", &format!("{}={token}", crate::auth::COOKIE))
        .set("X-CSRF-Token", &crate::auth::csrf(token))
        .send_json(input);
    let r = match r {
        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
        Err(e) => panic!("{e}"),
    };
    (r.status(), r.into_json().unwrap())
}

#[test]
fn thinking_coach_network_isolates_users_releases_locks_and_settles_charge() {
    let fake = tiny_http::Server::http("127.0.0.1:0").unwrap();
    let provider_url = format!("http://{}", fake.server_addr().to_ip().unwrap());
    let mut f = Fixture::new();
    super::adm5_tests::seed(&mut f, &provider_url, 1_000_000);
    f.access
        .runs
        .configure(
            ProviderConfig::from_values("native", "fixture-key", provider_url, "fixture-model")
                .unwrap(),
        )
        .unwrap();
    let w = f.create(&f.a, &f.x, "coach-page");
    let ws_id = w["workspace_id"].as_str().unwrap().to_owned();
    let server = multi_user_host::start_with_access(
        "127.0.0.1:0".parse().unwrap(),
        Arc::new(Site::new("https://reader.example").unwrap()),
        f.access.clone(),
    )
    .unwrap();

    // 1. Mode switch to Coach via `/tutor/thinking-coach` enforces user ownership.
    let control_path = format!("/api/workspaces/{ws_id}/tutor/thinking-coach");
    let mut mode_req = Fixture::stamp(&w, "coach-page");
    mode_req["action"] = json!("set_mode");
    mode_req["mode"] = json!("coach");
    mode_req["revision"] = json!(0);
    mode_req["operation_id"] = json!("net-mode-1");

    assert_eq!(post_http(&server.url, &f.b, &control_path, mode_req.clone()).0, 404);
    let (status, switched) = post_http(&server.url, &f.a, &control_path, mode_req);
    assert_eq!(status, 200, "{switched}");
    assert_eq!(switched["result"]["session"]["mode"], "coach");
    assert_eq!(switched["result"]["session"]["revision"], 1);

    // 2. `/tutor/coach-step` (`start_external_case`) runs outside user lock & settles billing!
    let step_path = format!("/api/workspaces/{ws_id}/tutor/coach-step");
    let mut step_req = Fixture::stamp(&w, "coach-page");
    step_req["step_kind"] = json!("start_external_case");
    step_req["revision"] = json!(1);
    step_req["operation_id"] = json!("net-step-1");
    step_req["text"] = json!("我们应该选最快的优化算法来跑这批模型吗？");
    step_req["locale"] = json!("zh-CN");

    assert_eq!(post_http(&server.url, &f.b, &step_path, step_req.clone()).0, 404);

    let (url, token) = (server.url.clone(), f.a.clone());
    let handle = std::thread::spawn(move || post_http(&url, &token, &step_path, step_req));

    let mut upstream = fake.recv_timeout(Duration::from_secs(10)).unwrap().unwrap();
    let mut raw_body = String::new();
    upstream.as_reader().read_to_string(&mut raw_body).unwrap();
    assert!(raw_body.contains("evaluate_turn"));

    // While upstream LLM is still in-flight, user A can still read `/reader/state` without lock contention!
    let state_path = format!("/api/workspaces/{ws_id}/reader/state");
    assert_eq!(
        post_http(&server.url, &f.a, &state_path, Fixture::stamp(&w, "coach-page")).0,
        200
    );

    let draft_reply = json!({
        "status": "deconstructing_question",
        "bottleneck": "ill_posed_question",
        "coach_reply": "「最快」这个词把两种相反代价混在了一起：你是看总迭代步数，还是单步求逆耗时？",
        "deconstruction": {
            "packed_term_quote": "最快的优化算法",
            "unpacked_observable_actions": ["收敛所需迭代步数", "单步海瑟矩阵 O(n^3) 计算与显存开销"],
            "implementation_branches": [
                "变量维数 n <= 500 且光滑强凸：二阶牛顿法墙钟时间更短",
                "参数量 n >= 10^7：二阶海瑟不可存，一阶自适应梯度法才跑得通"
            ],
            "scorekeeping_question": "你这批模型的参数规模 n 是多少，显存上限是多少？"
        }
    });
    upstream
        .respond(
            tiny_http::Response::from_string(
                json!({
                    "choices": [{"message": {"content": draft_reply.to_string()}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": 120, "prompt_cache_hit_tokens": 0, "completion_tokens": 60, "total_tokens": 180}
                })
                .to_string(),
            )
            .with_header(
                tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap(),
            ),
        )
        .unwrap();

    let (status, step_res) = handle.join().unwrap();
    assert_eq!(status, 200, "{step_res}");
    assert_eq!(
        step_res["result"]["session"]["status"],
        "deconstructing_question"
    );
    assert_eq!(step_res["result"]["session"]["revision"], 2);
    assert_eq!(step_res["result"]["messages"].as_array().unwrap().len(), 1);

    // User B still cannot read User A's coach state!
    let mut state_query = Fixture::stamp(&w, "coach-page");
    state_query["action"] = json!("state");
    assert_eq!(post_http(&server.url, &f.b, &control_path, state_query).0, 404);

    let settled_charges: i64 = f
        .control
        .connection
        .query_row(
            "SELECT count(*) FROM model_call_charges WHERE user_id='A' AND purpose='thinking_coach' AND state='settled'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(settled_charges, 1);

    server.shutdown();
}
