//! Write a TXF export file chosen by the user.

use std::fs;
use std::path::{Path, PathBuf};

fn write_txf(path: &Path, contents: &str) -> Result<(), String> {
    let is_txf = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("txf"));
    if !is_txf {
        return Err("Choose a .txf file name.".into());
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
        // A failed write (disk full, ...) can leave a partial `.tmp` behind.
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", tmp.display()));
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not save {}: {e}", path.display()));
    }
    Ok(())
}

/// Tauri command: write `contents` to `path` atomically (`<path>.tmp` then rename). The file
/// work runs on a blocking thread, off the main thread.
#[tauri::command]
pub async fn write_txf_file(path: String, contents: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write_txf(Path::new(&path), &contents))
        .await
        .map_err(|e| format!("Could not save the TXF file: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("fin-app-txf-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn writes_file_and_leaves_no_tmp() {
        let d = temp_dir("ok");
        let p = d.join("Out.TXF");
        write_txf(&p, "V042\r\n").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "V042\r\n");
        assert!(!d.join("Out.TXF.tmp").exists());
        write_txf(&p, "new").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        fs::remove_dir_all(&d).unwrap();
    }

    /// T@16: the tmp file is written, then renamed over the target; a rename that fails
    /// (target is a directory) removes the tmp file and leaves the target alone.
    #[test]
    fn failed_rename_removes_the_tmp_file() {
        let d = temp_dir("rename-fails");
        let target = d.join("Out.txf");
        fs::create_dir_all(target.join("inner")).unwrap();
        let err = write_txf(&target, "data").unwrap_err();
        assert!(err.contains("Could not save"), "{err}");
        assert!(!d.join("Out.txf.tmp").exists(), "tmp must be removed");
        assert!(target.join("inner").is_dir(), "target left alone");
        fs::remove_dir_all(&d).unwrap();
    }

    /// T@16: a write that fails part-way (here ENOSPC through /dev/full) removes its tmp file.
    #[cfg(unix)]
    #[test]
    fn failed_write_removes_the_tmp_file() {
        if !Path::new("/dev/full").exists() {
            eprintln!("SKIP failed_write_removes_the_tmp_file: /dev/full absent");
            return;
        }
        let d = temp_dir("write-fails");
        let tmp = d.join("Out.txf.tmp");
        std::os::unix::fs::symlink("/dev/full", &tmp).unwrap();
        let err = write_txf(&d.join("Out.txf"), "data").unwrap_err();
        assert!(err.contains("Could not write"), "{err}");
        assert!(tmp.symlink_metadata().is_err(), "tmp must be removed");
        assert!(!d.join("Out.txf").exists());
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_non_txf_extension() {
        let d = temp_dir("ext");
        for name in ["a.txt", "a", "a.txf.bak"] {
            let p = d.join(name);
            let err = write_txf(&p, "x").unwrap_err();
            assert_eq!(err, "Choose a .txf file name.");
            assert!(!p.exists());
        }
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn missing_parent_names_the_folder() {
        let d = temp_dir("missing");
        let p = d.join("nope").join("a.txf");
        let err = write_txf(&p, "x").unwrap_err();
        assert!(err.contains(&d.join("nope").display().to_string()), "{err}");
        fs::remove_dir_all(&d).unwrap();
    }
}
