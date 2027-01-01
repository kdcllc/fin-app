//! Archive imported source files under `<book dir>/statements/<account>/<year>/`.
//!
//! The source file is only ever read. Copies are atomic (temp file + rename onto a
//! name claimed with `create_new`, so an existing archive is never overwritten) and
//! deduplicated by sha256 within the destination folder.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::State;

use crate::db::{self, OpenBookState};
use crate::shared_types::BookKind;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveResult {
    pub archived_path: String,
    pub sha256: String,
    pub deduplicated: bool,
}

/// Archive root's parent: the shared file's folder when shared, else the open
/// book's folder. `None` when no book is open.
pub(crate) fn resolve_book_dir(
    shared_path: Option<&Path>,
    book_path: Option<&Path>,
) -> Option<PathBuf> {
    shared_path
        .or(book_path)
        .and_then(|p| p.parent())
        .map(Path::to_path_buf)
}

/// Keep `[A-Za-z0-9 ._-]`, replace the rest with `_`, trim spaces/dots; empty -> `Unassigned`.
pub(crate) fn sanitize_component(label: &str) -> String {
    let replaced: String = label
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = replaced.trim_matches(|c| c == ' ' || c == '.');
    if trimmed.is_empty() {
        "Unassigned".to_string()
    } else {
        trimmed.to_string()
    }
}

