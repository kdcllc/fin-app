//! Bill, insurance and receipt files under `<book dir>/bills`, `/insurance` and `/receipts`.
//!
//! Archive (copy or decode), scan a backfill source, scan the library, write `index.csv`,
//! open and reveal. Source files are only ever read; nothing is written outside the three
//! area folders. Every command fails with a user-readable `Err(String)` and never panics.

use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::db::{self, OpenBookState};
use crate::import_archive::{
    collision_name, decode_base64, resolve_book_dir, sanitize_component, sha256_bytes, sha256_file,
    validate_target_name, write_bytes_unique, NO_BOOK_OPEN,
};
use crate::shared_types::BookKind;

const AREAS: [&str; 3] = ["bills", "insurance", "receipts"];
const MAX_SCAN_DEPTH: usize = 6;
/// Hard stop for the recursive walk so a pathological tree cannot run away.
const MAX_WALK_DEPTH: usize = 32;
const MAX_FOLDER_SEGMENTS: usize = 4;
const MAX_FILE_BYTES: u64 = 512 * 1024 * 1024;
const JUNK_NAMES: [&str; 3] = ["thumbs.db", "desktop.ini", ".ds_store"];
const OPEN_EXTENSIONS: [&str; 18] = [
    "pdf", "png", "jpg", "jpeg", "gif", "webp", "tif", "tiff", "txt", "csv", "xlsx", "xls", "docx",
    "doc", "html", "htm", "eml", "msg",
];
const TEMP_PREFIX: &str = ".archive-";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Area {
    Bills,
    Insurance,
    Receipts,
}

