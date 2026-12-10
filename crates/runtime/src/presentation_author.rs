//! Resident authoring contract. The host owns files and browser lifetime.
use crate::{
    agent_prompt::presentation::{PresentationGuidance, PresentationNeed, PresentationPhase},
    orchestrator::SourceBinding,
    presentation::{PresentationRef, PresentationMethodRef},
    presentation_preview::{PreviewAction, PreviewViewport},
    ToolSpec,
};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PresentationLibrary {
    Konva,
    Three,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum AuthorRequest {
    Prepare {
        #[serde(default)]
        teaching_binding: Option<crate::presentation::PresentationTeachingBinding>,
        phase: PresentationPhase,
        #[serde(default)]
        framework: Option<String>,
        #[serde(default)]
        focus: Option<String>,
        needs: Vec<PresentationNeed>,
    },
    RenderAnimation {
        code: String,
        #[serde(default)]
        data: Value,
        #[serde(default)]
        size: Option<PlotSize>,
        #[serde(default)]
        cues: Vec<crate::presentation::AnimationCue>,
    },
    RenderPlot {
        code: String,
        #[serde(default)]
        data: Value,
        #[serde(default)]
        size: Option<PlotSize>,
    },
    Read {
        #[serde(default)]
        reference: Option<PresentationRef>,
        #[serde(default)]
        candidate_id: Option<String>,
        #[serde(default)]
        file: Option<String>,
        #[serde(default)]
        offset: usize,
        #[serde(default)]
        length: Option<usize>,
    },
    ReadMethod {
        method_id: String,
        revision: u64,
        #[serde(default)]
        file: Option<String>,
        #[serde(default)]
        offset: usize,
        #[serde(default)]
        length: Option<usize>,
    },
    Search {
        #[serde(default)]
        reference: Option<PresentationRef>,
        #[serde(default)]
        candidate_id: Option<String>,
        #[serde(default)]
        file: Option<String>,
        query: String,
        #[serde(default)]
        offset: usize,
        #[serde(default)]
        max_matches: Option<usize>,
    },
    Patch {
        #[serde(default)]
        action_contract: Option<Vec<crate::presentation_interact::PresentationActionContract>>,
        #[serde(default)]
        teaching_binding: Option<crate::presentation::PresentationTeachingBinding>,
        #[serde(default)]
        method_refs: Option<Vec<PresentationMethodRef>>,
        #[serde(default)]
        reference: Option<PresentationRef>,
        #[serde(default)]
        candidate_id: Option<String>,
        edits: Vec<PresentationTextEdit>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        readable_content: Option<String>,
        #[serde(default)]
        state_contract: Option<Value>,
        #[serde(default)]
        initial_state: Option<Value>,
    },
    CompileTemplate {
        template: crate::presentation_templates::FastTemplateKind,
        spec: Value,
        #[serde(default)]
        deliver: Option<bool>,
        #[serde(default)]
        based_on: Option<PresentationRef>,
        #[serde(default)]
        new_object: bool,
        #[serde(default)]
        source_ref_ids: Vec<String>,
        #[serde(default)]
        teaching_binding: Option<crate::presentation::PresentationTeachingBinding>,
    },
    Write {
        #[serde(default)]
        action_contract: Vec<crate::presentation_interact::PresentationActionContract>,
        #[serde(default)]
        teaching_binding: Option<crate::presentation::PresentationTeachingBinding>,
        #[serde(default)]
        method_refs: Option<Vec<PresentationMethodRef>>,
        #[serde(default)]
        based_on: Option<PresentationRef>,
        #[serde(default)]
        new_object: bool,
        #[serde(default)]
        state_contract: Value,
        title: String,
        html: String,
        readable_content: String,
        #[serde(default)]
        asset_refs: Vec<String>,
        #[serde(default)]
        libraries: Vec<PresentationLibrary>,
        #[serde(default)]
        source_ref_ids: Vec<String>,
        #[serde(default)]
        assumptions: Vec<String>,
        #[serde(default)]
        initial_state: Value,
    },
    Preview {
        candidate_id: String,
        #[serde(default)]
        read_selector: Option<String>,
        #[serde(default)]
        width: Option<u32>,
        #[serde(default)]
        viewport: Option<PreviewViewport>,
        #[serde(default)]
        actions: Vec<PreviewAction>,
    },
    Deliver {
        candidate_id: String,
    },
}

/// A complete replacement of this run's design data. It carries no evidence or
/// candidate/inspection authority, and is never restored from tool history.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct PresentationAuthoringContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub teaching_binding: Option<crate::presentation::PresentationTeachingBinding>,
    pub phase: PresentationPhase,
    pub framework: Option<String>,
    pub focus: Option<String>,
    pub needs: Vec<PresentationNeed>,
}

impl PresentationAuthoringContext {
    pub fn guidance(&self) -> PresentationGuidance {
        PresentationGuidance { phase: self.phase, needs: self.needs.clone() }
    }