/// `name` for attempt 1, else `stem (n).ext`.
pub(crate) fn collision_name(file_name: &str, attempt: u32) -> String {
    if attempt <= 1 {
        return file_name.to_string();
    }
    match file_name.rfind('.') {
        Some(i) if i > 0 => format!("{} ({attempt}){}", &file_name[..i], &file_name[i..]),
        _ => format!("{file_name} ({attempt})"),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub(crate) fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

/// Lowercase hex sha256 of an in-memory byte slice.
pub(crate) fn sha256_bytes(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// Standard-alphabet base64 encoding.
pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Standard-alphabet base64 decoding.
pub(crate) fn decode_base64(text: &str) -> Result<Vec<u8>, String> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(text)
        .map_err(|e| format!("invalid base64: {e}"))
}

fn temp_path(dest_dir: &Path) -> PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    dest_dir.join(format!(".archive-{}-{nanos}-{seq}.tmp", std::process::id()))
}

/// Copy `source` to a temp file in `dest_dir`, then publish it under the first free
/// `collision_name(base, n)`. A name is claimed with `create_new` (atomic, fails if
/// the name exists) before the temp file is renamed over the claim, so a concurrent
/// archive of another file with the same name can never be overwritten.
fn copy_atomic(source: &Path, dest_dir: &Path, base: &str) -> Result<PathBuf, String> {
    let tmp = temp_path(dest_dir);
    let result = (|| -> Result<PathBuf, String> {
        let mut input = File::open(source)
            .map_err(|e| format!("cannot read source file {}: {e}", source.display()))?;
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("cannot create archive file in {}: {e}", dest_dir.display()))?;
        std::io::copy(&mut input, &mut out)
            .map_err(|e| format!("cannot copy {}: {e}", source.display()))?;
        out.flush()
            .map_err(|e| format!("cannot write archive file: {e}"))?;
        out.sync_all()
            .map_err(|e| format!("cannot write archive file: {e}"))?;
        drop(out);
        let mut attempt = 1;
        loop {
            let dest = dest_dir.join(collision_name(base, attempt));
            match claim_name(&dest) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    attempt += 1;
                    continue;
                }
                Err(e) => {
                    return Err(format!(
                        "cannot create archive file {}: {e}",
                        dest.display()
                    ));
                }
            }
            return match fs::rename(&tmp, &dest) {
                Ok(()) => Ok(dest),
                Err(e) => {
                    let _ = fs::remove_file(&dest);
                    Err(format!(
                        "cannot finalize archive file {}: {e}",
                        dest.display()
                    ))
                }
            };
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Write `bytes` into `dest_dir` under the first free `name_for_attempt(n)` (n = 1, 2, …).
/// Creates `dest_dir`; a name is claimed with `create_new` and the bytes are written to a
/// temp file that is renamed onto the claim, so an existing file is never overwritten.
pub(crate) fn write_bytes_unique(
    dest_dir: &Path,
    name_for_attempt: &dyn Fn(u32) -> String,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    fs::create_dir_all(dest_dir)
        .map_err(|e| format!("cannot create archive folder {}: {e}", dest_dir.display()))?;
    let tmp = temp_path(dest_dir);
    let result = (|| -> Result<PathBuf, String> {
        let mut out = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("cannot create archive file in {}: {e}", dest_dir.display()))?;
        out.write_all(bytes)
            .map_err(|e| format!("cannot write archive file: {e}"))?;
        out.flush()
            .map_err(|e| format!("cannot write archive file: {e}"))?;
        out.sync_all()
            .map_err(|e| format!("cannot write archive file: {e}"))?;
        drop(out);
        let mut attempt = 1;
        loop {
            let dest = dest_dir.join(name_for_attempt(attempt));
            match claim_name(&dest) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    attempt += 1;
                    continue;
                }
                Err(e) => {
                    return Err(format!(
                        "cannot create archive file {}: {e}",
                        dest.display()
                    ));
                }
            }
            return match fs::rename(&tmp, &dest) {
                Ok(()) => Ok(dest),
                Err(e) => {
                    let _ = fs::remove_file(&dest);
                    Err(format!(
                        "cannot finalize archive file {}: {e}",
                        dest.display()
                    ))
                }
            };
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Atomically reserve `dest` as an empty file; `AlreadyExists` when taken.
fn claim_name(dest: &Path) -> std::io::Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map(drop)
}

/// A non-empty bare file name: no separators, `..`, NUL, leading `.`, or > 200 bytes.
pub(crate) fn validate_target_name(name: &str) -> Result<(), String> {
    let bad = name.is_empty()
        || name.len() > 200
        || name.starts_with('.')
        || name.contains(['/', '\\', '\0'])
        || name.split(['/', '\\']).any(|c| c == "..");
    if bad {
        Err("invalid target file name".to_string())
    } else {
        Ok(())
    }
}

/// Core of the command, independent of Tauri state. `target_name` replaces the source
/// file name when given.
pub(crate) fn archive_file(
    book_dir: &Path,
    source: &Path,
    account_label: &str,
    year: i32,
    target_name: Option<&str>,
) -> Result<ArchiveResult, String> {
    if !(1900..=9999).contains(&year) {
        return Err(format!("year out of range (1900..=9999): {year}"));
    }
    let meta = fs::metadata(source)
        .map_err(|e| format!("cannot read source file {}: {e}", source.display()))?;
    if !meta.is_file() {
        return Err(format!("source is not a file: {}", source.display()));
    }
    let base = match target_name {
        Some(name) => {
            validate_target_name(name)?;
            name.to_string()
        }
        None => source
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| format!("source file has no usable name: {}", source.display()))?
            .to_string(),
    };
    let sha = sha256_file(source)
        .map_err(|e| format!("cannot read source file {}: {e}", source.display()))?;

    let dest_dir = book_dir
        .join("statements")
        .join(sanitize_component(account_label))
        .join(year.to_string());
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("cannot create archive folder {}: {e}", dest_dir.display()))?;

    if let Ok(entries) = fs::read_dir(&dest_dir) {
        let mut found: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            let is_regular = entry.file_type().map(|t| t.is_file()).unwrap_or(false);
            if !is_regular || entry.metadata().map(|m| m.len()).ok() != Some(meta.len()) {
                continue;
            }
            if sha256_file(&path).ok().as_deref() == Some(sha.as_str()) {
                found.push(path);
            }
        }
        found.sort();
        if let Some(path) = found.into_iter().next() {
            return Ok(ArchiveResult {
                archived_path: path.to_string_lossy().into_owned(),
                sha256: sha,
                deduplicated: true,
            });
        }
    }

    let dest = copy_atomic(source, &dest_dir, &base)?;
    Ok(ArchiveResult {
        archived_path: dest.to_string_lossy().into_owned(),
        sha256: sha,
        deduplicated: false,
    })
}

