//! Pre-verified fast-track interactive presentation templates (`compile_template`).
//!
//! Hoists 3-viewport layout (`320x420`, `640x240`, `960x720`), responsive typography, and
//! `window.presentation` state/action bridges into frozen host shells while preserving live
//! mathematical expressiveness through a deterministic, zero-`eval` Math AST validated on a
//! numerical grid in < 2 ms.

use crate::presentation_interact::PresentationActionContract;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

// ---------------------------------------------------------------------------
// 1. Safe Zero-Eval Mathematical Expression Parser & AST Evaluator
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum ExprAst {
    Num { v: f64 },
    Var { name: String },
    Neg { a: Box<ExprAst> },
    Bin { kind: BinOp, l: Box<ExprAst>, r: Box<ExprAst> },
    Call { func: MathFunc, args: Vec<ExprAst> },
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BinOp {
    Add,
    Sub,
    Mul,
    Div,
    Pow,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MathFunc {
    Sin,
    Cos,
    Tan,
    Asin,
    Acos,
    Atan,
    Atan2,
    Exp,
    Ln,
    Log10,
    Log2,
    Sqrt,
    Abs,
    Floor,
    Ceil,
    Round,
    Sign,
    Min,
    Max,
    Clamp,
    Sigmoid,
    Relu,
    Pow,
}

impl MathFunc {
    fn from_name(name: &str) -> Option<(Self, usize, usize)> {
        Some(match name {
            "sin" => (Self::Sin, 1, 1),
            "cos" => (Self::Cos, 1, 1),
            "tan" => (Self::Tan, 1, 1),
            "asin" => (Self::Asin, 1, 1),
            "acos" => (Self::Acos, 1, 1),
            "atan" => (Self::Atan, 1, 1),
            "atan2" => (Self::Atan2, 2, 2),
            "exp" => (Self::Exp, 1, 1),
            "ln" | "log" => (Self::Ln, 1, 1),
            "log10" => (Self::Log10, 1, 1),
            "log2" => (Self::Log2, 1, 1),
            "sqrt" => (Self::Sqrt, 1, 1),
            "abs" => (Self::Abs, 1, 1),
            "floor" => (Self::Floor, 1, 1),
            "ceil" => (Self::Ceil, 1, 1),
            "round" => (Self::Round, 1, 1),
            "sign" | "sgn" => (Self::Sign, 1, 1),
            "min" => (Self::Min, 2, 4),
            "max" => (Self::Max, 2, 4),
            "clamp" => (Self::Clamp, 3, 3),
            "sigmoid" => (Self::Sigmoid, 1, 1),
            "relu" => (Self::Relu, 1, 1),
            "pow" => (Self::Pow, 2, 2),
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Num(f64),
    Ident(String),
    Plus,
    Minus,
    Star,
    Slash,
    Caret,
    LParen,
    RParen,
    Comma,
}

fn tokenize_expr(input: &str) -> Result<Vec<Tok>, String> {
    let bytes = input.as_bytes();
    let mut i = 0;
    let mut out = Vec::new();
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        match b {
            b'+' => {
                out.push(Tok::Plus);
                i += 1;
            }
            b'-' => {
                out.push(Tok::Minus);
                i += 1;
            }
            b'*' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                    out.push(Tok::Caret);
                    i += 2;
                } else {
                    out.push(Tok::Star);
                    i += 1;
                }
            }
            b'/' => {
                out.push(Tok::Slash);
                i += 1;
            }
            b'^' => {
                out.push(Tok::Caret);
                i += 1;
            }
            b'(' => {
                out.push(Tok::LParen);
                i += 1;
            }
            b')' => {
                out.push(Tok::RParen);
                i += 1;
            }
            b',' => {
                out.push(Tok::Comma);
                i += 1;
            }
            b'0'..=b'9' | b'.' => {
                let start = i;
                while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                    i += 1;
                }
                if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
                    i += 1;
                    if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                        i += 1;
                    }
                    while i < bytes.len() && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                }
                let slice = &input[start..i];
                let val: f64 = slice
                    .parse()
                    .map_err(|_| format!("invalid number `{slice}` in expression `{input}`"))?;
                if !val.is_finite() {
                    return Err(format!("non-finite literal `{slice}` in expression `{input}`"));
                }
                out.push(Tok::Num(val));
            }
            b'a'..=b'z' | b'A'..=b'Z' | b'_' => {
                let start = i;
                while i < bytes.len()
                    && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_')
                {
                    i += 1;
                }
                out.push(Tok::Ident(input[start..i].to_string()));
            }
            _ => {
                let ch = input[i..].chars().next().unwrap_or('?');
                return Err(format!(
                    "unsupported character `{ch}` in math expression `{input}` (use ASCII identifiers, +, -, *, /, ^, and functions like sin/cos/exp/ln/sqrt/abs/min/max/clamp)"
                ));
            }
        }
    }
    if out.is_empty() {
        return Err("math expression must not be empty".into());
    }
    Ok(out)
}

struct Parser<'a> {
    tokens: &'a [Tok],
    pos: usize,
    allowed_vars: &'a HashSet<String>,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a Tok> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<&'a Tok> {
        let t = self.tokens.get(self.pos);
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    fn parse_expr(&mut self) -> Result<ExprAst, String> {
        let mut node = self.parse_term()?;
        while let Some(tok) = self.peek() {
            let kind = match tok {
                Tok::Plus => BinOp::Add,
                Tok::Minus => BinOp::Sub,
                _ => break,
            };
            self.next();
            let rhs = self.parse_term()?;
            node = ExprAst::Bin {
                kind,
                l: Box::new(node),
                r: Box::new(rhs),
            };
        }
        Ok(node)
    }

    fn parse_term(&mut self) -> Result<ExprAst, String> {
        let mut node = self.parse_power()?;
        while let Some(tok) = self.peek() {
            let kind = match tok {
                Tok::Star => BinOp::Mul,
                Tok::Slash => BinOp::Div,
                _ => break,
            };
            self.next();
            let rhs = self.parse_power()?;
            node = ExprAst::Bin {
                kind,
                l: Box::new(node),
                r: Box::new(rhs),
            };
        }
        Ok(node)
    }

    fn parse_power(&mut self) -> Result<ExprAst, String> {
        let base = self.parse_unary()?;
        if matches!(self.peek(), Some(Tok::Caret)) {
            self.next();
            let exp = self.parse_power()?;
            Ok(ExprAst::Bin {
                kind: BinOp::Pow,
                l: Box::new(base),
                r: Box::new(exp),
            })
        } else {
            Ok(base)
        }
    }

    fn parse_unary(&mut self) -> Result<ExprAst, String> {
        match self.peek() {
            Some(Tok::Plus) => {
                self.next();
                self.parse_unary()
            }
            Some(Tok::Minus) => {
                self.next();
                Ok(ExprAst::Neg {
                    a: Box::new(self.parse_unary()?),
                })
            }
            _ => self.parse_primary(),
        }
    }

    fn parse_primary(&mut self) -> Result<ExprAst, String> {
        match self.next() {
            Some(Tok::Num(v)) => Ok(ExprAst::Num { v: *v }),
            Some(Tok::LParen) => {
                let inner = self.parse_expr()?;
                if !matches!(self.next(), Some(Tok::RParen)) {
                    return Err("unclosed `(` in math expression".into());
                }
                Ok(inner)
            }
            Some(Tok::Ident(name)) => {
                if matches!(self.peek(), Some(Tok::LParen)) {
                    self.next(); // consume '('
                    let lower = name.to_ascii_lowercase();
                    let Some((func, min_args, max_args)) = MathFunc::from_name(&lower) else {
                        return Err(format!(
                            "unknown math function `{name}` (supported: sin, cos, tan, asin, acos, atan, atan2, exp, ln, log10, log2, sqrt, abs, floor, ceil, round, sign, min, max, clamp, sigmoid, relu, pow)"
                        ));
                    };
                    let mut args = Vec::new();
                    if !matches!(self.peek(), Some(Tok::RParen)) {
                        loop {
                            args.push(self.parse_expr()?);
                            match self.peek() {
                                Some(Tok::Comma) => {
                                    self.next();
                                }
                                Some(Tok::RParen) => break,
                                _ => {
                                    return Err(format!(
                                        "expected `,` or `)` in call to `{name}`"
                                    ))
                                }
                            }
                        }
                    }
                    self.next(); // consume ')'
                    if args.len() < min_args || args.len() > max_args {
                        return Err(format!(
                            "function `{name}` expects {min_args}..={max_args} arguments, got {}",
                            args.len()
                        ));
                    }
                    return Ok(ExprAst::Call { func, args });
                }
                match name.as_str() {
                    "pi" | "PI" => Ok(ExprAst::Num {
                        v: std::f64::consts::PI,
                    }),
                    "e" | "E" if !self.allowed_vars.contains(name.as_str()) => Ok(ExprAst::Num {
                        v: std::f64::consts::E,
                    }),
                    _ => {
                        if !self.allowed_vars.contains(name.as_str()) {
                            let mut sorted: Vec<_> = self.allowed_vars.iter().cloned().collect();
                            sorted.sort();
                            return Err(format!(
                                "undeclared variable `{name}` in math expression; declared variables/parameters in scope: {:?}",
                                sorted
                            ));
                        }
                        Ok(ExprAst::Var {
                            name: name.clone(),
                        })
                    }
                }
            }
            other => Err(format!(
                "unexpected token `{other:?}` in math expression"
            )),
        }
    }
}

pub fn parse_math_expr(raw: &str, allowed_vars: &HashSet<String>) -> Result<ExprAst, String> {
    let tokens = tokenize_expr(raw)?;
    let mut parser = Parser {
        tokens: &tokens,
        pos: 0,
        allowed_vars,
    };
    let ast = parser.parse_expr()?;
    if parser.pos != tokens.len() {
        return Err(format!(
            "unexpected trailing token `{:?}` in expression `{raw}`",
            tokens[parser.pos]
        ));
    }
    Ok(ast)
}

