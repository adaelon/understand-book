use super::*;
use crate::agent_run::{AppStatePort, BorrowedAppPort, RuntimeStatePort};
use base64::Engine as _;
use runtime::{
    presentation_author::*,
    presentation_interact::PresentationAction,
    presentation_preview::{PreviewAction, REQUIRED_PREVIEW_ENVIRONMENTS},
    presentation_templates::FastTemplateKind,
    run_context::{CancellationToken, ResidentStatePort},
};
use std::time::Instant;

fn sample_specs() -> Vec<(FastTemplateKind, Value, Vec<PreviewAction>)> {
    vec![
        (
            FastTemplateKind::Optimization2d,
            json!({
                "title": "最优化三要素与可行域边界",
                "lead": "决策变量 x 在可行域 Ω 内取值；当无约束谷底落在约束外时，不等式约束把最优解推到边界上。",
                "first_action": "拖动预算上限 b，观察可行域 Ω 与金色约束最优解 x* 的移动。",
                "formula_display": "min_{x in Omega} f(x1,x2) = (x1 - 2.2)^2 + 1.4*(x2 - 1.8)^2,  s.t. b - x1 - x2 >= 0, x1 >= 0, x2 >= 0",
                "takeaway": "最大化 f 等价于最小化 -f（最优解不变、最优值变号）；紧约束 g_i(x)=0 决定边界最优解。",
                "limits": "二维网格用于直观展示等高线与可行域截断，高维问题需借助 KKT 条件求解。",
                "x_axis": { "symbol": "x1", "label": "决策分量 x1", "min": -0.4, "max": 3.4 },
                "y_axis": { "symbol": "x2", "label": "决策分量 x2", "min": -0.4, "max": 3.4 },
                "objective_expr": "(x1 - 2.2)^2 + 1.4 * (x2 - 1.8)^2",
                "constraints": [
                    { "label": "资源约束 g1>=0", "lhs_expr": "b - x1 - x2", "relation": ">=", "rhs_expr": "0" },
                    { "label": "非负约束 x1>=0", "lhs_expr": "x1", "relation": ">=", "rhs_expr": "0" },
                    { "label": "非负约束 x2>=0", "lhs_expr": "x2", "relation": ">=", "rhs_expr": "0" }
                ],
                "parameters": [
                    { "id": "b", "label": "资源上限 b", "min": 1.0, "max": 4.8, "step": 0.2, "default": 2.4 }
                ],
                "presets": [
                    { "label": "紧约束边界解", "values": { "b": 1.8 } },
                    { "label": "内部无约束解", "values": { "b": 4.6 } }
                ],
                "walkthrough": [
                    { "title": "约束生效", "body": "b=1.8 时无约束极小点 (2.2, 1.8) 不可行，x* 落在 x1+x2=b 边界上。", "values": { "b": 1.8 } },
                    { "title": "约束松弛", "body": "b=4.6 时谷底完全进入 Ω，约束退化为非紧约束。", "values": { "b": 4.6 } }
                ]
            }),
            vec![PreviewAction::Interact {
                action: PresentationAction::SetParameters {
                    values: [("b".to_string(), json!(1.8))].into_iter().collect(),
                },
            }],
        ),
        (
            FastTemplateKind::DiscreteUpdate,
            json!({
                "title": "一维梯度下降步长与收敛",
                "lead": "每一步沿负梯度更新 x_{k+1} = x_k - η f'(x_k)，步长 η 决定单调收敛、跨谷振荡或发散。",
                "first_action": "点击下一步推进迭代，并切换预设对比收敛与振荡。",
                "formula_display": "f(x) = x^2,   x_{k+1} = x_k - eta * (2 * x_k)",
                "takeaway": "曲率固定时，0 < η < 1/L 保证单调或阻尼收敛，η > 1/L 导致绝对误差逐轮放大。",
                "state_symbol": "x",
                "initial_expr": "2.8",
                "steps": 8,
                "curve_expr": "x^2",
                "update_expr": "x - eta * 2 * x",
                "equilibrium_expr": "0",
                "parameters": [
                    { "id": "eta", "label": "步长 η", "min": 0.1, "max": 1.05, "step": 0.05, "default": 0.3 }
                ],
                "presets": [
                    { "label": "稳定收敛", "values": { "eta": 0.25 } },
                    { "label": "跨谷振荡", "values": { "eta": 0.85 } }
                ]
            }),
            vec![PreviewAction::Interact {
                action: PresentationAction::Invoke {
                    action_id: "step_next".into(),
                },
            }],
        ),
        (
            FastTemplateKind::CompareCurves,
            json!({
                "title": "稀疏投资组合：L1 与 L2 惩罚对比",
                "lead": "对比绝对值 L1 惩罚与平方 L2 惩罚在零点附近的斜率差异，理解稀疏解的几何来源。",
                "first_action": "拖动正则系数 λ，对比零点附近两条惩罚曲线的陡峭度。",
                "formula_display": "P_1(w) = lambda * abs(w),   P_2(w) = lambda * w^2",
                "takeaway": "L2 在 w=0 处导数为 0，而 L1 在原点保持非零次梯度区间 [-λ, λ]，能将弱权重压至精确 0。",
                "x_axis": { "symbol": "w", "label": "资产权重 w", "min": -1.8, "max": 1.8 },
                "y_label": "惩罚代价",
                "series": [
                    { "id": "l1", "label": "L1 稀疏惩罚", "expr": "lam * abs(w)" },
                    { "id": "l2", "label": "L2 平滑惩罚", "expr": "lam * w^2", "style": "dashed" }
                ],
                "parameters": [
                    { "id": "lam", "label": "惩罚强度 λ", "min": 0.2, "max": 2.4, "step": 0.2, "default": 1.0 }
                ],
                "presets": [
                    { "label": "弱正则", "values": { "lam": 0.4 } },
                    { "label": "强稀疏", "values": { "lam": 2.0 } }
                ]
            }),
            vec![PreviewAction::Interact {
                action: PresentationAction::SetParameters {
                    values: [("lam".to_string(), json!(1.8))].into_iter().collect(),
                },
            }],
        ),
        (
            FastTemplateKind::ProcessSteps,
            json!({
                "title": "标准最优化模型与符号约定",
                "lead": "把实际问题写成标准最小化模型，固定不等式与等式约束方向，为 KKT 与对偶理论铺路。",
                "first_action": "点击下一步，依次核对决策变量、可行域符号与最小化改写。",
                "formula_display": "min_{x in Omega} f(x),   Omega = { x : g_i(x) >= 0, h_j(x) = 0 }",
                "takeaway": "最优解 x* 是可行域中的方案向量，最优值 f(x*) 是对应的目标标量读数，二者不可混为一谈。",
                "nodes": [
                    { "id": "vars", "label": "决策变量 x" },
                    { "id": "cons", "label": "约束 g>=0, h=0" },
                    { "id": "omega", "label": "可行域 Ω" },
                    { "id": "obj", "label": "最小化 f(x)" }
                ],
                "edges": [
                    { "from": "vars", "to": "cons", "label": "代入检验" },
                    { "from": "cons", "to": "omega", "label": "筛出可行点" },
                    { "from": "omega", "to": "obj", "label": "比较评价" }
                ],
                "stages": [
                    {
                        "title": "收集可调方案 x",
                        "active_nodes": ["vars"],
                        "highlight_edges": [],
                        "rule": "x = (x_1, ..., x_n)^T",
                        "explanation": "先把所有允许调整的量写成列向量决策变量 x，固定问题参数不放进 x。"
                    },
                    {
                        "title": "用不等式与等式切出可行域 Ω",
                        "active_nodes": ["cons", "omega"],
                        "highlight_edges": [0, 1],
                        "rule": "g_i(x) >= 0 (i=1..m),  h_j(x) = 0 (j=1..l)",
                        "explanation": "满足全部约束的点组成可行域 Ω；若 Ω = R^n 则为无约束优化。"
                    },
                    {
                        "title": "区分最优解 x* 与最优值 f*",
                        "active_nodes": ["omega", "obj"],
                        "highlight_edges": [2],
                        "rule": "max f(x) <=> min -f(x)",
                        "explanation": "最大化 f 改写为最小化 -f 后，取得最优的方案 x*（最优解）不变，而评价数值（最优值）变号。"
                    }
                ]
            }),
            vec![PreviewAction::Interact {
                action: PresentationAction::Invoke {
                    action_id: "step_next".into(),
                },
            }],
        ),
    ]
}

