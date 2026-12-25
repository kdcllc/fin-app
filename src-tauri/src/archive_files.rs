//! Confined file operations on the archive folders next to the book: renaming archived
//! statement files and deleting archived invoice files.
//!
//! Every path from the UI is canonicalised and must lie under `<book dir>/statements/` or
//! `<book dir>/invoices/` (also canonicalised). Renames never overwrite: the target name is
//! claimed atomically (hard link, or an exclusive placeholder where links are unsupported).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::db::{self, OpenBookState};
use crate::import_archive::{collision_name, resolve_book_dir, validate_target_name, NO_BOOK_OPEN};
use crate::shared_types::BookKind;

const MAX_ATTEMPTS: u32 = 99;
const OUTSIDE_STATEMENTS: &str = "outside statements archive";
const OUTSIDE_INVOICES: &str = "outside invoices archive";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameRequest {
    pub from: String,
    pub to_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    pub from: String,
    pub to: Option<String>,
    /// `renamed` | `missing` | `unchanged` | `error`
    pub status: String,
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub path: String,
    /// `deleted` | `missing` | `error`
    pub status: String,
    pub message: Option<String>,
}

type LinkFn<'a> = &'a dyn Fn(&Path, &Path) -> io::Result<()>;

fn book_dir_of(state: &State<'_, OpenBookState>) -> Result<PathBuf, String> {
    let shared = match db::book_kind(state).map_err(|e| e.to_string())? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(state);
    resolve_book_dir(shared.as_deref(), book.as_deref()).ok_or_else(|| NO_BOOK_OPEN.to_string())
}

#[tauri::command]
pub fn rename_archived_statements(
    state: State<'_, OpenBookState>,
    renames: Vec<RenameRequest>,
) -> Result<Vec<RenameResult>, String> {
    let dir = book_dir_of(&state)?;
    Ok(rename_in_book(&dir, &renames, &|a, b| fs::hard_link(a, b)))
}

#[tauri::command]
pub fn delete_invoice_files(
    state: State<'_, OpenBookState>,
    paths: Vec<String>,
) -> Result<Vec<DeleteResult>, String> {
    let dir = book_dir_of(&state)?;
    Ok(delete_in_book(&dir, &paths))
}

#[tauri::command]
pub fn delete_statement_files(
    state: State<'_, OpenBookState>,
    paths: Vec<String>,
) -> Result<Vec<DeleteResult>, String> {
    let dir = book_dir_of(&state)?;
    Ok(delete_statements_in_book(&dir, &paths))
}

fn rename_result(
    from: &str,
    status: &str,
    to: Option<String>,
    msg: Option<String>,
) -> RenameResult {
    RenameResult {
        from: from.to_string(),
        to,
        status: status.to_string(),
        message: msg,
    }
}

pub(crate) fn rename_in_book(
    book_dir: &Path,
    renames: &[RenameRequest],
    link: LinkFn<'_>,
) -> Vec<RenameResult> {
    let root = book_dir.join("statements");
    renames
        .iter()
        .map(|r| rename_one(&root, &r.from, &r.to_name, link))
        .collect()
}

fn rename_one(root: &Path, from: &str, to_name: &str, link: LinkFn<'_>) -> RenameResult {
    let fail = |msg: String| rename_result(from, "error", None, Some(msg));
    if let Err(e) = validate_target_name(to_name) {
        return fail(e);
    }
    let canon = match fs::canonicalize(from) {
        Ok(c) => c,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return rename_result(from, "missing", None, None)
        }
        Err(e) => return fail(format!("cannot resolve {from}: {e}")),
    };
    let canon_root = match fs::canonicalize(root) {
        Ok(c) => c,
        Err(_) => return fail(OUTSIDE_STATEMENTS.to_string()),
    };
    if !canon.starts_with(&canon_root) || !canon.is_file() {
        return fail(OUTSIDE_STATEMENTS.to_string());
    }
    let from_path = Path::new(from);
    let (Some(parent), Some(from_name)) = (
        from_path.parent(),
        from_path.file_name().and_then(|n| n.to_str()),
    ) else {
        return fail(OUTSIDE_STATEMENTS.to_string());
    };
    if from_name == to_name {
        return rename_result(from, "unchanged", Some(from.to_string()), None);
    }
    for attempt in 1..=MAX_ATTEMPTS {
        let target = parent.join(collision_name(to_name, attempt));
        if target == from_path {
            return rename_result(from, "unchanged", Some(from.to_string()), None);
        }
        match claim_and_move(from_path, &target, link) {
            Ok(()) => {
                return rename_result(
                    from,
                    "renamed",
                    Some(target.to_string_lossy().into_owned()),
                    None,
                )
            }
            Err(ClaimError::Taken) => continue,
            Err(ClaimError::Failed(msg)) => return fail(msg),
        }
    }
    fail(format!("no free name for {to_name}"))
}