impl Area {
    fn dir_name(self) -> &'static str {
        match self {
            Area::Bills => "bills",
            Area::Insurance => "insurance",
            Area::Receipts => "receipts",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum ArchiveSource {
    Path { path: String },
    Base64 { base64: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillArchiveRequest {
    pub source: ArchiveSource,
    pub area: Area,
    pub folder: Vec<String>,
    pub target_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BillArchiveResult {
    pub relative_path: String,
    pub absolute_path: String,
    pub sha256: String,
    pub deduplicated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceScanEntry {
    pub relative_segments: Vec<String>,
    pub absolute_path: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_reason: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryScanEntry {
    pub area: &'static str,
    pub relative_path: String,
    pub sha256: String,
    /// Canonical absolute path (checked by `guard_library_path`), so the app can read the text.
    pub absolute_path: String,
}

/// The book folder, or the "No book is open" error.
pub(crate) fn require_book_dir(
    shared_path: Option<&Path>,
    book_path: Option<&Path>,
) -> Result<PathBuf, String> {
    resolve_book_dir(shared_path, book_path).ok_or_else(|| NO_BOOK_OPEN.to_string())
}

fn current_book_dir(state: &OpenBookState) -> Result<PathBuf, String> {
    let shared = match db::book_kind(state).map_err(|e| e.to_string())? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(state);
    require_book_dir(shared.as_deref(), book.as_deref())
}

fn rel_string(segments: &[String]) -> String {
    segments.join("/")
}

// ---------------------------------------------------------------------------
// archive

fn read_source_bytes(source: &ArchiveSource) -> Result<Vec<u8>, String> {
    match source {
        ArchiveSource::Path { path } => {
            let p = Path::new(path);
            let meta = fs::metadata(p)
                .map_err(|e| format!("cannot read source file {}: {e}", p.display()))?;
            if !meta.is_file() {
                return Err(format!("source is not a file: {}", p.display()));
            }
            if meta.len() > MAX_FILE_BYTES {
                return Err(format!("source file is too large: {}", p.display()));
            }
            fs::read(p).map_err(|e| format!("cannot read source file {}: {e}", p.display()))
        }
        ArchiveSource::Base64 { base64 } => decode_base64(base64),
    }
}

/// Copy or decode a source into `<book dir>/<area>/<folder...>/<target name>`.
pub(crate) fn archive_in(
    book_dir: &Path,
    req: &BillArchiveRequest,
) -> Result<BillArchiveResult, String> {
    validate_target_name(&req.target_name)?;
    if req.folder.len() > MAX_FOLDER_SEGMENTS {
        return Err("too many folder levels".to_string());
    }
    let bytes = read_source_bytes(&req.source)?;
    let sha = sha256_bytes(&bytes);

    let mut segments: Vec<String> = vec![req.area.dir_name().to_string()];
    segments.extend(req.folder.iter().map(|l| sanitize_component(l)));
    let mut dest_dir = book_dir.to_path_buf();
    for s in &segments {
        dest_dir.push(s);
    }
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("cannot create folder {}: {e}", dest_dir.display()))?;

    let existing = find_same_content(&dest_dir, &sha, bytes.len() as u64);
    let (file_name, deduplicated) = match existing {
        Some(name) => (name, true),
        None => {
            let target = req.target_name.clone();
            let name_for = move |n: u32| collision_name(&target, n);
            let dest = write_bytes_unique(&dest_dir, &name_for, &bytes)?;
            let name = dest
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| "archived file has no usable name".to_string())?
                .to_string();
            (name, false)
        }
    };
    let mut rel = segments;
    rel.push(file_name.clone());
    Ok(BillArchiveResult {
        relative_path: rel_string(&rel),
        absolute_path: dest_dir.join(&file_name).to_string_lossy().into_owned(),
        sha256: sha,
        deduplicated,
    })
}

/// Name of the first (sorted) regular file in `dir` with the same size and sha256.
fn find_same_content(dir: &Path, sha: &str, len: u64) -> Option<String> {
    let mut names: Vec<(String, PathBuf)> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
        .filter(|e| e.metadata().map(|m| m.len()).ok() == Some(len))
        .filter_map(|e| Some((e.file_name().to_str()?.to_string(), e.path())))
        .filter(|(n, _)| !n.starts_with(TEMP_PREFIX))
        .collect();
    names.sort();
    names
        .into_iter()
        .find(|(_, p)| sha256_file(p).ok().as_deref() == Some(sha))
        .map(|(n, _)| n)
}

// ---------------------------------------------------------------------------
// source scan

fn is_system_name(name: &str) -> bool {
    name.starts_with('.') || JUNK_NAMES.contains(&name.to_ascii_lowercase().as_str())
}

fn walk_source(dir: &Path, segments: &mut Vec<String>, out: &mut Vec<SourceScanEntry>) {
    let push = |out: &mut Vec<SourceScanEntry>,
                segs: &[String],
                path: &Path,
                size: u64,
                reason: Option<&'static str>| {
        out.push(SourceScanEntry {
            relative_segments: segs.to_vec(),
            absolute_path: path.to_string_lossy().into_owned(),
            size,
            skipped_reason: reason,
        });
    };
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => {
            push(out, segments, dir, 0, Some("unreadable"));
            return;
        }
    };
    let mut list: Vec<_> = entries.collect();
    list.sort_by_key(|e| e.as_ref().ok().map(|e| e.file_name()));
    for entry in list {
        let Ok(entry) = entry else {
            push(out, segments, dir, 0, Some("unreadable"));
            continue;
        };
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        segments.push(name.clone());
        let meta = fs::symlink_metadata(&path);
        match meta {
            Err(_) => push(out, segments, &path, 0, Some("unreadable")),
            Ok(m) if m.file_type().is_symlink() => {
                push(out, segments, &path, 0, Some("symlink"));
            }
            Ok(m) if is_system_name(&name) => {
                let size = if m.is_file() { m.len() } else { 0 };
                push(out, segments, &path, size, Some("system"));
            }
            Ok(m) if m.is_dir() => {
                if segments.len() >= MAX_WALK_DEPTH {
                    push(out, segments, &path, 0, Some("too_deep"));
                } else {
                    walk_source(&path, segments, out);
                }
            }
            Ok(m) if m.is_file() => {
                let reason = (segments.len() > MAX_SCAN_DEPTH).then_some("too_deep");
                push(out, segments, &path, m.len(), reason);
            }
            // Sockets, devices and other special files.
            Ok(_) => push(out, segments, &path, 0, Some("unreadable")),
        }
        segments.pop();
    }
}

/// One entry per file under `root` (read-only walk, symlinks not followed).
pub(crate) fn scan_source_in(root: &Path) -> Result<Vec<SourceScanEntry>, String> {
    let meta =
        fs::metadata(root).map_err(|e| format!("cannot read folder {}: {e}", root.display()))?;
    if !meta.is_dir() {
        return Err(format!("not a folder: {}", root.display()));
    }
    let mut out = Vec::new();
    walk_source(root, &mut Vec::new(), &mut out);
    Ok(out)
}

// ---------------------------------------------------------------------------
// library scan

fn walk_library(
    area: &'static str,
    dir: &Path,
    segments: &mut Vec<String>,
    out: &mut Vec<LibraryScanEntry>,
) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(());
    };
    let mut list: Vec<_> = entries.flatten().collect();
    list.sort_by_key(|e| e.file_name());
    for entry in list {
        let Ok(ft) = entry.file_type() else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if ft.is_dir() && segments.len() < MAX_WALK_DEPTH {
            segments.push(name);
            walk_library(area, &entry.path(), segments, out)?;
            segments.pop();
        } else if ft.is_file() {
            if name.starts_with(TEMP_PREFIX) || (segments.is_empty() && name == "index.csv") {
                continue;
            }
            let sha = sha256_file(&entry.path())
                .map_err(|e| format!("cannot read {}: {e}", entry.path().display()))?;
            let mut rel = vec![area.to_string()];
            rel.extend(segments.iter().cloned());
            rel.push(name);
            out.push(LibraryScanEntry {
                area,
                relative_path: rel_string(&rel),
                sha256: sha,
                absolute_path: String::new(),
            });
        }
    }
    Ok(())
}

pub(crate) fn scan_library_in(book_dir: &Path) -> Result<Vec<LibraryScanEntry>, String> {
    let mut out = Vec::new();
    for area in AREAS {
        walk_library(area, &book_dir.join(area), &mut Vec::new(), &mut out)?;
    }
    // Same guard as opening a file: only paths inside the area folder get an absolute path.
    out.retain_mut(
        |entry| match guard_library_path(book_dir, &entry.relative_path) {
            Ok(abs) => {
                entry.absolute_path = abs.to_string_lossy().into_owned();
                true
            }
            Err(_) => false,
        },
    );
    Ok(out)
}

// ---------------------------------------------------------------------------
// index.csv

fn index_temp_path(dir: &Path) -> PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    dir.join(format!(
        "{TEMP_PREFIX}index-{}-{seq}.tmp",
        std::process::id()
    ))
}

