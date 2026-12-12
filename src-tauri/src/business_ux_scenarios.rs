//! Cross-feature scenarios for the business UX goal: statement archive naming plus
//! rename collisions, and invoice file deletion over a mixed path list. Temp dirs only.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::archive_files::{delete_in_book, rename_in_book, RenameRequest};
use crate::import_archive::archive_file;

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let d = std::env::temp_dir().join(format!(
        "fin-app-business-ux-{tag}-{nanos}-{}",
        std::process::id()
    ));
    fs::create_dir_all(&d).unwrap();
    d
}

fn real_link(a: &Path, b: &Path) -> io::Result<()> {
    fs::hard_link(a, b)
}

fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// Rule: an archive written with a target_name and a later rename of an older
/// original-named archive to the same name never overwrite each other; the renamed
/// file takes the " (2)" collision suffix.
#[test]
fn archive_with_target_name_then_rename_older_collides_to_suffix_2() {
    let book = temp_dir("stmt");
    let src_dir = temp_dir("stmt-src");

    // Older archive, original (bank-provided) name, already in the folder.
    let old_src = src_dir.join("eStmt_2026-03-31.pdf");
    fs::write(&old_src, "older statement bytes").unwrap();
    let old = archive_file(&book, &old_src, "Chase", 2026, None).unwrap();
    assert!(old.archived_path.ends_with("eStmt_2026-03-31.pdf"));

    // New statement archived under its computed target name.
    let new_src = src_dir.join("download (1).pdf");
    fs::write(&new_src, "new statement bytes").unwrap();
    let new = archive_file(&book, &new_src, "Chase", 2026, Some("Chase 2026-03.pdf")).unwrap();
    assert!(!new.deduplicated);
    let new_path = PathBuf::from(&new.archived_path);
    assert_eq!(new_path.file_name().unwrap(), "Chase 2026-03.pdf");

    // Rename the older archive to the same name: collision.
    let res = rename_in_book(
        &book,
        &[RenameRequest {
            from: old.archived_path.clone(),
            to_name: "Chase 2026-03.pdf".to_string(),
        }],
        &real_link,
    )
    .remove(0);
    assert_eq!(res.status, "renamed", "{res:?}");
    let renamed = PathBuf::from(res.to.unwrap());
    assert_eq!(renamed.file_name().unwrap(), "Chase 2026-03 (2).pdf");
    assert_eq!(renamed.parent(), new_path.parent());

    // Neither file was overwritten; the old original name is gone.
    assert_eq!(
        fs::read_to_string(&new_path).unwrap(),
        "new statement bytes"
    );
    assert_eq!(
        fs::read_to_string(&renamed).unwrap(),
        "older statement bytes"
    );
    assert!(!Path::new(&old.archived_path).exists());

    let _ = fs::remove_dir_all(book);
    let _ = fs::remove_dir_all(src_dir);
}

/// Rule: invoice file deletion is confined to `<book>/invoices/`, reports a per-path
/// status, and a missing path is not an error nor does it abort the rest of the list.
#[test]
fn delete_invoice_files_mixed_list_in_archive_missing_outside() {
    let book = temp_dir("inv");
    let outside_dir = temp_dir("inv-outside");
    let inv_dir = book.join("invoices").join("2026");
    fs::create_dir_all(&inv_dir).unwrap();
    let inside = inv_dir.join("INV-001.pdf");
    fs::write(&inside, "pdf").unwrap();
    let missing = inv_dir.join("INV-002.pdf");
    let outside = outside_dir.join("keep.pdf");
    fs::write(&outside, "precious").unwrap();
    // A statements-archive file must not be deletable through the invoice command.
    let stmt_dir = book.join("statements").join("Acct").join("2026");
    fs::create_dir_all(&stmt_dir).unwrap();
    let stmt = stmt_dir.join("a.pdf");
    fs::write(&stmt, "stmt").unwrap();

    let paths = vec![s(&inside), s(&missing), s(&outside), s(&stmt)];
    let res = delete_in_book(&book, &paths);

    assert_eq!(res.len(), 4);
    assert_eq!(res[0].path, paths[0]);
    assert_eq!(res[0].status, "deleted", "{:?}", res[0]);
    assert_eq!(res[1].status, "missing", "{:?}", res[1]);
    assert_eq!(res[2].status, "error", "{:?}", res[2]);
    assert_eq!(res[2].message.as_deref(), Some("outside invoices archive"));
    assert_eq!(res[3].status, "error", "{:?}", res[3]);

    assert!(!inside.exists());
    assert_eq!(fs::read_to_string(&outside).unwrap(), "precious");
    assert_eq!(fs::read_to_string(&stmt).unwrap(), "stmt");

    let _ = fs::remove_dir_all(book);
    let _ = fs::remove_dir_all(outside_dir);
}
