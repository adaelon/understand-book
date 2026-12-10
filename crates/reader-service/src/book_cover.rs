use std::path::{Component, Path};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CoverDescriptor {
    pub kind: &'static str,
    pub url: String,
}

fn image_path(value: &Value, directory: &Path) -> Option<String> {
    let path = value.as_str()?;
    if !path.starts_with("assets/") || path.contains(['\\', ':'])
        || Path::new(path).components().any(|c| !matches!(c, Component::Normal(_)))
        || !crate::mime_for_asset(Path::new(path)).starts_with("image/")
        || !directory.join(path).is_file() {
        return None;
    }
    Some(path.into())
}

pub(crate) fn image(directory: &Path) -> Option<String> {
    if read_tools::ubk::is_ubk_path(directory) {
        return read_tools::ubk::inspect_ubk(directory)
            .ok()
            .and_then(|summary| summary.cover_stored_path);
    }
    let manifest: Value = serde_json::from_slice(&std::fs::read(directory.join("asset_manifest.json")).ok()?).ok()?;
    if let Some(path) = image_path(&manifest["cover"]["stored_path"], directory) { return Some(path); }
    // Existing bundles already contain some EPUB covers as ordinary image assets.
    // Only explicitly named covers qualify; a chapter's first figure does not.
    manifest["images"].as_array()?.iter().find_map(|entry| {
        if entry["status"] != "available" || entry["source"] != "epub" { return None; }
        let alt = entry["alt"].as_str().unwrap_or("").trim().to_lowercase();
        let src = entry["original_src"].as_str().unwrap_or("").to_lowercase();
        let stem = Path::new(src.split(['?', '#']).next().unwrap_or("")).file_stem()?.to_str()?;
        if matches!(alt.as_str(), "cover" | "front cover" | "封面") || matches!(stem, "cover" | "frontcover" | "front-cover") {
            image_path(&entry["stored_path"], directory)
        } else { None }
    })
}

pub(crate) fn local(directory: &Path) -> Option<CoverDescriptor> {
    let kind = if read_tools::ubk::is_ubk_path(directory) {
        let summary = read_tools::ubk::inspect_ubk(directory).ok()?;
        if summary.cover_stored_path.is_some() {
            "image"
        } else if summary.has_original_pdf {
            "pdf"
        } else {
            return None;
        }
    } else if image(directory).is_some() { "image" }
        else if crate::original_pdf_path(directory).ok().is_some_and(|p| p.is_file()) { "pdf" }
        else { return None; };
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("dir", &crate::path_string(directory)).finish();
    Some(CoverDescriptor { kind, url: format!("/api/book/library/cover?{query}") })
}

pub(crate) fn video_frame(manifest: &crate::published_library::PublicationManifest) -> Option<&str> {
    if manifest.capabilities["video"] != true { return None; }
    manifest.files.keys().find(|path| path.starts_with("video-enrichments/")
        && (path.contains("/frames/") || path.ends_with("/frame.png")) && path.ends_with(".png"))
        .map(String::as_str)
}

pub fn published(directory: &Path, manifest: &crate::published_library::PublicationManifest) -> Option<CoverDescriptor> {
    if let Some(path) = image(directory).filter(|p| manifest.files.contains_key(p)) {
        return Some(CoverDescriptor { kind: "image", url: manifest.reference.url(&path) });
    }
    // Reuse an admitted course frame; listing a workspace never decodes video.
    if video_frame(manifest).is_some() {
        return Some(CoverDescriptor { kind: "image", url: manifest.reference.url("video/cover") });
    }
    manifest.files.contains_key("original.pdf").then(|| CoverDescriptor {
        kind: "pdf", url: manifest.reference.url("pdf/original"),
    })
}

fn is_authorized_library_book_dir(library_root: &Path, requested: &str) -> bool {
    let candidate = Path::new(requested);
    let is_ubk = read_tools::ubk::is_ubk_path(candidate);
    if !is_ubk && !candidate.is_dir() {
        return false;
    }
    let has_entry = is_ubk
        || candidate.join("base.json").is_file()
        || crate::read_workbench_input_manifest(candidate).ok().flatten().is_some();
    if !has_entry {
        return false;
    }
    if candidate.parent() == Some(library_root) {
        return true;
    }
    if let (Ok(canon_cand), Ok(canon_root)) = (candidate.canonicalize(), library_root.canonicalize()) {
        if canon_cand.parent() == Some(canon_root.as_path()) {
            return true;
        }
    }
    crate::read_library_registry(library_root)
        .workspaces
        .iter()
        .any(|entry| {
            entry == requested
                || Path::new(entry) == candidate
                || (Path::new(entry).canonicalize().ok() == candidate.canonicalize().ok()
                    && candidate.canonicalize().is_ok())
        })
}

pub(crate) fn route_local_for_root(library_root: &Path, url: &str) -> Option<crate::BinaryReply> {
    let (path, query) = crate::parse_query(url);
    if path != "/book/library/cover" { return None; }
    if let Some(requested) = query.get("dir").filter(|dir| is_authorized_library_book_dir(library_root, dir)) {
        let directory = Path::new(requested);
        if let Some(image) = image(directory) {
            return crate::route_book_asset_file(directory, &format!("/book/{image}"));
        }
        if read_tools::ubk::is_ubk_path(directory) {
            if read_tools::ubk::inspect_ubk(directory).is_ok_and(|s| s.has_original_pdf) {
                return Some(crate::route_original_pdf_file(directory));
            }
        } else if crate::original_pdf_path(directory).is_ok() { return Some(crate::route_original_pdf_file(directory)); }
    }
    Some(crate::BinaryReply { status: 404, content_type: "text/plain; charset=utf-8".into(), body: b"cover not found".to_vec() })
}

#[allow(dead_code)]
pub(crate) fn route_local(state: &crate::AppState, url: &str) -> Option<crate::BinaryReply> {
    route_local_for_root(&crate::state_library_root(state), url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn book_cover_prefers_declared_image_and_recognizes_existing_epub_cover() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("assets")).unwrap();
        std::fs::write(root.path().join("assets/cover.png"), b"image").unwrap();
        let entry = json!({"source":"epub", "status":"available", "original_src":"Images/cover.jpg", "stored_path":"assets/cover.png"});
        std::fs::write(root.path().join("asset_manifest.json"), json!({"images":[entry]}).to_string()).unwrap();
        assert_eq!(image(root.path()).as_deref(), Some("assets/cover.png"));
        std::fs::write(root.path().join("asset_manifest.json"), json!({"images":[{"source":"epub", "status":"available", "original_src":"figure.png", "stored_path":"assets/cover.png"}]}).to_string()).unwrap();
        assert!(image(root.path()).is_none());
        std::fs::write(root.path().join("asset_manifest.json"), json!({"cover":{"stored_path":"assets/cover.png"}}).to_string()).unwrap();
        assert_eq!(local(root.path()).unwrap().kind, "image");
    }
}