    pub fn fragment(&self) -> crate::context_fragment::ContextFragment {
        use crate::context_fragment::{ContextFragment, FragmentScope, FragmentSensitivity};
        ContextFragment::new(
            "presentation.authoring_context", FragmentScope::Dynamic, crate::Role::User,
            format!("Current presentation design data (replaces earlier prepare contexts):\n{}",
                serde_json::to_string(self).expect("authoring context is serializable")),
            FragmentSensitivity::Private,
        )
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PresentationTextEdit {
    pub old_text: String,
    pub new_text: String,
}

#[derive(Debug, Clone, Copy, serde::Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PlotSize {
    pub width: u32,
    pub height: u32,
}

pub struct AuthorResult {
    pub body: Value,
    pub images: Vec<PreviewImage>,
    pub previewed_candidate: Option<String>,
    pub delivered: Option<PresentationRef>,
}

#[derive(Debug, Clone, serde::Serialize, Deserialize)]
pub struct PreviewImage {
    pub caption: String,
    pub png_base64: String,
    /// Present only for browser previews; binds the image to delivery inspection.
    pub candidate_id: Option<String>,
    pub environment_name: Option<String>,
}

pub fn unavailable() -> read_tools::ToolError {
    read_tools::ToolError {
        error_code: "PRESENTATION_UNAVAILABLE".into(),
        category: "unavailable".into(),
        message: "This host has no private presentation authoring storage".into(),
    }
}

pub fn spec() -> ToolSpec {
    let mut source_properties = json!({
            "teaching_binding":book_tool_contracts::schema_value::<crate::presentation::PresentationTeachingBinding>(),
            "method_refs":{"type":"array","items":{"type":"object","properties":{"method_id":{"type":"string","minLength":1},"revision":{"type":"integer","minimum":1},"scope":{"type":"string","minLength":1}},"required":["method_id","revision"],"additionalProperties":false},"description":"write/patch: complete list of methods actually used, with exact method_id/revision and optional local scope. New references require method source observed in a previous sampling; inherited references need no reread. patch omission inherits, a supplied list replaces all references ([] clears). write never implicitly inherits; when rewriting a version with recorded methods, explicitly declare the full list, including [] if none remain."},
            "new_object":{"type":"boolean","description":"write: true explicitly creates a separate presentation, including from a follow-up. Use only when the user wants a new object. Cannot be true together with based_on. Defaults to false; without a follow-up or based_on, ordinary creation is unchanged."},
            "phase":{"type":"string","enum":["global","local","review"],"description":"Required for prepare: current design responsibility."},
            "framework":{"type":"string","description":"prepare: brief current whole-work design, as task data. Omission clears the previous framework."},
            "focus":{"type":"string","description":"prepare: current local purpose and its relation to the whole. Omission clears the previous focus."},
            "needs":{"type":"array","items":{"type":"string","enum":["editing","static_plot","state","continuous_scene","konva","three","manim"]},"description":"Required for prepare, including []: technical guidance needed for the next sampling."},
            "method_id":{"type":"string","minLength":1,"description":"read_method: exact id from the method directory."},
            "revision":{"type":"integer","minimum":1,"description":"read_method: exact method revision from the directory; no implicit latest version."},
            "length":{"type":"integer","minimum":1,"description":"read: exact requested range length; omitted reads to file end. read_method: page size in Unicode characters, within model output budget; end_offset is the actual returned page end and next_offset continues through the whole file, null only at EOF. Omit to request the remaining file."},
            "query":{"type":"string","minLength":1,"description":"search: literal case-sensitive source text, not a regular expression."},
            "max_matches":{"type":"integer","minimum":1,"maximum":50,"description":"search: default 20. Follow next_offset to find subsequent occurrences."},
            "edits":{"type":"array","minItems":1,"items":{"type":"object","properties":{"old_text":{"type":"string","minLength":1},"new_text":{"type":"string"}},"required":["old_text","new_text"],"additionalProperties":false},"description":"patch: ordered exact replacements in the entrypoint; every old_text must match once. All edits succeed or no candidate is saved. Unchanged bytes and version resources are preserved."}
    });
    source_properties["teaching_binding"]["description"] = json!("For active Tutor write/patch, bind this exact page version to the accepted current design_ref and block_refs. regions map real id or data-teaching-region attributes to relationships, state_fields and the meaningful observable change. Keep object identity stable across conditions; a static representation is valid. prepare may omit this field to use the current design focus. A changed teaching design requires an explicit current binding when revising a candidate.");
    let mut tool = ToolSpec {
        name: "presentation.author".into(),
        description: "Create or revise rich answers. Fast track: compile_template compiles a structured JSON spec + ASCII math expressions into a pre-verified 3-viewport responsive interactive page (< 10 ms, zeroeval Math AST + grid validation) and delivers immediately by default (deliver=true); prefer compile_template whenever optimization_2d, discrete_update, compare_curves, or process_steps fits, and always use compile_template on text-only models. Custom HTML track: prepare replaces the complete run-local phase/framework/focus/needs; phase and needs are required. Omitted framework/focus clear previous values. Call prepare alone; selected guidance applies at the next sampling. It does not create or deliver content. read/search/patch require exactly one delivered reference or current-run candidate_id. read returns a file or offset/length range; search returns literal matches and character offsets. patch applies ordered edits, each old_text matching exactly once, atomically producing a new immutable candidate while preserving other content/resources; optional metadata replaces only supplied fields. write saves a complete candidate and requires title, html and readable_content; based_on selects an exact delivered version, never a candidate. render_plot returns a static SVG asset; render_animation returns a fixed movie asset. Include returned asset_refs and selected libraries on every write. preview executes actions and returns candidate/environment-bound DOM, errors and screenshots; width and viewport are mutually exclusive. deliver saves only a candidate meeting the preview and subsequent-observation contract; changed candidates need new previews.".into(),
        parameters: json!({"type":"object","properties":{
            "operation":{"type":"string","enum":["compile_template","prepare","render_plot","render_animation","read","read_method","search","patch","write","preview","deliver"]},
            "template":{"type":"string","enum":["optimization_2d","discrete_update","compare_curves","process_steps"],"description":"compile_template: pre-verified interactive engine. optimization_2d: 2D objective heatmap/contours + <=/>=/== constraints feasible region Omega + constrained optimum x* + gradient arrow + 1D slice; discrete_update: 1D iterative sequence x_{k+1}=g(x_k,k,params) + optional curve_expr + step transport + trajectory plot; compare_curves: 1-4 parametric curves + interactive x probe + bar comparison; process_steps: 2-7 nodes + directed edges + 2-8 causal/proof stages."},
            "spec":{"type":"object","description":"compile_template: structured JSON configuration for the chosen template. Common fields: title (<=36 chars), lead (<=220 chars), first_action (<=90 chars), formula_display (<=200 chars), takeaway (<=220 chars), optional limits, parameters ([{id,label (<=16 chars),min,max,step,default,unit?}], <=5 ASCII ids), presets ([{label (<=14 chars),values}], <=5), walkthrough ([{title (<=18 chars),body (<=110 chars),values?,step?}], <=4). Math expressions use ASCII identifiers, + - * / ^, pi, e, and sin/cos/tan/asin/acos/atan/atan2/exp/ln/log10/log2/sqrt/abs/floor/ceil/round/sign/min/max/clamp/sigmoid/relu/pow. Template-specific fields — optimization_2d: x_axis {symbol,label,min,max}, y_axis {symbol,label,min,max}, objective_expr, optional sense ('minimize'|'maximize'), constraints ([{label,lhs_expr,relation ('<='|'>='|'=='),rhs_expr}]), probe_x, probe_y. discrete_update: state_symbol (default 'x'), initial_expr, update_expr (uses state_symbol, k, params), optional steps (2..=24), curve_expr, equilibrium_expr. compare_curves: x_axis {symbol,label,min,max}, y_label, series ([{id,label,expr,style? ('solid'|'dashed')}], 1..=4), optional probe_x. process_steps: nodes ([{id,label}], 2..=7), optional edges ([{from,to,label?}]), stages ([{title,active_nodes,highlight_edges?,rule,explanation,readings?}], 2..=8)."},
            "deliver":{"type":"boolean","description":"compile_template: defaults to true (validates math grid & semantics and saves delivered version immediately in one call). Set false only to save an uncommitted candidate for read/patch/preview."},
            "code":{"type":"string","description":"render_plot: statements using plt/fig/ax/data. render_animation: define PresentationAnimation(Scene), with Manim symbols and JSON data available."},
            "data":{"description":"JSON data available as the Python variable data"},
            "size":{"type":"object","properties":{"width":{"type":"integer","minimum":320,"maximum":1600},"height":{"type":"integer","minimum":240,"maximum":1200}},"required":["width","height"],"additionalProperties":false},
            "cues":{"type":"array","maxItems":16,"items":{"type":"object","properties":{"id":{"type":"string"},"label":{"type":"string"},"at_seconds":{"type":"number","minimum":0}},"required":["id","label","at_seconds"],"additionalProperties":false}},
            "reference":{"type":"object","description":"read/search/patch: exact saved reference returned by deliver. For a write/patch candidate use candidate_id instead; never put a candidate ID in presentation_id.","properties":{"presentation_id":{"type":"string"},"revision":{"type":"integer"}},"required":["presentation_id","revision"],"additionalProperties":false},
            "based_on":{"type":"object","description":"write: exact delivered revision to revise. With a presentation follow-up receipt, must match its reference. Omit only for a new object; a follow-up then requires new_object=true.","properties":{"presentation_id":{"type":"string"},"revision":{"type":"integer"}},"required":["presentation_id","revision"],"additionalProperties":false},
            "state_contract":{"type":"object","description":"Parameter name -> semantic definition string, including units and allowed range. Preserve a definition only when old values retain exactly the same meaning and domain. Saved page parameters with identical definitions and JSON types replace matching initial_state fields; all others keep new defaults."},
            "file":{"type":"string","description":"read_method: registered relative file name, defaults to card.md; read the listed entrypoint and adaptation guide separately. read/search: logical file name; defaults to entrypoint. Use readable_content for the version's explanatory prose with offset/length or query, without HTML. Omit file to read entrypoint source plus full readable_content metadata. Managed libraries return metadata only."},
            "offset":{"type":"integer","minimum":0,"description":"read/read_method/search: zero-based Unicode character offset (not bytes or UTF-16). read: follow next_offset with the remaining requested range length when output is truncated. read_method: follow the returned next_offset with the same page size until null (EOF); do not guess or skip offsets. search: follow next_offset for subsequent matches."},
            "title":{"type":"string"}, "html":{"type":"string"},
            "readable_content":{"type":"string","description":"For an interactive explanation, include the reader's concrete first action and the change to observe. Put the same instruction beside its visible control in the entry HTML and perform that action in preview before delivering this revision."},
            "libraries":{"type":"array","items":{"type":"string","enum":["konva","three"]},"description":"Optional fixed host libraries. Explicitly select dependencies on every write, including based_on revisions; omitted means none."},
            "asset_refs":{"type":"array","items":{"type":"string"},"description":"Refs returned by render_plot/render_animation or listed by read; include each asset used by html."},
            "source_ref_ids":{"type":"array","items":{"type":"string"},"description":"write: explicitly list every source ref used in HTML data-source-ref or readable_content [[source:ref]], including refs already observed through source.present or preserved by based_on. Observing a ref does not automatically attach it to the candidate. patch: omission preserves the candidate's sources."},
            "assumptions":{"type":"array","items":{"type":"string"}},
            "initial_state":{}, "candidate_id":{"type":"string","description":"Current-run candidate returned by write/patch. Use this field for read/search/patch/preview/deliver; do not wrap it in reference."},
            "read_selector":{"type":"string","description":"preview: CSS selector matching one visible result region. After the final action, returns its complete rendered text together with live page state, input values and scene position as reading. Use this page-computed reading for numerical claims; keep each value with its parameters and semantic step. action_step counts preview actions, not mathematical iterations. For another state, run another preview with the required actions. A playing scene must be paused/seeked first. Narrow the selected region if its full context exceeds the result budget."},
            "width":{"type":"integer","minimum":240,"maximum":1920,"description":"Preview width in CSS pixels; defaults to 960 with height 720 and mouse input. Counts only for that actual environment, never the required touch viewports. Mutually exclusive with viewport."},
            "viewport":{"type":"object","description":"Explicit content-container environment. Do not provide width at the same time.","properties":{
                "width":{"type":"integer","minimum":240,"maximum":1920},
                "height":{"type":"integer","minimum":160,"maximum":2160},
                "input":{"type":"string","enum":["mouse","touch"]}
            },"required":["width","height","input"],"additionalProperties":false},
            "actions":{"type":"array","maxItems":4,"items":{"type":"object","properties":{
                "kind":{"type":"string","enum":["click","key","seek","scroll","interact"]}, "selector":{"type":"string","description":"Required click target; optional key target to focus before pressing. Without a key target, the current focus receives the key."},
                "y":{"type":"integer","minimum":0,"maximum":4294967295u64,"description":"Required for scroll: absolute document vertical position in CSS pixels, clamped at the page bottom. Changes reading position without focusing or activating controls. Observations report the action, actual scroll position, viewport and visible_text. Each preview starts with a fresh page."},
                "key":{"type":"string","enum":["ArrowLeft","ArrowRight","ArrowUp","ArrowDown","Home","End","Enter","Tab"]},
                "semantic_state":{"type":"integer","minimum":0,"maximum":1000,"description":"seek: completed semantic step"},
                "transition_progress":{"type":"number","minimum":0,"exclusiveMaximum":1,"description":"seek: visual progress toward the next step"}
            },"required":["kind"],"additionalProperties":false}}
        },"required":["operation"],"additionalProperties":false}),
    };
    tool.parameters["properties"]["action_contract"] = json!({"type":"array","items":book_tool_contracts::schema_value::<crate::presentation_interact::PresentationActionContract>(),"description":"Declared live actions. Parameters refer to state_contract and real controls marked data-presentation-parameter; invoke binds a real control marked data-presentation-action. Regions use data-teaching-region or id. Register registerActionHandler; reuse control functions and await actual rendering. annotate only reveals existing reviewed content."});
    tool.parameters["properties"].as_object_mut().unwrap().extend(source_properties.as_object().unwrap().clone());
    tool.parameters["properties"]["actions"]["items"]["properties"]["action"] = book_tool_contracts::schema_value::<crate::presentation_interact::PresentationAction>();
    tool.parameters["examples"] = input_examples();
    tool.description.push_str(" read_method reads a registered explanation method by exact method_id and revision, without a presentation reference or candidate. Default file is card.md; the result lists the entrypoint and all registered files. Read only selected files/ranges; source is returned on demand and grants no delivery eligibility.");
    tool.description.push_str(" Examples illustrate calls, not live object IDs: replace reference/based_on with the exact delivered reference, candidate_id with the current run's write/patch result, and source/asset refs and asset paths with actual observed results. For an edit chain, read/search the delivered reference, patch it, then read/search/patch the returned candidate before preview and deliver. Observe each preview in a later sampling before deliver; explicit viewport previews must cover all environments required by the returned receipt.");
    crate::tool_schema::complete_spec(tool)
}

fn input_examples() -> Value {
    let reference = json!({"presentation_id":"PRESENTATION_ID_FROM_DELIVER","revision":1});
    let candidate = "CANDIDATE_ID_FROM_WRITE_OR_PATCH";
    let html = "<style>#add{min-width:44px;min-height:44px}</style><h1>证据召回率</h1><output id='result'></output><button id='add'>补齐证据</button><script>let count=window.presentation.initialState.count;const render=()=>document.getElementById('result').textContent=String(count/3);render();document.getElementById('add').onclick=()=>{count=3;render();};window.presentation.registerStateReader(()=>({values:{count}}));window.presentation.registerStateRestorer(saved=>{count=saved.values.page.count;render();});</script>";
    let readable = "已找到两处证据，共需三处。补齐后为一。";
    json!([
        {"operation":"compile_template","template":"optimization_2d","new_object":true,"source_ref_ids":["SOURCE_REF_FROM_SOURCE_PRESENT"],"spec":{"title":"约束优化与可行域边界","lead":"目标函数倾向无约束谷底，不等式约束把可选方案限制在可行域 Ω 内。","first_action":"拖动预算上限 b，观察可行域边界与金色约束最优解 x* 的移动。","formula_display":"min f(x1,x2) = (x1 - 2)^2 + (x2 - 2)^2,  s.t. x1 + x2 <= b, x1 >= 0, x2 >= 0","takeaway":"当无约束极小点落在可行域外时，约束最优解由紧约束边界决定。","x_axis":{"symbol":"x1","label":"决策变量 x1","min":-0.5,"max":3.5},"y_axis":{"symbol":"x2","label":"决策变量 x2","min":-0.5,"max":3.5},"objective_expr":"(x1 - 2)^2 + (x2 - 2)^2","constraints":[{"label":"预算上限","lhs_expr":"x1 + x2","relation":"<=","rhs_expr":"b"},{"label":"x1 非负","lhs_expr":"x1","relation":">=","rhs_expr":"0"},{"label":"x2 非负","lhs_expr":"x2","relation":">=","rhs_expr":"0"}],"parameters":[{"id":"b","label":"预算上限 b","min":0.8,"max":4.8,"step":0.2,"default":2.4}],"presets":[{"label":"紧约束","values":{"b":1.6}},{"label":"宽松可行域","values":{"b":4.4}}]}},
        {"operation":"prepare","phase":"local","framework":"Compare the found evidence with the required total.","focus":"Revise the existing button label and verify its result.","needs":["editing","state"]},
        {"operation":"render_plot","code":"ax.plot(data['x'], data['y'], marker='o'); ax.set_xlabel('Required'); ax.set_ylabel('Found')","data":{"x":[1,2,3],"y":[1,2,2]},"size":{"width":640,"height":400}},
        {"operation":"render_animation","code":"class PresentationAnimation(Scene):\n    def construct(self):\n        dot = Dot(LEFT)\n        self.add(dot)\n        self.play(dot.animate.shift(RIGHT * data['distance']), run_time=1)\n","data":{"distance":2},"size":{"width":640,"height":360},"cues":[{"id":"middle","label":"Midpoint","at_seconds":0.5}]},
        {"operation":"read","reference":reference},
        {"operation":"read_method","method_id":"METHOD_ID_FROM_DIRECTORY","revision":1,"file":"card.md"},
        {"operation":"read","candidate_id":candidate,"file":"readable_content","offset":0,"length":200},
        {"operation":"search","reference":reference,"query":"补齐证据","max_matches":5},
        {"operation":"search","candidate_id":candidate,"query":"补齐全部证据","max_matches":5},
        {"operation":"patch","reference":reference,"edits":[{"old_text":"补齐证据","new_text":"补齐全部证据"}]},
        {"operation":"patch","candidate_id":candidate,"edits":[{"old_text":"补齐全部证据","new_text":"补齐所需证据"}]},
        {"operation":"write","new_object":true,"title":"证据召回率","html":html,"readable_content":readable,"state_contract":{"count":"Found evidence items; integer from 0 to 3"},"initial_state":{"count":2}},
        {"operation":"write","based_on":reference,"title":"证据召回率与图示","html":format!("{html}<img src='assets/PLOT_ASSET_REF.svg' alt='Required and found evidence'><button data-source-ref='SOURCE_REF_FROM_SOURCE_PRESENT'>来源</button>"),"readable_content":format!("{readable} [[source:SOURCE_REF_FROM_SOURCE_PRESENT]]"),"state_contract":{"count":"Found evidence items; integer from 0 to 3"},"initial_state":{"count":2},"asset_refs":["PLOT_ASSET_REF"],"source_ref_ids":["SOURCE_REF_FROM_SOURCE_PRESENT"]},
        {"operation":"preview","candidate_id":candidate,"width":960,"actions":[{"kind":"click","selector":"#add"}],"read_selector":"#result"},
        {"operation":"preview","candidate_id":candidate,"viewport":{"width":320,"height":420,"input":"touch"},"actions":[{"kind":"click","selector":"#add"},{"kind":"scroll","y":0}],"read_selector":"#result"},
        {"operation":"preview","candidate_id":candidate,"viewport":{"width":640,"height":240,"input":"touch"},"actions":[{"kind":"click","selector":"#add"}],"read_selector":"#result"},
        {"operation":"deliver","candidate_id":candidate}
    ])
}

pub fn bindings_for(
    ids: &[String],
    bindings: &[SourceBinding],
) -> Result<Vec<SourceBinding>, read_tools::ToolError> {
    ids.iter()
        .map(|id| {
            bindings
                .iter()
                .find(|b| &b.source_ref_id == id)
                .cloned()
                .ok_or_else(|| read_tools::ToolError {
                    error_code: "PRESENTATION_SOURCE_UNKNOWN".into(),
                    category: "validation".into(),
                    message: format!("Use a source.present ref observed in this run: {id}"),
                })
        })
        .collect()
}

/// Preserve identities and receipts, not generated source code, in future conversation context.
pub fn redact_history(messages: &mut [crate::Message]) {
    for message in messages {
        for call in &mut message.tool_calls {
            if call.name == "presentation.author" {
                if let Ok(value) = serde_json::from_str::<Value>(&call.arguments) {
                    let mut locator = json!({"operation":value["operation"],"title":value["title"],"reference":value["reference"],"based_on":value["based_on"],"libraries":value["libraries"]});
                    if value["operation"] == "compile_template" && locator["title"].is_null() {
                        if let Some(title) = value.get("spec").and_then(|s| s.get("title")) {
                            locator["title"] = title.clone();
                        }
                    }
                    // Do not rewrite older persisted calls merely to add a new
                    // optional field: checkpoints identify their exact bytes.
                    if let Some(template) = value.get("template") {
                        locator["template"] = template.clone();
                    }
                    if let Some(choice) = value.get("new_object") {
                        locator["new_object"] = choice.clone();
                    }
                    for key in ["method_refs", "method_id", "revision", "file", "offset", "length"] {
                        if let Some(value) = value.get(key) { locator[key] = value.clone(); }
                    }
                    call.arguments = locator.to_string();
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn se3_method_refs_contract_and_history_preserve_exact_declarations() {
        let refs = serde_json::json!([{"method_id":"discrete-update","revision":1,"scope":"update diagram"}]);
        let registry = crate::orchestrator::resident_tool_registry();
        let registration = registry.registration("presentation.author").unwrap();
        for args in [
            serde_json::json!({"operation":"write","title":"t","html":"<p>t</p>","readable_content":"t","method_refs":refs}),
            serde_json::json!({"operation":"patch","candidate_id":"c","edits":[{"old_text":"a","new_text":"b"}],"method_refs":[]}),
        ] {
            registration.validate_arguments(&args.to_string()).unwrap();
            serde_json::from_value::<super::AuthorRequest>(args.clone()).unwrap();
            let mut message = crate::Message::user("edit");
            message.tool_calls.push(crate::ToolCall { id:"call".into(),name:"presentation.author".into(),arguments:args.to_string() });
            super::redact_history(std::slice::from_mut(&mut message));
            let saved: serde_json::Value = serde_json::from_str(&message.tool_calls[0].arguments).unwrap();
            assert_eq!(saved["method_refs"], args["method_refs"]);
        }
        for method in [serde_json::json!({"method_id":"a"}), serde_json::json!({"method_id":"a","revision":0}), serde_json::json!({"method_id":"a","revision":1,"basis":"invented"})] {
            let args = serde_json::json!({"operation":"write","title":"t","html":"<p>t</p>","readable_content":"t","method_refs":[method]});
            assert!(registration.validate_arguments(&args.to_string()).is_err());
        }
    }
    #[test]
    fn ex13_redaction_preserves_pre_new_object_history_bytes() {
        let arguments = serde_json::json!({"operation":"write","title":"existing","reference":null,
            "based_on":null,"libraries":null}).to_string();
        let mut message = crate::Message::user("existing history");
        message.tool_calls.push(crate::ToolCall {id:"saved".into(),name:"presentation.author".into(),arguments:arguments.clone()});
        super::redact_history(std::slice::from_mut(&mut message));
        assert_eq!(message.tool_calls[0].arguments, arguments, "adding an absent field invalidates persisted checkpoint source IDs");
    }

    #[test]
    fn ex13_write_new_object_is_explicit_and_preserved_in_history() {
        let base = serde_json::json!({"operation":"write","title":"t","html":"<p>t</p>","readable_content":"t"});
        assert!(matches!(serde_json::from_value::<super::AuthorRequest>(base.clone()).unwrap(), super::AuthorRequest::Write { new_object:false, .. }));
        let mut args = base;
        args["new_object"] = serde_json::json!(true);
        assert!(matches!(serde_json::from_value::<super::AuthorRequest>(args.clone()).unwrap(), super::AuthorRequest::Write { new_object:true, .. }));
        let registry = crate::orchestrator::resident_tool_registry();
        registry.registration("presentation.author").unwrap().validate_arguments(&args.to_string()).unwrap();
        assert_eq!(super::spec().parameters["properties"]["new_object"]["type"], "boolean");
        let mut message = crate::Message::user("new example");
        message.tool_calls.push(crate::ToolCall { id:"new".into(), name:"presentation.author".into(), arguments:args.to_string() });
        super::redact_history(std::slice::from_mut(&mut message));
        let historical: serde_json::Value = serde_json::from_str(&message.tool_calls[0].arguments).unwrap();
        assert_eq!(historical["new_object"], true);
        assert!(historical.get("html").is_none());
        args["new_object"] = serde_json::json!("true");
        assert!(serde_json::from_value::<super::AuthorRequest>(args).is_err());
    }

    #[test]
    fn ex12_scroll_schema_and_request_use_absolute_css_pixels() {
        let request: super::AuthorRequest = serde_json::from_str(r#"{"operation":"preview","candidate_id":"c","actions":[{"kind":"scroll","y":1200}]}"#).unwrap();
        assert!(matches!(request, super::AuthorRequest::Preview { actions, .. } if matches!(actions.as_slice(), [crate::presentation_preview::PreviewAction::Scroll { y:1200 }])));
        for action in [r#"{"kind":"scroll"}"#, r#"{"kind":"scroll","y":-1}"#, r#"{"kind":"scroll","y":1.5}"#] {
            assert!(serde_json::from_str::<crate::presentation_preview::PreviewAction>(action).is_err());
        }
        let schema = super::spec().parameters["properties"]["actions"].clone();
        assert_eq!(schema["maxItems"], 4);
        assert!(schema["items"]["properties"]["kind"]["enum"].as_array().unwrap().contains(&serde_json::json!("scroll")));
        assert_eq!(schema["items"]["properties"]["y"]["minimum"], 0);
    }
    use super::*;
    use crate::{tool_exposure::*, ModelRuntimeProfile, ProviderToolProtocol};

    #[test]
    fn se2_read_method_contract_requires_exact_identity_and_accepts_ranges() {
        let args = json!({"operation":"read_method","method_id":"discrete-update","revision":1});
        assert!(matches!(serde_json::from_value::<AuthorRequest>(args.clone()).unwrap(), AuthorRequest::ReadMethod { file:None,offset:0,length:None,.. }));
        for field in ["method_id", "revision"] {
            let mut bad = args.clone(); bad.as_object_mut().unwrap().remove(field);
            assert!(serde_json::from_value::<AuthorRequest>(bad).is_err());
        }
        let schema = spec().parameters;
        let branch = schema["anyOf"].as_array().unwrap().iter()
            .find(|b| b["properties"]["operation"]["enum"] == json!(["read_method"])).unwrap();
        assert!(branch["required"].as_array().unwrap().contains(&json!("method_id")));
        assert!(branch["required"].as_array().unwrap().contains(&json!("revision")));
        let registry = crate::orchestrator::resident_tool_registry();
        registry.registration("presentation.author").unwrap().validate_arguments(&args.to_string()).unwrap();
        let ranged = json!({"operation":"read_method","method_id":"discrete-update","revision":1,"file":"example/index.html","offset":80,"length":500});
        registry.registration("presentation.author").unwrap().validate_arguments(&ranged.to_string()).unwrap();
    }

    #[test]
    fn ex12_prepare_contract_requires_explicit_phase_and_needs() {
        let args = json!({"operation":"prepare","phase":"local","needs":["editing","static_plot","state","continuous_scene","konva","manim"]});
        assert!(matches!(serde_json::from_str::<AuthorRequest>(&args.to_string()).unwrap(), AuthorRequest::Prepare { framework:None, focus:None, needs,.. } if needs.len() == 6));
        let registry = crate::orchestrator::resident_tool_registry();
        let registration = registry.registration("presentation.author").unwrap();
        registration.validate_arguments(&args.to_string()).unwrap();
        for invalid in [
            json!({"operation":"prepare","needs":[]}),
            json!({"operation":"prepare","phase":"local"}),
            json!({"operation":"prepare","phase":"publish","needs":[]}),
            json!({"operation":"prepare","phase":"local","needs":["invented"]}),
            json!({"operation":"prepare","phase":"local","needs":[],"candidate_id":"old"}),
        ] { assert!(serde_json::from_str::<AuthorRequest>(&invalid.to_string()).is_err(), "{invalid}"); }
        let mut message = crate::Message::user("task");
        message.tool_calls.push(crate::ToolCall { id:"p".into(), name:"presentation.author".into(), arguments:json!({"operation":"prepare","phase":"local","framework":"PRIVATE_FRAMEWORK","focus":"PRIVATE_FOCUS","needs":[]}).to_string() });
        super::redact_history(std::slice::from_mut(&mut message));
        assert!(!message.tool_calls[0].arguments.contains("PRIVATE_"));
    }

    #[test]
    fn animation_schema_and_history_keep_only_handles() {
        let args=json!({"operation":"render_animation","code":"class PresentationAnimation(Scene): pass","data":{"distance":6},"cues":[{"id":"middle","label":"Midpoint","at_seconds":1.0}]});
        assert!(matches!(serde_json::from_value::<AuthorRequest>(args.clone()).unwrap(),AuthorRequest::RenderAnimation {size:None,cues,..} if cues.len()==1));
        // Provider calls arrive as JSON text. Internally tagged serde enums must
        // also accept fractional cue times with workspace arbitrary_precision.
        for seconds in [0.0, 0.6, 1.1, 4.3, 11.5] {
            let mut wire = args.clone();
            wire["cues"][0]["at_seconds"] = json!(seconds);
            let AuthorRequest::RenderAnimation { cues, .. } = serde_json::from_str(&wire.to_string()).unwrap() else { unreachable!() };
            assert_eq!(cues[0].at_seconds, seconds);
        }
        for invalid in [json!("1.1"), json!({"time":1.1}), json!(null)] {
            let mut wire = args.clone();
            wire["cues"][0]["at_seconds"] = invalid;
            assert!(serde_json::from_str::<AuthorRequest>(&wire.to_string()).is_err());
        }
        assert!(spec().parameters["properties"]["operation"]["enum"].as_array().unwrap().contains(&json!("render_animation")));
        let mut message=crate::Message::user("motion");
        message.tool_calls.push(crate::ToolCall{id:"c".into(),name:"presentation.author".into(),arguments:args.to_string()});
        super::redact_history(std::slice::from_mut(&mut message));
        assert!(!message.tool_calls[0].arguments.contains("PresentationAnimation"));
    }

    #[test]
    fn ex11_library_schema_and_default() {
        let base = json!({"operation":"write","title":"t","html":"<p>t</p>","readable_content":"t"});
        assert!(matches!(serde_json::from_value::<AuthorRequest>(base.clone()).unwrap(), AuthorRequest::Write {libraries,..} if libraries.is_empty()));
        let mut named = base;
        named["libraries"] = json!(["konva"]);
        assert!(matches!(serde_json::from_value::<AuthorRequest>(named.clone()).unwrap(), AuthorRequest::Write {libraries,..} if libraries == vec![PresentationLibrary::Konva]));
        named["libraries"] = json!(["other"]);
        assert!(serde_json::from_value::<AuthorRequest>(named.clone()).is_err());
        named["libraries"] = json!(["three"]);
        assert!(matches!(serde_json::from_value::<AuthorRequest>(named).unwrap(), AuthorRequest::Write {libraries,..} if libraries == vec![PresentationLibrary::Three]));
        assert_eq!(spec().parameters["properties"]["libraries"]["items"]["enum"], json!(["konva","three"]));
    }

    #[test]
    fn selected_result_preview_accepts_selector() {
        let request = r##"{"operation":"preview","candidate_id":"c","read_selector":"#result"}"##;
        assert!(serde_json::from_str::<AuthorRequest>(request).is_ok());
        assert_eq!(spec().parameters["properties"]["read_selector"]["type"], json!(["string", "null"]));
    }

    #[test]
    fn presentation_edit_contract_exposes_search_ranges_and_exact_patch() {
        let properties = spec().parameters["properties"].clone();
        for operation in ["read", "search", "patch"] {
            assert!(properties["operation"]["enum"].as_array().unwrap().contains(&json!(operation)));
        }
        for wire in [
            json!({"operation":"read","candidate_id":"c","offset":10,"length":200}),
            json!({"operation":"search","reference":{"presentation_id":"p","revision":1},"query":"function seek"}),
            json!({"operation":"patch","candidate_id":"c","edits":[{"old_text":"old","new_text":"new"}]}),
        ] { assert!(serde_json::from_str::<AuthorRequest>(&wire.to_string()).is_ok()); }
        assert!(serde_json::from_value::<AuthorRequest>(json!({"operation":"patch","candidate_id":"c","edits":[{"old_text":"old","new_text":"new","fuzzy":true}]})).is_err());
        assert!(spec().description.contains("exactly once"));
    }

    #[test]
    fn presentation_history_keeps_versions_without_stale_candidate_handles() {
        let reference = json!({"presentation_id":"p","revision":2});
        let mut message = crate::Message::user("edit");
        message.tool_calls.push(crate::ToolCall { id:"call".into(), name:"presentation.author".into(), arguments:json!({"operation":"write","candidate_id":"old-candidate","based_on":reference,"html":"old code"}).to_string() });
        super::redact_history(std::slice::from_mut(&mut message));
        let args: Value = serde_json::from_str(&message.tool_calls[0].arguments).unwrap();
        assert_eq!(args["based_on"], reference);
        assert!(args.get("candidate_id").is_none());
        assert!(args.get("html").is_none());
    }

    #[test]
    fn presentation_author_discovery_is_deferred_and_operation_scoped() {
        let registry = crate::orchestrator::resident_tool_registry();
        let profile = ModelRuntimeProfile::fallback("test", ProviderToolProtocol::Native);
        let context = ToolExposureContext {
            content_profile: read_tools::ContentProfileId::TechnicalLearning,
            permissions: ToolPermissions::default(),
            evidence_state: EvidenceState::Unlocated,
            artifact: ArtifactExposureContext::no_overlay(),
        };
        let mut state = ToolExposureState::default();
        let before = ToolExposurePlan::build(&registry, &profile, &context, &state);
        assert!(!before.is_visible("presentation.author"));
        let result = search_and_activate(&json!({"task":"interactive HTML explanation", "required_capabilities":["presentation_authoring"],"scope":"passage","operation":"explain","effect_mode":"read_only","max_results":1}).to_string(),&context,&before,&registry,&mut state).unwrap();
        assert_eq!(result.activated, vec!["presentation.author"]);
        assert!(
            ToolExposurePlan::build(&registry, &profile, &context, &state)
                .is_visible("presentation.author")
        );
    }

    #[test]
    fn presentation_images_reach_native_and_react_without_entering_history() {
        let profile = ModelRuntimeProfile::fallback("test", ProviderToolProtocol::Native);
        let mut plan = crate::AgentRequestPlan::for_agent_turn(
            profile,
            &[crate::Message::user("explain")],
            &[],
        );
        plan.preview_images.push(PreviewImage {
            caption: "candidate c1 narrow-content step 0 preview_failed".into(),
            png_base64: "test-png".into(),
            candidate_id: Some("c1".into()),
            environment_name: Some("narrow-content".into()),
        });
        plan.preview_images.push(PreviewImage {
            caption: "candidate c1 desktop-content step 1 preview_environment_recorded".into(),
            png_base64: "second-png".into(),
            candidate_id: Some("c1".into()),
            environment_name: Some("desktop-content".into()),
        });
        for body in [
            crate::native_chat_request_projection("test", &plan).0,
            crate::react_chat_request_projection("test", &plan),
        ] {
            let last = body["messages"].as_array().unwrap().last().unwrap();
            assert_eq!(
                last["content"][0]["text"],
                "candidate c1 narrow-content step 0 preview_failed"
            );
            assert_eq!(
                last["content"][1]["image_url"]["url"],
                "data:image/png;base64,test-png"
            );
            assert_eq!(
                last["content"][2]["text"],
                "candidate c1 desktop-content step 1 preview_environment_recorded"
            );
            assert_eq!(
                last["content"][3]["image_url"]["url"],
                "data:image/png;base64,second-png"
            );
        }
        assert!(!serde_json::to_string(&plan.ordered_messages())
            .unwrap()
            .contains("test-png"));
        assert!(!serde_json::to_string(&plan.ordered_messages())
            .unwrap()
            .contains("second-png"));
    }

    #[test]
    fn presentation_author_schema_keeps_legacy_width_and_describes_explicit_viewport() {
        let parameters = spec().parameters;
        let properties = parameters["properties"].as_object().unwrap();
        assert_eq!(properties["width"]["minimum"], 240);
        assert_eq!(properties["width"]["maximum"], 1920);
        assert_eq!(
            properties["viewport"]["properties"]["height"]["minimum"],
            160
        );
        assert_eq!(
            properties["viewport"]["properties"]["input"]["enum"],
            json!(["mouse", "touch"])
        );
        assert_eq!(
            properties["viewport"]["required"],
            json!(["width", "height", "input"])
        );
        assert!(properties["operation"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("render_plot")));
        assert_eq!(properties["size"]["properties"]["width"]["maximum"], 1600);
        assert_eq!(properties["asset_refs"]["type"], "array");
    }
}
