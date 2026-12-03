use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use base_schema::{NodeKind, Span};
use read_tools::{Book, ManifestNode};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Serialize)]
pub(crate) struct Entry {
    lid: String,
    kind: NodeKind,
    title: String,
    depth: usize,
    span: Span,
}

pub(crate) struct Navigation {
    pub entries: Vec<Entry>,
    pub projected: bool,
    pub raw: Option<Vec<Entry>>,
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn manual(value: &Value, nodes: &HashMap<&str, &ManifestNode>) -> Option<Vec<Entry>> {
    let entries = value["entries"].as_array()?;
    if entries.is_empty() {
        return None;
    }
    let end = nodes.values().map(|node| node.span.end).max()?;
    let mut result: Vec<Entry> = Vec::new();
    for entry in entries {
        let lid = entry["lid"].as_str()?;
        let title = entry["title"].as_str()?.trim();
        let node = nodes.get(lid)?;
        if title.is_empty() || !node.children.is_empty() {
            return None;
        }
        if let Some(previous) = result.last_mut() {
            if previous.span.start >= node.span.start {
                return None;
            }
            previous.span.end = node.span.start;
        }
        result.push(Entry {
            lid: lid.into(),
            title: title.into(),
            kind: NodeKind::Section,
            depth: 0,
            span: Span {
                start: node.span.start,
                end,
            },
        });
    }
    Some(result)
}

fn parent(lid: &str) -> &str {
    lid.rsplit_once('.').map_or("", |(parent, _)| parent)
}

fn slide_title(title: &str) -> &str {
    let title = title.trim();
    for (open, close) in [('(', ')'), ('（', '）')] {
        if let Some((base, suffix)) = title.strip_suffix(close).and_then(|s| s.rsplit_once(open)) {
            let suffix = suffix.trim();
            if !base.trim().is_empty()
                && (suffix == "续"
                    || (!suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())))
            {
                return base.trim_end();
            }
        }
    }
    title
}

fn placeholder(title: &str) -> bool {
    matches!(
        title,
        "内容" | "本节内容" | "目录" | "小结" | "总结" | "思考题"
    ) || title
        .strip_prefix('例')
        .is_some_and(|n| !n.trim().is_empty() && n.trim().bytes().all(|b| b.is_ascii_digit()))
}

fn page_range(text: &str) -> Option<(u32, u32)> {
    let text = text
        .trim()
        .trim_matches('*')
        .trim()
        .strip_prefix("PDF")?
        .trim()
        .strip_prefix('第')?
        .trim()
        .strip_suffix('页')?
        .trim();
    let (a, b) = text.split_once(['–', '—', '-'])?;
    let (start, end) = (a.trim().parse().ok()?, b.trim().parse().ok()?);
    (start > 0 && end >= start).then_some((start, end))
}

/// A Markdown lecture begins with a heading leaf followed by a standalone page-range paragraph.
fn lecture_range(
    book: &Book,
    node: &ManifestNode,
    nodes: &HashMap<&str, &ManifestNode>,
) -> Option<(u32, u32)> {
    let marker = nodes.get(node.children.get(1)?.as_str())?;
    if marker.kind != NodeKind::Paragraph
        || !marker.children.is_empty()
        || marker.span.end - marker.span.start > 100
    {
        return None;
    }
    page_range(&book.text(&marker.lid, None).ok()?)
}

fn markdown_lectures<'a>(
    book: &Book,
    raw: &'a [Entry],
    siblings: &HashMap<&str, Vec<usize>>,
    nodes: &HashMap<&str, &ManifestNode>,
) -> HashSet<&'a str> {
    let mut lectures = HashSet::new();
    for group in siblings.values() {
        let mut run = Vec::new();
        let mut next = None;
        let retain = |run: &[usize], lectures: &mut HashSet<&'a str>| {
            if run.len() >= 2
                && run.iter().any(|&i| {
                    siblings.get(raw[i].lid.as_str()).is_some_and(|slides| {
                        slides.windows(2).any(|pair| {
                            slide_title(&raw[pair[0]].title) == slide_title(&raw[pair[1]].title)
                        })
                    })
                })
            {
                lectures.extend(run.iter().map(|&i| raw[i].lid.as_str()));
            }
        };
        for &index in group {
            let range = lecture_range(book, nodes[raw[index].lid.as_str()], nodes);
            if range.is_none() || range.map(|r| r.0) != next {
                retain(&run, &mut lectures);
                run.clear();
            }
            if let Some((_, end)) = range {
                run.push(index);
                next = end.checked_add(1);
            } else {
                next = None;
            }
        }
        retain(&run, &mut lectures);
    }
    lectures
}

