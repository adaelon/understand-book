use super::{Book, EvidenceRange, NodeKind, Span};

/// Title and publication statements precede the body in the canonical source.
pub(super) fn spoken_front_matter(source: &str) -> bool {
    source
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .take(6)
        .enumerate()
        .any(|(index, line)| {
            let line = line.trim_start_matches('#').trim();
            if line.chars().nth(100).is_some() {
                return false;
            }
            let publication_note = [
                "出版说明",
                "编者按",
                "本书是",
                "本书为",
                "本书整理自",
                "本书收录",
            ]
            .iter()
            .any(|prefix| line.starts_with(prefix));
            if index > 1 && !publication_note {
                return false;
            }
            let heading = line
                .split(['（', '(', '｜', '|'])
                .next()
                .unwrap_or(line)
                .trim()
                .trim_end_matches(['。', '.']);
            let lower = heading.to_ascii_lowercase();
            [
                "播客文字稿",
                "播客文字稿全集",
                "访谈文字稿",
                "访谈实录",
                "口述实录",
                "演讲实录",
                "讲座实录",
                "对谈实录",
            ]
            .iter()
            .any(|form| heading.ends_with(form) || (publication_note && heading.contains(form)))
                || [
                    "podcast transcript",
                    "interview transcript",
                    "oral history transcript",
                    "lecture transcript",
                ]
                .iter()
                .any(|suffix| lower.ends_with(suffix))
        })
}

#[cfg(test)]
mod tests {
    use super::spoken_front_matter;

    #[test]
    fn spoken_signal_comes_from_title_or_publication_statement() {
        assert!(spoken_front_matter(
            "财富自由革命之路\n\n孙宇晨播客文字稿全集（全 145 期）\n\n孙宇晨"
        ));
        assert!(spoken_front_matter(
            "故乡记事\n作者\n出版说明：本书整理自三十篇访谈实录。"
        ));
        assert!(!spoken_front_matter(
            "录音技术\n编者\n上一章推荐了一份访谈实录"
        ));
        assert!(!spoken_front_matter("怎样制作播客文字稿？\n第一章"));
    }
}

impl Book {
    pub fn has_spoken_front_matter(&self) -> bool {
        self.spoken_front_matter
    }

    /// Match the actual selection or delivered page against formal source structure.
    pub fn is_rigorous_passage(&self, evidence: &EvidenceRange) -> bool {
        if evidence.ranges.is_empty() {
            let (Some(start), Some(end)) = (
                self.source_span(&evidence.start_lid),
                self.source_span(&evidence.end_lid),
            ) else {
                return false;
            };
            self.rigorous_span(&Span {
                start: start.start,
                end: end.end,
            })
        } else {
            evidence.ranges.iter().any(|selected| {
                self.source_span(&selected.lid).is_some_and(|node| {
                    self.rigorous_span(&Span {
                        start: node.start + selected.range.start as usize,
                        end: node.start + selected.range.end as usize,
                    })
                })
            })
        }
    }

    fn rigorous_span(&self, span: &Span) -> bool {
        let overlaps = |other: &Span| span.start < other.end && other.start < span.end;
        if self
            .math_structure
            .iter()
            .flat_map(|index| &index.items)
            .any(|item| {
                item.evidence_lids
                    .iter()
                    .any(|lid| self.source_span(lid).is_some_and(overlaps))
            })
            || self
                .base
                .lid_nodes
                .iter()
                .any(|node| node.kind == NodeKind::Formula && overlaps(&node.span))
        {
            return true;
        }
        let Some(units) = self.source_u16.get(span.start..span.end) else {
            return false;
        };
        String::from_utf16_lossy(units).lines().any(|line| {
            let heading = line.trim_start_matches(['#', ' ', '\t', '*']).trim_start();
            heading.starts_with("$$")
                || [
                    "定理",
                    "引理",
                    "推论",
                    "命题",
                    "证明",
                    "习题",
                    "估算条件",
                    "公式条件",
                    "Theorem",
                    "Lemma",
                    "Proof",
                    "Exercise",
                ]
                .iter()
                .any(|prefix| {
                    heading
                        .strip_prefix(prefix)
                        .and_then(|tail| tail.chars().next())
                        .is_some_and(|next| {
                            next.is_ascii_digit()
                                || next.is_whitespace()
                                || matches!(next, '.' | '：' | ':' | '。')
                        })
                })
        })
    }
}