pub(crate) fn write_index_in(book_dir: &Path, area: &str, csv: &str) -> Result<(), String> {
    if !AREAS.contains(&area) {
        return Err(format!("unknown area: {area}"));
    }
    let dir = book_dir.join(area);
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create folder {}: {e}", dir.display()))?;
    let tmp = index_temp_path(&dir);
    let result = (|| -> Result<(), String> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("cannot write index in {}: {e}", dir.display()))?;
        f.write_all(csv.as_bytes())
            .and_then(|_| f.flush())
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("cannot write index: {e}"))?;
        drop(f);
        fs::rename(&tmp, dir.join("index.csv"))
            .map_err(|e| format!("cannot replace index.csv: {e}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

// ---------------------------------------------------------------------------
// open / reveal guard

/// Validate a library-relative path and return its canonical absolute path (inside the
/// book's `bills` or `insurance` folder). Rejects absolute paths, `..`, other folders and
/// symlinks that resolve outside.
pub(crate) fn guard_library_path(book_dir: &Path, relative: &str) -> Result<PathBuf, String> {
    let rejected = || "That file is not inside the bills or insurance folder.".to_string();
    if relative.is_empty() || relative.contains('\\') || relative.contains('\0') {
        return Err(rejected());
    }
    let rel = Path::new(relative);
    let mut parts: Vec<&std::ffi::OsStr> = Vec::new();
    for c in rel.components() {
        match c {
            Component::Normal(p) => parts.push(p),
            _ => return Err(rejected()),
        }
    }
    let area = parts
        .first()
        .and_then(|p| p.to_str())
        .filter(|a| AREAS.contains(a))
        .ok_or_else(rejected)?;
    if parts.len() < 2 {
        return Err(rejected());
    }
    let area_dir = fs::canonicalize(book_dir.join(area)).map_err(|_| rejected())?;
    let canon =
        fs::canonicalize(book_dir.join(rel)).map_err(|e| format!("cannot find that file: {e}"))?;
    if !canon.starts_with(&area_dir) || !canon.is_file() {
        return Err(rejected());
    }
    Ok(canon)
}

/// Only allowlisted document types may be opened by the OS; anything else must be revealed.
pub(crate) fn check_open_extension(path: &Path) -> Result<(), String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if OPEN_EXTENSIONS.contains(&ext.as_str()) {
        Ok(())
    } else {
        Err("This file type is not opened from here. Use Show in folder instead.".to_string())
    }
}

/// Full validation for `bills_open_file`.
pub(crate) fn guard_open_path(book_dir: &Path, relative: &str) -> Result<PathBuf, String> {
    let canon = guard_library_path(book_dir, relative)?;
    check_open_extension(&canon)?;
    Ok(canon)
}

// ---------------------------------------------------------------------------
// commands

#[tauri::command]
pub async fn bills_archive_file(
    state: State<'_, OpenBookState>,
    request: BillArchiveRequest,
) -> Result<BillArchiveResult, String> {
    let dir = current_book_dir(&state)?;
    tauri::async_runtime::spawn_blocking(move || archive_in(&dir, &request))
        .await
        .map_err(|e| format!("archive task failed: {e}"))?
}

#[tauri::command]
pub async fn bills_scan_source(
    state: State<'_, OpenBookState>,
    root: String,
) -> Result<Vec<SourceScanEntry>, String> {
    current_book_dir(&state)?;
    tauri::async_runtime::spawn_blocking(move || scan_source_in(Path::new(&root)))
        .await
        .map_err(|e| format!("scan task failed: {e}"))?
}

#[tauri::command]
pub async fn bills_scan_library(
    state: State<'_, OpenBookState>,
) -> Result<Vec<LibraryScanEntry>, String> {
    let dir = current_book_dir(&state)?;
    tauri::async_runtime::spawn_blocking(move || scan_library_in(&dir))
        .await
        .map_err(|e| format!("scan task failed: {e}"))?
}

#[tauri::command]
pub fn bills_write_index(
    state: State<'_, OpenBookState>,
    area: String,
    csv_text: String,
) -> Result<(), String> {
    let dir = current_book_dir(&state)?;
    write_index_in(&dir, &area, &csv_text)
}

#[tauri::command]
pub fn bills_open_file(
    app: tauri::AppHandle,
    state: State<'_, OpenBookState>,
    relative_path: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = current_book_dir(&state)?;
    let path = guard_open_path(&dir, &relative_path)?;
    app.opener()
        .open_path(path.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| format!("cannot open the file: {e}"))
}

#[tauri::command]
pub fn bills_reveal_file(
    app: tauri::AppHandle,
    state: State<'_, OpenBookState>,
    relative_path: String,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = current_book_dir(&state)?;
    let path = guard_library_path(&dir, &relative_path)?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|e| format!("cannot show the file: {e}"))
}