/// PDF-native slide import writes one anonymous section. Its source map retains
/// the individual pages and canonical leaf anchors without changing the text tree.
fn slide_pages(
    directory: &Path,
    book: &Book,
    nodes: &HashMap<&str, &ManifestNode>,
) -> Option<Vec<Entry>> {
    #[derive(Deserialize)]
    struct PageRegion {
        #[serde(rename = "pageIndex")]
        index: usize,
    }
    #[derive(Deserialize)]
    struct Binding {
        lid: String,
        primary_region: Option<PageRegion>,
    }
    #[derive(Deserialize)]
    struct SourceMap {
        entries: Vec<Binding>,
    }
    let file = std::fs::File::open(directory.join("pdf_source_map.json")).ok()?;
    let map: SourceMap = serde_json::from_reader(std::io::BufReader::new(file)).ok()?;
    let mut pages: Vec<Entry> = Vec::new();
    let mut previous = None;
    for entry in map.entries {
        let Some(region) = entry.primary_region else {
            continue;
        };
        let node = nodes.get(entry.lid.as_str())?;
        if previous == Some(region.index) {
            pages.last_mut()?.span.end = node.span.end;
            continue;
        }
        let opening = book.text_page(&entry.lid, None, None).ok()?;
        let title = opening
            .text
            .lines()
            .find(|line| !line.trim().is_empty())?
            .trim();
        pages.push(Entry {
            lid: entry.lid,
            title: title.into(),
            kind: NodeKind::Section,
            depth: 0,
            span: node.span.clone(),
        });
        previous = Some(region.index);
    }
    (!pages.is_empty()).then_some(pages)
}

