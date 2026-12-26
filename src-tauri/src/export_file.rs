//! Write an export file (QIF, IIF or CSV) chosen by the user.
//!
//! All formats are written as UTF-8 (no Windows-1252 conversion): QuickBooks, GnuCash and the
//! CSV importers read UTF-8, and a lossy conversion could silently change names.

use std::fs;
use std::path::{Path, PathBuf};

fn expected_extension(format: &str) -> Result<&'static str, String> {
    match format {
        "qif" => Ok("qif"),
        "iif" => Ok("iif"),
        "csv" => Ok("csv"),
        other => Err(format!("Unknown export format: {other}")),
    }
}

fn write_export(path: &Path, contents: &str, format: &str) -> Result<(), String> {
    let ext = expected_extension(format)?;
    let matches = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case(ext));
    if !matches {
        return Err(format!("Choose a .{ext} file name."));
    }
    let parent = match path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
        _ => PathBuf::from("."),
    };
    if !parent.is_dir() {
        return Err(format!("Folder does not exist: {}", parent.display()));
    }
    let mut tmp_name = path.as_os_str().to_owned();
    tmp_name.push(".tmp");
    let tmp = PathBuf::from(tmp_name);
    if let Err(e) = fs::write(&tmp, contents) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", tmp.display()));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not save {}: {e}", path.display()));
    }
    Ok(())
}

/// Tauri command: write `contents` to `path` atomically (`<path>.tmp` then rename); the file
/// extension must match `format` (`qif`, `iif` or `csv`). Runs on a blocking thread.
#[tauri::command]
pub async fn write_export_file(
    path: String,
    contents: String,
    format: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write_export(Path::new(&path), &contents, &format))
        .await
        .map_err(|e| format!("Could not save the export file: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("fin-app-export-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn writes_each_format_and_leaves_no_tmp() {
        let d = temp_dir("ok");
        for (name, format) in [("a.QIF", "qif"), ("b.iif", "iif"), ("c.Csv", "csv")] {
            let p = d.join(name);
            write_export(&p, "!Type:Bank\r\n", format).unwrap();
            assert_eq!(fs::read_to_string(&p).unwrap(), "!Type:Bank\r\n");
            write_export(&p, "new é", format).unwrap();
            assert_eq!(fs::read_to_string(&p).unwrap(), "new é");
            assert!(!d.join(format!("{name}.tmp")).exists());
        }
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_a_wrong_extension_with_the_plain_message() {
        let d = temp_dir("ext");
        for (name, format, msg) in [
            ("a.txt", "qif", "Choose a .qif file name."),
            ("a.qif", "iif", "Choose a .iif file name."),
            ("a", "csv", "Choose a .csv file name."),
            ("a.csv.bak", "csv", "Choose a .csv file name."),
        ] {
            let p = d.join(name);
            assert_eq!(write_export(&p, "x", format).unwrap_err(), msg);
            assert!(!p.exists());
        }
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_an_unknown_format() {
        let d = temp_dir("fmt");
        let err = write_export(&d.join("a.txf"), "x", "txf").unwrap_err();
        assert!(err.contains("Unknown export format"), "{err}");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn failed_rename_removes_the_tmp_file() {
        let d = temp_dir("rename-fails");
        let target = d.join("Out.qif");
        fs::create_dir_all(target.join("inner")).unwrap();
        let err = write_export(&target, "data", "qif").unwrap_err();
        assert!(err.contains("Could not save"), "{err}");
        assert!(!d.join("Out.qif.tmp").exists(), "tmp must be removed");
        assert!(target.join("inner").is_dir(), "target left alone");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn missing_parent_names_the_folder() {
        let d = temp_dir("missing");
        let err = write_export(&d.join("nope").join("a.iif"), "x", "iif").unwrap_err();
        assert!(err.contains(&d.join("nope").display().to_string()), "{err}");
        fs::remove_dir_all(&d).unwrap();
    }
}