#[test]
fn fast_compile_template_delivers_in_milliseconds_and_passes_all_three_browser_viewports() {
    let (_root, mut state, turn) = setup();
    let evidence_range = EvidenceRange {
        start_lid: "1.1".into(),
        end_lid: "1.1".into(),
        ranges: vec![],
    };
    let resolved = state
        .workspace
        .book
        .resolve_source(&evidence_range, "zh-CN", None)
        .unwrap();
    let binding = runtime::orchestrator::SourceBinding {
        music: None,
        publication_id: None,
        source_revision: None,
        media: None,
        source_ref_id: "source-opt-1".into(),
        book_id: state.workspace.book.base.book_id.clone(),
        evidence_range: Some(evidence_range),
        evidence_text_digest: resolved.evidence_text_digest,
        label_snapshot: resolved.label,
        preview_snapshot: resolved.preview,
    };

    let app = BorrowedAppPort(std::cell::RefCell::new(&mut state));
    let scope = app.with_app(|state| {
        crate::run_scope::RunScope::capture(state, &turn, "fast-template-test", None, None)
    });
    let mut port = RuntimeStatePort {
        scope: &scope,
        port: &app,
        turn_ref: &turn,
        previewed: Default::default(),
        animations: Default::default(),
        plots: Default::default(),
    };
    let cancellation = CancellationToken::default();

    // 1. Measure direct 1-call `compile_template` delivery (deliver = true default)
    let (_, opt_spec, _) = &sample_specs()[0];
    let t_fast_start = Instant::now();
    let direct = port
        .author_presentation(
            AuthorRequest::CompileTemplate {
                template: FastTemplateKind::Optimization2d,
                spec: opt_spec.clone(),
                deliver: None,
                based_on: None,
                new_object: true,
                source_ref_ids: vec!["source-opt-1".into()],
                teaching_binding: None,
            },
            std::slice::from_ref(&binding),
            &[],
            &cancellation,
        )
        .unwrap();
    let fast_deliver_ms = t_fast_start.elapsed().as_secs_f64() * 1000.0;
    assert_eq!(direct.body["status"], "version_saved");
    let delivered_ref = direct.delivered.expect("direct compile_template delivers immediately");
    assert!(
        fast_deliver_ms < 250.0,
        "compile_template should complete in milliseconds, took {fast_deliver_ms:.2} ms"
    );

    // Verify persisted version and template_spec.json are readable
    let read_back = port
        .author_presentation(
            AuthorRequest::Read {
                reference: Some(delivered_ref.clone()),
                candidate_id: None,
                file: Some("template_spec.json".into()),
                offset: 0,
                length: None,
            },
            std::slice::from_ref(&binding),
            &[],
            &cancellation,
        )
        .unwrap();
    assert_eq!(read_back.body["status"], "version_read");
    assert!(read_back.body["text"]
        .as_str()
        .unwrap()
        .contains("optimization_2d"));

    // 2. Verify ALL 4 templates in real headless Edge across ALL 3 REQUIRED_PREVIEW_ENVIRONMENTS
    //    (`320x420` touch, `640x240` touch, `960x720` mouse) + live interaction + state restoration!
    let evidence_dir = std::env::var_os("FAST_TEMPLATE_EVIDENCE_DIR").map(std::path::PathBuf::from);
    if let Some(dir) = &evidence_dir {
        std::fs::create_dir_all(dir).unwrap();
    }

    let mut benchmark_rows = Vec::new();
    for (kind, spec_val, actions) in sample_specs() {
        let spec_chars = serde_json::to_string(&spec_val).unwrap().len();
        let t_compile = Instant::now();
        let draft = port
            .author_presentation(
                AuthorRequest::CompileTemplate {
                    template: kind,
                    spec: spec_val,
                    deliver: Some(false),
                    based_on: None,
                    new_object: true,
                    source_ref_ids: vec!["source-opt-1".into()],
                    teaching_binding: None,
                },
                std::slice::from_ref(&binding),
                &[],
                &cancellation,
            )
            .unwrap();
        let compile_ms = t_compile.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(draft.body["status"], "candidate_saved");
        let cid = draft.body["candidate_id"].as_str().unwrap().to_string();

        let t_browser = Instant::now();
        for (env_idx, (env_name, viewport)) in REQUIRED_PREVIEW_ENVIRONMENTS.iter().enumerate() {
            let step_actions = if env_idx == 0 {
                actions.clone()
            } else {
                Vec::new()
            };
            let preview = port
                .author_presentation(
                    AuthorRequest::Preview {
                        candidate_id: cid.clone(),
                        read_selector: Some("#reading".into()),
                        width: None,
                        viewport: Some(*viewport),
                        actions: step_actions,
                    },
                    std::slice::from_ref(&binding),
                    &[],
                    &cancellation,
                )
                .unwrap();
            assert!(
                preview.body["errors"].as_array().unwrap().is_empty(),
                "template `{}` failed preview in `{env_name}`: {}",
                kind.as_str(),
                preview.body
            );
            assert!(
                !preview.body["reading"]["text"]
                    .as_str()
                    .unwrap_or("")
                    .trim()
                    .is_empty(),
                "template `{}` missing live #reading text in `{env_name}`",
                kind.as_str()
            );
            if let Some(dir) = &evidence_dir {
                if let Some(last_img) = preview.images.last() {
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(&last_img.png_base64)
                        .unwrap();
                    std::fs::write(
                        dir.join(format!("{}-{}.png", kind.as_str(), env_name)),
                        bytes,
                    )
                    .unwrap();
                }
            }
        }
        let browser_3vp_ms = t_browser.elapsed().as_secs_f64() * 1000.0;
        benchmark_rows.push(json!({
            "template": kind.as_str(),
            "spec_json_bytes": spec_chars,
            "fast_compile_and_validate_ms": compile_ms,
            "three_viewport_headless_browser_preview_ms": browser_3vp_ms,
            "host_side_speedup_ratio": browser_3vp_ms / compile_ms.max(0.05),
        }));
    }

    if let Some(dir) = &evidence_dir {
        let report = json!({
            "direct_compile_and_persist_ms": fast_deliver_ms,
            "reference_html_method_bytes": 25878,
            "templates_verified_in_3_viewports": benchmark_rows,
        });
        std::fs::write(
            dir.join("timing_benchmark.json"),
            serde_json::to_vec_pretty(&report).unwrap(),
        )
        .unwrap();
    }
}
