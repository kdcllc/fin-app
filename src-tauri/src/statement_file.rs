//! Read a statement file's raw bytes for the statement-import flow.

use std::fs::File;
use std::io::Read;
use std::path::Path;

pub(crate) const MAX_STATEMENT_BYTES: u64 = 10 * 1024 * 1024;

/// Read a statement file (read-only), enforcing existence, size cap and non-empty.
pub(crate) fn read_statement_bytes(path: &Path) -> Result<Vec<u8>, String> {
    if !path.exists() {
        return Err(format!("statement file not found: {}", path.display()));
    }
    let io_err = |e: std::io::Error| format!("cannot read statement file: {e}");
    let mut file = File::open(path).map_err(io_err)?;
    let meta = file.metadata().map_err(io_err)?;
    if meta.is_dir() {
        return Err(format!(
            "cannot read statement file: {} is a directory",
            path.display()
        ));
    }
    let size = meta.len();
    if size > MAX_STATEMENT_BYTES {
        return Err(format!(
            "statement file is too large: {size} bytes (limit {MAX_STATEMENT_BYTES})"
        ));
    }
    if size == 0 {
        return Err(format!("statement file is empty: {}", path.display()));
    }
    let mut buf = Vec::with_capacity(size as usize);
    file.read_to_end(&mut buf).map_err(io_err)?;
    Ok(buf)
}

/// Tauri command: return the statement file's bytes as a raw IPC response.
#[tauri::command]
pub fn read_statement_file(path: String) -> Result<tauri::ipc::Response, String> {
    read_statement_bytes(Path::new(&path)).map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let d = std::env::temp_dir().join(format!(
            "fin-app-statement-file-{nanos}-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&d).expect("mkdir");
        d
    }

    #[test]
    fn round_trips_exact_bytes() {
        let d = temp_dir();
        let p = d.join("s.csv");
        let bytes = vec![b'a', 0xE9, 0x00, b'\n', 0xFF];
        std::fs::write(&p, &bytes).unwrap();
        assert_eq!(read_statement_bytes(&p).unwrap(), bytes);
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn missing_path_errors() {
        let d = temp_dir();
        let p = d.join("nope.csv");
        let err = read_statement_bytes(&p).unwrap_err();
        assert_eq!(err, format!("statement file not found: {}", p.display()));
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn directory_errors() {
        let d = temp_dir();
        let err = read_statement_bytes(&d).unwrap_err();
        assert!(err.starts_with("cannot read statement file: "), "{err}");
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn empty_file_errors() {
        let d = temp_dir();
        let p = d.join("e.csv");
        std::fs::write(&p, b"").unwrap();
        let err = read_statement_bytes(&p).unwrap_err();
        assert_eq!(err, format!("statement file is empty: {}", p.display()));
        let _ = std::fs::remove_dir_all(d);
    }

    #[test]
    fn limit_boundary_and_too_large() {
        let d = temp_dir();
        let p = d.join("big.csv");
        let f = File::create(&p).unwrap();
        f.set_len(MAX_STATEMENT_BYTES + 1).unwrap();
        drop(f);
        let err = read_statement_bytes(&p).unwrap_err();
        assert_eq!(
            err,
            "statement file is too large: 10485761 bytes (limit 10485760)"
        );
        let f = std::fs::OpenOptions::new().write(true).open(&p).unwrap();
        f.set_len(MAX_STATEMENT_BYTES).unwrap();
        drop(f);
        assert_eq!(
            read_statement_bytes(&p).unwrap().len() as u64,
            MAX_STATEMENT_BYTES
        );
        let _ = std::fs::remove_dir_all(d);
    }
}