enum ClaimError {
    Taken,
    Failed(String),
}

/// Move `from` to `target` without ever overwriting an existing file.
fn claim_and_move(from: &Path, target: &Path, link: LinkFn<'_>) -> Result<(), ClaimError> {
    match link(from, target) {
        Ok(()) => {
            if let Err(e) = fs::remove_file(from) {
                let _ = fs::remove_file(target);
                return Err(ClaimError::Failed(format!(
                    "cannot remove {}: {e}",
                    from.display()
                )));
            }
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Err(ClaimError::Taken),
        Err(_) => {
            // Hard links unsupported (exFAT/vfat/SMB): claim with an exclusive placeholder,
            // then rename over just that empty placeholder.
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(target)
            {
                Ok(f) => drop(f),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    return Err(ClaimError::Taken)
                }
                Err(e) => {
                    return Err(ClaimError::Failed(format!(
                        "cannot create {}: {e}",
                        target.display()
                    )))
                }
            }
            if let Err(e) = fs::rename(from, target) {
                let _ = fs::remove_file(target);
                return Err(ClaimError::Failed(format!(
                    "cannot rename {}: {e}",
                    from.display()
                )));
            }
            Ok(())
        }
    }
}

pub(crate) fn delete_in_book(book_dir: &Path, paths: &[String]) -> Vec<DeleteResult> {
    let root = book_dir.join("invoices");
    paths
        .iter()
        .map(|p| delete_one(&root, OUTSIDE_INVOICES, p))
        .collect()
}

pub(crate) fn delete_statements_in_book(book_dir: &Path, paths: &[String]) -> Vec<DeleteResult> {
    let root = book_dir.join("statements");
    paths
        .iter()
        .map(|p| delete_one(&root, OUTSIDE_STATEMENTS, p))
        .collect()
}

