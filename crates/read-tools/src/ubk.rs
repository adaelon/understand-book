//! `.ubk` (Understand Book Package, `ubk.v1`) single-file SQLite container `[ADR-0202]`.
//!
//! Combines:
//! - Layer 1: Zero-install self-describing Agent-native relational + `fts5` tables (`agent_guide`,
//!   `book_meta`, `nodes`, `nodes_fts`, `structure_spine`, `structure_throughlines`,
//!   `structure_key_stops`, `formulas`, `formula_parameters`, `discourse`, `concepts`,
//!   `concept_edges`).
//! - Layer 2: Lossless canonical bundle artifacts (`ubk_files`) so `Book::load`, `reader-service`,
//!   Book MCP, and `unpack_ubk` preserve bit-exact parity with directory publications.

use crate::{
    load_paper_minimap_artifacts_from_map, math_structure, parse_book_structure_sidecar,
    parse_formula_semantics_sidecar, parse_paper_lexicon_sidecar, parse_paper_metadata_sidecar,
    Book, BookStructureSidecar, TechnicalLearningDiscourseIndex, TechnicalLearningDiscourseItem,
};
use base_schema::{FormulaSemantics, NodeKind, ReadOnlyBase};
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Write},
    path::{Component, Path},
};

pub const UBK_APPLICATION_ID: i32 = 0x5542_4B31; // ASCII "UBK1"
pub const UBK_USER_VERSION: i32 = 1;
pub const UBK_FORMAT_VERSION: &str = "ubk.v1";

const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// Canonical optional JSON/text artifacts copied into `ubk_files` when present.
const OPTIONAL_BUNDLE_ARTIFACTS: &[&str] = &[
    "transcript_translations.json",
    "video_translation_progress.json",
    "formula_semantics.json",
    "discourse_index.json",
    "math_structure.json",
    "book_structure.json",
    "paper_metadata.json",
    "paper_lexicon.json",
    "source_manifest.json",
    "pdf_source_map.json",
    "pass2_audit.json",
    "alignment_report.json",
    "asset_manifest.json",
    "teaching_readiness.json",
    "formal_objects.json",
    "cognitive_materials.json",
    "profile_sidecar.json",
    "profile_metadata.json",
    "paper_reading_guide.json",
    "inquiry_course.json",
    "reader_outline.json",
    "pdf_selection_map/manifest.json",
    "lid_migration_map.json",
    "incremental_provenance.json",
    "display.json",
];

