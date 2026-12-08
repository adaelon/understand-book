//! Deterministic source-level readiness routing for Thinking Coach (`ADR-0199`).
//! Routes a chapter/anchor selection to either `QuantitativeChallenge` (formulas,
//! bounds, formal conditions), `ArgumentationArena` (de-rhetoricized propositional
//! debate where the author is a peer debater rather than an answer key), or
//! `Unavailable` (TOC, index, pure non-propositional fragments) — never inventing
//! fake comprehension quizzes on empty or purely decorative passages.
use super::{push_unique, Book, ToolError};
use base_schema::Span;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "track", rename_all = "snake_case")]
#[serde(deny_unknown_fields)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub enum CoachChallengeTrack {
    QuantitativeChallenge {
        anchor_lids: Vec<String>,
        heading: Option<String>,
        summary_cues: Vec<String>,
    },
    ArgumentationArena {
        anchor_lids: Vec<String>,
        heading: Option<String>,
        summary_cues: Vec<String>,
    },
    Unavailable {
        reason: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(deny_unknown_fields)]
#[ts(export, export_to = "../../../packages/web/src/generated/")]
pub struct CoachChallengeReadiness {
    pub source_id: String,
    pub source_revision: String,
    pub decision: CoachChallengeTrack,
}

fn is_non_content_heading(heading: &str) -> bool {
    let trimmed = heading.trim();
    let lower = trimmed.to_lowercase();
    matches!(
        trimmed,
        "目录" | "参考文献" | "索引" | "版权信息" | "致谢" | "附录索引"
    ) || matches!(
        lower.as_str(),
        "contents"
            | "table of contents"
            | "bibliography"
            | "references"
            | "index"
            | "acknowledgments"
            | "acknowledgements"
            | "copyright"
    )
}