pub(crate) fn navigation(directory: &Path, book: &Book, tree: &[ManifestNode]) -> Navigation {
    let nodes: HashMap<_, _> = tree.iter().map(|node| (node.lid.as_str(), node)).collect();
    let mut raw: Vec<_> = tree
        .iter()
        .filter(|n| {
            n.title.is_some()
                || !n.children.is_empty()
                || matches!(n.kind, NodeKind::Section | NodeKind::Chapter)
        })
        .map(|node| {
            let title = node
                .title
                .as_deref()
                .unwrap_or("")
                .trim()
                .trim_start_matches('#')
                .trim();
            Entry {
                lid: node.lid.clone(),
                title: if title.is_empty() {
                    node.lid.clone()
                } else {
                    title.into()
                },
                kind: node.kind.clone(),
                span: node.span.clone(),
                depth: node.lid.matches('.').count(),
            }
        })
        .collect();
    raw.sort_by_key(|node| (node.span.start, node.depth));

    let sealed = read_json(&directory.join("reader_outline.json"));
    let manual_entries = read_json(&directory.with_extension("outline.json"))
        .as_ref()
        .and_then(|value| manual(value, &nodes))
        .or_else(|| sealed.as_ref().and_then(|value| manual(value, &nodes)));
    if let Some(entries) = manual_entries {
        return Navigation {
            entries,
            projected: true,
            raw: Some(raw),
        };
    }
    let direct = sealed.is_some_and(|doc| doc["page_unit"] == "slide")
        || read_json(&directory.join("document_import.json"))
            .is_some_and(|doc| doc["page_unit"] == "slide");
    let page_outline = direct && raw.len() == 1 && !nodes[raw[0].lid.as_str()].children.is_empty();
    let pages = if page_outline {
        slide_pages(directory, book, &nodes)
    } else {
        None
    };
    let mapped_pages = pages.is_some();
    if let Some(pages) = pages {
        raw = pages;
    }
    let markdown = !direct
        && read_json(&directory.join("source_manifest.json"))
            .is_some_and(|doc| doc["canonical_source"]["kind"] == "markdown");
    if !direct && !markdown {
        return Navigation {
            entries: raw,
            projected: mapped_pages,
            raw: None,
        };
    }

    let mut siblings: HashMap<&str, Vec<usize>> = HashMap::new();
    for (index, node) in raw.iter().enumerate() {
        siblings.entry(parent(&node.lid)).or_default().push(index);
    }
    let lectures = if markdown {
        markdown_lectures(book, &raw, &siblings, &nodes)
    } else {
        HashSet::new()
    };
    let mut edits = HashMap::new();
    let mut hidden = HashSet::new();
    for (parent_lid, group) in &siblings {
        let ancestor = std::iter::successors(Some(*parent_lid), |lid| {
            lid.rsplit_once('.').map(|(prefix, _)| prefix)
        });
        if !direct && !ancestor.into_iter().any(|lid| lectures.contains(lid)) {
            continue;
        }
        let mut group_start = 0;
        while group_start < group.len() {
            let first = group[group_start];
            let title = slide_title(&raw[first].title);
            let mut end = group_start + 1;
            while end < group.len() && slide_title(&raw[group[end]].title) == title {
                end += 1;
            }
            let members = &group[group_start..end];
            if placeholder(title)
                && members
                    .iter()
                    .all(|&index| !siblings.contains_key(raw[index].lid.as_str()))
            {
                hidden.extend(members.iter().copied());
            } else if members.len() > 1 {
                let mut merged = raw[first].clone();
                merged.title = title.to_owned();
                merged.span.end = raw[group[end - 1]].span.end;
                edits.insert(first, merged);
                hidden.extend(members[1..].iter().copied());
            }
            group_start = end;
        }
    }
    if hidden.is_empty() {
        return Navigation {
            entries: raw,
            projected: mapped_pages,
            raw: None,
        };
    }
    let entries = raw
        .iter()
        .enumerate()
        .filter(|(i, _)| !hidden.contains(i))
        .map(|(i, node)| edits.remove(&i).unwrap_or_else(|| node.clone()))
        .collect();
    Navigation {
        entries,
        projected: true,
        raw: Some(raw),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base_schema::{LidNode, ReadOnlyBase};
    use serde_json::json;

    fn sample(titles: &[&str]) -> Book {
        let mut source = String::new();
        let mut lids = vec![];
        for (index, title) in titles.iter().enumerate() {
            let number = index as u32 + 1;
            let lid = number.to_string();
            let start = source.encode_utf16().count();
            source.push_str(&format!("## {title}\n正文😀\n"));
            let span = Span {
                start,
                end: source.encode_utf16().count(),
            };
            lids.push(LidNode {
                lid: lid.clone(),
                path: vec![number],
                kind: NodeKind::Section,
                span: span.clone(),
                children: vec![format!("{lid}.1")],
            });
            lids.push(LidNode {
                lid: format!("{lid}.1"),
                path: vec![number, 1],
                kind: NodeKind::Paragraph,
                span,
                children: vec![],
            });
        }
        Book::new(
            ReadOnlyBase {
                book_id: "slides".into(),
                lid_nodes: lids,
                graph_nodes: vec![],
                graph_edges: vec![],
            },
            &source,
        )
    }

    #[test]
    fn group_siblings_before_filtering_and_keep_specific_examples() {
        let directory = tempfile::tempdir().unwrap();
        let book = sample(&[
            "频数表",
            "例2 某市男童身高",
            "频数表 (1)",
            "频数表（续）",
            "例3",
            "频数表",
        ]);
        let tree = book.manifest_tree();
        let native = navigation(directory.path(), &book, &tree);
        assert_eq!(native.entries.len(), 6);
        assert!(native.raw.is_none());
        std::fs::write(
            directory.path().join("document_import.json"),
            r#"{"page_unit":"slide"}"#,
        )
        .unwrap();
        let projected = navigation(directory.path(), &book, &tree);
        assert_eq!(
            projected
                .entries
                .iter()
                .map(|e| e.lid.as_str())
                .collect::<Vec<_>>(),
            ["1", "2", "3", "6"]
        );
        assert_eq!(projected.entries[2].span.end, tree[6].span.end);
        assert_eq!(projected.entries[2].title, "频数表");
        assert_eq!(projected.raw.unwrap()[4].title, "例3");
    }

    #[test]
    fn imported_slides_use_the_anonymous_sections_page_mappings() {
        let dir = tempfile::tempdir().unwrap();
        let text = "目录\n主题一\n主题一（续）\n".to_owned();
        let mut start = 0;
        let mut nodes = vec![];
        for (i, line) in text.lines().enumerate() {
            let end = start + line.encode_utf16().count();
            nodes.push(LidNode {
                lid: format!("1.{}", i + 1),
                path: vec![1, i as u32 + 1],
                kind: NodeKind::Paragraph,
                span: Span { start, end },
                children: vec![],
            });
            start = end + 1;
        }
        nodes.push(LidNode {
            lid: "1".into(),
            path: vec![1],
            kind: NodeKind::Section,
            span: Span {
                start: 0,
                end: start - 1,
            },
            children: nodes.iter().map(|n| n.lid.clone()).collect(),
        });
        let book = Book::new(
            ReadOnlyBase {
                book_id: "slides".into(),
                lid_nodes: nodes,
                graph_nodes: vec![],
                graph_edges: vec![],
            },
            &text,
        );
        std::fs::write(
            dir.path().join("document_import.json"),
            r#"{"page_unit":"slide"}"#,
        )
        .unwrap();
        let entries: Vec<_> = (0..3)
            .map(|i| json!({"lid":format!("1.{}",i+1),"primary_region":{"pageIndex":i}}))
            .collect();
        std::fs::write(
            dir.path().join("pdf_source_map.json"),
            json!({"entries":entries}).to_string(),
        )
        .unwrap();
        let nav = navigation(dir.path(), &book, &book.manifest_tree());
        let raw = nav.raw.unwrap();
        assert_eq!(raw.len(), 3);
        assert_eq!(nav.entries.len(), 1);
        assert_eq!(nav.entries[0].lid, "1.2");
        assert_eq!(nav.entries[0].span.end, raw[2].span.end);
    }

    #[test]
    fn manual_leaf_anchors_take_precedence_and_invalid_entries_fall_back() {
        let root = tempfile::tempdir().unwrap();
        let directory = root.path().join("book");
        let book = sample(&["频数表", "频数表", "小结"]);
        let tree = book.manifest_tree();
        std::fs::create_dir(&directory).unwrap();
        std::fs::write(
            directory.join("document_import.json"),
            r#"{"page_unit":"slide"}"#,
        )
        .unwrap();
        let sidecar = directory.with_extension("outline.json");
        for bad in [
            json!(["99", "2.1"]),
            json!(["2.1", "1.1"]),
            json!(["1", "2"]),
        ] {
            let entries: Vec<_> = bad
                .as_array()
                .unwrap()
                .iter()
                .map(|lid| json!({"lid":lid,"title":"标题"}))
                .collect();
            std::fs::write(&sidecar, json!({"entries":entries}).to_string()).unwrap();
            assert_eq!(
                navigation(&directory, &book, &tree).entries[0].title,
                "频数表"
            );
        }
        std::fs::write(
            sidecar,
            json!({"entries":[{"lid":"1.1","title":"引言"},{"lid":"3.1","title":"第一章"}]})
                .to_string(),
        )
        .unwrap();
        let manual = navigation(&directory, &book, &tree);
        assert_eq!(manual.entries[0].span.end, tree[4].span.start);
        assert_eq!(manual.entries[1].lid, "3.1");
        assert_eq!(manual.entries[1].span.end, tree[4].span.end);
    }

    /// Runs against the local acceptance materials named in slice 3.3.
    #[test]
    #[ignore = "requires the Fudan, D2L and Logic of Failure library workspaces"]
    fn course_library_acceptance() {
        let root = std::path::PathBuf::from(
            std::env::var_os("UNDERSTAND_BOOK_OUTLINE_TEST_LIBRARY")
                .expect("set acceptance library directory"),
        );
        for name in [
            "fudan-stat-calibrated",
            "d2l-pytorch-20200313",
            "logic-of-failure",
        ] {
            let dir = root.join(name);
            let book = Book::load(dir.to_str().unwrap()).unwrap();
            let tree = book.manifest_tree();
            let nav = navigation(&dir, &book, &tree);
            let (anchor, canonical) = match name {
                "fudan-stat-calibrated" => {
                    let raw = nav.raw.as_ref().unwrap();
                    for (first, last) in [
                        ("1.2.16", "1.2.18"),
                        ("1.2.28", "1.2.31"),
                        ("1.3.9", "1.3.10"),
                    ] {
                        let merged = nav.entries.iter().find(|x| x.lid == first).unwrap();
                        assert_eq!(
                            merged.span.end,
                            raw.iter().find(|x| x.lid == last).unwrap().span.end
                        );
                        assert!(!nav.entries.iter().any(|x| x.lid == last));
                    }
                    assert!(nav
                        .entries
                        .iter()
                        .any(|x| x.lid == "1.3.7" && x.title == "频数表"));
                    assert!(nav
                        .entries
                        .iter()
                        .any(|x| x.lid == "1.3.8" && x.title.starts_with("例2")));
                    assert!(raw.iter().any(|x| x.title == "例3"));
                    assert!(!nav.entries.iter().any(|x| x.title == "例3"));
                    ("1.2.18.1", "1.2.16")
                }
                "d2l-pytorch-20200313" => {
                    assert!(nav.raw.is_none());
                    for lid in ["9", "10"] {
                        assert!(nav
                            .entries
                            .iter()
                            .any(|x| x.lid == lid && x.title.contains("环境配置")));
                    }
                    ("10", "10")
                }
                _ => {
                    assert!(nav.entries[0].title.starts_with("引言"));
                    ("1.120", "1.114")
                }
            };
            let evidence = crate::EvidenceRange {
                start_lid: anchor.into(),
                end_lid: anchor.into(),
                ranges: vec![],
            };
            let window = crate::board_api::text_source_window(
                &book,
                &dir,
                "citation",
                &evidence,
                None,
                &json!({}),
            )
            .unwrap();
            assert_eq!(window["outline"], json!(nav.entries));
            let leaf = window["segments"]
                .as_array()
                .unwrap()
                .iter()
                .find(|l| l["lid"] == window["focus_lid"])
                .unwrap();
            let offset = leaf["start"].as_u64().unwrap() as usize;
            let heading = nav
                .entries
                .iter()
                .filter(|e| e.span.start <= offset && offset < e.span.end)
                .max_by_key(|e| e.depth)
                .unwrap();
            assert_eq!(heading.lid, canonical);
        }
    }
}