/// Artifacts excluded in `Lens` mode because they hold copyrighted verbatim source or media.
const LENS_EXCLUDED_ARTIFACTS: &[&str] = &[
    "source.txt",
    "transcript_translations.json",
    "asset_manifest.json",
    "original.pdf",
    "source.epub",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UbkMode {
    Full,
    Lens,
}

impl UbkMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Lens => "lens",
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "full" => Ok(Self::Full),
            "lens" => Ok(Self::Lens),
            other => Err(format!("未知 .ubk 模式 `{other}`(支持 full | lens)")),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PackUbkOptions {
    pub mode: UbkMode,
    pub title: Option<String>,
    pub license: Option<String>,
    pub source_url: Option<String>,
    pub edition: Option<String>,
    pub include_assets: bool,
}

impl Default for PackUbkOptions {
    fn default() -> Self {
        Self {
            mode: UbkMode::Full,
            title: None,
            license: None,
            source_url: None,
            edition: None,
            include_assets: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct UbkInspectSummary {
    pub format_version: String,
    pub package_mode: UbkMode,
    pub book_id: String,
    pub title: Option<String>,
    pub profile_id: Option<String>,
    pub edition: Option<String>,
    pub license: Option<String>,
    pub source_url: Option<String>,
    pub source_sha256: String,
    pub source_utf16_len: usize,
    pub node_count: usize,
    pub leaf_count: usize,
    pub formula_count: usize,
    pub spine_count: usize,
    pub throughline_count: usize,
    pub key_stop_count: usize,
    pub discourse_count: usize,
    pub concept_count: usize,
    pub has_cover: bool,
    pub cover_stored_path: Option<String>,
    pub has_course: bool,
    pub has_original_pdf: bool,
    pub file_count: usize,
    pub asset_bytes: u64,
    pub created_at: Option<String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn enum_snake<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// Fast check without spinning up SQLite when inspecting directory entries.
/// Recognizes `.ubk` extension or SQLite 3 header with `application_id == "UBK1"`.
pub fn is_ubk_path(path: &Path) -> bool {
    let has_ubk_ext = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ubk"));
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if meta.len() < 100 {
        return has_ubk_ext;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return has_ubk_ext;
    };
    let mut header = [0u8; 72];
    if file.read_exact(&mut header).is_err() {
        return has_ubk_ext;
    }
    if &header[0..16] != SQLITE_MAGIC {
        return has_ubk_ext;
    }
    let app_id = i32::from_be_bytes([header[68], header[69], header[70], header[71]]);
    app_id == UBK_APPLICATION_ID || has_ubk_ext
}

pub fn has_ubk_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ubk"))
}

fn open_readonly(path: &Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("打开 .ubk 失败({}): {e}", path.display()))?;
    let app_id: i32 = conn
        .query_row("PRAGMA application_id", [], |r| r.get(0))
        .map_err(|e| format!("读取 .ubk 文件头失败({}): {e}", path.display()))?;
    if app_id != UBK_APPLICATION_ID {
        return Err(format!(
            "非合法 .ubk 书包({}): application_id=0x{app_id:08x}, 预期 0x{UBK_APPLICATION_ID:08x}",
            path.display()
        ));
    }
    Ok(conn)
}

fn compress_payload(rel_path: &str, raw: &[u8]) -> Result<(&'static str, Vec<u8>), String> {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let already_compressed = matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif" | "mp4" | "mp3" | "ogg"
    );
    if already_compressed || raw.len() < 128 {
        return Ok(("none", raw.to_vec()));
    }
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder
        .write_all(raw)
        .map_err(|e| format!("压缩 {rel_path} 失败: {e}"))?;
    let compressed = encoder
        .finish()
        .map_err(|e| format!("完成压缩 {rel_path} 失败: {e}"))?;
    if compressed.len() < raw.len() {
        Ok(("zlib", compressed))
    } else {
        Ok(("none", raw.to_vec()))
    }
}

fn decompress_payload(
    rel_path: &str,
    compression: &str,
    expected_sha256: &str,
    data: &[u8],
) -> Result<Vec<u8>, String> {
    let raw = match compression {
        "none" => data.to_vec(),
        "zlib" => {
            let mut decoder = ZlibDecoder::new(data);
            let mut out = Vec::new();
            decoder
                .read_to_end(&mut out)
                .map_err(|e| format!("解压 .ubk 内嵌构件 `{rel_path}` 失败: {e}"))?;
            out
        }
        other => {
            return Err(format!(
                "不支持的 .ubk 压缩编码 `{other}`(构件 `{rel_path}`)"
            ))
        }
    };
    let actual_sha256 = sha256_hex(&raw);
    if !expected_sha256.is_empty() && actual_sha256 != expected_sha256 {
        return Err(format!(
            ".ubk 构件 `{rel_path}` SHA-256 校验失败: 预期 {expected_sha256}, 实际 {actual_sha256}"
        ));
    }
    Ok(raw)
}

pub fn mime_for_rel_path(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "json" => "application/json",
        "txt" | "md" => "text/plain; charset=utf-8",
        "pdf" => "application/pdf",
        "epub" => "application/epub+zip",
        "avif" => "image/avif",
        "gif" => "image/gif",
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

fn validate_rel_path(rel_path: &str) -> Result<(), String> {
    if rel_path.is_empty() || rel_path.contains('\\') || rel_path.contains(':') {
        return Err(format!("非法 .ubk 相对路径: `{rel_path}`"));
    }
    if Path::new(rel_path)
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err(format!("非法 .ubk 路径组件: `{rel_path}`"));
    }
    Ok(())
}

fn insert_ubk_file(conn: &Connection, rel_path: &str, raw: &[u8]) -> Result<(), String> {
    validate_rel_path(rel_path)?;
    let sha = sha256_hex(raw);
    let mime = mime_for_rel_path(rel_path);
    let (compression, payload) = compress_payload(rel_path, raw)?;
    conn.execute(
        "INSERT OR REPLACE INTO ubk_files (path, mime, raw_bytes, sha256, compression, data)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![rel_path, mime, raw.len() as i64, sha, compression, payload],
    )
    .map_err(|e| format!("写入 ubk_files[{rel_path}] 失败: {e}"))?;
    Ok(())
}

fn resolve_directory_title(book_dir: &Path, source: &str) -> Option<String> {
    for candidate in [
        book_dir.with_extension("display.json"),
        book_dir.join("display.json"),
    ] {
        if let Some(title) = fs::read(&candidate)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| {
                v["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
        {
            return Some(title);
        }
    }
    if let Some(title) = fs::read(book_dir.join("paper_metadata.json"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| {
            v["title"]["value"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
    {
        return Some(title);
    }
    for line in source.lines().take(80) {
        if let Some(h) = line.trim_start_matches('\u{feff}').strip_prefix("# ") {
            let trimmed = h.trim().trim_end_matches('#').trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

fn resolve_directory_profile_id(
    book_dir: &Path,
    structure: Option<&BookStructureSidecar>,
) -> String {
    if let Some(s) = structure {
        if !s.header.profile_id.trim().is_empty() {
            return s.header.profile_id.clone();
        }
    }
    for name in ["profile_metadata.json", "profile_sidecar.json"] {
        if let Some(pid) = fs::read(book_dir.join(name))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| {
                v.get("profile_id")
                    .or_else(|| v.get("header").and_then(|h| h.get("profile_id")))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
        {
            return pid;
        }
    }
    "general".to_owned()
}

fn detect_cover_stored_path_from_manifest(
    manifest_bytes: &[u8],
    available_assets: &HashMap<String, ()>,
) -> Option<String> {
    let manifest: Value = serde_json::from_slice(manifest_bytes).ok()?;
    let valid = |value: &Value| -> Option<String> {
        let p = value.as_str()?;
        if !p.starts_with("assets/")
            || !mime_for_rel_path(p).starts_with("image/")
            || !available_assets.contains_key(p)
        {
            return None;
        }
        Some(p.to_owned())
    };
    if let Some(p) = valid(&manifest["cover"]["stored_path"]) {
        return Some(p);
    }
    manifest["images"].as_array()?.iter().find_map(|entry| {
        if entry["status"] != "available" || entry["source"] != "epub" {
            return None;
        }
        let alt = entry["alt"].as_str().unwrap_or("").trim().to_lowercase();
        let src = entry["original_src"].as_str().unwrap_or("").to_lowercase();
        let stem = Path::new(src.split(['?', '#']).next().unwrap_or(""))
            .file_stem()?
            .to_str()?;
        if matches!(alt.as_str(), "cover" | "front cover" | "封面")
            || matches!(stem, "cover" | "frontcover" | "front-cover")
        {
            valid(&entry["stored_path"])
        } else {
            None
        }
    })
}

fn extract_heading_line(slice: &str) -> Option<String> {
    for line in slice.lines().take(12) {
        let trimmed = line.trim_start_matches('\u{feff}').trim();
        if trimmed.is_empty() {
            continue;
        }
        let stripped = trimmed.trim_start_matches('#').trim();
        let candidate = if !stripped.is_empty() && trimmed.starts_with('#') {
            stripped
        } else {
            trimmed
        };
        let mut chars = candidate.chars();
        let truncated: String = chars.by_ref().take(160).collect();
        if !truncated.is_empty() {
            return Some(truncated);
        }
    }
    None
}

fn create_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        CREATE TABLE agent_guide (
            step INTEGER PRIMARY KEY,
            intent TEXT NOT NULL,
            sql_query TEXT NOT NULL,
            notes TEXT NOT NULL
        );

        CREATE TABLE book_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE nodes (
            ord INTEGER PRIMARY KEY,
            lid TEXT NOT NULL UNIQUE,
            parent_lid TEXT,
            depth INTEGER NOT NULL,
            kind TEXT NOT NULL,
            is_leaf INTEGER NOT NULL,
            span_start INTEGER NOT NULL,
            span_end INTEGER NOT NULL,
            heading TEXT,
            sha256 TEXT NOT NULL,
            text TEXT
        );
        CREATE INDEX idx_nodes_parent ON nodes(parent_lid);
        CREATE INDEX idx_nodes_depth ON nodes(depth);
        CREATE INDEX idx_nodes_kind ON nodes(kind);

        CREATE TABLE structure_spine (
            ord INTEGER PRIMARY KEY,
            lid TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL,
            heading TEXT,
            summary TEXT NOT NULL,
            evidence_lids_json TEXT NOT NULL,
            key_stop_ids_json TEXT NOT NULL,
            depends_on_json TEXT NOT NULL
        );

        CREATE TABLE structure_throughlines (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            summary TEXT NOT NULL,
            evidence_lids_json TEXT NOT NULL,
            lids_json TEXT NOT NULL,
            key_stop_ids_json TEXT NOT NULL
        );

        CREATE TABLE structure_key_stops (
            id TEXT PRIMARY KEY,
            lid TEXT NOT NULL,
            stop_type TEXT NOT NULL,
            title TEXT,
            reason TEXT NOT NULL,
            evidence_lids_json TEXT NOT NULL
        );
        CREATE INDEX idx_key_stops_lid ON structure_key_stops(lid);
        CREATE INDEX idx_key_stops_type ON structure_key_stops(stop_type);

        CREATE TABLE formulas (
            formula_lid TEXT PRIMARY KEY,
            latex TEXT,
            overall_meaning TEXT NOT NULL,
            terms_json TEXT NOT NULL,
            evidence_lids_json TEXT NOT NULL,
            context_links_json TEXT NOT NULL
        );

        CREATE TABLE formula_parameters (
            ord INTEGER PRIMARY KEY,
            formula_lid TEXT NOT NULL,
            symbol TEXT NOT NULL,
            label TEXT,
            meaning TEXT NOT NULL,
            unit TEXT,
            domain TEXT,
            evidence_lids_json TEXT NOT NULL
        );
        CREATE INDEX idx_formula_params_symbol ON formula_parameters(symbol);
        CREATE INDEX idx_formula_params_lid ON formula_parameters(formula_lid);

        CREATE TABLE discourse (
            lid TEXT PRIMARY KEY,
            mode TEXT NOT NULL,
            local_function TEXT,
            rhetorical_move TEXT,
            local_summary TEXT,
            relations_json TEXT NOT NULL
        );
        CREATE INDEX idx_discourse_function ON discourse(local_function);
        CREATE INDEX idx_discourse_move ON discourse(rhetorical_move);

        CREATE TABLE concepts (
            id TEXT PRIMARY KEY,
            node_type TEXT NOT NULL,
            name TEXT NOT NULL,
            source_lid TEXT,
            occurrences_json TEXT NOT NULL
        );
        CREATE INDEX idx_concepts_name ON concepts(name);
        CREATE INDEX idx_concepts_type ON concepts(node_type);

        CREATE TABLE concept_edges (
            ord INTEGER PRIMARY KEY,
            source TEXT NOT NULL,
            target TEXT NOT NULL,
            edge_type TEXT NOT NULL,
            direction TEXT NOT NULL,
            scope TEXT NOT NULL,
            weight REAL NOT NULL
        );
        CREATE INDEX idx_concept_edges_source ON concept_edges(source);
        CREATE INDEX idx_concept_edges_target ON concept_edges(target);

        CREATE TABLE ubk_files (
            path TEXT PRIMARY KEY,
            mime TEXT NOT NULL,
            raw_bytes INTEGER NOT NULL,
            sha256 TEXT NOT NULL,
            compression TEXT NOT NULL,
            data BLOB NOT NULL
        );
        "#,
    )
    .map_err(|e| format!("初始化 .ubk SQLite 表结构失败: {e}"))
}

fn populate_agent_guide(conn: &Connection, mode: UbkMode) -> Result<(), String> {
    let rows: &[(i64, &str, &str, &str)] = &[
        (
            1,
            "inspect_book_identity",
            "SELECT key, value FROM book_meta ORDER BY key;",
            "Check book_id, title, package_mode ('full' has verbatim text + FTS5; 'lens' holds structure/formula/discourse skeleton without verbatim text), counts, and license.",
        ),
        (
            2,
            "browse_argument_spine",
            "SELECT ord, lid, role, heading, summary, depends_on_json FROM structure_spine ORDER BY ord LIMIT 30;",
            "Read the book's top-level reasoning spine and chapter/article dependencies before diving into leaves. Also check structure_throughlines and structure_key_stops.",
        ),
        (
            3,
            "full_text_search",
            "SELECT lid, kind, substr(text, 1, 220) AS hit FROM nodes_fts WHERE text LIKE '%keyword%' LIMIT 15;",
            if mode == UbkMode::Full {
                "Universal CJK + English FTS5 trigram search (index-accelerated for >=3 chars and safe for 1-2 char Chinese terms like '梯度'). For BM25/snippet on >=3-char terms, use `WHERE nodes_fts MATCH '\"phrase\"'`."
            } else {
                "Package is currently in 'lens' mode (no nodes_fts until hydrated with `read-tools hydrate <book.ubk> <source.txt>`). Query concepts, discourse, structure_spine, and formula_parameters instead."
            },
        ),
        (
            4,
            "trace_formula_symbols",
            "SELECT p.formula_lid, f.latex, p.symbol, p.meaning, p.evidence_lids_json, f.overall_meaning FROM formula_parameters p JOIN formulas f USING(formula_lid) WHERE p.symbol LIKE '%x%' OR p.meaning LIKE '%keyword%' LIMIT 20;",
            "Look up exact symbol definitions, meanings, units, and defining evidence LIDs across equations.",
        ),
        (
            5,
            "trace_discourse_and_concepts",
            "SELECT lid, local_function, rhetorical_move, local_summary, relations_json FROM discourse WHERE lid = '1.1' OR local_summary LIKE '%keyword%' LIMIT 20;",
            "Inspect the argumentative function of a passage or query `concepts` + `concept_edges` to traverse cross-chapter claims and entities.",
        ),
        (
            6,
            "read_exact_passage_by_lid",
            "SELECT lid, kind, heading, text FROM nodes WHERE lid = '1.2.3' OR parent_lid = '1.2' ORDER BY ord;",
            "Fetch verbatim leaf text by LID (`is_leaf = 1` holds verbatim text in 'full' mode; containers hold `heading` and child LIDs).",
        ),
    ];
    let mut stmt = conn
        .prepare("INSERT INTO agent_guide (step, intent, sql_query, notes) VALUES (?1, ?2, ?3, ?4)")
        .map_err(|e| format!("准备 agent_guide 写入失败: {e}"))?;
    for (step, intent, sql, notes) in rows {
        stmt.execute(params![step, intent, sql, notes])
            .map_err(|e| format!("写入 agent_guide 失败: {e}"))?;
    }
    Ok(())
}

fn build_parent_map(base: &ReadOnlyBase) -> HashMap<String, String> {
    let mut parents = HashMap::with_capacity(base.lid_nodes.len());
    for node in &base.lid_nodes {
        for child in &node.children {
            parents.insert(child.clone(), node.lid.clone());
        }
    }
    parents
}

fn slice_utf16(source_u16: &[u16], start: usize, end: usize) -> String {
    let len = source_u16.len();
    let s = start.min(len);
    let e = end.min(len).max(s);
    String::from_utf16_lossy(&source_u16[s..e])
}

fn rebuild_fts(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        DROP TABLE IF EXISTS nodes_fts;
        CREATE VIRTUAL TABLE nodes_fts USING fts5(
            lid UNINDEXED,
            kind UNINDEXED,
            text,
            tokenize='trigram'
        );
        INSERT INTO nodes_fts (lid, kind, text)
        SELECT lid, kind, text FROM nodes WHERE is_leaf = 1 AND text IS NOT NULL AND text != '';
        "#,
    )
    .map_err(|e| format!("构建 nodes_fts 全文索引失败: {e}"))
}

fn collect_recursive_files(
    base_dir: &Path,
    rel_prefix: &str,
    out: &mut Vec<(String, Vec<u8>)>,
) -> Result<(), String> {
    let target = base_dir.join(rel_prefix);
    if !target.is_dir() {
        return Ok(());
    }
    let mut entries: Vec<_> = fs::read_dir(&target)
        .map_err(|e| format!("遍历目录失败({}): {e}", target.display()))?
        .filter_map(Result::ok)
        .collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let rel = format!("{rel_prefix}/{name}");
        let ft = entry
            .file_type()
            .map_err(|e| format!("读取文件类型失败({}): {e}", path.display()))?;
        if ft.is_dir() {
            collect_recursive_files(base_dir, &rel, out)?;
        } else if ft.is_file() {
            let bytes =
                fs::read(&path).map_err(|e| format!("读取资源文件失败({}): {e}", path.display()))?;
            out.push((rel, bytes));
        }
    }
    Ok(())
}

/// Pack a validated Understand Book publication directory into a single `.ubk` SQLite package.
pub fn pack_ubk(
    book_dir: &Path,
    out_file: &Path,
    options: &PackUbkOptions,
) -> Result<UbkInspectSummary, String> {
    let dir_str = book_dir
        .to_str()
        .ok_or_else(|| "书籍目录路径不是有效 UTF-8".to_string())?;
    if is_ubk_path(book_dir) {
        return Err("pack_ubk 输入应为书籍目录而非已是 .ubk 的文件".into());
    }
    let book = Book::load(dir_str)?;
    let source = fs::read_to_string(book_dir.join("source.txt"))
        .map_err(|e| format!("读取 source.txt 失败: {e}"))?;
    let source_bytes = fs::read(book_dir.join("source.txt"))
        .map_err(|e| format!("读取 source.txt 字节失败: {e}"))?;
    let source_sha256 = sha256_hex(&source_bytes);
    let source_u16: Vec<u16> = source.encode_utf16().collect();

    let title = options
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| resolve_directory_title(book_dir, &source))
        .unwrap_or_else(|| book.base.book_id.clone());
    let profile_id = resolve_directory_profile_id(book_dir, book.book_structure.as_ref());

    if let Some(parent) = out_file.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建输出目录失败({}): {e}", parent.display()))?;
    }
    let tmp_file = out_file.with_extension(format!("ubk.tmp.{}", std::process::id()));
    if tmp_file.exists() {
        let _ = fs::remove_file(&tmp_file);
    }

    let pack_result = (|| -> Result<(), String> {
        let mut conn = Connection::open(&tmp_file)
            .map_err(|e| format!("创建临时 .ubk 失败({}): {e}", tmp_file.display()))?;
        conn.execute_batch(
            "PRAGMA page_size = 4096;
             PRAGMA encoding = 'UTF-8';
             PRAGMA synchronous = OFF;
             PRAGMA journal_mode = MEMORY;",
        )
        .map_err(|e| format!("配置 .ubk PRAGMA 失败: {e}"))?;

        create_schema(&conn)?;

        let tx = conn
            .transaction()
            .map_err(|e| format!("开启 .ubk 写入事务失败: {e}"))?;

        populate_agent_guide(&tx, options.mode)?;

        // 1. Populate `nodes` (and track heading + leaf formula text map).
        let parents = build_parent_map(&book.base);
        let mut heading_by_lid: HashMap<String, String> = HashMap::new();
        let mut formula_latex_by_lid: HashMap<String, String> = HashMap::new();
        let mut leaf_count = 0usize;
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO nodes (
                        ord, lid, parent_lid, depth, kind, is_leaf,
                        span_start, span_end, heading, sha256, text
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                )
                .map_err(|e| format!("准备 nodes 写入失败: {e}"))?;

            for (ord, node) in book.base.lid_nodes.iter().enumerate() {
                let slice = slice_utf16(&source_u16, node.span.start, node.span.end);
                let node_sha = sha256_hex(slice.as_bytes());
                let is_leaf = node.children.is_empty();
                if is_leaf {
                    leaf_count += 1;
                }
                let raw_heading = extract_heading_line(&slice);
                if let Some(h) = &raw_heading {
                    heading_by_lid.insert(node.lid.clone(), h.clone());
                }
                if is_leaf && node.kind == NodeKind::Formula {
                    formula_latex_by_lid.insert(node.lid.clone(), slice.clone());
                }
                let (db_heading, db_text) = match options.mode {
                    UbkMode::Full => {
                        if is_leaf {
                            (None, Some(slice))
                        } else {
                            (raw_heading, None)
                        }
                    }
                    UbkMode::Lens => (None, None),
                };
                let kind_str = enum_snake(&node.kind);
                let parent_lid = parents.get(&node.lid).map(String::as_str);
                stmt.execute(params![
                    ord as i64,
                    node.lid,
                    parent_lid,
                    node.path.len() as i64,
                    kind_str,
                    i64::from(is_leaf),
                    node.span.start as i64,
                    node.span.end as i64,
                    db_heading,
                    node_sha,
                    db_text,
                ])
                .map_err(|e| format!("写入节点 {} 失败: {e}", node.lid))?;
            }
        }

        // 2. Populate `structure_*`
        let (mut spine_count, mut throughline_count, mut key_stop_count) = (0usize, 0usize, 0usize);
        if let Some(structure) = &book.book_structure {
            spine_count = structure.spine.len();
            throughline_count = structure.throughlines.len();
            key_stop_count = structure.key_stops.len();

            let mut spine_stmt = tx
                .prepare(
                    "INSERT INTO structure_spine (
                        ord, lid, role, heading, summary,
                        evidence_lids_json, key_stop_ids_json, depends_on_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .map_err(|e| e.to_string())?;
            for (ord, unit) in structure.spine.iter().enumerate() {
                let heading = if options.mode == UbkMode::Full {
                    heading_by_lid.get(&unit.lid).cloned()
                } else {
                    None
                };
                spine_stmt
                    .execute(params![
                        ord as i64,
                        unit.lid,
                        enum_snake(&unit.role),
                        heading,
                        unit.summary.text,
                        serde_json::to_string(&unit.summary.evidence_lids).unwrap_or_default(),
                        serde_json::to_string(&unit.key_stop_ids).unwrap_or_default(),
                        serde_json::to_string(&unit.depends_on).unwrap_or_default(),
                    ])
                    .map_err(|e| format!("写入 structure_spine 失败: {e}"))?;
            }

            let mut tl_stmt = tx
                .prepare(
                    "INSERT INTO structure_throughlines (
                        id, name, summary, evidence_lids_json, lids_json, key_stop_ids_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|e| e.to_string())?;
            for tl in &structure.throughlines {
                tl_stmt
                    .execute(params![
                        tl.id,
                        tl.name,
                        tl.summary.text,
                        serde_json::to_string(&tl.summary.evidence_lids).unwrap_or_default(),
                        serde_json::to_string(&tl.lids).unwrap_or_default(),
                        serde_json::to_string(&tl.key_stop_ids).unwrap_or_default(),
                    ])
                    .map_err(|e| format!("写入 structure_throughlines 失败: {e}"))?;
            }

            let mut ks_stmt = tx
                .prepare(
                    "INSERT INTO structure_key_stops (
                        id, lid, stop_type, title, reason, evidence_lids_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|e| e.to_string())?;
            for ks in &structure.key_stops {
                ks_stmt
                    .execute(params![
                        ks.id,
                        ks.lid,
                        enum_snake(&ks.stop_type),
                        ks.title,
                        ks.reason.text,
                        serde_json::to_string(&ks.reason.evidence_lids).unwrap_or_default(),
                    ])
                    .map_err(|e| format!("写入 structure_key_stops 失败: {e}"))?;
            }
        }

        // 3. Populate `formulas` and `formula_parameters`
        {
            let mut f_stmt = tx
                .prepare(
                    "INSERT OR REPLACE INTO formulas (
                        formula_lid, latex, overall_meaning,
                        terms_json, evidence_lids_json, context_links_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|e| e.to_string())?;
            let mut p_stmt = tx
                .prepare(
                    "INSERT INTO formula_parameters (
                        ord, formula_lid, symbol, label, meaning, unit, domain, evidence_lids_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )
                .map_err(|e| e.to_string())?;
            let mut param_ord = 0i64;
            for fs_item in &book.formula_semantics {
                let latex = if options.mode == UbkMode::Full {
                    formula_latex_by_lid.get(&fs_item.formula_lid).cloned()
                } else {
                    None
                };
                f_stmt
                    .execute(params![
                        fs_item.formula_lid,
                        latex,
                        fs_item.composition.meaning,
                        serde_json::to_string(&fs_item.composition.terms).unwrap_or_default(),
                        serde_json::to_string(&fs_item.composition.evidence_lids)
                            .unwrap_or_default(),
                        serde_json::to_string(&fs_item.context_links).unwrap_or_default(),
                    ])
                    .map_err(|e| format!("写入 formulas 失败: {e}"))?;
                for param in &fs_item.parameters {
                    p_stmt
                        .execute(params![
                            param_ord,
                            fs_item.formula_lid,
                            param.symbol,
                            param.label,
                            param.meaning,
                            param.unit,
                            param.domain,
                            serde_json::to_string(&param.evidence_lids).unwrap_or_default(),
                        ])
                        .map_err(|e| format!("写入 formula_parameters 失败: {e}"))?;
                    param_ord += 1;
                }
            }
        }

        // 4. Populate `discourse`
        {
            let mut d_stmt = tx
                .prepare(
                    "INSERT OR REPLACE INTO discourse (
                        lid, mode, local_function, rhetorical_move, local_summary, relations_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(|e| e.to_string())?;
            for item in &book.discourse_index {
                d_stmt
                    .execute(params![
                        item.lid,
                        item.mode,
                        item.local_function,
                        item.rhetorical_move,
                        item.local_summary,
                        serde_json::to_string(&item.relations).unwrap_or_default(),
                    ])
                    .map_err(|e| format!("写入 discourse 失败: {e}"))?;
            }
        }

        // 5. Populate `concepts` and `concept_edges`
        {
            let mut c_stmt = tx
                .prepare(
                    "INSERT OR REPLACE INTO concepts (
                        id, node_type, name, source_lid, occurrences_json
                     ) VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(|e| e.to_string())?;
            for gn in &book.base.graph_nodes {
                c_stmt
                    .execute(params![
                        gn.id,
                        enum_snake(&gn.node_type),
                        gn.name,
                        gn.source_lid,
                        serde_json::to_string(&gn.occurrences).unwrap_or_default(),
                    ])
                    .map_err(|e| format!("写入 concepts 失败: {e}"))?;
            }

            let mut e_stmt = tx
                .prepare(
                    "INSERT INTO concept_edges (
                        ord, source, target, edge_type, direction, scope, weight
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                )
                .map_err(|e| e.to_string())?;
            for (ord, ge) in book.base.graph_edges.iter().enumerate() {
                e_stmt
                    .execute(params![
                        ord as i64,
                        ge.source,
                        ge.target,
                        ge.edge_type,
                        enum_snake(&ge.direction),
                        enum_snake(&ge.scope),
                        f64::from(ge.weight),
                    ])
                    .map_err(|e| format!("写入 concept_edges 失败: {e}"))?;
            }
        }

        // 6. Populate `ubk_files` (Layer 2 lossless canonical artifacts)
        let base_bytes = fs::read(book_dir.join("base.json"))
            .map_err(|e| format!("读取 base.json 失败: {e}"))?;
        insert_ubk_file(&tx, "base.json", &base_bytes)?;

        if options.mode == UbkMode::Full {
            insert_ubk_file(&tx, "source.txt", &source_bytes)?;
        }

        let mut asset_map: HashMap<String, ()> = HashMap::new();
        let mut asset_manifest_bytes: Option<Vec<u8>> = None;

        for rel in OPTIONAL_BUNDLE_ARTIFACTS {
            if options.mode == UbkMode::Lens && LENS_EXCLUDED_ARTIFACTS.contains(rel) {
                continue;
            }
            let candidate = book_dir.join(rel);
            if candidate.is_file() {
                let bytes = fs::read(&candidate)
                    .map_err(|e| format!("读取旁路构件 {rel} 失败: {e}"))?;
                if *rel == "asset_manifest.json" {
                    asset_manifest_bytes = Some(bytes.clone());
                }
                insert_ubk_file(&tx, rel, &bytes)?;
            }
        }

        // Persist resolved title in `display.json` if not already present so unpacked or loaded
        // `.ubk` files always carry their clean display title.
        let sibling_display = book_dir.with_extension("display.json");
        if !book_dir.join("display.json").is_file() {
            let display_bytes = if sibling_display.is_file() {
                fs::read(&sibling_display)
                    .map_err(|e| format!("读取旁路 display.json 失败: {e}"))?
            } else {
                serde_json::to_vec_pretty(&json!({ "title": title }))
                    .map_err(|e| e.to_string())?
            };
            insert_ubk_file(&tx, "display.json", &display_bytes)?;
        }

        if options.mode == UbkMode::Full && options.include_assets {
            let mut asset_files = Vec::new();
            collect_recursive_files(book_dir, "assets", &mut asset_files)?;
            for (rel, bytes) in asset_files {
                asset_map.insert(rel.clone(), ());
                insert_ubk_file(&tx, &rel, &bytes)?;
            }
            let original_pdf = book_dir.join("original.pdf");
            if original_pdf.is_file() {
                let pdf_bytes = fs::read(&original_pdf)
                    .map_err(|e| format!("读取 original.pdf 失败: {e}"))?;
                insert_ubk_file(&tx, "original.pdf", &pdf_bytes)?;
            }
        }

        let cover_path = asset_manifest_bytes
            .as_deref()
            .and_then(|b| detect_cover_stored_path_from_manifest(b, &asset_map));
        let has_course = book_dir.join("inquiry_course.json").is_file();
        let has_original_pdf =
            options.mode == UbkMode::Full && options.include_assets && book_dir.join("original.pdf").is_file();

        // 7. Populate `book_meta`
        let created_at = iso_utc_now_approx();
        let mut meta_entries: BTreeMap<&str, String> = BTreeMap::new();
        meta_entries.insert("format_version", UBK_FORMAT_VERSION.to_owned());
        meta_entries.insert("package_mode", options.mode.as_str().to_owned());
        meta_entries.insert("book_id", book.base.book_id.clone());
        meta_entries.insert("title", title.clone());
        meta_entries.insert("profile_id", profile_id);
        meta_entries.insert("source_sha256", source_sha256);
        meta_entries.insert("source_utf16_len", source_u16.len().to_string());
        meta_entries.insert("node_count", book.base.lid_nodes.len().to_string());
        meta_entries.insert("leaf_count", leaf_count.to_string());
        meta_entries.insert("formula_count", book.formula_semantics.len().to_string());
        meta_entries.insert("spine_count", spine_count.to_string());
        meta_entries.insert("throughline_count", throughline_count.to_string());
        meta_entries.insert("key_stop_count", key_stop_count.to_string());
        meta_entries.insert("discourse_count", book.discourse_index.len().to_string());
        meta_entries.insert("concept_count", book.base.graph_nodes.len().to_string());
        meta_entries.insert("has_cover", cover_path.is_some().to_string());
        if let Some(cp) = &cover_path {
            meta_entries.insert("cover_stored_path", cp.clone());
        }
        meta_entries.insert("has_course", has_course.to_string());
        meta_entries.insert("has_original_pdf", has_original_pdf.to_string());
        meta_entries.insert("created_at", created_at);
        if let Some(lic) = options.license.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            meta_entries.insert("license", lic.to_owned());
        }
        if let Some(url) = options.source_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            meta_entries.insert("source_url", url.to_owned());
        }
        if let Some(ed) = options.edition.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            meta_entries.insert("edition", ed.to_owned());
        }

        {
            let mut m_stmt = tx
                .prepare("INSERT INTO book_meta (key, value) VALUES (?1, ?2)")
                .map_err(|e| e.to_string())?;
            for (k, v) in &meta_entries {
                m_stmt
                    .execute(params![k, v])
                    .map_err(|e| format!("写入 book_meta[{k}] 失败: {e}"))?;
            }
        }

        if options.mode == UbkMode::Full {
            rebuild_fts(&tx)?;
        }

        tx.commit()
            .map_err(|e| format!("提交 .ubk 写入事务失败: {e}"))?;

        conn.execute_batch(&format!(
            "PRAGMA application_id = {UBK_APPLICATION_ID};
             PRAGMA user_version = {UBK_USER_VERSION};
             PRAGMA journal_mode = DELETE;
             VACUUM;"
        ))
        .map_err(|e| format!("封口与紧凑化 .ubk 失败: {e}"))?;
        Ok(())
    })();

    if let Err(err) = pack_result {
        let _ = fs::remove_file(&tmp_file);
        return Err(err);
    }

    if out_file.exists() {
        fs::remove_file(out_file)
            .map_err(|e| format!("覆盖旧 .ubk 文件失败({}): {e}", out_file.display()))?;
    }
    fs::rename(&tmp_file, out_file)
        .map_err(|e| format!("原子落盘 .ubk 失败({}): {e}", out_file.display()))?;

    inspect_ubk(out_file)
}

fn iso_utc_now_approx() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Civil date conversion (Howard Hinnant algorithm) so read-tools needs no extra time crate.
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    let hh = rem / 3600;
    let mm = (rem % 3600) / 60;
    let ss = rem % 60;
    format!("{year:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

/// Lightweight metadata summary read directly from `book_meta` + aggregate `ubk_files` stats
/// without deserializing `base.json` or `source.txt`.
pub fn inspect_ubk(ubk_file: &Path) -> Result<UbkInspectSummary, String> {
    let conn = open_readonly(ubk_file)?;
    inspect_conn(&conn)
}

fn inspect_conn(conn: &Connection) -> Result<UbkInspectSummary, String> {
    let mut stmt = conn
        .prepare("SELECT key, value FROM book_meta")
        .map_err(|e| format!("查询 book_meta 失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| format!("读取 book_meta 失败: {e}"))?;
    let mut meta: HashMap<String, String> = HashMap::new();
    for row in rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        meta.insert(k, v);
    }
    let format_version = meta
        .get("format_version")
        .cloned()
        .unwrap_or_else(|| UBK_FORMAT_VERSION.to_owned());
    let package_mode = UbkMode::parse(
        meta.get("package_mode")
            .map(String::as_str)
            .unwrap_or("full"),
    )?;
    let book_id = meta
        .get("book_id")
        .cloned()
        .ok_or_else(|| ".ubk book_meta 缺少 book_id".to_string())?;
    let source_sha256 = meta
        .get("source_sha256")
        .cloned()
        .ok_or_else(|| ".ubk book_meta 缺少 source_sha256".to_string())?;
    let parse_usize = |k: &str| -> usize {
        meta.get(k)
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(0)
    };
    let (file_count, asset_bytes): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(CASE WHEN path LIKE 'assets/%' THEN raw_bytes ELSE 0 END), 0) FROM ubk_files",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap_or((0, 0));

    Ok(UbkInspectSummary {
        format_version,
        package_mode,
        book_id,
        title: meta.get("title").cloned().filter(|s| !s.trim().is_empty()),
        profile_id: meta
            .get("profile_id")
            .cloned()
            .filter(|s| !s.trim().is_empty()),
        edition: meta.get("edition").cloned().filter(|s| !s.trim().is_empty()),
        license: meta.get("license").cloned().filter(|s| !s.trim().is_empty()),
        source_url: meta
            .get("source_url")
            .cloned()
            .filter(|s| !s.trim().is_empty()),
        source_sha256,
        source_utf16_len: parse_usize("source_utf16_len"),
        node_count: parse_usize("node_count"),
        leaf_count: parse_usize("leaf_count"),
        formula_count: parse_usize("formula_count"),
        spine_count: parse_usize("spine_count"),
        throughline_count: parse_usize("throughline_count"),
        key_stop_count: parse_usize("key_stop_count"),
        discourse_count: parse_usize("discourse_count"),
        concept_count: parse_usize("concept_count"),
        has_cover: meta.get("has_cover").is_some_and(|v| v == "true"),
        cover_stored_path: meta
            .get("cover_stored_path")
            .cloned()
            .filter(|s| !s.is_empty()),
        has_course: meta.get("has_course").is_some_and(|v| v == "true"),
        has_original_pdf: meta.get("has_original_pdf").is_some_and(|v| v == "true"),
        file_count: file_count.max(0) as usize,
        asset_bytes: asset_bytes.max(0) as u64,
        created_at: meta.get("created_at").cloned(),
    })
}

/// Read a single embedded file from `ubk_files` by relative path (e.g. `"asset_manifest.json"` or `"assets/img.png"`).
pub fn read_ubk_file_bytes(ubk_file: &Path, rel_path: &str) -> Result<Option<Vec<u8>>, String> {
    validate_rel_path(rel_path)?;
    let conn = open_readonly(ubk_file)?;
    read_conn_file_bytes(&conn, rel_path)
}

fn read_conn_file_bytes(conn: &Connection, rel_path: &str) -> Result<Option<Vec<u8>>, String> {
    let row: Option<(String, String, Vec<u8>)> = conn
        .query_row(
            "SELECT compression, sha256, data FROM ubk_files WHERE path = ?1",
            params![rel_path],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("查询 ubk_files[{rel_path}] 失败: {e}"))?;
    match row {
        Some((comp, sha, data)) => decompress_payload(rel_path, &comp, &sha, &data).map(Some),
        None => Ok(None),
    }
}

pub fn read_ubk_file_string(ubk_file: &Path, rel_path: &str) -> Result<Option<String>, String> {
    match read_ubk_file_bytes(ubk_file, rel_path)? {
        Some(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|e| format!(".ubk 构件 `{rel_path}` 非有效 UTF-8: {e}")),
        None => Ok(None),
    }
}

fn read_conn_file_string(conn: &Connection, rel_path: &str) -> Result<Option<String>, String> {
    match read_conn_file_bytes(conn, rel_path)? {
        Some(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|e| format!(".ubk 构件 `{rel_path}` 非有效 UTF-8: {e}")),
        None => Ok(None),
    }
}

/// Unpack all embedded canonical artifacts from a `.ubk` file back into `out_dir`.
pub fn unpack_ubk(ubk_file: &Path, out_dir: &Path) -> Result<usize, String> {
    let conn = open_readonly(ubk_file)?;
    fs::create_dir_all(out_dir)
        .map_err(|e| format!("创建解包目录失败({}): {e}", out_dir.display()))?;
    let mut stmt = conn
        .prepare("SELECT path, compression, sha256, data FROM ubk_files ORDER BY path")
        .map_err(|e| format!("查询 ubk_files 失败: {e}"))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Vec<u8>>(3)?,
            ))
        })
        .map_err(|e| format!("遍历 ubk_files 失败: {e}"))?;

    let mut count = 0usize;
    for row in rows {
        let (rel_path, comp, sha, data) = row.map_err(|e| e.to_string())?;
        validate_rel_path(&rel_path)?;
        let raw = decompress_payload(&rel_path, &comp, &sha, &data)?;
        let dest = out_dir.join(&rel_path);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建父目录失败({}): {e}", parent.display()))?;
        }
        fs::write(&dest, &raw)
            .map_err(|e| format!("写出文件失败({}): {e}", dest.display()))?;
        count += 1;
    }
    Ok(count)
}

