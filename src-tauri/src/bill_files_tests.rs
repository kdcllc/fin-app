use std::fs;
use std::path::{Path, PathBuf};

use crate::bill_files::*;
use crate::import_archive::NO_BOOK_OPEN;

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let d = std::env::temp_dir().join(format!(
        "fin-app-bills-{tag}-{nanos}-{}",
        std::process::id()
    ));
    fs::create_dir_all(&d).unwrap();
    d
}

fn write(dir: &Path, name: &str, body: &[u8]) -> PathBuf {
    fs::create_dir_all(dir).unwrap();
    let p = dir.join(name);
    fs::write(&p, body).unwrap();
    p
}

fn req(path: &Path, area: Area, folder: &[&str], name: &str) -> BillArchiveRequest {
    BillArchiveRequest {
        source: ArchiveSource::Path {
            path: path.to_string_lossy().into_owned(),
        },
        area,
        folder: folder.iter().map(|s| s.to_string()).collect(),
        target_name: name.to_string(),
    }
}

#[test]
fn archive_copies_dedupes_and_suffixes_without_touching_source() {
    let root = temp_dir("archive");
    let book = root.join("book");
    let src = write(&root.join("src"), "scan.pdf", b"alpha bytes");
    let mtime = fs::metadata(&src).unwrap().modified().unwrap();

    let r1 = archive_in(
        &book,
        &req(
            &src,
            Area::Bills,
            &["Pine/Power", "2026"],
            "03-2026-statement.pdf",
        ),
    )
    .unwrap();
    assert_eq!(
        r1.relative_path,
        "bills/Pine_Power/2026/03-2026-statement.pdf"
    );
    assert!(!r1.deduplicated);
    assert_eq!(r1.sha256.len(), 64);
    assert_eq!(fs::read(&r1.absolute_path).unwrap(), b"alpha bytes");

    // same bytes, other name -> reused
    let r2 = archive_in(
        &book,
        &req(&src, Area::Bills, &["Pine/Power", "2026"], "other.pdf"),
    )
    .unwrap();
    assert!(r2.deduplicated);
    assert_eq!(r2.relative_path, r1.relative_path);

    // different bytes, same name -> suffix; pre-existing bytes unchanged
    let src2 = write(&root.join("src2"), "scan.pdf", b"beta bytes");
    let r3 = archive_in(
        &book,
        &req(
            &src2,
            Area::Bills,
            &["Pine/Power", "2026"],
            "03-2026-statement.pdf",
        ),
    )
    .unwrap();
    assert!(!r3.deduplicated);
    assert_eq!(
        r3.relative_path,
        "bills/Pine_Power/2026/03-2026-statement (2).pdf"
    );
    assert_eq!(fs::read(&r1.absolute_path).unwrap(), b"alpha bytes");

    // source untouched
    assert_eq!(fs::read(&src).unwrap(), b"alpha bytes");
    assert_eq!(fs::metadata(&src).unwrap().modified().unwrap(), mtime);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn archive_base64_and_rejections() {
    let root = temp_dir("b64");
    let book = root.join("book");
    let request = BillArchiveRequest {
        source: ArchiveSource::Base64 {
            base64: "aGVsbG8=".into(),
        },
        area: Area::Insurance,
        folder: vec!["Acme".into(), "..".into()],
        target_name: "policy.pdf".into(),
    };
    let r = archive_in(&book, &request).unwrap();
    assert_eq!(r.relative_path, "insurance/Acme/Unassigned/policy.pdf");
    assert_eq!(fs::read(&r.absolute_path).unwrap(), b"hello");

    let mut bad = request.clone();
    bad.target_name = "../evil.pdf".into();
    assert!(archive_in(&book, &bad).is_err());
    bad.target_name = "a.pdf".into();
    bad.source = ArchiveSource::Base64 {
        base64: "!!".into(),
    };
    assert!(archive_in(&book, &bad).is_err());
    let missing = req(&root.join("nope.pdf"), Area::Bills, &["x"], "a.pdf");
    assert!(archive_in(&book, &missing).is_err());
    assert!(!book.join("bills").exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn require_book_dir_errors_without_book() {
    assert_eq!(require_book_dir(None, None).unwrap_err(), NO_BOOK_OPEN);
    assert_eq!(
        require_book_dir(None, Some(Path::new("/x/y/book.db"))).unwrap(),
        PathBuf::from("/x/y")
    );
}

#[test]
fn scan_source_lists_every_file_with_skip_reasons() {
    let root = temp_dir("scan");
    let src = root.join("src");
    write(&src.join("Pine Power/2026"), "03-2026-statement.pdf", b"a");
    write(&src.join("Pine Power/2026"), "Thumbs.db", b"j");
    write(&src.join("Pine Power/2026"), ".hidden", b"h");
    write(&src, "desktop.ini", b"d");
    // too deep: 7 segments
    write(&src.join("a/b/c/d/e/f"), "deep.pdf", b"z");
    let target = write(&root, "outside.pdf", b"o");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, src.join("link.pdf")).unwrap();
    let before = fs::read_dir(&src).unwrap().count();

    let entries = scan_source_in(&src).unwrap();
    let reason = |name: &str| {
        entries
            .iter()
            .find(|e| e.relative_segments.last().map(String::as_str) == Some(name))
            .unwrap_or_else(|| panic!("missing {name}"))
            .skipped_reason
    };
    assert_eq!(reason("03-2026-statement.pdf"), None);
    assert_eq!(reason("Thumbs.db"), Some("system"));
    assert_eq!(reason(".hidden"), Some("system"));
    assert_eq!(reason("desktop.ini"), Some("system"));
    assert_eq!(reason("deep.pdf"), Some("too_deep"));
    #[cfg(unix)]
    assert_eq!(reason("link.pdf"), Some("symlink"));
    assert_eq!(
        entries
            .iter()
            .find(|e| e.relative_segments.len() == 3 && e.skipped_reason.is_none())
            .unwrap()
            .relative_segments,
        vec!["Pine Power", "2026", "03-2026-statement.pdf"]
    );
    // read-only
    assert_eq!(fs::read_dir(&src).unwrap().count(), before);
    assert!(scan_source_in(&root.join("missing")).is_err());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn scan_library_excludes_index_and_lists_hashes() {
    let root = temp_dir("lib");
    let book = root.join("book");
    write(
        &book.join("bills/Pine/2026"),
        "03-2026-statement.pdf",
        b"one",
    );
    write(&book.join("bills"), "index.csv", b"x");
    write(
        &book.join("insurance/Acme/Home 2026-2027"),
        "policy.pdf",
        b"two",
    );
    write(&book.join("insurance"), "index.csv", b"x");
    write(&book.join("statements"), "ignored.csv", b"x");
    let mut got = scan_library_in(&book).unwrap();
    got.sort_by(|a, b| a.relative_path.cmp(&b.relative_path));
    let paths: Vec<_> = got
        .iter()
        .map(|e| (e.area, e.relative_path.as_str()))
        .collect();
    assert_eq!(
        paths,
        vec![
            ("bills", "bills/Pine/2026/03-2026-statement.pdf"),
            ("insurance", "insurance/Acme/Home 2026-2027/policy.pdf"),
        ]
    );
    assert_eq!(got[0].sha256.len(), 64);
    let book_canon = fs::canonicalize(&book).unwrap();
    for e in &got {
        let abs = Path::new(&e.absolute_path);
        assert!(abs.is_absolute() && abs.is_file(), "{abs:?}");
        assert!(abs.starts_with(&book_canon), "{abs:?}");
        assert!(e
            .absolute_path
            .ends_with(e.relative_path.rsplit('/').next().unwrap()));
    }
    assert!(scan_library_in(&root.join("empty")).unwrap().is_empty());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn write_index_is_atomic_and_replaces() {
    let root = temp_dir("index");
    let book = root.join("book");
    write_index_in(&book, "bills", "a,b\r\n").unwrap();
    write_index_in(&book, "bills", "c,d\r\n").unwrap();
    assert_eq!(
        fs::read_to_string(book.join("bills/index.csv")).unwrap(),
        "c,d\r\n"
    );
    assert_eq!(
        fs::read_dir(book.join("bills")).unwrap().count(),
        1,
        "no temp files"
    );
    assert!(write_index_in(&book, "statements", "x").is_err());
    assert!(write_index_in(&book, "../x", "x").is_err());
    assert!(!book.join("statements").exists());
    let _ = fs::remove_dir_all(root);
}

#[test]
fn path_guard_rejects_unsafe_paths_and_filters_open_extensions() {
    let root = temp_dir("guard");
    let book = root.join("book");
    write(&book.join("bills/P/2026"), "a.pdf", b"x");
    write(&book.join("bills/P/2026"), "UP.PDF", b"x");
    write(&book.join("bills/P/2026"), "run.exe", b"x");
    write(&book.join("statements"), "s.pdf", b"x");
    write(&book.join("insurance"), "ok.txt", b"x");
    write(&root.join("outside"), "secret.pdf", b"x");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("outside"), book.join("bills/escape")).unwrap();
        std::os::unix::fs::symlink(
            root.join("outside/secret.pdf"),
            book.join("bills/file-link.pdf"),
        )
        .unwrap();
    }

    assert!(guard_library_path(&book, "bills/P/2026/a.pdf").is_ok());
    assert!(guard_library_path(&book, "insurance/ok.txt").is_ok());
    let abs = book
        .join("bills/P/2026/a.pdf")
        .to_string_lossy()
        .into_owned();
    for bad in [
        "../x",
        "bills/../statements/s.pdf",
        "statements/s.pdf",
        "statements/../bills/P/2026/a.pdf",
        abs.as_str(),
        "",
        "bills",
        "bills/",
        "bills\\P\\2026\\a.pdf",
        "bills/P/2026",
    ] {
        assert!(guard_library_path(&book, bad).is_err(), "{bad:?}");
        assert!(guard_open_path(&book, bad).is_err(), "{bad:?}");
    }
    #[cfg(unix)]
    for bad in ["bills/escape/secret.pdf", "bills/file-link.pdf"] {
        assert!(guard_library_path(&book, bad).is_err(), "{bad:?}");
        assert!(guard_open_path(&book, bad).is_err(), "{bad:?}");
    }

    // open: extension allowlist, case-insensitive; reveal accepts any type
    assert!(guard_open_path(&book, "bills/P/2026/UP.PDF").is_ok());
    let err = guard_open_path(&book, "bills/P/2026/run.exe").unwrap_err();
    assert!(err.contains("Show in folder"), "{err}");
    assert!(guard_library_path(&book, "bills/P/2026/run.exe").is_ok());
    for ext in ["bat", "sh", "js", "cmd", ""] {
        assert!(check_open_extension(Path::new(&format!("x.{ext}"))).is_err());
    }
    for ext in ["pdf", "png", "JPG", "eml", "MSG", "xlsx", "htm"] {
        assert!(check_open_extension(Path::new(&format!("x.{ext}"))).is_ok());
    }
    let _ = fs::remove_dir_all(root);
}

// ---------------------------------------------------------------------------
// rename

fn rename_req(rel: &str, folder: &[&str], name: &str) -> BillRenameRequest {
    BillRenameRequest {
        relative_path: rel.to_string(),
        area: Area::Receipts,
        folder: folder.iter().map(|s| s.to_string()).collect(),
        target_name: name.to_string(),
    }
}

#[test]
fn rename_moves_the_file_to_its_new_name_and_folder_and_drops_the_empty_folder() {
    let book = temp_dir("rename-move");
    write(
        &book.join("receipts/Personal/Undated"),
        "undated receipt.pdf",
        b"%PDF-a",
    );
    let out = rename_in(
        &book,
        &rename_req(
            "receipts/Personal/Undated/undated receipt.pdf",
            &["Tailwind Studio", "2026"],
            "2026-04-02 Blue Heron Cafe.pdf",
        ),
    )
    .unwrap();
    assert!(out.renamed);
    assert_eq!(
        out.relative_path,
        "receipts/Tailwind Studio/2026/2026-04-02 Blue Heron Cafe.pdf"
    );
    assert_eq!(fs::read(&out.absolute_path).unwrap(), b"%PDF-a");
    assert!(
        !book.join("receipts/Personal/Undated").exists(),
        "empty folder removed"
    );
    assert!(book.join("receipts").is_dir());
}

#[test]
fn rename_never_overwrites_and_is_a_no_op_when_already_named() {
    let book = temp_dir("rename-collide");
    let dir = book.join("receipts/Personal/2026");
    write(&dir, "2026-04-02 Cafe.pdf", b"%PDF-other");
    write(&dir, "scan.pdf", b"%PDF-mine");
    let out = rename_in(
        &book,
        &rename_req(
            "receipts/Personal/2026/scan.pdf",
            &["Personal", "2026"],
            "2026-04-02 Cafe.pdf",
        ),
    )
    .unwrap();
    assert_eq!(
        out.relative_path,
        "receipts/Personal/2026/2026-04-02 Cafe (2).pdf"
    );
    assert_eq!(
        fs::read(dir.join("2026-04-02 Cafe.pdf")).unwrap(),
        b"%PDF-other"
    );
    assert_eq!(
        fs::read(dir.join("2026-04-02 Cafe (2).pdf")).unwrap(),
        b"%PDF-mine"
    );

    // Saving again with the same name keeps the " (2)" file where it is.
    let again = rename_in(
        &book,
        &rename_req(
            &out.relative_path,
            &["Personal", "2026"],
            "2026-04-02 Cafe.pdf",
        ),
    )
    .unwrap();
    assert!(!again.renamed);
    assert_eq!(again.relative_path, out.relative_path);
}

#[test]
fn rename_refuses_other_types_areas_and_paths_outside() {
    let book = temp_dir("rename-refuse");
    write(&book.join("receipts/Personal/2026"), "a.pdf", b"%PDF-a");
    write(&book.join("bills/Power/2026"), "bill.pdf", b"%PDF-b");
    let type_change = rename_in(
        &book,
        &rename_req(
            "receipts/Personal/2026/a.pdf",
            &["Personal", "2026"],
            "a.png",
        ),
    );
    assert!(type_change.unwrap_err().contains("keeps its type"));
    assert!(rename_in(
        &book,
        &rename_req("bills/Power/2026/bill.pdf", &["x"], "b.pdf")
    )
    .is_err());
    assert!(rename_in(
        &book,
        &rename_req("receipts/../bills/Power/2026/bill.pdf", &["x"], "b.pdf")
    )
    .is_err());
    assert!(rename_in(
        &book,
        &rename_req("receipts/Personal/2026/a.pdf", &["..", "x"], "b.pdf")
    )
    .map(|r| !r.relative_path.contains(".."))
    .unwrap_or(true));
    assert!(rename_in(
        &book,
        &rename_req("receipts/Personal/2026/a.pdf", &["x"], "../b.pdf")
    )
    .is_err());
    assert!(rename_in(
        &book,
        &rename_req("receipts/Personal/2026/missing.pdf", &["x"], "b.pdf")
    )
    .is_err());
    assert_eq!(
        fs::read(book.join("bills/Power/2026/bill.pdf")).unwrap(),
        b"%PDF-b"
    );
}

// ---------------------------------------------------------------------------
// delete

#[test]
fn delete_removes_the_file_and_empty_folders_only() {
    let book = temp_dir("delete");
    let year = book.join("bills/Northwind Power/2026");
    write(&year, "03-2026-statement.pdf", b"%PDF-a");
    write(
        &book.join("bills/Northwind Power/2025"),
        "12-2025-statement.pdf",
        b"%PDF-b",
    );
    assert!(delete_in(&book, "bills/Northwind Power/2026/03-2026-statement.pdf").unwrap());
    assert!(!year.exists(), "the emptied year folder is removed");
    assert!(book
        .join("bills/Northwind Power/2025/12-2025-statement.pdf")
        .is_file());
    assert!(book.join("bills").is_dir(), "the area folder stays");

    // Already gone: nothing to do.
    assert!(!delete_in(&book, "bills/Northwind Power/2026/03-2026-statement.pdf").unwrap());
}

#[test]
fn delete_refuses_paths_outside_bills_and_insurance() {
    let book = temp_dir("delete-refuse");
    write(&book.join("receipts/Personal/2026"), "r.pdf", b"%PDF-r");
    write(&book.join("bills/Power/2026"), "b.pdf", b"%PDF-b");
    write(&book, "fin-app.db", b"db");
    for bad in [
        "receipts/Personal/2026/r.pdf",
        "fin-app.db",
        "bills/../fin-app.db",
        "bills/Power/../../fin-app.db",
        "/etc/passwd",
        "bills",
        "bills/Power/2026",
        "bills\\Power\\2026\\b.pdf",
    ] {
        assert!(delete_in(&book, bad).is_err(), "{bad} must be refused");
    }
    assert!(book.join("receipts/Personal/2026/r.pdf").is_file());
    assert!(book.join("fin-app.db").is_file());
    assert!(book.join("bills/Power/2026/b.pdf").is_file());
}

#[cfg(unix)]
#[test]
fn delete_refuses_a_link_out_of_the_folder() {
    let book = temp_dir("delete-link");
    let outside = write(&book, "keep.pdf", b"%PDF-keep");
    fs::create_dir_all(book.join("bills/Power/2026")).unwrap();
    std::os::unix::fs::symlink(&outside, book.join("bills/Power/2026/link.pdf")).unwrap();
    assert!(delete_in(&book, "bills/Power/2026/link.pdf").is_err());
    assert!(outside.is_file());
}