fn strip_markdown_links_and_toc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '[' {
            if let Some(close_bracket) = chars[i + 1..].iter().position(|&c| c == ']') {
                let after = i + 1 + close_bracket + 1;
                if after < chars.len() && chars[after] == '(' {
                    if let Some(close_paren) = chars[after + 1..].iter().position(|&c| c == ')') {
                        i = after + 1 + close_paren + 1;
                        continue;
                    }
                }
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn has_latex_or_symbolic_relation(text: &str) -> bool {
    if text.contains("$$") {
        return true;
    }
    let mut rest = text;
    while let Some(start) = rest.find('$') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('$') else {
            break;
        };
        let inside = &after[..end];
        if !inside.trim().is_empty()
            && (inside.contains('=')
                || inside.contains('<')
                || inside.contains('>')
                || inside.contains("\\le")
                || inside.contains("\\ge")
                || inside.contains("\\neq")
                || inside.contains("\\min")
                || inside.contains("\\max")
                || inside.contains("\\inf")
                || inside.contains("\\sup")
                || inside.contains("\\nabla")
                || inside.contains("\\sum")
                || inside.contains("\\frac")
                || inside.contains('^')
                || inside.contains('_'))
        {
            return true;
        }
        rest = &after[end + 1..];
    }
    false
}

fn has_quantitative_bounds_prose(text: &str) -> bool {
    let lower = text.to_lowercase();
    let units = [
        "gb", "mb", "tb/s", "gb/s", "gflops", "tflops", "ms", "μs", "ns", "o(", "≥", "≤", "!=", "≠",
    ];
    let unit_hits = units.iter().filter(|u| lower.contains(**u)).count();
    let digit_groups = text
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .filter(|s| !s.is_empty() && s.chars().any(|c| c.is_ascii_digit()))
        .count();
    (unit_hits >= 2 && digit_groups >= 2)
        || (digit_groups >= 3
            && (text.contains("下界")
                || text.contains("上界")
                || text.contains("充要")
                || text.contains("必要条件")
                || text.contains("充分条件")
                || text.contains("最优解")
                || lower.contains("lower bound")
                || lower.contains("upper bound")
                || lower.contains("necessary")
                || lower.contains("sufficient")))
}

fn has_argumentative_prose_markers(text: &str) -> bool {
    let markers = [
        "因为", "所以", "因此", "然而", "但是", "前提", "假设", "如果", "那么", "反之", "反例",
        "意味着", "取决于", "核心原因", "之所以", "换言之", "误区", "混淆", "because", "therefore",
        "however", "premise", "assumption", "if ", "implies", "counterexample", "whereas",
    ];
    markers.iter().filter(|m| text.to_lowercase().contains(**m)).count() >= 2
}

fn is_front_or_index_heading(heading: &str) -> bool {
    let trimmed = heading.trim();
    let lower = trimmed.to_lowercase();
    is_non_content_heading(trimmed)
        || matches!(
            trimmed,
            "前言" | "序" | "序言" | "再版前言" | "译者序" | "校订说明" | "使用说明"
        )
        || matches!(lower.as_str(), "preface" | "foreword")
}

impl Book {
    fn resolve_default_coach_anchors(&self, requested: &[String]) -> Result<Vec<String>, ToolError> {
        let mut resolved = Vec::new();
        for lid in requested {
            let trimmed = lid.trim();
            if !trimmed.is_empty() {
                let node = self.node(trimmed)?;
                if node.children.is_empty() {
                    push_unique(&mut resolved, trimmed);
                } else {
                    for child in node.children.iter().take(4) {
                        push_unique(&mut resolved, child);
                    }
                    if resolved.is_empty() {
                        push_unique(&mut resolved, trimmed);
                    }
                }
            }
        }
        if !resolved.is_empty() {
            return Ok(resolved);
        }
        for node in &self.base.lid_nodes {
            if node.children.is_empty() && node.span.end.saturating_sub(node.span.start) >= 80 {
                if let Ok(path) = self.source_heading_path(node) {
                    if path.is_empty() || path.iter().any(|h| is_front_or_index_heading(h)) {
                        continue;
                    }
                }
                if let Ok(text) = self.text_in_source_range(&node.span) {
                    let trimmed_note = text.trim_start_matches(['>', ' ', '*']);
                    if trimmed_note.starts_with("校订说明") || trimmed_note.starts_with("版权声明") {
                        continue;
                    }
                    let stripped = strip_markdown_links_and_toc(&text);
                    if stripped.chars().filter(|c| !c.is_whitespace()).count() < 60 {
                        continue;
                    }
                }
                push_unique(&mut resolved, &node.lid);
                if resolved.len() >= 3 {
                    break;
                }
            }
        }
        // Fallback if the book has no headings or only short leaves.
        if resolved.is_empty() {
            for node in &self.base.lid_nodes {
                if node.children.is_empty() && node.span.end > node.span.start {
                    if let Ok(path) = self.source_heading_path(node) {
                        if path.last().is_some_and(|h| is_non_content_heading(h)) {
                            continue;
                        }
                    }
                    push_unique(&mut resolved, &node.lid);
                    if resolved.len() >= 3 {
                        break;
                    }
                }
            }
        }
        Ok(resolved)
    }

    pub fn coach_challenge_readiness(
        &self,
        anchor_lids: &[String],
    ) -> Result<CoachChallengeReadiness, ToolError> {
        let source_id = self.base.book_id.clone();
        let source_revision = self.source_fingerprint().to_owned();
        let anchors = self.resolve_default_coach_anchors(anchor_lids)?;
        if anchors.is_empty() {
            return Ok(CoachChallengeReadiness {
                source_id,
                source_revision,
                decision: CoachChallengeTrack::Unavailable {
                    reason: "当前位置没有可读取的正文段落，可切换章节或直接带手头真问题交流。".into(),
                },
            });
        }

        let mut heading: Option<String> = None;
        for lid in &anchors {
            if let Ok(node) = self.node(lid) {
                if let Ok(path) = self.source_heading_path(node) {
                    if let Some(last) = path.last() {
                        if is_non_content_heading(last) {
                            return Ok(CoachChallengeReadiness {
                                source_id,
                                source_revision,
                                decision: CoachChallengeTrack::Unavailable {
                                    reason: format!(
                                        "「{last}」属于导航或索引片段，不包含可检验的推导或论证主张；请打开具体章节或带手头真问题过招。"
                                    ),
                                },
                            });
                        }
                        if heading.is_none() {
                            heading = Some(last.clone());
                        }
                    }
                }
            }
        }

        let evidence = self.teach_back_evidence(&anchors)?;
        let ranges: Vec<Span> = evidence
            .passages
            .iter()
            .map(|p| p.source_range_utf16.clone())
            .collect();
        let combined_text: String = evidence
            .passages
            .iter()
            .map(|p| p.text.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let stripped = strip_markdown_links_and_toc(&combined_text);
        let substantive_chars = stripped
            .chars()
            .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '*' | '#' | '|' | '>' | '·'))
            .count();

        let passage_lids: HashSet<&str> = evidence.passages.iter().map(|p| p.lid.as_str()).collect();
        let math_items = self.math_reading_context(&ranges);
        let formula_hits = self
            .formula_semantics
            .iter()
            .filter(|f| passage_lids.contains(f.formula_lid.as_str()))
            .count();

        let is_quantitative = !math_items.is_empty()
            || formula_hits > 0
            || has_latex_or_symbolic_relation(&combined_text)
            || has_quantitative_bounds_prose(&combined_text);

        if is_quantitative && substantive_chars >= 30 {
            let mut cues = Vec::new();
            for item in math_items.iter().take(3) {
                if let Some(label) = &item.item.label {
                    push_unique(&mut cues, label);
                }
            }
            for claim in evidence.claims.iter().take(4) {
                if cues.len() >= 4 {
                    break;
                }
                push_unique(&mut cues, &claim.name);
            }
            return Ok(CoachChallengeReadiness {
                source_id,
                source_revision,
                decision: CoachChallengeTrack::QuantitativeChallenge {
                    anchor_lids: evidence.anchor_lids,
                    heading,
                    summary_cues: cues,
                },
            });
        }

        let has_directed_argument_edges = evidence.edges.iter().any(|e| {
            matches!(
                e.relation_type.as_str(),
                "causes"
                    | "requires"
                    | "contrasts"
                    | "rebuts"
                    | "supports"
                    | "builds_on"
                    | "explains"
                    | "depends_on"
            )
        });
        let has_discourse_argument = evidence.discourse.iter().any(|d| {
            !d.relations.is_empty()
                || matches!(
                    d.mode.as_str(),
                    "argumentative" | "explanatory" | "analytical" | "comparative"
                )
                || matches!(
                    d.local_function.as_deref(),
                    Some("claim" | "argument" | "explanation" | "counterargument" | "rebuttal" | "comparison" | "summary")
                )
        });
        let has_propositional_claims = !evidence.claims.is_empty();

        if substantive_chars >= 80
            && (has_propositional_claims
                || has_directed_argument_edges
                || has_discourse_argument
                || (substantive_chars >= 120 && has_argumentative_prose_markers(&stripped)))
        {
            let mut cues = Vec::new();
            for claim in evidence.claims.iter().take(4) {
                push_unique(&mut cues, &claim.name);
            }
            for d in evidence.discourse.iter().take(3) {
                if cues.len() >= 4 {
                    break;
                }
                if let Some(summary) = &d.local_summary {
                    push_unique(&mut cues, summary);
                }
            }
            return Ok(CoachChallengeReadiness {
                source_id,
                source_revision,
                decision: CoachChallengeTrack::ArgumentationArena {
                    anchor_lids: evidence.anchor_lids,
                    heading,
                    summary_cues: cues,
                },
            });
        }

        Ok(CoachChallengeReadiness {
            source_id,
            source_revision,
            decision: CoachChallengeTrack::Unavailable {
                reason: "本节偏重目录索引或纯感性片段，不含可证伪的定量约束或论证链；可直接带手头真问题过招，或切回「答疑」伴读。".into(),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base_schema::{
        Direction, EdgeScope, GraphEdge, GraphNode, GraphNodeType, LidNode, NodeKind, ReadOnlyBase,
    };

    fn single_section_book(heading: &str, body: &str, claims: &[&str]) -> Book {
        let heading_line = format!("## {heading}");
        let full = format!("{heading_line}\n{body}");
        let h_len = heading_line.encode_utf16().count();
        let total = full.encode_utf16().count();
        let graph_nodes: Vec<GraphNode> = claims
            .iter()
            .enumerate()
            .map(|(idx, text)| GraphNode {
                identity: None,
                evidence: vec![],
                id: format!("claim:1.1:c{idx}"),
                name: (*text).into(),
                node_type: GraphNodeType::Claim,
                source_lid: Some("1.1".into()),
                occurrences: vec![],
            })
            .collect();
        let graph_edges = if graph_nodes.len() >= 2 {
            vec![GraphEdge {
                evidence: vec![],
                source: "claim:1.1:c0".into(),
                target: "claim:1.1:c1".into(),
                edge_type: "supports".into(),
                direction: Direction::Directed,
                scope: EdgeScope::Local,
                weight: 0.9,
            }]
        } else {
            vec![]
        };
        let base = ReadOnlyBase {
            book_id: "sample".into(),
            lid_nodes: vec![
                LidNode {
                    lid: "1".into(),
                    path: vec![1],
                    kind: NodeKind::Section,
                    children: vec!["1.1".into()],
                    span: Span { start: 0, end: total },
                },
                LidNode {
                    lid: "1.1".into(),
                    path: vec![1, 1],
                    kind: NodeKind::Paragraph,
                    children: vec![],
                    span: Span {
                        start: h_len + 1,
                        end: total,
                    },
                },
            ],
            graph_nodes,
            graph_edges,
        };
        Book::new(base, &full)
    }

    #[test]
    fn routes_quantitative_argumentation_and_unavailable_passages_deterministically() {
        let quant = single_section_book(
            "KKT 最优性条件",
            "对于约束优化 $\\min_{x} f(x)$ 满足 $g_i(x) \\ge 0$，若 $x^*$ 满足 LICQ，则存在乘子 $\\lambda \\ge 0$ 使梯度为零。",
            &["LICQ 保证局部极小点存在 KKT 乘子"],
        );
        let q_res = quant.coach_challenge_readiness(&["1.1".into()]).unwrap();
        assert!(matches!(
            q_res.decision,
            CoachChallengeTrack::QuantitativeChallenge { .. }
        ));

        let arena = single_section_book(
            "一万小时与反馈体系",
            "很多人以为只要每天重复踢球凑够一万小时就能成为巨星，但是如果缺乏将动作拆解、跳出舒适区以及针对失误即时纠偏的反馈机制，单纯堆砌时长只会在原地重复错误习惯，因此刻意的外部反馈比盲目努力更关键。",
            &[
                "单纯堆时长无法带来专家表现",
                "跳出舒适区与即时反馈是刻意练习成立的前提",
            ],
        );
        let a_res = arena.coach_challenge_readiness(&["1.1".into()]).unwrap();
        assert!(matches!(
            a_res.decision,
            CoachChallengeTrack::ArgumentationArena { .. }
        ));

        let toc = single_section_book(
            "目录",
            "- [第 1 章 简介](#c1)\n- [第 2 章 基础](#c2)\n- [第 3 章 建模](#c3)",
            &[],
        );
        let t_res = toc.coach_challenge_readiness(&["1.1".into()]).unwrap();
        assert!(matches!(t_res.decision, CoachChallengeTrack::Unavailable { .. }));

        let lyric = single_section_book("秋日偶记", "山色空蒙雨亦奇，微风拂过湖面，落叶飘零。", &[]);
        let l_res = lyric.coach_challenge_readiness(&["1.1".into()]).unwrap();
        assert!(matches!(l_res.decision, CoachChallengeTrack::Unavailable { .. }));
    }

    #[test]
    #[ignore = "requires local .understand-book workspaces"]
    fn local_workspace_books_route_optimization_ai_infra_and_wealth_correctly() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.understand-book");
        let ai = Book::load(root.join("ai-infra-book-complete").to_str().unwrap()).unwrap();
        let ai_ready = ai.coach_challenge_readiness(&["3.6.3.14".into()]).unwrap();
        assert!(matches!(
            ai_ready.decision,
            CoachChallengeTrack::QuantitativeChallenge { .. }
        ));

        let wealth = Book::load(
            root.join("justin-sun-z-library-sk-1lib-sk-z-lib-sk")
                .to_str()
                .unwrap(),
        )
        .unwrap();
        let wealth_ready = wealth.coach_challenge_readiness(&["40.2".into()]).unwrap();
        assert!(matches!(
            wealth_ready.decision,
            CoachChallengeTrack::ArgumentationArena { .. }
        ));

        let opt = Book::load(
            root.join("optimization-modeling-algorithms-theory")
                .to_str()
                .unwrap(),
        )
        .unwrap();
        let opt_ready = opt.coach_challenge_readiness(&[]).unwrap();
        assert!(matches!(
            opt_ready.decision,
            CoachChallengeTrack::QuantitativeChallenge { .. }
                | CoachChallengeTrack::ArgumentationArena { .. }
        ));
    }
}