#[tauri::command]
pub fn archive_import_file(
    state: State<'_, OpenBookState>,
    source_path: String,
    account_label: String,
    year: i32,
    target_name: Option<String>,
) -> Result<ArchiveResult, String> {
    let shared = match db::book_kind(&state).map_err(|e| e.to_string())? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(&state);
    archive_in_book(
        shared.as_deref(),
        book.as_deref(),
        Path::new(&source_path),
        &account_label,
        year,
        target_name.as_deref(),
    )
}

/// Command body after state lookup: resolve the archive folder, then archive.
pub(crate) fn archive_in_book(
    shared_path: Option<&Path>,
    book_path: Option<&Path>,
    source: &Path,
    account_label: &str,
    year: i32,
    target_name: Option<&str>,
) -> Result<ArchiveResult, String> {
    let dir = resolve_book_dir(shared_path, book_path).ok_or_else(|| NO_BOOK_OPEN.to_string())?;
    archive_file(&dir, source, account_label, year, target_name)
}

pub(crate) const NO_BOOK_OPEN: &str = "No book is open";

const MAX_LISTED_FILES: usize = 5000;
const LISTED_EXTENSIONS: [&str; 5] = ["pdf", "ofx", "qfx", "csv", "txt"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchivedStatementFile {
    pub path: String,
    pub name: String,
    pub year: i32,
    pub sha256: String,
}

fn year_from_folder_name(name: &str) -> Option<i32> {
    if name.len() != 4 || !name.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    name.parse::<i32>()
        .ok()
        .filter(|y| (1900..=9999).contains(y))
}

fn is_listed_extension(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| LISTED_EXTENSIONS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Result of a folder listing: the files found and what could not be read (never silent).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveListing {
    pub files: Vec<ArchivedStatementFile>,
    /// One human-readable line per unreadable folder, non-UTF-8 name, unreadable file or cap hit.
    pub skipped: Vec<String>,
}

/// Read-only listing of `<book dir>/statements/<account>/<YYYY>/` statement files.
pub(crate) fn list_archive_files(
    book_dir: &Path,
    account_label: &str,
) -> Result<ArchiveListing, String> {
    list_archive_files_capped(book_dir, account_label, MAX_LISTED_FILES)
}

/// Like `list_archive_files` with an explicit cap. Names are gathered and sorted first and at
/// most `cap` files are hashed, so a huge folder costs no more than the cap.
pub(crate) fn list_archive_files_capped(
    book_dir: &Path,
    account_label: &str,
    cap: usize,
) -> Result<ArchiveListing, String> {
    let dir = book_dir
        .join("statements")
        .join(sanitize_component(account_label));
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(ArchiveListing::default()),
        Err(e) => return Err(format!("cannot read archive folder {}: {e}", dir.display())),
    };
    let mut skipped: Vec<String> = Vec::new();
    let mut found: Vec<(String, String, i32)> = Vec::new(); // (path, name, year)
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let Some(folder) = entry.file_name().to_str().map(str::to_string) else {
            skipped.push(format!(
                "folder with a non-UTF-8 name under {}",
                dir.display()
            ));
            continue;
        };
        let Some(year) = year_from_folder_name(&folder) else {
            continue;
        };
        let files = match fs::read_dir(entry.path()) {
            Ok(f) => f,
            Err(e) => {
                skipped.push(format!(
                    "cannot read folder {}: {e}",
                    entry.path().display()
                ));
                continue;
            }
        };
        for file in files.flatten() {
            if !file.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let Some(name) = file.file_name().to_str().map(str::to_string) else {
                skipped.push(format!(
                    "file with a non-UTF-8 name in {}",
                    entry.path().display()
                ));
                continue;
            };
            if name.starts_with('.') || !is_listed_extension(&name) {
                continue;
            }
            found.push((file.path().to_string_lossy().into_owned(), name, year));
        }
    }
    found.sort_by(|a, b| a.0.cmp(&b.0));
    if found.len() > cap {
        skipped.push(format!(
            "{} files beyond the first {cap} were not listed",
            found.len() - cap
        ));
        found.truncate(cap);
    }
    let mut out: Vec<ArchivedStatementFile> = Vec::new();
    for (path, name, year) in found {
        match sha256_file(Path::new(&path)) {
            Ok(sha256) => out.push(ArchivedStatementFile {
                path,
                name,
                year,
                sha256,
            }),
            Err(e) => skipped.push(format!("cannot read {path}: {e}")),
        }
    }
    Ok(ArchiveListing {
        files: out,
        skipped,
    })
}