/// Hydrate a `Lens` `.ubk` package in-place with a verified local `source.txt` (or book directory
/// containing `source.txt` and optional `assets/`), upgrading `package_mode` from `lens` to `full`.
pub fn hydrate_ubk(ubk_file: &Path, source_input: &Path) -> Result<UbkInspectSummary, String> {
    let (source_path, source_dir) = if source_input.is_dir() {
        (source_input.join("source.txt"), Some(source_input))
    } else {
        (source_input.to_path_buf(), None)
    };
    let source_bytes = fs::read(&source_path)
        .map_err(|e| format!("读取本地原文失败({}): {e}", source_path.display()))?;
    let source = String::from_utf8(source_bytes.clone())
        .map_err(|e| format!("本地原文不是有效 UTF-8({}): {e}", source_path.display()))?;
    let actual_sha = sha256_hex(&source_bytes);

    let summary = inspect_ubk(ubk_file)?;
    if actual_sha != summary.source_sha256 {
        return Err(format!(
            "原文 SHA-256 与 .ubk 骨架不匹配: 骨架期望 {}, 本地文件实际 {}",
            summary.source_sha256, actual_sha
        ));
    }

    let mut conn = Connection::open(ubk_file)
        .map_err(|e| format!("以读写模式打开 .ubk 失败({}): {e}", ubk_file.display()))?;
    let base_str = read_conn_file_string(&conn, "base.json")?
        .ok_or_else(|| ".ubk 缺少 base.json".to_string())?;
    let base: ReadOnlyBase =
        serde_json::from_str(&base_str).map_err(|e| format!("解析 base.json 失败: {e}"))?;

    let source_u16: Vec<u16> = source.encode_utf16().collect();
    let mut heading_by_lid: HashMap<String, String> = HashMap::new();
    let mut formula_latex_by_lid: HashMap<String, String> = HashMap::new();

    {
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启 hydrate 事务失败: {e}"))?;

        let mut upd_node = tx
            .prepare("UPDATE nodes SET heading = ?1, text = ?2 WHERE lid = ?3 AND sha256 = ?4")
            .map_err(|e| e.to_string())?;
        for node in &base.lid_nodes {
            let slice = slice_utf16(&source_u16, node.span.start, node.span.end);
            let node_sha = sha256_hex(slice.as_bytes());
            let is_leaf = node.children.is_empty();
            let raw_heading = extract_heading_line(&slice);
            if let Some(h) = &raw_heading {
                heading_by_lid.insert(node.lid.clone(), h.clone());
            }
            if is_leaf && node.kind == NodeKind::Formula {
                formula_latex_by_lid.insert(node.lid.clone(), slice.clone());
            }
            let (db_heading, db_text) = if is_leaf {
                (None, Some(slice))
            } else {
                (raw_heading, None)
            };
            let affected = upd_node
                .execute(params![db_heading, db_text, node.lid, node_sha])
                .map_err(|e| format!("回填节点 {} 失败: {e}", node.lid))?;
            if affected != 1 {
                return Err(format!("节点 {} 切片指纹与骨架不一致，中止注水", node.lid));
            }
        }
        drop(upd_node);

        {
            let mut upd_spine = tx
                .prepare("UPDATE structure_spine SET heading = ?1 WHERE lid = ?2")
                .map_err(|e| e.to_string())?;
            for (lid, h) in &heading_by_lid {
                let _ = upd_spine.execute(params![h, lid]);
            }
        }
        {
            let mut upd_formula = tx
                .prepare("UPDATE formulas SET latex = ?1 WHERE formula_lid = ?2")
                .map_err(|e| e.to_string())?;
            for (lid, latex) in &formula_latex_by_lid {
                let _ = upd_formula.execute(params![latex, lid]);
            }
        }

        insert_ubk_file(&tx, "source.txt", &source_bytes)?;

        if let Some(dir) = source_dir {
            let mut asset_map = HashMap::new();
            let mut asset_files = Vec::new();
            collect_recursive_files(dir, "assets", &mut asset_files)?;
            for (rel, bytes) in asset_files {
                asset_map.insert(rel.clone(), ());
                insert_ubk_file(&tx, &rel, &bytes)?;
            }
            let am_path = dir.join("asset_manifest.json");
            if am_path.is_file() {
                let am_bytes =
                    fs::read(&am_path).map_err(|e| format!("读取 asset_manifest.json 失败: {e}"))?;
                if let Some(cp) = detect_cover_stored_path_from_manifest(&am_bytes, &asset_map) {
                    tx.execute(
                        "INSERT OR REPLACE INTO book_meta (key, value) VALUES ('has_cover', 'true'), ('cover_stored_path', ?1)",
                        params![cp],
                    )
                    .map_err(|e| e.to_string())?;
                }
                insert_ubk_file(&tx, "asset_manifest.json", &am_bytes)?;
            }
        }

        tx.execute(
            "INSERT OR REPLACE INTO book_meta (key, value) VALUES ('package_mode', 'full')",
            [],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE agent_guide SET notes = 'Universal CJK + English FTS5 trigram search (index-accelerated for >=3 chars and safe for 1-2 char Chinese terms). For BM25/snippet on >=3-char terms, use WHERE nodes_fts MATCH ''\"phrase\"''.' WHERE step = 3",
            [],
        )
        .map_err(|e| e.to_string())?;

        rebuild_fts(&tx)?;
        tx.commit()
            .map_err(|e| format!("提交 hydrate 事务失败: {e}"))?;
    }

    conn.execute_batch("PRAGMA journal_mode = DELETE; VACUUM;")
        .map_err(|e| format!("紧凑化注水后 .ubk 失败: {e}"))?;

    inspect_ubk(ubk_file)
}

