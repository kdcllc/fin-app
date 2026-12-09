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
    fs::write(&tmp, contents).map_err(|e| format!("Could not write {}: {e}", tmp.display()))?;
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not save {}: {e}", path.display()));
    }
    Ok(())
}

/// Tauri command: write `contents` to `path` atomically (`<path>.tmp` then rename).
#[tauri::command]
pub fn write_txf_file(path: String, contents: String) -> Result<(), String> {
    write_txf(Path::new(&path), &contents)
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
        write_txf_file(p.to_string_lossy().into(), "V042\r\n".into()).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "V042\r\n");
        assert!(!d.join("Out.TXF.tmp").exists());
        write_txf_file(p.to_string_lossy().into(), "new".into()).unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn refuses_non_txf_extension() {
        let d = temp_dir("ext");
        for name in ["a.txt", "a", "a.txf.bak"] {
            let p = d.join(name);
            let err = write_txf_file(p.to_string_lossy().into(), "x".into()).unwrap_err();
            assert_eq!(err, "Choose a .txf file name.");
            assert!(!p.exists());
        }
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn missing_parent_names_the_folder() {
        let d = temp_dir("missing");
        let p = d.join("nope").join("a.txf");
        let err = write_txf_file(p.to_string_lossy().into(), "x".into()).unwrap_err();
        assert!(err.contains(&d.join("nope").display().to_string()), "{err}");
        fs::remove_dir_all(&d).unwrap();
    }
}
