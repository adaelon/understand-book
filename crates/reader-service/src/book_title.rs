use std::{io::Read, path::Path};
use serde_json::Value;

/// Display metadata only; a title never changes a book's identity or publication.
pub fn read(directory: &Path, display_title: Option<&str>) -> Option<String> {
    // Catalog corrections live beside the sealed publication, preserving its
    // content, profile, identity, and existing Reader references.
    if let Some(title) = std::fs::read(directory.with_extension("display.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|value| value["title"].as_str().map(str::trim)
            .filter(|title| !title.is_empty()).map(str::to_owned))
    {
        return Some(title);
    }
    if read_tools::ubk::is_ubk_path(directory) {
        return read_tools::ubk::inspect_ubk(directory)
            .ok()
            .and_then(|summary| summary.title)
            .or_else(|| {
                display_title
                    .map(str::trim)
                    .filter(|title| !title.is_empty())
                    .map(str::to_owned)
            });
    }
    let metadata = std::fs::read(directory.join("paper_metadata.json")).ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    metadata.as_ref().and_then(|value| value["title"]["value"].as_str())
        .map(str::trim).filter(|title| !title.is_empty()).map(str::to_owned)
        .or_else(|| display_title.map(str::trim).filter(|title| !title.is_empty()).map(str::to_owned))
        .or_else(|| {
            let music: Value = serde_json::from_slice(&std::fs::read(directory.join("music_source_manifest.json")).ok()?).ok()?;
            music["title"].as_str().map(str::to_owned)
        })
        .or_else(|| {
            let video: Value = serde_json::from_slice(&std::fs::read(directory.join("video_source_manifest.json")).ok()?).ok()?;
            // Published transcripts have no heading. Keep the imported filename as
            // their display title, including when prepared on a different OS.
            let filename = video["source"]["original_path"].as_str()?.rsplit(['/', '\\']).next()?;
            Path::new(filename).file_stem()?.to_str().map(|title| title.replace('_', " "))
                .filter(|title| !title.trim().is_empty())
        })
        .or_else(|| {
            // The title is at the front of imported Markdown. Listing the library
            // must not load each book's entire source text.
            let mut bytes = Vec::new();
            std::fs::File::open(directory.join("source.txt")).ok()?
                .take(16 * 1024).read_to_end(&mut bytes).ok()?;
            let text = String::from_utf8_lossy(&bytes);
            let heading = text.lines()
                .find_map(|line| line.trim_start_matches('\u{feff}').strip_prefix("# ")
                    .map(|title| {
                        let title = title.trim();
                        let without_closing_hashes = title.trim_end_matches('#');
                        if without_closing_hashes.ends_with(' ') { without_closing_hashes.trim_end() } else { title }
                    })
                    .filter(|title| !title.is_empty()).map(str::to_owned));
            heading.or_else(|| {
                // EPUB title pages are plain text. Prefer the title line when the
                // imported filename confirms it, e.g. "书名 (作者).epub".
                let manifest: Value = serde_json::from_slice(&std::fs::read(directory.join("source_manifest.json")).ok()?).ok()?;
                let source = &manifest["canonical_source"];
                if source["kind"] != "epub" { return None; }
                let path = source["path"].as_str()?;
                // Sealed publications point to their generated text instead of the imported EPUB.
                if path == "source.txt" { return None; }
                let file = path.rsplit(['/', '\\']).next()?;
                let stem = Path::new(file).file_stem()?.to_str()?.trim();
                let opening = text.trim_start_matches('\u{feff}').lines().map(str::trim).find(|line| !line.is_empty());
                let title = opening.filter(|line| stem.strip_prefix(*line)
                    .is_some_and(|rest| rest.is_empty() || rest.starts_with([' ', '(', '（']))).unwrap_or(stem);
                (!title.is_empty()).then(|| title.to_owned())
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_title_overrides_without_changing_publication_files() {
        let root = tempfile::tempdir().unwrap();
        let publication = root.path().join("publication-id");
        std::fs::create_dir(&publication).unwrap();
        std::fs::write(publication.join("source.txt"), "# Original title\nBody").unwrap();
        std::fs::write(publication.with_extension("display.json"),
            r#"{"title":"失败的逻辑：事情因何出错，世间有无妙策"}"#).unwrap();
        assert_eq!(read(&publication, Some("Imported title")).as_deref(),
            Some("失败的逻辑：事情因何出错，世间有无妙策"));
        assert_eq!(std::fs::read_to_string(publication.join("source.txt")).unwrap(), "# Original title\nBody");
        std::fs::write(publication.with_extension("display.json"), r#"{"title":" "}"#).unwrap();
        assert_eq!(read(&publication, None).as_deref(), Some("Original title"));
    }

    #[test]
    fn book_title_uses_metadata_then_import_title_then_source_heading() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        assert_eq!(read(dir, None), None);
        std::fs::write(dir.join("source.txt"), "# 让理解有出处\n\n正文").unwrap();
        assert_eq!(read(dir, None).as_deref(), Some("让理解有出处"));
        assert_eq!(read(dir, Some("导入标题")).as_deref(), Some("导入标题"));
        std::fs::write(dir.join("paper_metadata.json"), r#"{"title":{"value":"  正式论文标题  "}}"#).unwrap();
        assert_eq!(read(dir, Some("导入标题")).as_deref(), Some("正式论文标题"));
        std::fs::write(dir.join("paper_metadata.json"), r#"{"title":{"value":" "}}"#).unwrap();
        assert_eq!(read(dir, Some(" ")).as_deref(), Some("让理解有出处"));
        std::fs::write(dir.join("source.txt"), "# C# ##\n正文").unwrap();
        assert_eq!(read(dir, None).as_deref(), Some("C#"));
    }

    #[test]
    fn epub_catalog_title_uses_the_title_page_when_the_filename_confirms_it() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        std::fs::write(dir.join("source_manifest.json"), serde_json::json!({
            "canonical_source": {"kind":"epub", "path":r"E:\Books\财富自由革命之路 (孙宇晨).epub"}
        }).to_string()).unwrap();
        std::fs::write(dir.join("source.txt"), "财富自由革命之路\n\n目录").unwrap();
        assert_eq!(read(dir, None).as_deref(), Some("财富自由革命之路"));
        std::fs::write(dir.join("source.txt"), "目录\n\n第一章").unwrap();
        assert_eq!(read(dir, None).as_deref(), Some("财富自由革命之路 (孙宇晨)"));
    }

    #[test]
    fn published_epub_truth_filename_leaves_the_existing_catalog_name_available() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        std::fs::write(dir.join("source_manifest.json"), serde_json::json!({
            "canonical_source": {"kind":"epub", "path":"source.txt", "truth_file":"source.txt"}
        }).to_string()).unwrap();
        std::fs::write(dir.join("source.txt"), "目录\n\n第一章").unwrap();
        assert_eq!(read(dir, None), None);
        assert_eq!(read(dir, Some("庄子")).as_deref(), Some("庄子"));
        std::fs::write(dir.join("source.txt"), "# Mastering Rust\n").unwrap();
        assert_eq!(read(dir, None).as_deref(), Some("Mastering Rust"));
    }

    #[test]
    fn video_title_uses_original_filename_without_a_transcript_heading() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("source.txt"), "Today we will discuss tensors.\n").unwrap();
        for path in [r"E:\courses\CS336_Lecture02_PyTorch.mp4", "/courses/CS336_Lecture02_PyTorch.mp4"] {
            std::fs::write(root.path().join("video_source_manifest.json"), serde_json::json!({"source":{"original_path":path}}).to_string()).unwrap();
            assert_eq!(read(root.path(), None).as_deref(), Some("CS336 Lecture02 PyTorch"));
            assert_eq!(read(root.path(), Some("课程第二讲")).as_deref(), Some("课程第二讲"));
        }
    }
}