/// Load a complete in-memory `Book` directly from a `.ubk` SQLite package.
pub fn load_book_from_ubk(ubk_file: &Path) -> Result<Book, String> {
    let conn = open_readonly(ubk_file)?;
    let summary = inspect_conn(&conn)?;

    let base_s = read_conn_file_string(&conn, "base.json")?
        .ok_or_else(|| format!(".ubk 缺少 base.json ({})", ubk_file.display()))?;
    let base: ReadOnlyBase =
        serde_json::from_str(&base_s).map_err(|e| format!("解析 .ubk base.json 失败: {e}"))?;

    let Some(source) = read_conn_file_string(&conn, "source.txt")? else {
        if summary.package_mode == UbkMode::Lens {
            return Err(format!(
                "该书包为无原文 Lens 骨架包 ({}), 需先使用本地原文注水: read-tools hydrate \"{}\" <source.txt>",
                summary.book_id,
                ubk_file.display()
            ));
        }
        return Err(format!(".ubk 缺少 source.txt ({})", ubk_file.display()));
    };

    let formula_semantics: Vec<FormulaSemantics> =
        match read_conn_file_string(&conn, "formula_semantics.json")? {
            Some(s) => parse_formula_semantics_sidecar(&s)
                .map_err(|e| format!("解析 .ubk formula_semantics.json 失败: {e}"))?,
            None => Vec::new(),
        };

    let discourse_items: Vec<TechnicalLearningDiscourseItem> =
        match read_conn_file_string(&conn, "discourse_index.json")? {
            Some(s) => {
                let index: TechnicalLearningDiscourseIndex = serde_json::from_str(&s)
                    .map_err(|e| format!("解析 .ubk discourse_index.json 失败: {e}"))?;
                index.items
            }
            None => Vec::new(),
        };

    let book_structure = match read_conn_file_string(&conn, "book_structure.json")? {
        Some(s) => Some(parse_book_structure_sidecar(&s, &base)?),
        None => None,
    };

    let paper_metadata = match read_conn_file_string(&conn, "paper_metadata.json")? {
        Some(s) => Some(parse_paper_metadata_sidecar(&s, &base)?),
        None => None,
    };

    let paper_lexicon = match read_conn_file_string(&conn, "paper_lexicon.json")? {
        Some(s) => Some(parse_paper_lexicon_sidecar(&s, &base)?),
        None => None,
    };

    let mut minimap_raw = HashMap::new();
    for key in [
        "source_manifest.json",
        "pdf_source_map.json",
        "pass2_audit.json",
    ] {
        if let Some(val) = read_conn_file_string(&conn, key)? {
            minimap_raw.insert(key, val);
        }
    }
    let paper_minimap_artifacts = load_paper_minimap_artifacts_from_map(&minimap_raw);

    let mut book = Book::new(base, &source)
        .with_formula_semantics(formula_semantics)
        .with_discourse_items(discourse_items)
        .with_book_structure(book_structure)
        .with_paper_metadata(paper_metadata)
        .with_paper_lexicon(paper_lexicon)
        .with_paper_minimap_artifacts(paper_minimap_artifacts);

    book.knowledge_asset_bytes = summary.asset_bytes;
    if let Some(math_raw) = read_conn_file_string(&conn, "math_structure.json")? {
        book.math_structure = Some(
            math_structure::parse(&math_raw, &book.base)
                .map_err(|e| format!("读取 .ubk math_structure.json 失败: {e}"))?,
        );
    }

    Ok(book)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn write_sample_book_dir(dir: &Path) {
        let source = "# 示例量子优化讲义\n\n给定目标函数：\n\n$$L(\\theta) = \\mu v_t + \\nabla f(\\theta)$$\n\n其中动量系数控制历史梯度衰减。\n";
        let source_u16: Vec<u16> = source.encode_utf16().collect();
        let total = source_u16.len();
        let f_start = source
            .find("$$L")
            .map(|b| source[..b].encode_utf16().count())
            .unwrap();
        let f_end = source
            .find("$$\n\n其中")
            .map(|b| source[..(b + 2)].encode_utf16().count())
            .unwrap();
        let p1_end = f_start;

        let base = json!({
            "book_id": "sample-ubk-book",
            "lid_nodes": [
                {
                    "lid": "1",
                    "path": [1],
                    "kind": "chapter",
                    "span": { "start": 0, "end": total },
                    "children": ["1.1", "1.2", "1.3"]
                },
                {
                    "lid": "1.1",
                    "path": [1, 1],
                    "kind": "paragraph",
                    "span": { "start": 0, "end": p1_end },
                    "children": []
                },
                {
                    "lid": "1.2",
                    "path": [1, 2],
                    "kind": "formula",
                    "span": { "start": f_start, "end": f_end },
                    "children": []
                },
                {
                    "lid": "1.3",
                    "path": [1, 3],
                    "kind": "paragraph",
                    "span": { "start": f_end, "end": total },
                    "children": []
                }
            ],
            "graph_nodes": [
                {
                    "id": "concept:momentum",
                    "type": "concept",
                    "name": "动量系数",
                    "occurrences": ["1.2", "1.3"],
                    "source_lid": null
                }
            ],
            "graph_edges": []
        });

        let formula_semantics = json!([
            {
                "formula_lid": "1.2",
                "parameters": [
                    {
                        "symbol": "\\mu",
                        "label": "momentum",
                        "meaning": "动量衰减系数",
                        "unit": null,
                        "domain": "[0, 1)",
                        "evidence_lids": ["1.3"]
                    }
                ],
                "composition": {
                    "source_lid": "1.2",
                    "meaning": "带动量项的复合损失目标",
                    "terms": ["\\mu v_t", "\\nabla f(\\theta)"],
                    "evidence_lids": ["1.1", "1.3"]
                },
                "context_links": []
            }
        ]);

        let book_structure = json!({
            "header": {
                "book_id": "sample-ubk-book",
                "book_version": "v1",
                "profile_id": "technical_learning",
                "profile_version": "1",
                "core_schema_version": "1",
                "generated_at": "2026-12-09T00:00:00Z"
            },
            "spine": [
                {
                    "lid": "1",
                    "role": "foundation",
                    "summary": {
                        "text": "建立带动量项的目标函数定义",
                        "evidence_lids": ["1.1", "1.2", "1.3"]
                    },
                    "key_stop_ids": ["ks:1.2"],
                    "depends_on": []
                }
            ],
            "throughlines": [
                {
                    "id": "tl:opt",
                    "name": "动量优化主线",
                    "summary": {
                        "text": "从梯度更新过渡到动量平滑",
                        "evidence_lids": ["1.2", "1.3"]
                    },
                    "lids": ["1"],
                    "key_stop_ids": ["ks:1.2"]
                }
            ],
            "key_stops": [
                {
                    "id": "ks:1.2",
                    "lid": "1.2",
                    "type": "formula",
                    "title": "动量损失公式",
                    "reason": {
                        "text": "定义核心参数 \\mu",
                        "evidence_lids": ["1.2", "1.3"]
                    }
                }
            ]
        });

        let discourse = json!({
            "items": [
                {
                    "lid": "1.3",
                    "mode": "technical_learning",
                    "local_function": "elaboration",
                    "rhetorical_move": "define_parameter",
                    "local_summary": "解释公式中的动量衰减系数",
                    "relations": []
                }
            ]
        });

        fs::create_dir_all(dir.join("assets")).unwrap();
        fs::write(dir.join("source.txt"), source).unwrap();
        fs::write(dir.join("base.json"), serde_json::to_vec_pretty(&base).unwrap()).unwrap();
        fs::write(
            dir.join("formula_semantics.json"),
            serde_json::to_vec_pretty(&formula_semantics).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("book_structure.json"),
            serde_json::to_vec_pretty(&book_structure).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("discourse_index.json"),
            serde_json::to_vec_pretty(&discourse).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.join("assets/cover.png"),
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
        )
        .unwrap();
        fs::write(
            dir.join("asset_manifest.json"),
            serde_json::to_vec_pretty(&json!({
                "version": "asset_manifest.v1",
                "book_id": "sample-ubk-book",
                "cover": { "stored_path": "assets/cover.png" },
                "images": []
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn pack_full_ubk_roundtrips_agent_sql_and_book_load_parity() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("sample-dir");
        write_sample_book_dir(&src_dir);

        let ubk_path = tmp.path().join("sample-ubk-book.ubk");
        let summary = pack_ubk(
            &src_dir,
            &ubk_path,
            &PackUbkOptions {
                mode: UbkMode::Full,
                license: Some("CC-BY-4.0".into()),
                source_url: Some("https://example.org/book".into()),
                ..Default::default()
            },
        )
        .unwrap();

        assert!(is_ubk_path(&ubk_path));
        assert_eq!(summary.book_id, "sample-ubk-book");
        assert_eq!(summary.title.as_deref(), Some("示例量子优化讲义"));
        assert_eq!(summary.package_mode, UbkMode::Full);
        assert_eq!(summary.leaf_count, 3);
        assert_eq!(summary.formula_count, 1);
        assert_eq!(summary.spine_count, 1);
        assert!(summary.has_cover);
        assert_eq!(
            summary.cover_stored_path.as_deref(),
            Some("assets/cover.png")
        );

        // Layer 1: Verify zero-install Agent SQL queries directly via SQLite!
        let conn = Connection::open(&ubk_path).unwrap();
        let guide_steps: i64 = conn
            .query_row("SELECT COUNT(*) FROM agent_guide", [], |r| r.get(0))
            .unwrap();
        assert_eq!(guide_steps, 6);

        let fts_match_lid: String = conn
            .query_row(
                "SELECT lid FROM nodes_fts WHERE nodes_fts MATCH '梯度衰减' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_match_lid, "1.3");

        let fts_two_char_lid: String = conn
            .query_row(
                "SELECT lid FROM nodes_fts WHERE text LIKE '%梯度%' LIMIT 1",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fts_two_char_lid, "1.3");

        let (param_meaning, latex): (String, String) = conn
            .query_row(
                "SELECT p.meaning, f.latex FROM formula_parameters p JOIN formulas f USING(formula_lid) WHERE p.symbol = '\\mu'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(param_meaning, "动量衰减系数");
        assert!(latex.contains("L(\\theta)"));

        // Layer 2: Verify `Book::load` parity between directory and `.ubk`!
        let dir_book = Book::load(src_dir.to_str().unwrap()).unwrap();
        let ubk_book = Book::load(ubk_path.to_str().unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(dir_book.manifest()).unwrap(),
            serde_json::to_value(ubk_book.manifest()).unwrap()
        );
        assert_eq!(
            dir_book.text("1.2", None).unwrap(),
            ubk_book.text("1.2", None).unwrap()
        );
        assert_eq!(
            serde_json::to_value(dir_book.concept("动量系数").unwrap()).unwrap(),
            serde_json::to_value(ubk_book.concept("动量系数").unwrap()).unwrap()
        );
        assert_eq!(
            dir_book.formula_semantics("1.2"),
            ubk_book.formula_semantics("1.2")
        );
        assert_eq!(
            serde_json::to_value(dir_book.structure(Some("1")).unwrap()).unwrap(),
            serde_json::to_value(ubk_book.structure(Some("1")).unwrap()).unwrap()
        );

        // Unpack roundtrip
        let unpacked = tmp.path().join("unpacked");
        let count = unpack_ubk(&ubk_path, &unpacked).unwrap();
        assert!(count >= 7);
        assert_eq!(
            fs::read(src_dir.join("source.txt")).unwrap(),
            fs::read(unpacked.join("source.txt")).unwrap()
        );
        assert_eq!(
            fs::read(src_dir.join("assets/cover.png")).unwrap(),
            fs::read(unpacked.join("assets/cover.png")).unwrap()
        );
    }

    #[test]
    fn lens_mode_strips_verbatim_text_and_hydrates_only_with_matching_sha256() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("sample-dir");
        write_sample_book_dir(&src_dir);

        let lens_path = tmp.path().join("sample-lens.ubk");
        let summary = pack_ubk(
            &src_dir,
            &lens_path,
            &PackUbkOptions {
                mode: UbkMode::Lens,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(summary.package_mode, UbkMode::Lens);
        assert!(!summary.has_cover);

        // Confirm zero verbatim text or assets inside `lens` DB
        let conn = Connection::open(&lens_path).unwrap();
        let non_null_texts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM nodes WHERE text IS NOT NULL OR heading IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(non_null_texts, 0);
        let non_null_latex: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM formulas WHERE latex IS NOT NULL",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(non_null_latex, 0);
        assert!(read_ubk_file_bytes(&lens_path, "source.txt")
            .unwrap()
            .is_none());
        drop(conn);

        // `Book::load` before hydration rejects with actionable hydrate message
        let err = match Book::load(lens_path.to_str().unwrap()) {
            Ok(_) => panic!("unhydrated lens package must not load silently"),
            Err(err) => err,
        };
        assert!(err.contains("hydrate"), "unexpected error: {err}");

        // Wrong `source.txt` must fail SHA-256 verification
        let wrong_src = tmp.path().join("wrong.txt");
        fs::write(&wrong_src, "tampered text").unwrap();
        let bad_hydrate = hydrate_ubk(&lens_path, &wrong_src).unwrap_err();
        assert!(bad_hydrate.contains("SHA-256"));

        // Matching directory hydrates cleanly to `Full` mode
        let hydrated = hydrate_ubk(&lens_path, &src_dir).unwrap();
        assert_eq!(hydrated.package_mode, UbkMode::Full);
        assert!(hydrated.has_cover);

        let loaded = Book::load(lens_path.to_str().unwrap()).unwrap();
        assert!(loaded.text("1.3", None).unwrap().contains("动量系数"));
    }
}