fn delete_one(root: &Path, outside: &str, path: &str) -> DeleteResult {
    let result = |status: &str, msg: Option<String>| DeleteResult {
        path: path.to_string(),
        status: status.to_string(),
        message: msg,
    };
    // A symlink is never followed or removed: refuse it before canonicalising.
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return result("error", Some(outside.to_string()))
        }
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return result("missing", None),
        Err(e) => return result("error", Some(format!("cannot resolve {path}: {e}"))),
    }
    let canon = match fs::canonicalize(path) {
        Ok(c) => c,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return result("missing", None),
        Err(e) => return result("error", Some(format!("cannot resolve {path}: {e}"))),
    };
    let Ok(canon_root) = fs::canonicalize(root) else {
        return result("error", Some(outside.to_string()));
    };
    if !canon.starts_with(&canon_root) || !canon.is_file() {
        return result("error", Some(outside.to_string()));
    }
    match fs::remove_file(&canon) {
        Ok(()) => result("deleted", None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => result("missing", None),
        Err(e) => result("error", Some(format!("cannot delete {path}: {e}"))),
    }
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
            "fin-app-archive-files-{tag}-{nanos}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn stmt(book: &Path, name: &str, body: &str) -> PathBuf {
        let d = book.join("statements").join("Acct").join("2024");
        fs::create_dir_all(&d).unwrap();
        let p = d.join(name);
        fs::write(&p, body).unwrap();
        p
    }

    fn req(from: &Path, to: &str) -> RenameRequest {
        RenameRequest {
            from: from.to_string_lossy().into_owned(),
            to_name: to.to_string(),
        }
    }

    fn real_link(a: &Path, b: &Path) -> io::Result<()> {
        fs::hard_link(a, b)
    }

    fn run(book: &Path, r: RenameRequest) -> RenameResult {
        rename_in_book(book, &[r], &real_link).remove(0)
    }

    #[test]
    fn rename_ok() {
        let book = temp_dir("ren-ok");
        let f = stmt(&book, "a.pdf", "x");
        let res = run(&book, req(&f, "new.pdf"));
        assert_eq!(res.status, "renamed", "{res:?}");
        let to = PathBuf::from(res.to.unwrap());
        assert_eq!(to, f.parent().unwrap().join("new.pdf"));
        assert_eq!(fs::read_to_string(&to).unwrap(), "x");
        assert!(!f.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_unchanged_when_name_equal() {
        let book = temp_dir("ren-same");
        let f = stmt(&book, "a.pdf", "x");
        let res = run(&book, req(&f, "a.pdf"));
        assert_eq!(res.status, "unchanged");
        assert!(f.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_collision_gets_suffix_and_never_overwrites() {
        let book = temp_dir("ren-coll");
        let f = stmt(&book, "a.pdf", "mine");
        let other = stmt(&book, "new.pdf", "other");
        let other2 = stmt(&book, "new (2).pdf", "other2");
        let res = run(&book, req(&f, "new.pdf"));
        assert_eq!(res.status, "renamed", "{res:?}");
        let to = PathBuf::from(res.to.unwrap());
        assert_eq!(to.file_name().unwrap(), "new (3).pdf");
        assert_eq!(fs::read_to_string(&to).unwrap(), "mine");
        assert_eq!(fs::read_to_string(&other).unwrap(), "other");
        assert_eq!(fs::read_to_string(&other2).unwrap(), "other2");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_collision_first_free_is_two() {
        let book = temp_dir("ren-two");
        let f = stmt(&book, "a.pdf", "mine");
        stmt(&book, "new.pdf", "other");
        let res = run(&book, req(&f, "new.pdf"));
        assert!(res.to.unwrap().ends_with("new (2).pdf"));
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_missing() {
        let book = temp_dir("ren-missing");
        let f = stmt(&book, "a.pdf", "x");
        fs::remove_file(&f).unwrap();
        let res = run(&book, req(&f, "n.pdf"));
        assert_eq!(res.status, "missing");
        assert_eq!(res.to, None);
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_rejects_outside_path() {
        let book = temp_dir("ren-out");
        let _inside = stmt(&book, "a.pdf", "x");
        let outside = book.join("secret.txt");
        fs::write(&outside, "s").unwrap();
        let res = run(&book, req(&outside, "n.pdf"));
        assert_eq!(res.status, "error");
        assert_eq!(res.message.as_deref(), Some("outside statements archive"));
        assert!(outside.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_rejects_dotdot_escape() {
        let book = temp_dir("ren-dotdot");
        let inside = stmt(&book, "a.pdf", "x");
        let outside = book.join("secret.txt");
        fs::write(&outside, "s").unwrap();
        let sneaky = inside
            .parent()
            .unwrap()
            .join("..")
            .join("..")
            .join("..")
            .join("secret.txt");
        let res = run(&book, req(&sneaky, "n.pdf"));
        assert_eq!(res.status, "error", "{res:?}");
        assert!(outside.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[cfg(unix)]
    #[test]
    fn rename_rejects_symlink_pointing_outside() {
        let book = temp_dir("ren-symlink");
        let inside = stmt(&book, "a.pdf", "x");
        let outside = book.join("secret.txt");
        fs::write(&outside, "s").unwrap();
        let link = inside.parent().unwrap().join("evil.pdf");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let res = run(&book, req(&link, "n.pdf"));
        assert_eq!(res.status, "error", "{res:?}");
        assert!(outside.exists());
        assert!(link.symlink_metadata().is_ok());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_rejects_directory() {
        let book = temp_dir("ren-dir");
        let f = stmt(&book, "a.pdf", "x");
        let res = run(&book, req(f.parent().unwrap(), "n.pdf"));
        assert_eq!(res.status, "error");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_invalid_to_name_is_error_and_batch_continues() {
        let book = temp_dir("ren-invalid");
        let a = stmt(&book, "a.pdf", "x");
        let b = stmt(&book, "b.pdf", "y");
        let results = rename_in_book(
            &book,
            &[req(&a, "../evil.pdf"), req(&b, "ok.pdf")],
            &real_link,
        );
        assert_eq!(results[0].status, "error");
        assert_eq!(
            results[0].message.as_deref(),
            Some("invalid target file name")
        );
        assert!(a.exists());
        assert_eq!(results[1].status, "renamed");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_falls_back_on_permission_denied() {
        let book = temp_dir("ren-eperm");
        let f = stmt(&book, "a.pdf", "x");
        let link = |_: &Path, _: &Path| Err(io::Error::from(io::ErrorKind::PermissionDenied));
        let res = rename_in_book(&book, &[req(&f, "n.pdf")], &link).remove(0);
        assert_eq!(res.status, "renamed", "{res:?}");
        let to = PathBuf::from(res.to.unwrap());
        assert_eq!(fs::read_to_string(&to).unwrap(), "x");
        assert!(!f.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_falls_back_on_unsupported() {
        let book = temp_dir("ren-unsup");
        let f = stmt(&book, "a.pdf", "x");
        stmt(&book, "n.pdf", "existing");
        let link = |_: &Path, _: &Path| Err(io::Error::from(io::ErrorKind::Unsupported));
        let res = rename_in_book(&book, &[req(&f, "n.pdf")], &link).remove(0);
        assert_eq!(res.status, "renamed", "{res:?}");
        assert!(res.to.unwrap().ends_with("n (2).pdf"));
        let existing = f.parent().unwrap().join("n.pdf");
        assert_eq!(fs::read_to_string(existing).unwrap(), "existing");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_removes_placeholder_when_rename_fails() {
        let book = temp_dir("ren-placeholder");
        let f = stmt(&book, "a.pdf", "x");
        let dir = f.parent().unwrap().to_path_buf();
        // Remove the source after the permission-denied link so the fallback rename fails.
        let from = f.clone();
        let link = move |_: &Path, _: &Path| {
            fs::remove_file(&from).unwrap();
            Err(io::Error::from(io::ErrorKind::PermissionDenied))
        };
        let res = rename_in_book(&book, &[req(&f, "n.pdf")], &link).remove(0);
        assert_eq!(res.status, "error", "{res:?}");
        assert!(!dir.join("n.pdf").exists(), "placeholder removed");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_already_exists_advances_suffix() {
        let book = temp_dir("ren-advance");
        let f = stmt(&book, "a.pdf", "x");
        let calls = std::cell::RefCell::new(Vec::<String>::new());
        let link = |a: &Path, b: &Path| {
            calls
                .borrow_mut()
                .push(b.file_name().unwrap().to_string_lossy().into_owned());
            if calls.borrow().len() < 3 {
                Err(io::Error::from(io::ErrorKind::AlreadyExists))
            } else {
                fs::hard_link(a, b)
            }
        };
        let res = rename_in_book(&book, &[req(&f, "n.pdf")], &link).remove(0);
        assert_eq!(res.status, "renamed", "{res:?}");
        assert_eq!(*calls.borrow(), vec!["n.pdf", "n (2).pdf", "n (3).pdf"]);
        assert!(res.to.unwrap().ends_with("n (3).pdf"));
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn rename_removes_target_link_when_source_removal_fails() {
        let book = temp_dir("ren-rmfail");
        let f = stmt(&book, "a.pdf", "x");
        // Link succeeds but leaves the source un-removable: replace source with a
        // directory right after linking so remove_file(from) fails.
        let from = f.clone();
        let link = move |a: &Path, b: &Path| {
            fs::hard_link(a, b)?;
            fs::remove_file(&from).unwrap();
            fs::create_dir(&from).unwrap();
            Ok(())
        };
        let res = rename_in_book(&book, &[req(&f, "n.pdf")], &link).remove(0);
        assert_eq!(res.status, "error", "{res:?}");
        assert!(!f.parent().unwrap().join("n.pdf").exists());
        let _ = fs::remove_dir_all(book);
    }

    fn invoice(book: &Path, name: &str) -> PathBuf {
        let d = book.join("invoices").join("Cust").join("2024");
        fs::create_dir_all(&d).unwrap();
        let p = d.join(name);
        fs::write(&p, "pdf").unwrap();
        p
    }

    fn del(book: &Path, p: &Path) -> DeleteResult {
        delete_in_book(book, &[p.to_string_lossy().into_owned()]).remove(0)
    }

    #[test]
    fn delete_ok() {
        let book = temp_dir("del-ok");
        let f = invoice(&book, "i.pdf");
        assert_eq!(del(&book, &f).status, "deleted");
        assert!(!f.exists());
        assert!(f.parent().unwrap().exists(), "directories are kept");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn delete_missing() {
        let book = temp_dir("del-missing");
        let f = invoice(&book, "i.pdf");
        fs::remove_file(&f).unwrap();
        assert_eq!(del(&book, &f).status, "missing");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn delete_outside_rejected() {
        let book = temp_dir("del-out");
        let f = invoice(&book, "i.pdf");
        let outside = stmt(&book, "s.pdf", "x");
        let res = del(&book, &outside);
        assert_eq!(res.status, "error");
        assert_eq!(res.message.as_deref(), Some("outside invoices archive"));
        assert!(outside.exists());
        let sneaky = f
            .parent()
            .unwrap()
            .join("..")
            .join("..")
            .join("..")
            .join("statements")
            .join("Acct")
            .join("2024")
            .join("s.pdf");
        assert_eq!(del(&book, &sneaky).status, "error");
        assert!(outside.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[cfg(unix)]
    #[test]
    fn delete_symlink_pointing_outside_rejected() {
        let book = temp_dir("del-symlink");
        let f = invoice(&book, "i.pdf");
        let outside = book.join("secret.txt");
        fs::write(&outside, "s").unwrap();
        let link = f.parent().unwrap().join("evil.pdf");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(del(&book, &link).status, "error");
        assert!(outside.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn delete_directory_rejected() {
        let book = temp_dir("del-dir");
        let f = invoice(&book, "i.pdf");
        let dir = f.parent().unwrap();
        assert_eq!(del(&book, dir).status, "error");
        assert!(f.exists());
        let _ = fs::remove_dir_all(book);
    }

    fn del_stmt(book: &Path, p: &Path) -> DeleteResult {
        delete_statements_in_book(book, &[p.to_string_lossy().into_owned()]).remove(0)
    }

    #[test]
    fn delete_statement_ok_keeps_directories() {
        let book = temp_dir("dels-ok");
        let f = stmt(&book, "a.pdf", "x");
        assert_eq!(del_stmt(&book, &f).status, "deleted");
        assert!(!f.exists());
        assert!(f.parent().unwrap().exists(), "directories are kept");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn delete_statement_missing() {
        let book = temp_dir("dels-missing");
        let f = stmt(&book, "a.pdf", "x");
        fs::remove_file(&f).unwrap();
        assert_eq!(del_stmt(&book, &f).status, "missing");
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn delete_statement_outside_rejected() {
        let book = temp_dir("dels-out");
        let f = stmt(&book, "a.pdf", "x");
        let inv = invoice(&book, "i.pdf");
        let res = del_stmt(&book, &inv);
        assert_eq!(res.status, "error");
        assert_eq!(res.message.as_deref(), Some("outside statements archive"));
        assert!(inv.exists());
        let sneaky = f
            .parent()
            .unwrap()
            .join("..")
            .join("..")
            .join("..")
            .join("invoices")
            .join("Cust")
            .join("2024")
            .join("i.pdf");
        assert_eq!(del_stmt(&book, &sneaky).status, "error");
        assert!(inv.exists());
        assert!(f.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[test]
    fn delete_statement_directory_rejected() {
        let book = temp_dir("dels-dir");
        let f = stmt(&book, "a.pdf", "x");
        assert_eq!(del_stmt(&book, f.parent().unwrap()).status, "error");
        assert!(f.exists());
        let _ = fs::remove_dir_all(book);
    }

    #[cfg(unix)]
    #[test]
    fn delete_statement_symlink_outside_rejected() {
        let book = temp_dir("dels-symlink-out");
        let f = stmt(&book, "a.pdf", "x");
        let outside = book.join("secret.txt");
        fs::write(&outside, "s").unwrap();
        let link = f.parent().unwrap().join("evil.pdf");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(del_stmt(&book, &link).status, "error");
        assert!(outside.exists());
        assert!(link.symlink_metadata().is_ok());
        let _ = fs::remove_dir_all(book);
    }

    #[cfg(unix)]
    #[test]
    fn delete_statement_symlink_inside_rejected_and_kept() {
        let book = temp_dir("dels-symlink-in");
        let f = stmt(&book, "a.pdf", "x");
        let link = f.parent().unwrap().join("alias.pdf");
        std::os::unix::fs::symlink(&f, &link).unwrap();
        let res = del_stmt(&book, &link);
        assert_eq!(res.status, "error", "{res:?}");
        assert!(f.exists());
        assert!(link.symlink_metadata().is_ok());
        let _ = fs::remove_dir_all(book);
    }

    #[cfg(unix)]
    #[test]
    fn delete_invoice_symlink_inside_rejected_and_kept() {
        let book = temp_dir("deli-symlink-in");
        let f = invoice(&book, "i.pdf");
        let link = f.parent().unwrap().join("alias.pdf");
        std::os::unix::fs::symlink(&f, &link).unwrap();
        let res = del(&book, &link);
        assert_eq!(res.status, "error", "{res:?}");
        assert!(f.exists());
        assert!(link.symlink_metadata().is_ok());
        let _ = fs::remove_dir_all(book);
    }
}