pub fn eval_ast(ast: &ExprAst, env: &HashMap<String, f64>) -> f64 {
    match ast {
        ExprAst::Num { v } => *v,
        ExprAst::Var { name } => env.get(name).copied().unwrap_or(f64::NAN),
        ExprAst::Neg { a } => -eval_ast(a, env),
        ExprAst::Bin { kind, l, r } => {
            let lv = eval_ast(l, env);
            let rv = eval_ast(r, env);
            match kind {
                BinOp::Add => lv + rv,
                BinOp::Sub => lv - rv,
                BinOp::Mul => lv * rv,
                BinOp::Div => lv / rv,
                BinOp::Pow => lv.powf(rv),
            }
        }
        ExprAst::Call { func, args } => {
            let v: Vec<f64> = args.iter().map(|a| eval_ast(a, env)).collect();
            match func {
                MathFunc::Sin => v[0].sin(),
                MathFunc::Cos => v[0].cos(),
                MathFunc::Tan => v[0].tan(),
                MathFunc::Asin => v[0].asin(),
                MathFunc::Acos => v[0].acos(),
                MathFunc::Atan => v[0].atan(),
                MathFunc::Atan2 => v[0].atan2(v[1]),
                MathFunc::Exp => v[0].exp(),
                MathFunc::Ln => v[0].ln(),
                MathFunc::Log10 => v[0].log10(),
                MathFunc::Log2 => v[0].log2(),
                MathFunc::Sqrt => v[0].sqrt(),
                MathFunc::Abs => v[0].abs(),
                MathFunc::Floor => v[0].floor(),
                MathFunc::Ceil => v[0].ceil(),
                MathFunc::Round => v[0].round(),
                MathFunc::Sign => {
                    if v[0] > 0.0 {
                        1.0
                    } else if v[0] < 0.0 {
                        -1.0
                    } else {
                        0.0
                    }
                }
                MathFunc::Min => v.into_iter().fold(f64::INFINITY, f64::min),
                MathFunc::Max => v.into_iter().fold(f64::NEG_INFINITY, f64::max),
                MathFunc::Clamp => v[0].max(v[1]).min(v[2]),
                MathFunc::Sigmoid => 1.0 / (1.0 + (-v[0]).exp()),
                MathFunc::Relu => v[0].max(0.0),
                MathFunc::Pow => v[0].powf(v[1]),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 2. Template Input Specs & Guardrails
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FastTemplateKind {
    Optimization2d,
    DiscreteUpdate,
    CompareCurves,
    ProcessSteps,
}

impl FastTemplateKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Optimization2d => "optimization_2d",
            Self::DiscreteUpdate => "discrete_update",
            Self::CompareCurves => "compare_curves",
            Self::ProcessSteps => "process_steps",
        }
    }

    pub fn method_badge(&self) -> &'static str {
        match self {
            Self::Optimization2d => "目标等高线与约束可行域联动",
            Self::DiscreteUpdate => "追踪一次离散更新与误差演化",
            Self::CompareCurves => "控制变量与多曲线同步观测",
            Self::ProcessSteps => "沿依赖关系逐步揭示机制与不变量",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TemplateParameterSpec {
    pub id: String,
    pub label: String,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub default: f64,
    #[serde(default)]
    pub unit: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TemplatePresetSpec {
    pub label: String,
    #[serde(default)]
    pub values: BTreeMap<String, f64>,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WalkthroughCardSpec {
    pub title: String,
    pub body: String,
    #[serde(default)]
    pub values: BTreeMap<String, f64>,
    #[serde(default)]
    pub step: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AxisSpec {
    pub symbol: String,
    pub label: String,
    pub min: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Constraint2dSpec {
    pub label: String,
    pub lhs_expr: String,
    /// "<=", ">=", or "=="
    pub relation: String,
    #[serde(default = "zero_expr")]
    pub rhs_expr: String,
}

fn zero_expr() -> String {
    "0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CurveSeriesSpec {
    pub id: String,
    pub label: String,
    pub expr: String,
    #[serde(default)]
    pub style: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessNodeSpec {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub role: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessEdgeSpec {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessStageSpec {
    pub title: String,
    pub active_nodes: Vec<String>,
    #[serde(default)]
    pub highlight_edges: Vec<usize>,
    pub rule: String,
    pub explanation: String,
    #[serde(default)]
    pub readings: Vec<[String; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FastTemplateCommon {
    pub title: String,
    pub lead: String,
    pub first_action: String,
    pub formula_display: String,
    pub takeaway: String,
    #[serde(default)]
    pub limits: Option<String>,
    #[serde(default)]
    pub parameters: Vec<TemplateParameterSpec>,
    #[serde(default)]
    pub presets: Vec<TemplatePresetSpec>,
    #[serde(default)]
    pub walkthrough: Vec<WalkthroughCardSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Optimization2dSpec {
    #[serde(flatten)]
    pub common: FastTemplateCommon,
    /// "minimize" (default) or "maximize"
    #[serde(default)]
    pub sense: Option<String>,
    pub x_axis: AxisSpec,
    pub y_axis: AxisSpec,
    pub objective_expr: String,
    #[serde(default)]
    pub constraints: Vec<Constraint2dSpec>,
    #[serde(default)]
    pub probe_x: Option<f64>,
    #[serde(default)]
    pub probe_y: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscreteUpdateSpec {
    #[serde(flatten)]
    pub common: FastTemplateCommon,
    #[serde(default = "default_x_sym")]
    pub state_symbol: String,
    pub initial_expr: String,
    #[serde(default = "default_steps")]
    pub steps: u32,
    #[serde(default)]
    pub curve_expr: Option<String>,
    pub update_expr: String,
    #[serde(default)]
    pub equilibrium_expr: Option<String>,
}

fn default_x_sym() -> String {
    "x".to_string()
}
fn default_steps() -> u32 {
    8
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompareCurvesSpec {
    #[serde(flatten)]
    pub common: FastTemplateCommon,
    pub x_axis: AxisSpec,
    pub y_label: String,
    pub series: Vec<CurveSeriesSpec>,
    #[serde(default)]
    pub probe_x: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcessStepsSpec {
    #[serde(flatten)]
    pub common: FastTemplateCommon,
    pub nodes: Vec<ProcessNodeSpec>,
    #[serde(default)]
    pub edges: Vec<ProcessEdgeSpec>,
    pub stages: Vec<ProcessStageSpec>,
}

pub struct CompiledFastPresentation {
    pub title: String,
    pub html: String,
    pub readable_content: String,
    pub spec_json: String,
    pub state_contract: Value,
    pub initial_state: Value,
    pub action_contract: Vec<PresentationActionContract>,
    pub assumptions: Vec<String>,
}

fn check_char_limit(field: &str, text: &str, max_chars: usize) -> Result<(), String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(format!("`{field}` must not be empty"));
    }
    let count = trimmed.chars().count();
    if count > max_chars {
        return Err(format!(
            "`{field}` exceeds narrow-viewport safe budget ({count} > {max_chars} chars): `{trimmed}`. Shorten the UI label and put detailed prose in `lead` or `takeaway`."
        ));
    }
    Ok(())
}

fn is_ascii_ident(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn validate_common(
    common: &FastTemplateCommon,
    reserved_vars: &[&str],
) -> Result<
    (
        HashSet<String>,
        HashMap<String, f64>,
        serde_json::Map<String, Value>,
        serde_json::Map<String, Value>,
    ),
    String,
> {
    check_char_limit("title", &common.title, 36)?;
    check_char_limit("lead", &common.lead, 220)?;
    check_char_limit("first_action", &common.first_action, 90)?;
    check_char_limit("formula_display", &common.formula_display, 200)?;
    check_char_limit("takeaway", &common.takeaway, 220)?;
    if common.parameters.len() > 5 {
        return Err("at most 5 interactive parameters are allowed to prevent narrow-screen clutter".into());
    }
    let mut vars: HashSet<String> = reserved_vars.iter().map(|s| (*s).to_string()).collect();
    let mut defaults: HashMap<String, f64> = HashMap::new();
    let mut contract = serde_json::Map::new();
    let mut initial = serde_json::Map::new();
    for p in &common.parameters {
        if !is_ascii_ident(&p.id) {
            return Err(format!(
                "parameter id `{}` must be an ASCII identifier (e.g. `eta`, `c`, `sigma`)",
                p.id
            ));
        }
        if reserved_vars.contains(&p.id.as_str()) {
            return Err(format!(
                "parameter id `{}` collides with reserved coordinate/state variable",
                p.id
            ));
        }
        if !vars.insert(p.id.clone()) {
            return Err(format!("duplicate parameter id `{}`", p.id));
        }
        check_char_limit(&format!("parameters[{}].label", p.id), &p.label, 16)?;
        if !p.min.is_finite()
            || !p.max.is_finite()
            || !p.step.is_finite()
            || !p.default.is_finite()
            || p.min >= p.max
            || p.step <= 0.0
            || p.default < p.min - 1e-9
            || p.default > p.max + 1e-9
        {
            return Err(format!(
                "parameter `{}` must have finite min < max, step > 0, and default within [min, max]",
                p.id
            ));
        }
        defaults.insert(p.id.clone(), p.default);
        let desc = p.description.clone().unwrap_or_else(|| {
            let unit = p
                .unit
                .as_deref()
                .filter(|u| !u.is_empty())
                .map(|u| format!(" ({u})"))
                .unwrap_or_default();
            format!("{}{}; range [{}, {}]", p.label, unit, p.min, p.max)
        });
        contract.insert(p.id.clone(), Value::String(desc));
        initial.insert(p.id.clone(), json!(p.default));
    }
    if common.presets.len() > 5 {
        return Err("at most 5 presets are allowed".into());
    }
    for (idx, preset) in common.presets.iter().enumerate() {
        check_char_limit(&format!("presets[{idx}].label"), &preset.label, 14)?;
    }
    if common.walkthrough.len() > 4 {
        return Err("at most 4 walkthrough cards are allowed".into());
    }
    for (idx, card) in common.walkthrough.iter().enumerate() {
        check_char_limit(&format!("walkthrough[{idx}].title"), &card.title, 18)?;
        check_char_limit(&format!("walkthrough[{idx}].body"), &card.body, 110)?;
    }
    Ok((vars, defaults, contract, initial))
}

fn validate_axis(name: &str, axis: &AxisSpec) -> Result<(), String> {
    if !is_ascii_ident(&axis.symbol) {
        return Err(format!(
            "`{name}.symbol` (`{}`) must be an ASCII variable name (e.g. `x`, `x1`, `t`)",
            axis.symbol
        ));
    }
    check_char_limit(&format!("{name}.label"), &axis.label, 18)?;
    if !axis.min.is_finite() || !axis.max.is_finite() || axis.max - axis.min <= 1e-6 {
        return Err(format!("`{name}` must have finite max > min"));
    }
    Ok(())
}

fn build_readable_content(common: &FastTemplateCommon, source_ref_ids: &[String]) -> String {
    let mut text = format!(
        "{} 第一步：{}。 核心关系：{}。 {}",
        common.lead.trim(),
        common.first_action.trim().trim_end_matches('。'),
        common.formula_display.trim(),
        common.takeaway.trim()
    );
    if !source_ref_ids.is_empty() {
        let refs = source_ref_ids
            .iter()
            .map(|id| format!("[[source:{id}]]"))
            .collect::<Vec<_>>()
            .join(" ");
        text.push(' ');
        text.push_str(&refs);
    }
    text
}

// ---------------------------------------------------------------------------
// 3. Compile Dispatch & Per-Template AST + Numerical Grid Verification
// ---------------------------------------------------------------------------

pub fn compile_fast_template(
    kind: FastTemplateKind,
    raw_spec: &Value,
    source_ref_ids: &[String],
) -> Result<CompiledFastPresentation, String> {
    match kind {
        FastTemplateKind::Optimization2d => compile_optimization_2d(raw_spec, source_ref_ids),
        FastTemplateKind::DiscreteUpdate => compile_discrete_update(raw_spec, source_ref_ids),
        FastTemplateKind::CompareCurves => compile_compare_curves(raw_spec, source_ref_ids),
        FastTemplateKind::ProcessSteps => compile_process_steps(raw_spec, source_ref_ids),
    }
}

fn compile_optimization_2d(
    raw_spec: &Value,
    source_ref_ids: &[String],
) -> Result<CompiledFastPresentation, String> {
    let spec: Optimization2dSpec = serde_json::from_value(raw_spec.clone())
        .map_err(|e| format!("invalid `optimization_2d` spec: {e}"))?;
    validate_axis("x_axis", &spec.x_axis)?;
    validate_axis("y_axis", &spec.y_axis)?;
    if spec.x_axis.symbol == spec.y_axis.symbol {
        return Err("`x_axis.symbol` and `y_axis.symbol` must be distinct".into());
    }
    let (vars, mut env, mut contract, mut initial) = validate_common(
        &spec.common,
        &[spec.x_axis.symbol.as_str(), spec.y_axis.symbol.as_str()],
    )?;
    let sense = spec.sense.as_deref().unwrap_or("minimize");
    if !matches!(sense, "minimize" | "maximize") {
        return Err("`sense` must be `minimize` or `maximize`".into());
    }
    if spec.constraints.len() > 5 {
        return Err("at most 5 constraints are supported in `optimization_2d`".into());
    }

    let obj_ast = parse_math_expr(&spec.objective_expr, &vars)?;
    let mut compiled_constraints = Vec::with_capacity(spec.constraints.len());
    for (idx, c) in spec.constraints.iter().enumerate() {
        check_char_limit(&format!("constraints[{idx}].label"), &c.label, 18)?;
        if !matches!(c.relation.as_str(), "<=" | ">=" | "==") {
            return Err(format!(
                "constraints[{idx}].relation `{}` must be `<=`, `>=`, or `==`",
                c.relation
            ));
        }
        let lhs = parse_math_expr(&c.lhs_expr, &vars)?;
        let rhs = parse_math_expr(&c.rhs_expr, &vars)?;
        compiled_constraints.push(json!({
            "label": c.label,
            "relation": c.relation,
            "lhs": lhs,
            "rhs": rhs,
        }));
    }

    // 25x25 numerical grid check (< 1 ms)
    let mut f_min = f64::INFINITY;
    let mut f_max = f64::NEG_INFINITY;
    let mut finite_count = 0usize;
    for ix in 0..25 {
        let x = spec.x_axis.min + (spec.x_axis.max - spec.x_axis.min) * (ix as f64 / 24.0);
        for iy in 0..25 {
            let y = spec.y_axis.min + (spec.y_axis.max - spec.y_axis.min) * (iy as f64 / 24.0);
            env.insert(spec.x_axis.symbol.clone(), x);
            env.insert(spec.y_axis.symbol.clone(), y);
            let val = eval_ast(&obj_ast, &env);
            if val.is_finite() {
                finite_count += 1;
                f_min = f_min.min(val);
                f_max = f_max.max(val);
            }
        }
    }
    if finite_count < 400 {
        return Err(format!(
            "`objective_expr` (`{}`) produced too many NaN/Inf values on the x/y domain ({finite_count}/625 finite); adjust axis bounds",
            spec.objective_expr
        ));
    }
    if (f_max - f_min).abs() < 1e-9 {
        return Err("`objective_expr` is constant across the entire domain; provide a non-trivial objective".into());
    }

    let px = spec
        .probe_x
        .unwrap_or((spec.x_axis.min + spec.x_axis.max) * 0.5)
        .clamp(spec.x_axis.min, spec.x_axis.max);
    let py = spec
        .probe_y
        .unwrap_or((spec.y_axis.min + spec.y_axis.max) * 0.5)
        .clamp(spec.y_axis.min, spec.y_axis.max);

    contract.insert(
        "probe_x".into(),
        Value::String(format!(
            "Probe {} in [{}, {}]",
            spec.x_axis.symbol, spec.x_axis.min, spec.x_axis.max
        )),
    );
    contract.insert(
        "probe_y".into(),
        Value::String(format!(
            "Probe {} in [{}, {}]",
            spec.y_axis.symbol, spec.y_axis.min, spec.y_axis.max
        )),
    );
    initial.insert("probe_x".into(), json!(px));
    initial.insert("probe_y".into(), json!(py));

    let payload = json!({
        "kind": "optimization_2d",
        "badge": FastTemplateKind::Optimization2d.method_badge(),
        "common": spec.common,
        "sense": sense,
        "x_axis": spec.x_axis,
        "y_axis": spec.y_axis,
        "objective_ast": obj_ast,
        "constraints": compiled_constraints,
        "probe_x": px,
        "probe_y": py,
        "source_ref_ids": source_ref_ids,
    });

    finalize_compiled(
        FastTemplateKind::Optimization2d,
        &spec.common,
        payload,
        contract,
        initial,
        source_ref_ids,
    )
}

fn compile_discrete_update(
    raw_spec: &Value,
    source_ref_ids: &[String],
) -> Result<CompiledFastPresentation, String> {
    let spec: DiscreteUpdateSpec = serde_json::from_value(raw_spec.clone())
        .map_err(|e| format!("invalid `discrete_update` spec: {e}"))?;
    if !is_ascii_ident(&spec.state_symbol) {
        return Err("`state_symbol` must be an ASCII variable name (e.g. `x`, `w`)".into());
    }
    if !(2..=24).contains(&spec.steps) {
        return Err("`steps` must be between 2 and 24".into());
    }
    let (mut vars, mut env, mut contract, mut initial) =
        validate_common(&spec.common, &[spec.state_symbol.as_str(), "k"])?;
    let param_only_vars: HashSet<String> = spec
        .common
        .parameters
        .iter()
        .map(|p| p.id.clone())
        .collect();

    let init_ast = parse_math_expr(&spec.initial_expr, &param_only_vars)?;
    vars.insert(spec.state_symbol.clone());
    vars.insert("k".to_string());
    let update_ast = parse_math_expr(&spec.update_expr, &vars)?;
    let curve_ast = match &spec.curve_expr {
        Some(expr) if !expr.trim().is_empty() => {
            let mut curve_vars = param_only_vars.clone();
            curve_vars.insert(spec.state_symbol.clone());
            Some(parse_math_expr(expr, &curve_vars)?)
        }
        _ => None,
    };
    let eq_ast = match &spec.equilibrium_expr {
        Some(expr) if !expr.trim().is_empty() => Some(parse_math_expr(expr, &param_only_vars)?),
        _ => None,
    };

    // Simulate trajectory at default parameters (< 1 ms)
    let x0 = eval_ast(&init_ast, &env);
    if !x0.is_finite() {
        return Err("`initial_expr` did not evaluate to a finite number at default parameters".into());
    }
    let mut cur = x0;
    for step in 0..spec.steps {
        env.insert(spec.state_symbol.clone(), cur);
        env.insert("k".into(), f64::from(step));
        let next = eval_ast(&update_ast, &env);
        if !next.is_finite() || next.abs() > 1e12 {
            return Err(format!(
                "`update_expr` diverged to non-finite/overflow at step {step} with default parameters; choose stable default parameters and use presets to demonstrate divergence"
            ));
        }
        cur = next;
    }

    contract.insert(
        "semantic_state".into(),
        Value::String(format!("Completed iteration step in 0..={}", spec.steps)),
    );
    contract.insert(
        "transition_progress".into(),
        Value::String("Visual interpolation progress in [0, 1)".into()),
    );
    initial.insert("semantic_state".into(), json!(0));
    initial.insert("transition_progress".into(), json!(0));

    let payload = json!({
        "kind": "discrete_update",
        "badge": FastTemplateKind::DiscreteUpdate.method_badge(),
        "common": spec.common,
        "state_symbol": spec.state_symbol,
        "steps": spec.steps,
        "initial_ast": init_ast,
        "update_ast": update_ast,
        "curve_ast": curve_ast,
        "equilibrium_ast": eq_ast,
        "source_ref_ids": source_ref_ids,
    });

    finalize_compiled(
        FastTemplateKind::DiscreteUpdate,
        &spec.common,
        payload,
        contract,
        initial,
        source_ref_ids,
    )
}

fn compile_compare_curves(
    raw_spec: &Value,
    source_ref_ids: &[String],
) -> Result<CompiledFastPresentation, String> {
    let spec: CompareCurvesSpec = serde_json::from_value(raw_spec.clone())
        .map_err(|e| format!("invalid `compare_curves` spec: {e}"))?;
    validate_axis("x_axis", &spec.x_axis)?;
    check_char_limit("y_label", &spec.y_label, 20)?;
    if spec.series.is_empty() || spec.series.len() > 4 {
        return Err("`series` must contain 1..=4 curves".into());
    }
    let (vars, mut env, mut contract, mut initial) =
        validate_common(&spec.common, &[spec.x_axis.symbol.as_str()])?;

    let mut compiled_series = Vec::with_capacity(spec.series.len());
    let mut y_min = f64::INFINITY;
    let mut y_max = f64::NEG_INFINITY;
    for (idx, s) in spec.series.iter().enumerate() {
        check_char_limit(&format!("series[{idx}].label"), &s.label, 16)?;
        let ast = parse_math_expr(&s.expr, &vars)?;
        let mut finite = 0usize;
        for i in 0..81 {
            let x = spec.x_axis.min + (spec.x_axis.max - spec.x_axis.min) * (i as f64 / 80.0);
            env.insert(spec.x_axis.symbol.clone(), x);
            let y = eval_ast(&ast, &env);
            if y.is_finite() {
                finite += 1;
                y_min = y_min.min(y);
                y_max = y_max.max(y);
            }
        }
        if finite < 60 {
            return Err(format!(
                "series `{}` (`{}`) produced too many NaN/Inf points ({finite}/81 finite)",
                s.label, s.expr
            ));
        }
        compiled_series.push(json!({
            "id": s.id,
            "label": s.label,
            "style": s.style.as_deref().unwrap_or("solid"),
            "ast": ast,
        }));
    }
    if !y_min.is_finite() || !y_max.is_finite() {
        return Err("all series evaluated to non-finite ranges".into());
    }

    let px = spec
        .probe_x
        .unwrap_or((spec.x_axis.min + spec.x_axis.max) * 0.5)
        .clamp(spec.x_axis.min, spec.x_axis.max);
    contract.insert(
        "probe_x".into(),
        Value::String(format!(
            "Inspection cursor {} in [{}, {}]",
            spec.x_axis.symbol, spec.x_axis.min, spec.x_axis.max
        )),
    );
    initial.insert("probe_x".into(), json!(px));

    let payload = json!({
        "kind": "compare_curves",
        "badge": FastTemplateKind::CompareCurves.method_badge(),
        "common": spec.common,
        "x_axis": spec.x_axis,
        "y_label": spec.y_label,
        "series": compiled_series,
        "probe_x": px,
        "source_ref_ids": source_ref_ids,
    });

    finalize_compiled(
        FastTemplateKind::CompareCurves,
        &spec.common,
        payload,
        contract,
        initial,
        source_ref_ids,
    )
}

fn compile_process_steps(
    raw_spec: &Value,
    source_ref_ids: &[String],
) -> Result<CompiledFastPresentation, String> {
    let spec: ProcessStepsSpec = serde_json::from_value(raw_spec.clone())
        .map_err(|e| format!("invalid `process_steps` spec: {e}"))?;
    let (_vars, _env, mut contract, mut initial) = validate_common(&spec.common, &[])?;
    if !(2..=7).contains(&spec.nodes.len()) {
        return Err("`nodes` must contain 2..=7 diagram nodes".into());
    }
    if !(2..=8).contains(&spec.stages.len()) {
        return Err("`stages` must contain 2..=8 sequential stages".into());
    }
    let mut node_ids = HashSet::new();
    for (idx, n) in spec.nodes.iter().enumerate() {
        check_char_limit(&format!("nodes[{idx}].label"), &n.label, 14)?;
        if !node_ids.insert(n.id.clone()) {
            return Err(format!("duplicate node id `{}`", n.id));
        }
    }
    for (idx, e) in spec.edges.iter().enumerate() {
        if !node_ids.contains(&e.from) || !node_ids.contains(&e.to) {
            return Err(format!(
                "edges[{idx}] (`{} -> {}`) references unknown node id",
                e.from, e.to
            ));
        }
        if let Some(lbl) = &e.label {
            if !lbl.trim().is_empty() {
                check_char_limit(&format!("edges[{idx}].label"), lbl, 14)?;
            }
        }
    }
    for (idx, st) in spec.stages.iter().enumerate() {
        check_char_limit(&format!("stages[{idx}].title"), &st.title, 22)?;
        check_char_limit(&format!("stages[{idx}].rule"), &st.rule, 90)?;
        check_char_limit(&format!("stages[{idx}].explanation"), &st.explanation, 220)?;
        for active in &st.active_nodes {
            if !node_ids.contains(active) {
                return Err(format!(
                    "stages[{idx}].active_nodes references unknown node `{active}`"
                ));
            }
        }
        for &edge_idx in &st.highlight_edges {
            if edge_idx >= spec.edges.len() {
                return Err(format!(
                    "stages[{idx}].highlight_edges index {edge_idx} out of bounds"
                ));
            }
        }
    }

    let max_stage = spec.stages.len() - 1;
    contract.insert(
        "semantic_state".into(),
        Value::String(format!("Active process stage index in 0..={max_stage}")),
    );
    initial.insert("semantic_state".into(), json!(0));

    let payload = json!({
        "kind": "process_steps",
        "badge": FastTemplateKind::ProcessSteps.method_badge(),
        "common": spec.common,
        "nodes": spec.nodes,
        "edges": spec.edges,
        "stages": spec.stages,
        "source_ref_ids": source_ref_ids,
    });

    finalize_compiled(
        FastTemplateKind::ProcessSteps,
        &spec.common,
        payload,
        contract,
        initial,
        source_ref_ids,
    )
}

fn finalize_compiled(
    kind: FastTemplateKind,
    common: &FastTemplateCommon,
    payload: Value,
    contract: serde_json::Map<String, Value>,
    initial: serde_json::Map<String, Value>,
    source_ref_ids: &[String],
) -> Result<CompiledFastPresentation, String> {
    let param_keys: Vec<String> = common.parameters.iter().map(|p| p.id.clone()).collect();
    let mut action_contract = Vec::new();
    if !param_keys.is_empty() {
        action_contract.push(PresentationActionContract::SetParameters {
            parameters: param_keys,
        });
    }
    if matches!(
        kind,
        FastTemplateKind::DiscreteUpdate | FastTemplateKind::ProcessSteps
    ) {
        action_contract.push(PresentationActionContract::Invoke {
            action_id: "step_prev".into(),
            label: "上一步".into(),
        });
        action_contract.push(PresentationActionContract::Invoke {
            action_id: "step_next".into(),
            label: "下一步".into(),
        });
    }
    action_contract.push(PresentationActionContract::Invoke {
        action_id: "reset".into(),
        label: "重置".into(),
    });
    for (idx, preset) in common.presets.iter().enumerate() {
        action_contract.push(PresentationActionContract::Invoke {
            action_id: format!("preset_{idx}"),
            label: preset.label.clone(),
        });
    }

    let spec_json = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    let safe_payload_js = serde_json::to_string(&payload)
        .map_err(|e| e.to_string())?
        .replace('<', "\\u003c");
    let html = render_fast_shell_html(&common.title, &safe_payload_js);
    let readable_content = build_readable_content(common, source_ref_ids);
    let assumptions = common
        .limits
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| vec![s.to_string()])
        .unwrap_or_default();

    Ok(CompiledFastPresentation {
        title: common.title.trim().to_string(),
        html,
        readable_content,
        spec_json,
        state_contract: Value::Object(contract),
        initial_state: Value::Object(initial),
        action_contract,
        assumptions,
    })
}

// ---------------------------------------------------------------------------
// 4. Frozen 3-Viewport-Verified Interactive HTML/SVG/Canvas Shell
// ---------------------------------------------------------------------------

fn render_fast_shell_html(title: &str, safe_payload_js: &str) -> String {
    let escaped_title = title
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{escaped_title}</title>
<style>
{FAST_SHELL_CSS}
</style>
</head>
<body>
<main id="app"></main>
<script>
"use strict";
const SPEC = {safe_payload_js};
{FAST_SHELL_JS}
</script>
</body>
</html>"#
    )
}

const FAST_SHELL_CSS: &str = r###"
:root {
  color-scheme: light;
  --paper: #f5f4ed;
  --ink: #233e40;
  --muted: #667b77;
  --teal: #18857e;
  --gold: #c38a35;
  --coral: #cf6851;
  --blue: #4f77a3;
  --line: #d4ded7;
  --card: #fafaf4;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--paper); color: var(--ink); font: 15px/1.65 "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; overflow-x: hidden; }
main { max-width: 980px; margin: 0 auto; padding: 26px 28px 24px; }
header { margin-bottom: 18px; }
.eyebrow { font-size: 11px; letter-spacing: .12em; font-weight: 650; color: var(--teal); text-transform: uppercase; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; }
h1 { font-family: Georgia, "Noto Serif SC", "Songti SC", serif; font-weight: 500; font-size: clamp(22px, 4vw, 36px); line-height: 1.22; margin: 6px 0 10px; overflow-wrap: anywhere; }
.lead { font-size: 14px; line-height: 1.75; color: #4e6661; margin: 0; max-width: 760px; overflow-wrap: anywhere; }
.first-step { margin-top: 10px; padding: 8px 12px; border-radius: 9px; background: #e8efe6; color: #254b43; font-size: 13px; line-height: 1.55; border-left: 3px solid var(--teal); overflow-wrap: anywhere; }
.experiment { border: 1px solid var(--line); border-radius: 14px; background: linear-gradient(165deg, #fbfbf6, #eef1e8); overflow: hidden; }
.figure-bar { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 6px 12px; padding: 12px 16px 4px; font-size: 12px; color: var(--muted); }
.badge { font-size: 11px; background: #e3ece0; color: #396356; border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
.stage-wrap { position: relative; width: 100%; padding: 4px 12px 8px; }
svg.scene { display: block; width: 100%; height: auto; max-height: 390px; touch-action: none; user-select: none; overflow: hidden; }
.metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; padding: 12px 16px; border-top: 1px solid var(--line); background: rgba(255,255,255,.55); }
.metric span { display: block; font-size: 11px; color: var(--muted); overflow-wrap: anywhere; }
.metric output { display: block; font: 600 18px/1.35 Georgia, "Segoe UI", serif; color: var(--ink); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.reading-box { padding: 8px 16px 12px; background: rgba(255,255,255,.55); border-top: 1px dashed var(--line); font-size: 13px; color: #3f5c55; overflow-wrap: anywhere; }
.controls { padding: 14px 2px 16px; display: grid; gap: 12px; }
.transport { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
button, input, select { font: inherit; min-height: 44px; min-width: 44px; }
button { border: 1px solid var(--line); border-radius: 8px; background: #fcfcf7; color: var(--ink); padding: 8px 14px; font-size: 13px; cursor: pointer; }
button:hover:not(:disabled) { background: #e9efe7; border-color: #9cb7ac; }
button:disabled { opacity: .45; cursor: default; }
button.primary-btn { background: var(--teal); color: #fff; border-color: var(--teal); }
.param-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px 18px; }
.param { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 3px 8px; align-items: center; font-size: 13px; }
.param input[type=range] { grid-column: 1 / -1; width: 100%; min-width: 44px; margin: 0; accent-color: var(--teal); min-height: 44px; cursor: ew-resize; }
.param output { color: var(--teal); font-weight: 600; font-variant-numeric: tabular-nums; }
.presets { display: flex; flex-wrap: wrap; gap: 6px; }
.presets button { font-size: 12px; padding: 6px 12px; }
.formula-panel { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr); gap: 18px; border-top: 1px solid var(--line); padding: 18px 0; align-items: center; }
.formula-card { background: #e7ede3; border-left: 3px solid var(--teal); padding: 12px 14px; border-radius: 6px; font: 15px/1.6 Georgia, "Segoe UI", serif; overflow-wrap: anywhere; }
.walkthrough { border-top: 1px solid var(--line); padding-top: 14px; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; margin: 10px 0 16px; }
.cards button { display: flex; flex-direction: column; align-items: flex-start; gap: 4px; padding: 12px; text-align: left; white-space: normal; background: var(--card); }
.cards strong { font-size: 13.5px; color: var(--ink); }
.cards span { font-size: 12px; color: var(--muted); line-height: 1.5; }
footer { border-top: 1px solid var(--line); padding-top: 12px; font-size: 13px; color: #46605a; overflow-wrap: anywhere; }
.sources { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.sources button { padding: 6px 12px; font-size: 12px; border-radius: 999px; }
details { margin-top: 8px; font-size: 12px; color: var(--muted); }
summary { cursor: pointer; min-height: 44px; padding: 8px 0; }
@media (max-width: 680px) {
  main { padding: 16px 12px 16px; }
  .formula-panel { grid-template-columns: 1fr; gap: 12px; }
  .metrics { grid-template-columns: 1fr 1fr; gap: 8px; padding: 10px 12px; }
  .param-grid { grid-template-columns: 1fr; }
}
@media (max-width: 380px) {
  main { padding: 12px 10px 14px; }
  h1 { font-size: 20px; }
  .metrics { grid-template-columns: 1fr; }
  .badge { display: none; }
}
"###;

const FAST_SHELL_JS: &str = r###"
(() => {
  const C = { ink: "#233e40", muted: "#667b77", teal: "#18857e", gold: "#c38a35", coral: "#cf6851", blue: "#4f77a3", line: "#d4ded7" };
  const esc = s => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const fmt = (x, d = 3) => (typeof x === "number" && Number.isFinite(x)) ? Number(x.toFixed(d)).toString() : "—";

  function evalAst(node, env) {
    if (!node) return NaN;
    switch (node.op) {
      case "num": return node.v;
      case "var": return env[node.name] ?? NaN;
      case "neg": return -evalAst(node.a, env);
      case "bin": {
        const l = evalAst(node.l, env), r = evalAst(node.r, env);
        switch (node.kind) {
          case "add": return l + r;
          case "sub": return l - r;
          case "mul": return l * r;
          case "div": return l / r;
          case "pow": return Math.pow(l, r);
        }
        return NaN;
      }
      case "call": {
        const v = node.args.map(a => evalAst(a, env));
        switch (node.func) {
          case "sin": return Math.sin(v[0]);
          case "cos": return Math.cos(v[0]);
          case "tan": return Math.tan(v[0]);
          case "asin": return Math.asin(v[0]);
          case "acos": return Math.acos(v[0]);
          case "atan": return Math.atan(v[0]);
          case "atan2": return Math.atan2(v[0], v[1]);
          case "exp": return Math.exp(v[0]);
          case "ln": return Math.log(v[0]);
          case "log10": return Math.log10(v[0]);
          case "log2": return Math.log2(v[0]);
          case "sqrt": return Math.sqrt(v[0]);
          case "abs": return Math.abs(v[0]);
          case "floor": return Math.floor(v[0]);
          case "ceil": return Math.ceil(v[0]);
          case "round": return Math.round(v[0]);
          case "sign": return v[0] > 0 ? 1 : (v[0] < 0 ? -1 : 0);
          case "min": return Math.min(...v);
          case "max": return Math.max(...v);
          case "clamp": return Math.min(v[2], Math.max(v[1], v[0]));
          case "sigmoid": return 1 / (1 + Math.exp(-v[0]));
          case "relu": return Math.max(0, v[0]);
          case "pow": return Math.pow(v[0], v[1]);
        }
      }
    }
    return NaN;
  }

  const common = SPEC.common;
  const defaults = {};
  for (const p of (common.parameters || [])) defaults[p.id] = p.default;
  if (SPEC.kind === "optimization_2d") { defaults.probe_x = SPEC.probe_x; defaults.probe_y = SPEC.probe_y; }
  if (SPEC.kind === "compare_curves") { defaults.probe_x = SPEC.probe_x; }
  if (SPEC.kind === "discrete_update") { defaults.semantic_state = 0; defaults.transition_progress = 0; }
  if (SPEC.kind === "process_steps") { defaults.semantic_state = 0; }

  const state = { ...defaults, ...(window.presentation?.initialState || {}) };
  const app = document.getElementById("app");

  const paramHtml = (common.parameters || []).map(p => `
    <label class="param" for="param-${esc(p.id)}">
      <span>${esc(p.label)}${p.unit ? ` <small>(${esc(p.unit)})</small>` : ""}</span>
      <output id="out-${esc(p.id)}">${fmt(state[p.id])}</output>
      <input id="param-${esc(p.id)}" data-presentation-parameter="${esc(p.id)}" type="range" min="${p.min}" max="${p.max}" step="${p.step}" value="${state[p.id]}">
    </label>`).join("");

  const transportHtml = (SPEC.kind === "discrete_update" || SPEC.kind === "process_steps") ? `
    <div class="transport">
      <button type="button" id="btn-prev" data-presentation-action="step_prev">← 上一步</button>
      <button type="button" id="btn-next" class="primary-btn" data-presentation-action="step_next">下一步 →</button>
      <button type="button" id="btn-reset" data-presentation-action="reset">重置</button>
      <span id="step-indicator" style="font-size:12px;color:var(--muted);margin-left:4px" data-presentation-step="0"></span>
    </div>` : `
    <div class="transport">
      <button type="button" id="btn-reset" data-presentation-action="reset">重置默认参数</button>
    </div>`;

  const presetsHtml = (common.presets || []).length ? `
    <div class="presets">
      ${common.presets.map((pr, idx) => `<button type="button" id="btn-preset-${idx}" data-preset="${idx}" data-presentation-action="preset_${idx}">${esc(pr.label)}</button>`).join("")}
    </div>` : "";

  const cardsHtml = (common.walkthrough || []).length ? `
    <section class="walkthrough">
      <div class="eyebrow"><span>对照实验</span></div>
      <div class="cards">
        ${common.walkthrough.map((c, idx) => `<button type="button" id="btn-card-${idx}" data-card="${idx}"><strong>0${idx + 1} · ${esc(c.title)}</strong><span>${esc(c.body)}</span></button>`).join("")}
      </div>
    </section>` : "";

  const sourcesHtml = (SPEC.source_ref_ids || []).length ? `
    <div class="sources">${SPEC.source_ref_ids.map((id, idx) => `<button type="button" id="btn-source-${idx}" data-source-ref="${esc(id)}">来源</button>`).join("")}</div>` : "";

  app.innerHTML = `
    <header>
      <div class="eyebrow"><span>INTERACTIVE MODEL</span><span>${esc(SPEC.badge)}</span></div>
      <h1>${esc(common.title)}</h1>
      <p class="lead">${esc(common.lead)}</p>
      <div class="first-step" id="first-action-tip">👉 ${esc(common.first_action)}</div>
    </header>
    <section class="experiment" data-teaching-region="primary_scene">
      <div class="figure-bar"><span id="scene-caption">${esc(SPEC.badge)}</span><span class="badge">实时计算</span></div>
      <div class="stage-wrap"><svg id="scene" class="scene" viewBox="0 0 680 360" role="img" aria-label="${esc(common.title)}"></svg></div>
      <div id="metrics" class="metrics"></div>
      <div id="reading" class="reading-box"></div>
    </section>
    <section class="controls" data-teaching-region="controls">
      ${transportHtml}
      ${paramHtml ? `<div class="param-grid">${paramHtml}</div>` : ""}
      ${presetsHtml}
    </section>
    <section class="formula-panel">
      <div>
        <div class="eyebrow"><span>核心关系</span></div>
        <div class="formula-card">${esc(common.formula_display)}</div>
      </div>
      <div class="stage-wrap"><svg id="detail" class="scene" viewBox="0 0 560 220" role="img" aria-label="联动细节视图"></svg></div>
    </section>
    ${cardsHtml}
    <footer>
      <p>${esc(common.takeaway)}</p>
      ${sourcesHtml}
      ${common.limits ? `<details><summary>适用条件与模型边界</summary><p>${esc(common.limits)}</p></details>` : ""}
    </footer>`;

  const sceneSvg = document.getElementById("scene");
  const detailSvg = document.getElementById("detail");
  const metricsBox = document.getElementById("metrics");
  const readingBox = document.getElementById("reading");
  const commit = () => window.presentation?.commitState?.();

  function envBase() {
    const e = {};
    for (const p of (common.parameters || [])) e[p.id] = Number(state[p.id]);
    return e;
  }

  function setMetrics(items) {
    metricsBox.innerHTML = items.map(([k, v]) => `<div class="metric"><span>${esc(k)}</span><output>${esc(v)}</output></div>`).join("");
  }

  function renderOptimization2d() {
    const xa = SPEC.x_axis, ya = SPEC.y_axis;
    const base = envBase();
    const minimize = SPEC.sense !== "maximize";
    const W = 540, H = 280, ox = 76, oy = 26;
    const toX = x => ox + (x - xa.min) / (xa.max - xa.min) * W;
    const toY = y => oy + H - (y - ya.min) / (ya.max - ya.min) * H;

    const NX = 42, NY = 30;
    let fMin = Infinity, fMax = -Infinity;
    let bestFeas = null, bestVal = minimize ? Infinity : -Infinity;
    const cells = [];

    function checkFeasible(x, y) {
      const e = { ...base, [xa.symbol]: x, [ya.symbol]: y };
      let maxViolation = 0;
      for (const c of SPEC.constraints) {
        const diff = evalAst(c.lhs, e) - evalAst(c.rhs, e);
        const tol = 0.035 * Math.max(1, Math.abs(xa.max - xa.min));
        const viol = c.relation === "<=" ? diff : (c.relation === ">=" ? -diff : Math.abs(diff) - tol);
        if (viol > maxViolation) maxViolation = viol;
      }
      return maxViolation <= 1e-6;
    }

    for (let ix = 0; ix < NX; ix++) {
      const x = xa.min + (xa.max - xa.min) * (ix + 0.5) / NX;
      for (let iy = 0; iy < NY; iy++) {
        const y = ya.min + (ya.max - ya.min) * (iy + 0.5) / NY;
        const e = { ...base, [xa.symbol]: x, [ya.symbol]: y };
        const f = evalAst(SPEC.objective_ast, e);
        const feas = checkFeasible(x, y);
        if (Number.isFinite(f)) {
          fMin = Math.min(fMin, f); fMax = Math.max(fMax, f);
          if (feas && ((minimize && f < bestVal) || (!minimize && f > bestVal))) {
            bestVal = f; bestFeas = [x, y];
          }
        }
        cells.push({ ix, iy, x, y, f, feas });
      }
    }

    const cw = W / NX + 0.6, ch = H / NY + 0.6;
    let svg = `<rect x="${ox}" y="${oy}" width="${W}" height="${H}" fill="#f3f5ee" stroke="${C.line}"/>`;
    const span = Math.max(1e-9, fMax - fMin);
    for (const cell of cells) {
      if (!Number.isFinite(cell.f)) continue;
      const t = clamp((cell.f - fMin) / span, 0, 1);
      const cx = ox + cell.ix / NX * W, cy = oy + (NY - 1 - cell.iy) / NY * H;
      const fill = cell.feas
        ? `rgba(24, 133, 126, ${(0.08 + 0.34 * (minimize ? (1 - t) : t)).toFixed(3)})`
        : `rgba(180, 186, 180, 0.16)`;
      svg += `<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cw.toFixed(1)}" height="${ch.toFixed(1)}" fill="${fill}"/>`;
    }

    const px = clamp(Number(state.probe_x ?? SPEC.probe_x), xa.min, xa.max);
    const py = clamp(Number(state.probe_y ?? SPEC.probe_y), ya.min, ya.max);
    const pe = { ...base, [xa.symbol]: px, [ya.symbol]: py };
    const pf = evalAst(SPEC.objective_ast, pe);
    const pFeas = checkFeasible(px, py);

    // Numerical gradient arrow at probe
    const epsX = (xa.max - xa.min) * 1e-3, epsY = (ya.max - ya.min) * 1e-3;
    const gx = (evalAst(SPEC.objective_ast, { ...pe, [xa.symbol]: px + epsX }) - evalAst(SPEC.objective_ast, { ...pe, [xa.symbol]: px - epsX })) / (2 * epsX);
    const gy = (evalAst(SPEC.objective_ast, { ...pe, [ya.symbol]: py + epsY }) - evalAst(SPEC.objective_ast, { ...pe, [ya.symbol]: py - epsY })) / (2 * epsY);
    const gNorm = Math.hypot(gx, gy);
    if (Number.isFinite(gNorm) && gNorm > 1e-6) {
      const dir = minimize ? -1 : 1;
      const ax = toX(px) + dir * (gx / gNorm) * 34;
      const ay = toY(py) - dir * (gy / gNorm) * 34;
      svg += `<line x1="${toX(px)}" y1="${toY(py)}" x2="${ax}" y2="${ay}" stroke="${C.coral}" stroke-width="2.4"/>`;
    }

    if (bestFeas) {
      svg += `<circle cx="${toX(bestFeas[0])}" cy="${toY(bestFeas[1])}" r="7" fill="${C.gold}" stroke="#fff" stroke-width="2"/>`;
      svg += `<text x="${clamp(toX(bestFeas[0]) + 10, ox + 4, ox + W - 70)}" y="${clamp(toY(bestFeas[1]) - 8, oy + 14, oy + H - 6)}" fill="${C.ink}" font-size="12" font-weight="600">x* (${fmt(bestFeas[0],2)}, ${fmt(bestFeas[1],2)})</text>`;
    }
    svg += `<circle id="probe-marker" cx="${toX(px)}" cy="${toY(py)}" r="7.5" fill="${pFeas ? C.teal : C.coral}" stroke="#fff" stroke-width="2.2"/>`;
    svg += `<text x="${ox}" y="${oy + H + 22}" fill="${C.muted}" font-size="12">${esc(xa.label)} [${fmt(xa.min,1)}, ${fmt(xa.max,1)}]</text>`;
    svg += `<text x="${ox + W}" y="${oy + H + 22}" text-anchor="end" fill="${C.muted}" font-size="12">点击画布移动试探点 (${esc(xa.symbol)}, ${esc(ya.symbol)})</text>`;
    svg += `<text x="12" y="${oy + 14}" fill="${C.muted}" font-size="12">${esc(ya.label)}</text>`;
    sceneSvg.innerHTML = svg;

    // Detail SVG: 1D cross-section f(x, probe_y)
    let pts = [], sMin = Infinity, sMax = -Infinity;
    for (let i = 0; i <= 60; i++) {
      const x = xa.min + (xa.max - xa.min) * i / 60;
      const yVal = evalAst(SPEC.objective_ast, { ...base, [xa.symbol]: x, [ya.symbol]: py });
      if (Number.isFinite(yVal)) { sMin = Math.min(sMin, yVal); sMax = Math.max(sMax, yVal); pts.push([x, yVal]); }
    }
    const dSpan = Math.max(1e-9, sMax - sMin);
    const dPath = pts.map(([x, v], i) => `${i ? "L" : "M"}${(48 + (x - xa.min) / (xa.max - xa.min) * 480).toFixed(1)},${(184 - (v - sMin) / dSpan * 150).toFixed(1)}`).join(" ");
    const curX = 48 + (px - xa.min) / (xa.max - xa.min) * 480;
    const curY = Number.isFinite(pf) ? 184 - clamp((pf - sMin) / dSpan, 0, 1) * 150 : 110;
    detailSvg.innerHTML = `
      <line x1="48" y1="184" x2="528" y2="184" stroke="${C.line}"/>
      <text x="48" y="20" fill="${C.muted}" font-size="12">截面 f(${esc(xa.symbol)}, ${esc(ya.symbol)}=${fmt(py,2)})</text>
      <path d="${dPath}" fill="none" stroke="${C.teal}" stroke-width="2.6"/>
      <circle cx="${curX}" cy="${curY}" r="5.5" fill="${C.coral}"/>`;

    setMetrics([
      [`试探点 (${xa.symbol}, ${ya.symbol})`, `(${fmt(px, 2)}, ${fmt(py, 2)})`],
      [`目标值 f`, fmt(pf, 3)],
      [SPEC.constraints.length ? "可行域最优 f*" : "无约束最优 f*", bestFeas ? fmt(bestVal, 3) : "当前无可行解"],
    ]);
    readingBox.textContent = pFeas
      ? `当前试探点满足全部约束（可行域内），目标值 f = ${fmt(pf, 3)}；金色圆点为网格约束最优解 ${bestFeas ? `(${fmt(bestFeas[0], 2)}, ${fmt(bestFeas[1], 2)})` : "—"}。`
      : `当前试探点违反至少一条约束（位于灰色不可行域），目标值 f = ${fmt(pf, 3)}。`;

    sceneSvg.onclick = ev => {
      const rect = sceneSvg.getBoundingClientRect();
      const sx = (ev.clientX - rect.left) / rect.width * 680;
      const sy = (ev.clientY - rect.top) / rect.height * 360;
      state.probe_x = clamp(xa.min + (sx - ox) / W * (xa.max - xa.min), xa.min, xa.max);
      state.probe_y = clamp(ya.max - (sy - oy) / H * (ya.max - ya.min), ya.min, ya.max);
      render(); commit();
    };
  }

  function renderDiscreteUpdate() {
    const base = envBase();
    const N = SPEC.steps;
    const x0 = evalAst(SPEC.initial_ast, base);
    const seq = [x0];
    for (let i = 0; i < N; i++) {
      const next = evalAst(SPEC.update_ast, { ...base, [SPEC.state_symbol]: seq[i], k: i });
      seq.push(Number.isFinite(next) ? clamp(next, -1e6, 1e6) : seq[i]);
    }
    const k = clamp(Math.round(Number(state.semantic_state || 0)), 0, N);
    state.semantic_state = k;
    const eq = SPEC.equilibrium_ast ? evalAst(SPEC.equilibrium_ast, base) : seq[N];
    const lo = Math.min(...seq, Number.isFinite(eq) ? eq : seq[0]);
    const hi = Math.max(...seq, Number.isFinite(eq) ? eq : seq[0]);
    const pad = Math.max(0.5, (hi - lo) * 0.16);
    const xmin = lo - pad, xmax = hi + pad;
    const W = 560, H = 265, ox = 64, oy = 32;
    const toX = x => ox + (x - xmin) / (xmax - xmin) * W;

    let svg = `<line x1="${ox}" y1="${oy + H}" x2="${ox + W}" y2="${oy + H}" stroke="${C.muted}"/>`;
    if (SPEC.curve_ast) {
      let cPts = [], yMin = Infinity, yMax = -Infinity;
      for (let i = 0; i <= 100; i++) {
        const x = xmin + (xmax - xmin) * i / 100;
        const y = evalAst(SPEC.curve_ast, { ...base, [SPEC.state_symbol]: x });
        if (Number.isFinite(y)) { yMin = Math.min(yMin, y); yMax = Math.max(yMax, y); cPts.push([x, y]); }
      }
      const ySpan = Math.max(1e-9, yMax - yMin);
      const toY = y => oy + H - (y - yMin) / ySpan * (H - 18);
      const d = cPts.map(([x, y], i) => `${i ? "L" : "M"}${toX(x).toFixed(1)},${toY(y).toFixed(1)}`).join(" ");
      svg += `<path d="${d}" fill="none" stroke="${C.ink}" stroke-width="2.5"/>`;
      seq.forEach((x, idx) => {
        const y = evalAst(SPEC.curve_ast, { ...base, [SPEC.state_symbol]: x });
        if (Number.isFinite(y)) {
          svg += `<circle cx="${toX(x)}" cy="${toY(y)}" r="${idx <= k ? 5 : 3}" fill="${idx <= k ? C.teal : C.line}"/>`;
        }
      });
      const curY = evalAst(SPEC.curve_ast, { ...base, [SPEC.state_symbol]: seq[k] });
      svg += `<rect x="${toX(seq[k]) - 6}" y="${toY(curY) - 6}" width="12" height="12" rx="2" fill="${C.coral}"/>`;
      if (k < N) {
        const ny = evalAst(SPEC.curve_ast, { ...base, [SPEC.state_symbol]: seq[k + 1] });
        svg += `<circle cx="${toX(seq[k + 1])}" cy="${toY(ny)}" r="9" fill="none" stroke="${C.teal}" stroke-width="2"/>`;
      }
    } else {
      seq.forEach((x, idx) => {
        const y = oy + H - (idx / N) * (H - 24);
        svg += `<circle cx="${toX(x)}" cy="${y}" r="${idx <= k ? 5.5 : 3.5}" fill="${idx <= k ? C.teal : C.line}"/>`;
      });
    }
    if (Number.isFinite(eq)) {
      svg += `<line x1="${toX(eq)}" y1="${oy}" x2="${toX(eq)}" y2="${oy + H}" stroke="${C.gold}" stroke-dasharray="5 5"/>`;
    }
    sceneSvg.innerHTML = svg;

    // Detail: step trajectory x_k over k
    const tPath = seq.map((x, idx) => `${idx ? "L" : "M"}${(48 + idx / N * 470).toFixed(1)},${(184 - (x - xmin) / (xmax - xmin) * 148).toFixed(1)}`).join(" ");
    const curDx = 48 + k / N * 470, curDy = 184 - (seq[k] - xmin) / (xmax - xmin) * 148;
    detailSvg.innerHTML = `
      <line x1="48" y1="184" x2="518" y2="184" stroke="${C.line}"/>
      <text x="48" y="20" fill="${C.muted}" font-size="12">序列轨迹 ${esc(SPEC.state_symbol)}_k (k = 0..${N})</text>
      <path d="${tPath}" fill="none" stroke="${C.teal}" stroke-width="2.4"/>
      <circle cx="${curDx}" cy="${curDy}" r="6" fill="${C.coral}"/>`;

    const delta = k < N ? seq[k + 1] - seq[k] : 0;
    setMetrics([
      [`当前 ${SPEC.state_symbol}_${k}`, fmt(seq[k], 4)],
      [`单步更新量 Δ${SPEC.state_symbol}`, k < N ? fmt(delta, 4) : "已完成"],
      [`下一步 ${SPEC.state_symbol}_${Math.min(k + 1, N)}`, k < N ? fmt(seq[k + 1], 4) : "—"],
    ]);
    readingBox.textContent = `第 ${k} / ${N} 步：当前值 ${fmt(seq[k], 4)}，${k < N ? `按更新规则下一步移至 ${fmt(seq[k + 1], 4)}（变化量 ${fmt(delta, 4)}）。` : "已到达设定观测步数终点。"}`;
    const ind = document.getElementById("step-indicator");
    if (ind) { ind.textContent = `步骤 ${k} / ${N}`; ind.setAttribute("data-presentation-step", String(k)); }
  }

  function renderCompareCurves() {
    const xa = SPEC.x_axis, base = envBase();
    const palette = [C.teal, C.coral, C.blue, C.gold];
    let yMin = Infinity, yMax = -Infinity;
    const sampled = SPEC.series.map(s => {
      const pts = [];
      for (let i = 0; i <= 90; i++) {
        const x = xa.min + (xa.max - xa.min) * i / 90;
        const y = evalAst(s.ast, { ...base, [xa.symbol]: x });
        if (Number.isFinite(y)) { yMin = Math.min(yMin, y); yMax = Math.max(yMax, y); pts.push([x, y]); }
      }
      return { ...s, pts };
    });
    const ySpan = Math.max(1e-9, yMax - yMin);
    const W = 560, H = 265, ox = 68, oy = 32;
    const toX = x => ox + (x - xa.min) / (xa.max - xa.min) * W;
    const toY = y => oy + H - (y - yMin) / ySpan * H;
    const px = clamp(Number(state.probe_x ?? SPEC.probe_x), xa.min, xa.max);

    let svg = `<line x1="${ox}" y1="${oy + H}" x2="${ox + W}" y2="${oy + H}" stroke="${C.muted}"/>`;
    sampled.forEach((s, idx) => {
      const col = palette[idx % palette.length];
      const d = s.pts.map(([x, y], i) => `${i ? "L" : "M"}${toX(x).toFixed(1)},${toY(y).toFixed(1)}`).join(" ");
      const dash = s.style === "dashed" ? 'stroke-dasharray="6 5"' : "";
      svg += `<path d="${d}" fill="none" stroke="${col}" stroke-width="2.6" ${dash}/>`;
      svg += `<text x="${ox + idx * 140}" y="18" fill="${col}" font-size="12.5" font-weight="600">● ${esc(s.label)}</text>`;
    });
    svg += `<line x1="${toX(px)}" y1="${oy}" x2="${toX(px)}" y2="${oy + H}" stroke="${C.gold}" stroke-dasharray="4 4" stroke-width="1.8"/>`;
    const probeVals = sampled.map((s, idx) => {
      const y = evalAst(s.ast, { ...base, [xa.symbol]: px });
      if (Number.isFinite(y)) svg += `<circle cx="${toX(px)}" cy="${toY(y)}" r="5" fill="${palette[idx % palette.length]}" stroke="#fff" stroke-width="1.5"/>`;
      return [s.label, y];
    });
    svg += `<text x="${ox + W}" y="${oy + H + 24}" text-anchor="end" fill="${C.muted}" font-size="12">点击图表移动观测线 ${esc(xa.symbol)}=${fmt(px,2)}</text>`;
    sceneSvg.innerHTML = svg;

    // Detail bar comparison at probe_x
    const maxAbs = Math.max(1e-9, ...probeVals.map(([, v]) => Number.isFinite(v) ? Math.abs(v) : 0));
    detailSvg.innerHTML = `<text x="24" y="22" fill="${C.muted}" font-size="12">在 ${esc(xa.symbol)} = ${fmt(px, 2)} 处的各曲线读数对照</text>` +
      probeVals.map(([lbl, v], idx) => {
        const bw = Number.isFinite(v) ? Math.abs(v) / maxAbs * 300 : 0;
        const y = 46 + idx * 40;
        return `<text x="24" y="${y + 16}" fill="${C.ink}" font-size="12.5">${esc(lbl)}</text>
                <rect x="150" y="${y}" width="${bw.toFixed(1)}" height="22" rx="4" fill="${palette[idx % palette.length]}"/>
                <text x="${158 + bw}" y="${y + 16}" fill="${C.muted}" font-size="12">${fmt(v, 3)}</text>`;
      }).join("");

    const metricPairs = [[`观测位置 ${xa.symbol}`, fmt(px, 3)], ...probeVals.slice(0, 2).map(([l, v]) => [l, fmt(v, 3)])];
    setMetrics(metricPairs);
    readingBox.textContent = `在 ${xa.symbol} = ${fmt(px, 3)} 处：` + probeVals.map(([l, v]) => `${l} = ${fmt(v, 3)}`).join("，") + "。";

    sceneSvg.onclick = ev => {
      const rect = sceneSvg.getBoundingClientRect();
      const sx = (ev.clientX - rect.left) / rect.width * 680;
      state.probe_x = clamp(xa.min + (sx - ox) / W * (xa.max - xa.min), xa.min, xa.max);
      render(); commit();
    };
  }

  function renderProcessSteps() {
    const N = SPEC.stages.length - 1;
    const k = clamp(Math.round(Number(state.semantic_state || 0)), 0, N);
    state.semantic_state = k;
    const stage = SPEC.stages[k];
    const nodes = SPEC.nodes;
    const pos = {};
    nodes.forEach((n, idx) => {
      const x = 85 + (idx / Math.max(1, nodes.length - 1)) * 510;
      const y = (idx % 2 === 0 || nodes.length <= 4) ? 170 : (idx % 4 === 1 ? 105 : 235);
      pos[n.id] = [x, y];
    });
    let svg = "";
    const edgeLabels = [];
    (SPEC.edges || []).forEach((e, idx) => {
      const [x1, y1] = pos[e.from], [x2, y2] = pos[e.to];
      const hi = (stage.highlight_edges || []).includes(idx);
      svg += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${hi ? C.coral : C.line}" stroke-width="${hi ? 3.2 : 1.6}"/>`;
      if (e.label) {
        const ly = Math.abs(y1 - y2) < 8 ? y1 - 33 : (y1 + y2) / 2 - 8;
        edgeLabels.push(`<text x="${(x1 + x2) / 2}" y="${ly}" text-anchor="middle" fill="${hi ? C.coral : C.muted}" font-size="11.5" style="paint-order:stroke;stroke:#f5f4ed;stroke-width:4px">${esc(e.label)}</text>`);
      }
    });
    nodes.forEach(n => {
      const [x, y] = pos[n.id];
      const active = (stage.active_nodes || []).includes(n.id);
      svg += `<rect x="${x - 56}" y="${y - 22}" width="112" height="44" rx="10" fill="${active ? "#e1efe9" : "#fbfbf7"}" stroke="${active ? C.teal : C.line}" stroke-width="${active ? 2.6 : 1.3}"/>`;
      svg += `<text x="${x}" y="${y + 5}" text-anchor="middle" fill="${C.ink}" font-size="12.5" font-weight="${active ? 650 : 500}">${esc(n.label)}</text>`;
    });
    svg += edgeLabels.join("");
    sceneSvg.innerHTML = svg;

    detailSvg.innerHTML = `<text x="24" y="34" fill="${C.teal}" font-size="13" font-weight="650">阶段 0${k + 1} · ${esc(stage.title)}</text>
      <text x="24" y="72" fill="${C.ink}" font-size="13.5">判据 / 不变量：${esc(stage.rule)}</text>` +
      SPEC.stages.map((st, idx) => `<rect x="${24 + idx * (500 / SPEC.stages.length)}" y="135" width="${480 / SPEC.stages.length}" height="14" rx="4" fill="${idx <= k ? C.teal : C.line}"/>`).join("");

    const readings = (stage.readings && stage.readings.length)
      ? stage.readings.slice(0, 3)
      : [["当前阶段", `${k + 1} / ${N + 1}`], ["焦点环节", stage.title], ["核心规则", stage.rule]];
    setMetrics(readings);
    readingBox.textContent = stage.explanation;
    const ind = document.getElementById("step-indicator");
    if (ind) { ind.textContent = `阶段 ${k + 1} / ${N + 1}`; ind.setAttribute("data-presentation-step", String(k)); }
  }

  function render() {
    for (const p of (common.parameters || [])) {
      const input = document.getElementById("param-" + p.id);
      const out = document.getElementById("out-" + p.id);
      if (input) input.value = String(state[p.id]);
      if (out) out.textContent = fmt(Number(state[p.id]));
    }
    if (SPEC.kind === "optimization_2d") renderOptimization2d();
    else if (SPEC.kind === "discrete_update") renderDiscreteUpdate();
    else if (SPEC.kind === "compare_curves") renderCompareCurves();
    else if (SPEC.kind === "process_steps") renderProcessSteps();

    const prev = document.getElementById("btn-prev"), next = document.getElementById("btn-next");
    if (prev && next) {
      const max = SPEC.kind === "discrete_update" ? SPEC.steps : (SPEC.stages.length - 1);
      prev.disabled = Number(state.semantic_state || 0) <= 0;
      next.disabled = Number(state.semantic_state || 0) >= max;
    }
  }

  for (const p of (common.parameters || [])) {
    const input = document.getElementById("param-" + p.id);
    if (input) input.addEventListener("input", () => {
      state[p.id] = Number(input.value);
      if (SPEC.kind === "discrete_update") state.semantic_state = 0;
      render(); commit();
    });
  }
  const btnPrev = document.getElementById("btn-prev");
  const btnNext = document.getElementById("btn-next");
  const btnReset = document.getElementById("btn-reset");
  if (btnPrev) btnPrev.onclick = () => { state.semantic_state = Math.max(0, Number(state.semantic_state || 0) - 1); render(); commit(); };
  if (btnNext) btnNext.onclick = () => { state.semantic_state = Number(state.semantic_state || 0) + 1; render(); commit(); };
  if (btnReset) btnReset.onclick = () => { Object.assign(state, defaults); render(); commit(); };

  document.querySelectorAll("[data-preset]").forEach(btn => {
    btn.onclick = () => {
      const pr = common.presets[Number(btn.getAttribute("data-preset"))];
      if (pr && pr.values) Object.assign(state, pr.values);
      render(); commit();
    };
  });
  document.querySelectorAll("[data-card]").forEach(btn => {
    btn.onclick = () => {
      const card = common.walkthrough[Number(btn.getAttribute("data-card"))];
      if (card) {
        if (card.values) Object.assign(state, card.values);
        if (typeof card.step === "number") state.semantic_state = card.step;
        render(); commit();
      }
    };
  });

  if (SPEC.kind === "discrete_update" || SPEC.kind === "process_steps") {
    const maxStep = SPEC.kind === "discrete_update" ? SPEC.steps : (SPEC.stages.length - 1);
    window.presentationScene = {
      snapshot: () => ({
        semantic_state: Number(state.semantic_state || 0),
        transition_progress: Number(state.transition_progress || 0),
        playing: false,
      }),
      seek: ({ semantic_state = 0, transition_progress = 0 } = {}) => {
        state.semantic_state = clamp(Math.round(Number(semantic_state)), 0, maxStep);
        if ("transition_progress" in state) state.transition_progress = clamp(Number(transition_progress), 0, 0.999999);
        render(); commit();
      },
    };
  }

  window.presentation?.registerStateReader?.(() => ({
    values: { ...state },
    visible_step: document.getElementById("step-indicator")?.getAttribute("data-presentation-step") || null,
  }));
  window.presentation?.registerStateRestorer?.(saved => {
    if (saved?.values?.page && typeof saved.values.page === "object") {
      Object.assign(state, saved.values.page);
      render();
    }
  });
  window.presentation?.registerActionHandler?.(async action => {
    if (action.kind === "set_parameters" && action.values) {
      for (const [k, v] of Object.entries(action.values)) {
        if (k in state && typeof v === "number") state[k] = v;
      }
      render(); commit();
    } else if (action.kind === "invoke") {
      const maxStep = SPEC.kind === "discrete_update" ? SPEC.steps : (SPEC.stages ? SPEC.stages.length - 1 : 0);
      if (action.action_id === "reset") { Object.assign(state, defaults); render(); commit(); }
      else if (action.action_id === "step_prev") { state.semantic_state = Math.max(0, Number(state.semantic_state || 0) - 1); render(); commit(); }
      else if (action.action_id === "step_next") { state.semantic_state = Math.min(maxStep, Number(state.semantic_state || 0) + 1); render(); commit(); }
      else if (action.action_id?.startsWith("preset_")) {
        const idx = Number(action.action_id.slice(7));
        if (common.presets?.[idx]?.values) { Object.assign(state, common.presets[idx].values); render(); commit(); }
      }
    }
  });

  render();
})();
"###;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn math_ast_evaluates_functions_and_rejects_undeclared_identifiers() {
        let vars: HashSet<String> = ["x", "y", "c"].into_iter().map(String::from).collect();
        let ast = parse_math_expr("(x - 1)^2 + 2*(y - 0.5)^2 + sin(pi * c)", &vars).unwrap();
        let env: HashMap<String, f64> = [
            ("x".into(), 2.0),
            ("y".into(), 1.5),
            ("c".into(), 0.5),
        ]
        .into_iter()
        .collect();
        let val = eval_ast(&ast, &env);
        assert!((val - 4.0).abs() < 1e-9, "got {val}");

        let err = parse_math_expr("x + unknown_var", &vars).unwrap_err();
        assert!(err.contains("undeclared variable `unknown_var`"), "{err}");
    }

    #[test]
    fn compile_all_four_templates_and_enforce_guardrails() {
        let opt = compile_fast_template(
            FastTemplateKind::Optimization2d,
            &json!({
                "title": "约束优化与可行域边界",
                "lead": "目标函数想往无约束谷底走，不等式约束把可选方案截在可行域 Ω 内。",
                "first_action": "拖动预算上限 b，观察可行域边界与金色约束最优解 x* 如何移动。",
                "formula_display": "min f(x1,x2) = (x1 - 2)^2 + (x2 - 2)^2,  s.t. x1 + x2 <= b, x1 >= 0, x2 >= 0",
                "takeaway": "当无约束极小点落在 Ω 外时，约束最优解被推到紧约束边界上。",
                "x_axis": { "symbol": "x1", "label": "方案分量 x1", "min": -0.5, "max": 3.5 },
                "y_axis": { "symbol": "x2", "label": "方案分量 x2", "min": -0.5, "max": 3.5 },
                "objective_expr": "(x1 - 2)^2 + (x2 - 2)^2",
                "constraints": [
                    { "label": "预算约束", "lhs_expr": "x1 + x2", "relation": "<=", "rhs_expr": "b" },
                    { "label": "x1 非负", "lhs_expr": "x1", "relation": ">=", "rhs_expr": "0" },
                    { "label": "x2 非负", "lhs_expr": "x2", "relation": ">=", "rhs_expr": "0" }
                ],
                "parameters": [
                    { "id": "b", "label": "预算上限 b", "min": 0.8, "max": 4.8, "step": 0.2, "default": 2.4 }
                ],
                "presets": [
                    { "label": "约束收紧", "values": { "b": 1.6 } },
                    { "label": "约束放宽", "values": { "b": 4.4 } }
                ]
            }),
            &["src-opt-1".to_string()],
        )
        .unwrap();
        assert!(opt.html.contains("data-presentation-parameter="));
        assert!(opt.html.contains("\"id\":\"b\""));
        assert!(opt.html.contains("src-opt-1"));
        assert!(opt.readable_content.contains("[[source:src-opt-1]]"));
        // Only slider parameter `b` is in SetParameters, not `probe_x`/`probe_y`.
        assert!(matches!(
            &opt.action_contract[0],
            PresentationActionContract::SetParameters { parameters } if parameters == &vec!["b".to_string()]
        ));

        // Constant objective is rejected on the 25x25 grid.
        let bad = compile_fast_template(
            FastTemplateKind::Optimization2d,
            &json!({
                "title": "退化常数目标",
                "lead": "测试常数目标拦截",
                "first_action": "观察",
                "formula_display": "f(x,y)=5",
                "takeaway": "会被拦截",
                "x_axis": { "symbol": "x", "label": "x", "min": 0.0, "max": 1.0 },
                "y_axis": { "symbol": "y", "label": "y", "min": 0.0, "max": 1.0 },
                "objective_expr": "5"
            }),
            &[],
        );
        assert!(bad.is_err());

        // Discrete update
        let disc = compile_fast_template(
            FastTemplateKind::DiscreteUpdate,
            &json!({
                "title": "梯度下降步长与收敛",
                "lead": "观察不同步长 η 下的一维梯度下降更新轨迹。",
                "first_action": "点击下一步推进迭代，或调大步长 η 观察跨谷振荡。",
                "formula_display": "x_{k+1} = x_k - eta * 2 * x_k",
                "takeaway": "步长超过曲率稳定上界时，每一步都会越过谷底并放大误差。",
                "state_symbol": "x",
                "initial_expr": "3.0",
                "steps": 8,
                "curve_expr": "x^2",
                "update_expr": "x - eta * 2 * x",
                "equilibrium_expr": "0",
                "parameters": [
                    { "id": "eta", "label": "步长 η", "min": 0.1, "max": 1.05, "step": 0.05, "default": 0.35 }
                ]
            }),
            &[],
        )
        .unwrap();
        assert!(disc.html.contains("data-presentation-action=\"step_next\""));

        // Compare curves
        let curves = compile_fast_template(
            FastTemplateKind::CompareCurves,
            &json!({
                "title": "L1 与 L2 惩罚项几何对比",
                "lead": "在原点附近对比 L1 绝对值尖点与 L2 二次平滑曲线。",
                "first_action": "拖动正则强度 λ 并点击横轴移动观测线。",
                "formula_display": "R1(w) = lambda * abs(w),  R2(w) = lambda * w^2",
                "takeaway": "原点处 L1 斜率不归零，天然把弱特征压成精确零解。",
                "x_axis": { "symbol": "w", "label": "权重 w", "min": -2.0, "max": 2.0 },
                "y_label": "惩罚值",
                "series": [
                    { "id": "l1", "label": "L1 惩罚", "expr": "lam * abs(w)" },
                    { "id": "l2", "label": "L2 惩罚", "expr": "lam * w^2", "style": "dashed" }
                ],
                "parameters": [
                    { "id": "lam", "label": "强度 λ", "min": 0.2, "max": 2.0, "step": 0.2, "default": 1.0 }
                ]
            }),
            &[],
        )
        .unwrap();
        assert!(curves.html.contains("L1 惩罚"));

        // Process steps
        let proc_res = compile_fast_template(
            FastTemplateKind::ProcessSteps,
            &json!({
                "title": "建模三要素到 KKT 符号约定",
                "lead": "从决策变量、可行域到标准不等式/等式约束符号。",
                "first_action": "点击下一步，逐步核对最优化标准形式。",
                "formula_display": "min_{x in Omega} f(x),  g_i(x) >= 0,  h_j(x) = 0",
                "takeaway": "固定最小化与 g_i(x) >= 0 符号约定后，KKT 乘子方向才不会混淆。",
                "nodes": [
                    { "id": "var", "label": "决策变量 x" },
                    { "id": "obj", "label": "目标函数 f(x)" },
                    { "id": "feas", "label": "可行域 Ω" }
                ],
                "edges": [
                    { "from": "var", "to": "feas", "label": "g_i>=0, h_j=0" },
                    { "from": "feas", "to": "obj", "label": "min f(x)" }
                ],
                "stages": [
                    {
                        "title": "写出决策变量",
                        "active_nodes": ["var"],
                        "highlight_edges": [],
                        "rule": "x = (x1, ..., xn)^T",
                        "explanation": "先把所有可调量收进列向量 x。"
                    },
                    {
                        "title": "界定可行域与最小化目标",
                        "active_nodes": ["feas", "obj"],
                        "highlight_edges": [0, 1],
                        "rule": "g_i(x) >= 0, h_j(x) = 0 => x in Omega",
                        "explanation": "最大化 f 可改写为最小化 -f，最优解不变、最优值变号。"
                    }
                ]
            }),
            &[],
        )
        .unwrap();
        assert!(proc_res.html.contains("决策变量 x"));
    }
}