// ---------------------------------------------------------------------------
// rename

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BillRenameRequest {
    /// The file now, relative to the book folder (`receipts/...`).
    pub relative_path: String,
    pub area: Area,
    pub folder: Vec<String>,
    pub target_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BillRenameResult {
    pub relative_path: String,
    pub absolute_path: String,
    /// False when the file already had this name and folder (nothing moved).
    pub renamed: bool,
}

/// Highest ` (n)` suffix tried before giving up on a free name.
const MAX_RENAME_ATTEMPTS: u32 = 500;

fn ext_of(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => name[i + 1..].to_ascii_lowercase(),
        _ => String::new(),
    }
}

/// Move a library file to `<area>/<folder...>/<target name>` inside the book folder, adding
/// ` (n)` when another file has that name. Never overwrites, never leaves the area, keeps the
/// file type, and does nothing when the file already has that name (or its ` (n)` form) in
/// that folder. An old folder left empty is removed.
pub(crate) fn rename_in(
    book_dir: &Path,
    req: &BillRenameRequest,
) -> Result<BillRenameResult, String> {
    validate_target_name(&req.target_name)?;
    if req.folder.len() > MAX_FOLDER_SEGMENTS {
        return Err("too many folder levels".to_string());
    }
    let area = req.area.dir_name();
    if !req.relative_path.starts_with(&format!("{area}/")) {
        return Err(format!("That file is not inside the {area} folder."));
    }
    let src = guard_library_path(book_dir, &req.relative_path)?;
    let current_name = src
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "the file has no usable name".to_string())?
        .to_string();
    if ext_of(&current_name) != ext_of(&req.target_name) {
        return Err("A file keeps its type when renamed.".to_string());
    }

    let mut segments: Vec<String> = vec![area.to_string()];
    segments.extend(req.folder.iter().map(|l| sanitize_component(l)));
    let mut dest_dir = book_dir.to_path_buf();
    for s in &segments {
        dest_dir.push(s);
    }
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("cannot create folder {}: {e}", dest_dir.display()))?;
    let dest_dir = fs::canonicalize(&dest_dir)
        .map_err(|e| format!("cannot open folder {}: {e}", dest_dir.display()))?;
    let area_dir = fs::canonicalize(book_dir.join(area))
        .map_err(|e| format!("cannot open the {area} folder: {e}"))?;
    if !dest_dir.starts_with(&area_dir) {
        return Err(format!("That folder is not inside the {area} folder."));
    }

    let result = |name: &str, renamed: bool| {
        let mut rel = segments.clone();
        rel.push(name.to_string());
        BillRenameResult {
            relative_path: rel_string(&rel),
            absolute_path: dest_dir.join(name).to_string_lossy().into_owned(),
            renamed,
        }
    };
    let same_dir = src.parent() == Some(dest_dir.as_path());
    if same_dir
        && (1..=MAX_RENAME_ATTEMPTS).any(|n| collision_name(&req.target_name, n) == current_name)
    {
        return Ok(result(&current_name, false));
    }
    for n in 1..=MAX_RENAME_ATTEMPTS {
        let name = collision_name(&req.target_name, n);
        let dest = dest_dir.join(&name);
        if dest.exists() || fs::symlink_metadata(&dest).is_ok() {
            continue;
        }
        fs::rename(&src, &dest).map_err(|e| format!("cannot rename the file: {e}"))?;
        if let Some(old_dir) = src.parent() {
            if old_dir != area_dir && old_dir.starts_with(&area_dir) {
                // Only succeeds when the folder is empty.
                let _ = fs::remove_dir(old_dir);
            }
        }
        return Ok(result(&name, true));
    }
    Err("no free file name for the renamed file".to_string())
}