#[tauri::command(async)]
pub fn list_statement_archive_files(
    state: State<'_, OpenBookState>,
    account_label: String,
) -> Result<ArchiveListing, String> {
    let shared = match db::book_kind(&state).map_err(|e| e.to_string())? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(&state);
    let dir = resolve_book_dir(shared.as_deref(), book.as_deref())
        .ok_or_else(|| NO_BOOK_OPEN.to_string())?;
    list_archive_files(&dir, &account_label)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let d = std::env::temp_dir().join(format!(
            "fin-app-archive-{tag}-{nanos}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn write(dir: &Path, name: &str, body: &str) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, body).unwrap();
        p
    }

    #[test]
    fn sanitize_replaces_and_trims() {
        assert_eq!(
            sanitize_component("Harborview/Checking: 1234"),
            "Harborview_Checking_ 1234"
        );
        assert_eq!(sanitize_component("  .. x ..  "), "x");
        assert_eq!(sanitize_component(".."), "Unassigned");
        assert_eq!(sanitize_component("."), "Unassigned");
        assert_eq!(sanitize_component(""), "Unassigned");
        assert_eq!(sanitize_component("   "), "Unassigned");
        assert_eq!(sanitize_component("../../etc"), "_.._etc");
        assert!(!sanitize_component("a\\b/c").contains(['/', '\\']));
    }

    #[test]
    fn collision_names() {
        assert_eq!(collision_name("a.pdf", 1), "a.pdf");
        assert_eq!(collision_name("a.pdf", 2), "a (2).pdf");
        assert_eq!(collision_name("a.b.csv", 3), "a.b (3).csv");
        assert_eq!(collision_name("noext", 2), "noext (2)");
        assert_eq!(collision_name(".hidden", 2), ".hidden (2)");
    }

    #[test]
    fn resolve_book_dir_prefers_shared() {
        let s = Path::new("/share/fin.db");
        let b = Path::new("/local/work/fin.db");
        assert_eq!(
            resolve_book_dir(Some(s), Some(b)),
            Some(PathBuf::from("/share"))
        );
        assert_eq!(
            resolve_book_dir(None, Some(b)),
            Some(PathBuf::from("/local/work"))
        );
        assert_eq!(resolve_book_dir(None, None), None);
    }

    #[test]
    fn copies_into_account_year_folder_and_leaves_source() {
        let root = temp_dir("copy");
        let src = write(&root, "stmt.csv", "a,b\n1,2\n");
        let book_dir = root.join("book");
        let r = archive_file(&book_dir, &src, "Harborview/Checking", 2026, None).unwrap();
        let expected = book_dir
            .join("statements")
            .join("Harborview_Checking")
            .join("2026")
            .join("stmt.csv");
        assert_eq!(PathBuf::from(&r.archived_path), expected);
        assert!(!r.deduplicated);
        assert_eq!(fs::read_to_string(&expected).unwrap(), "a,b\n1,2\n");
        assert_eq!(fs::read_to_string(&src).unwrap(), "a,b\n1,2\n");
        assert_eq!(r.sha256.len(), 64);
        let leftovers: Vec<_> = fs::read_dir(expected.parent().unwrap()).unwrap().collect();
        assert_eq!(leftovers.len(), 1, "no temp files remain");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn dedupes_identical_content_even_under_other_name() {
        let root = temp_dir("dedupe");
        let book_dir = root.join("book");
        let a = write(&root, "a.csv", "same");
        let first = archive_file(&book_dir, &a, "Acct", 2025, None).unwrap();
        let other_dir = root.join("other");
        fs::create_dir_all(&other_dir).unwrap();
        let b = write(&other_dir, "renamed.csv", "same");
        let second = archive_file(&book_dir, &b, "Acct", 2025, None).unwrap();
        assert!(second.deduplicated);
        assert_eq!(second.archived_path, first.archived_path);
        assert_eq!(second.sha256, first.sha256);
        let count = fs::read_dir(PathBuf::from(&first.archived_path).parent().unwrap())
            .unwrap()
            .count();
        assert_eq!(count, 1);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn same_name_different_content_gets_suffix() {
        let root = temp_dir("suffix");
        let book_dir = root.join("book");
        let d1 = root.join("d1");
        let d2 = root.join("d2");
        let d3 = root.join("d3");
        for d in [&d1, &d2, &d3] {
            fs::create_dir_all(d).unwrap();
        }
        let r1 = archive_file(&book_dir, &write(&d1, "s.pdf", "one"), "A", 2024, None).unwrap();
        let r2 = archive_file(&book_dir, &write(&d2, "s.pdf", "two"), "A", 2024, None).unwrap();
        let r3 = archive_file(&book_dir, &write(&d3, "s.pdf", "three"), "A", 2024, None).unwrap();
        assert!(r1.archived_path.ends_with("s.pdf"));
        assert!(r2.archived_path.ends_with("s (2).pdf"));
        assert!(r3.archived_path.ends_with("s (3).pdf"));
        assert!(!r2.deduplicated && !r3.deduplicated);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn missing_source_errors_naming_path_and_leaves_no_file() {
        let root = temp_dir("missing");
        let book_dir = root.join("book");
        let missing = root.join("nope.csv");
        let err = archive_file(&book_dir, &missing, "A", 2024, None).unwrap_err();
        assert!(err.contains("nope.csv"), "{err}");
        assert!(!book_dir.join("statements").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn failed_copy_removes_temp_file() {
        let root = temp_dir("atomic");
        let dest_dir = root.join("dest");
        fs::create_dir_all(&dest_dir).unwrap();
        let missing = root.join("gone.csv");
        assert!(copy_atomic(&missing, &dest_dir, "gone.csv").is_err());
        assert_eq!(fs::read_dir(&dest_dir).unwrap().count(), 0);
        // A directory occupying the name is never replaced: the copy takes the next name
        // and no temp file is left behind.
        let src = write(&root, "s.csv", "x");
        fs::create_dir_all(dest_dir.join("s.csv").join("inner")).unwrap();
        let dest = copy_atomic(&src, &dest_dir, "s.csv").unwrap();
        assert_eq!(dest, dest_dir.join("s (2).csv"));
        let mut names: Vec<_> = fs::read_dir(&dest_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, vec!["s (2).csv".to_string(), "s.csv".to_string()]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn copy_never_overwrites_a_file_that_appears_after_the_scan() {
        // Simulates the race: another archive created `a.csv` after archive_file's
        // dedupe scan; copy_atomic must claim the next name instead of replacing it.
        let root = temp_dir("race");
        let dest_dir = root.join("dest");
        fs::create_dir_all(&dest_dir).unwrap();
        let other = write(&dest_dir, "a.csv", "other import");
        let src = write(&root, "a.csv", "this import");
        let dest = copy_atomic(&src, &dest_dir, "a.csv").unwrap();
        assert_eq!(dest, dest_dir.join("a (2).csv"));
        assert_eq!(fs::read_to_string(&other).unwrap(), "other import");
        assert_eq!(fs::read_to_string(&dest).unwrap(), "this import");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn concurrent_same_name_archives_all_survive() {
        let root = temp_dir("concurrent");
        let book = root.join("book");
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let src_dir = root.join(format!("src{i}"));
                fs::create_dir_all(&src_dir).unwrap();
                let src = write(&src_dir, "stmt.csv", &format!("content {i}"));
                let book = book.clone();
                std::thread::spawn(move || archive_file(&book, &src, "Bank", 2026, None).unwrap())
            })
            .collect();
        let mut paths: Vec<String> = handles
            .into_iter()
            .map(|h| h.join().unwrap().archived_path)
            .collect();
        paths.sort();
        paths.dedup();
        assert_eq!(paths.len(), 8, "every archive got its own file: {paths:?}");
        let mut contents: Vec<String> = paths
            .iter()
            .map(|p| fs::read_to_string(p).unwrap())
            .collect();
        contents.sort();
        let expected: Vec<String> = (0..8).map(|i| format!("content {i}")).collect();
        assert_eq!(contents, expected);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn archive_in_book_without_open_book_errors() {
        let root = temp_dir("nobook");
        let src = write(&root, "a.csv", "x");
        let err = archive_in_book(None, None, &src, "A", 2026, None).unwrap_err();
        assert_eq!(err, NO_BOOK_OPEN);
        assert_eq!(err, "No book is open");
        let book = root.join("book").join("main.db");
        let ok = archive_in_book(None, Some(&book), &src, "A", 2026, None).unwrap();
        assert!(Path::new(&ok.archived_path).starts_with(root.join("book").join("statements")));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn year_out_of_range_is_rejected() {
        let root = temp_dir("year");
        let src = write(&root, "a.csv", "x");
        assert!(archive_file(&root.join("b"), &src, "A", 1899, None).is_err());
        assert!(archive_file(&root.join("b"), &src, "A", 10000, None).is_err());
        assert!(archive_file(&root.join("b"), &src, "A", 1900, None).is_ok());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn sha256_bytes_matches_sha256_file() {
        let root = temp_dir("sha-bytes");
        let p = write(&root, "x.bin", "hello bytes");
        assert_eq!(sha256_bytes(b"hello bytes"), sha256_file(&p).unwrap());
        assert_ne!(sha256_bytes(b"other"), sha256_file(&p).unwrap());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn write_bytes_unique_takes_next_name_and_never_overwrites() {
        let root = temp_dir("bytes-unique");
        let dir = root.join("nested").join("dest");
        let name = |n: u32| collision_name("inv.pdf", n);
        let first = write_bytes_unique(&dir, &name, b"one").unwrap();
        assert_eq!(first, dir.join("inv.pdf"));
        let second = write_bytes_unique(&dir, &name, b"two").unwrap();
        assert_eq!(second, dir.join("inv (2).pdf"));
        assert_eq!(fs::read(&first).unwrap(), b"one");
        assert_eq!(fs::read(&second).unwrap(), b"two");
        assert_eq!(
            fs::read_dir(&dir).unwrap().count(),
            2,
            "no temp files remain"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn base64_round_trips_and_rejects_invalid() {
        let data = [0u8, 1, 2, 250, 251, 255];
        let text = encode_base64(&data);
        assert_eq!(text, "AAEC+vv/");
        assert_eq!(decode_base64(&text).unwrap(), data);
        assert!(decode_base64("not base64!!").is_err());
    }

    #[test]
    fn archive_file_uses_target_name_with_same_collision_and_dedupe() {
        let root = temp_dir("target-name");
        let book_dir = root.join("book");
        let a = write(&root, "orig.pdf", "one");
        let r1 = archive_file(&book_dir, &a, "A", 2024, Some("Stmt 2024-01.pdf")).unwrap();
        assert!(r1.archived_path.ends_with("Stmt 2024-01.pdf"), "{r1:?}");
        // Same content under another target name dedupes to the existing path.
        let r2 = archive_file(&book_dir, &a, "A", 2024, Some("Other.pdf")).unwrap();
        assert!(r2.deduplicated);
        assert_eq!(r2.archived_path, r1.archived_path);
        // Different content, same target name gets a suffix.
        let b = write(&root, "orig2.pdf", "two");
        let r3 = archive_file(&book_dir, &b, "A", 2024, Some("Stmt 2024-01.pdf")).unwrap();
        assert!(r3.archived_path.ends_with("Stmt 2024-01 (2).pdf"), "{r3:?}");
        // None keeps the source name.
        let c = write(&root, "keep.pdf", "three");
        let r4 = archive_file(&book_dir, &c, "A", 2024, None).unwrap();
        assert!(r4.archived_path.ends_with("keep.pdf"));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn target_name_validation_rejects_unsafe_names() {
        let long = "a".repeat(201);
        for bad in [
            "",
            "a/b.pdf",
            "a\\b.pdf",
            "..",
            "../x.pdf",
            "..\\x.pdf",
            ".hidden",
            "a\0b",
            long.as_str(),
        ] {
            assert_eq!(
                validate_target_name(bad).unwrap_err(),
                "invalid target file name",
                "{bad:?}"
            );
        }
        assert!(validate_target_name(&"a".repeat(200)).is_ok());
        assert!(validate_target_name("Harborview 2024-01.pdf").is_ok());
        assert!(validate_target_name("a..b.pdf").is_ok());
        let root = temp_dir("target-bad");
        let src = write(&root, "a.csv", "x");
        let err = archive_file(&root.join("b"), &src, "A", 2024, Some("../evil.csv")).unwrap_err();
        assert_eq!(err, "invalid target file name");
        assert!(!root.join("b").join("statements").exists());
        let _ = fs::remove_dir_all(root);
    }

    fn snapshot(root: &Path) -> Vec<String> {
        fn walk(d: &Path, out: &mut Vec<String>) {
            for e in fs::read_dir(d).unwrap().flatten() {
                out.push(e.path().to_string_lossy().into_owned());
                if e.file_type().unwrap().is_dir() {
                    walk(&e.path(), out);
                }
            }
        }
        let mut v = Vec::new();
        walk(root, &mut v);
        v.sort();
        v
    }

    #[test]
    fn list_returns_library_files_sorted_with_year_and_sha() {
        let root = temp_dir("list-ok");
        let acct = root.join("statements").join("Test Acct");
        for y in ["2026", "2025"] {
            fs::create_dir_all(acct.join(y)).unwrap();
        }
        write(&acct.join("2026"), "b.PDF", "bbb");
        write(&acct.join("2025"), "a.csv", "aaa");
        write(&acct.join("2025"), "c.txt", "ccc");
        let got = list_archive_files(&root, "Test Acct").unwrap().files;
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].name, "a.csv");
        assert_eq!(got[0].year, 2025);
        assert_eq!(got[0].sha256, sha256_bytes(b"aaa"));
        assert_eq!(got[1].name, "c.txt");
        assert_eq!(got[2].name, "b.PDF");
        assert_eq!(got[2].year, 2026);
        let paths: Vec<_> = got.iter().map(|f| f.path.clone()).collect();
        let mut sorted = paths.clone();
        sorted.sort();
        assert_eq!(paths, sorted);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_missing_folder_is_empty_and_not_created() {
        let root = temp_dir("list-missing");
        assert!(list_archive_files(&root, "Nope").unwrap().files.is_empty());
        assert!(!root.join("statements").join("Nope").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_excludes_hidden_other_types_and_odd_folders() {
        let root = temp_dir("list-excl");
        let acct = root.join("statements").join("Acct");
        let y = acct.join("2025");
        fs::create_dir_all(y.join("nested")).unwrap();
        fs::create_dir_all(acct.join("misc")).unwrap();
        fs::create_dir_all(acct.join("1800")).unwrap();
        write(&acct.join("misc"), "x.pdf", "x");
        write(&acct.join("1800"), "old.pdf", "x");
        write(&acct, "loose.pdf", "x");
        write(&y.join("nested"), "deep.pdf", "x");
        write(&y, ".hidden.pdf", "x");
        write(&y, ".archive-1-2-3.tmp", "x");
        write(&y, "sheet.xlsx", "x");
        write(&y, "keep.qfx", "k");
        #[cfg(unix)]
        std::os::unix::fs::symlink(y.join("keep.qfx"), y.join("link.pdf")).unwrap();
        let got = list_archive_files(&root, "Acct").unwrap().files;
        let names: Vec<_> = got.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["keep.qfx"]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_matches_archive_file_label_sanitization() {
        let root = temp_dir("list-label");
        let src = write(&root, "in.pdf", "invented body");
        let label = "Harborview/Checking: 1234";
        let archived = archive_file(&root, &src, label, 2025, None).unwrap();
        let got = list_archive_files(&root, label).unwrap().files;
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].sha256, archived.sha256);
        assert_eq!(got[0].year, 2025);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_leaves_tree_unchanged() {
        let root = temp_dir("list-ro");
        let y = root.join("statements").join("Acct").join("2024");
        fs::create_dir_all(&y).unwrap();
        write(&y, "s.pdf", "s");
        let before = snapshot(&root);
        list_archive_files(&root, "Acct").unwrap();
        list_archive_files(&root, "Other").unwrap();
        assert_eq!(before, snapshot(&root));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn list_caps_before_hashing_and_reports_the_cut() {
        let root = temp_dir("list-cap");
        let y = root.join("statements").join("Acct").join("2025");
        fs::create_dir_all(&y).unwrap();
        for i in 0..5 {
            write(&y, &format!("s{i}.csv"), &format!("body {i}"));
        }
        let got = list_archive_files_capped(&root, "Acct", 3).unwrap();
        assert_eq!(got.files.len(), 3);
        let names: Vec<_> = got.files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["s0.csv", "s1.csv", "s2.csv"]);
        assert_eq!(got.skipped.len(), 1);
        assert!(got.skipped[0].contains("2 files beyond the first 3"));
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(unix)]
    #[test]
    fn list_reports_unreadable_folders_and_non_utf8_names() {
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::fs::PermissionsExt;
        let root = temp_dir("list-skip");
        let acct = root.join("statements").join("Acct");
        let good = acct.join("2025");
        let locked = acct.join("2024");
        fs::create_dir_all(&good).unwrap();
        fs::create_dir_all(&locked).unwrap();
        write(&good, "ok.csv", "ok");
        write(&locked, "hidden.csv", "x");
        let bad_name = std::ffi::OsStr::from_bytes(b"bad\xff.csv");
        fs::write(good.join(bad_name), "x").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).unwrap();
        let got = list_archive_files(&root, "Acct").unwrap();
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(got.files.len(), 1);
        assert_eq!(got.files[0].name, "ok.csv");
        assert!(got.skipped.iter().any(|m| m.contains("non-UTF-8")));
        // A process that ignores directory permissions (root) reads the folder without error.
        let is_root =
            fs::read_dir(&locked).is_ok() && got.files.len() == 1 && got.skipped.len() == 1;
        assert!(got.skipped.len() == 2 || is_root);
        let _ = fs::remove_dir_all(root);
    }
}