#[tauri::command]
pub fn bills_rename_file(
    state: State<'_, OpenBookState>,
    request: BillRenameRequest,
) -> Result<BillRenameResult, String> {
    let dir = current_book_dir(&state)?;
    rename_in(&dir, &request)
}

// ---------------------------------------------------------------------------
// delete

/// Areas whose files are deleted with their document (receipts keep their files).
const DELETE_AREAS: [&str; 2] = ["bills", "insurance"];

/// Delete a bill or insurance file from the book folder, and any folder left empty by it (up to
/// the area folder). `Ok(false)` when the file is already gone. Refuses anything outside the
/// bills and insurance folders, folders, and links.
pub(crate) fn delete_in(book_dir: &Path, relative: &str) -> Result<bool, String> {
    let rejected = || "That file is not inside the bills or insurance folder.".to_string();
    let area = relative.split('/').next().unwrap_or_default();
    if !DELETE_AREAS.contains(&area) {
        return Err(rejected());
    }
    let rel = Path::new(relative);
    if relative.contains('\\')
        || relative.contains('\0')
        || rel.components().count() < 2
        || !rel.components().all(|c| matches!(c, Component::Normal(_)))
    {
        return Err(rejected());
    }
    let joined = book_dir.join(rel);
    match fs::symlink_metadata(&joined) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("cannot read the file: {e}")),
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => return Err(rejected()),
        Ok(_) => {}
    }
    let canon = guard_library_path(book_dir, relative)?;
    fs::remove_file(&canon).map_err(|e| format!("cannot delete the file: {e}"))?;
    if let Ok(area_dir) = fs::canonicalize(book_dir.join(area)) {
        let mut dir = canon.parent().map(Path::to_path_buf);
        while let Some(d) = dir {
            if d == area_dir || !d.starts_with(&area_dir) || fs::remove_dir(&d).is_err() {
                break;
            }
            dir = d.parent().map(Path::to_path_buf);
        }
    }
    Ok(true)
}

/// Delete a bill or insurance document's file (see `delete_in`); false when it was already gone.
#[tauri::command]
pub fn bills_delete_file(
    state: State<'_, OpenBookState>,
    relative_path: String,
) -> Result<bool, String> {
    let dir = current_book_dir(&state)?;
    delete_in(&dir, &relative_path)
}

/// Full path of a file in the book's library (checked to lie inside it), so the app can read
/// it again, for example to split a saved receipt.
#[tauri::command]
pub fn bills_library_file_path(
    state: State<'_, OpenBookState>,
    relative_path: String,
) -> Result<String, String> {
    let dir = current_book_dir(&state)?;
    let path = guard_library_path(&dir, &relative_path)?;
    Ok(path.to_string_lossy().into_owned())
}
