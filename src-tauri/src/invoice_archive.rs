//! Archive generated invoice files and attachments next to the book.
//!
//! Task 01 freezes the IPC types and the command signatures; task 07 implements them.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::db::{self, OpenBookState};
use crate::import_archive::{
    encode_base64, resolve_book_dir, sanitize_component, sha256_bytes, sha256_file,
    write_bytes_unique,
};
use crate::invoice_render::{
    render_invoice_pdf, render_invoice_xlsx, InvoiceRenderSpec, RenderError,
};
use crate::shared_types::BookKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InvoiceFileFormat {
    Pdf,
    Xlsx,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArchivedFileKind {
    Pdf,
    Xlsx,
    Attachment,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArchivedInvoiceFile {
    pub kind: ArchivedFileKind,
    pub archived_path: String,
    pub sha256: String,
    pub version: u32,
    pub deduplicated: bool,
    pub spec_sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExistingInvoiceDocument {
    pub kind: InvoiceFileFormat,
    pub spec_sha256: Option<String>,
    pub archived_path: String,
}

/// Command error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum InvoiceArchiveError {
    NoBookOpen,
    Io { message: String },
    Render { message: String },
    InvalidLogo,
    NotImplemented,
}

const MAX_LOGO_BYTES: u64 = 1_048_576;
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

fn io_err(message: impl Into<String>) -> InvoiceArchiveError {
    InvoiceArchiveError::Io {
        message: message.into(),
    }
}

impl From<RenderError> for InvoiceArchiveError {
    fn from(e: RenderError) -> Self {
        InvoiceArchiveError::Render {
            message: e.to_string(),
        }
    }
}

/// Pure resolution of the invoice archive folder; `no_book_open` when there is no book.
fn invoice_dir(
    shared_path: Option<&Path>,
    book_path: Option<&Path>,
    customer_label: &str,
    year: i32,
) -> Result<PathBuf, InvoiceArchiveError> {
    let book_dir =
        resolve_book_dir(shared_path, book_path).ok_or(InvoiceArchiveError::NoBookOpen)?;
    Ok(book_dir
        .join("invoices")
        .join(sanitize_component(customer_label))
        .join(year.to_string()))
}

fn current_dir(
    state: &OpenBookState,
    customer_label: &str,
    year: i32,
) -> Result<PathBuf, InvoiceArchiveError> {
    let shared = match db::book_kind(state).map_err(|e| io_err(e.to_string()))? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(state);
    invoice_dir(shared.as_deref(), book.as_deref(), customer_label, year)
}

fn versioned_name(base: &str, ext: &str, attempt: u32) -> String {
    if attempt <= 1 {
        format!("{base}.{ext}")
    } else {
        format!("{base} (v{attempt}).{ext}")
    }
}

/// Version encoded in a file name's trailing ` (vN)` stem suffix; 1 when absent.
fn version_of_path(path: &Path) -> u32 {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    stem.strip_suffix(')')
        .and_then(|s| s.rsplit_once(" (v"))
        .and_then(|(_, n)| n.parse::<u32>().ok())
        .filter(|n| *n >= 2)
        .unwrap_or(1)
}

/// Write `bytes` as `<base>.<ext>` / `<base> (vN).<ext>` in `dir`, unless a file of that
/// family already holds identical bytes.
fn archive_bytes(
    dir: &Path,
    base: &str,
    ext: &str,
    kind: ArchivedFileKind,
    bytes: &[u8],
    spec_sha256: Option<String>,
) -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
    let sha = sha256_bytes(bytes);
    if let Ok(entries) = fs::read_dir(dir) {
        let mut names: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        names.sort();
        for path in names {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            let in_family = name == versioned_name(base, ext, 1)
                || (name.starts_with(&format!("{base} (v"))
                    && name.ends_with(&format!(").{ext}"))
                    && version_of_path(&path) >= 2);
            if in_family && path.is_file() && sha256_file(&path).ok().as_deref() == Some(&sha) {
                return Ok(ArchivedInvoiceFile {
                    kind,
                    archived_path: path.to_string_lossy().into_owned(),
                    sha256: sha,
                    version: version_of_path(&path),
                    deduplicated: true,
                    spec_sha256,
                });
            }
        }
    }
    let name_for_attempt = |n: u32| versioned_name(base, ext, n);
    let dest = write_bytes_unique(dir, &name_for_attempt, bytes).map_err(io_err)?;
    Ok(ArchivedInvoiceFile {
        kind,
        archived_path: dest.to_string_lossy().into_owned(),
        sha256: sha,
        version: version_of_path(&dest),
        deduplicated: false,
        spec_sha256,
    })
}

fn archive_documents_in(
    dir: &Path,
    spec: &InvoiceRenderSpec,
    formats: &[InvoiceFileFormat],
    customer_label: &str,
    existing: &[ExistingInvoiceDocument],
) -> Result<Vec<ArchivedInvoiceFile>, InvoiceArchiveError> {
    let spec_json = serde_json::to_vec(spec).map_err(|e| io_err(e.to_string()))?;
    let spec_sha = sha256_bytes(&spec_json);
    let base = format!(
        "{}_{}",
        sanitize_component(spec.number.as_deref().unwrap_or("")),
        sanitize_component(customer_label)
    );
    let mut out = Vec::new();
    for format in formats {
        let (kind, ext) = match format {
            InvoiceFileFormat::Pdf => (ArchivedFileKind::Pdf, "pdf"),
            InvoiceFileFormat::Xlsx => (ArchivedFileKind::Xlsx, "xlsx"),
        };
        let reuse = existing.iter().find(|e| {
            e.kind == *format
                && e.spec_sha256.as_deref() == Some(spec_sha.as_str())
                && Path::new(&e.archived_path).is_file()
        });
        if let Some(e) = reuse {
            let path = Path::new(&e.archived_path);
            let sha = sha256_file(path).map_err(|err| io_err(err.to_string()))?;
            out.push(ArchivedInvoiceFile {
                kind,
                archived_path: e.archived_path.clone(),
                sha256: sha,
                version: version_of_path(path),
                deduplicated: true,
                spec_sha256: Some(spec_sha.clone()),
            });
            continue;
        }
        let bytes = match format {
            InvoiceFileFormat::Pdf => render_invoice_pdf(spec)?,
            InvoiceFileFormat::Xlsx => render_invoice_xlsx(spec)?,
        };
        out.push(archive_bytes(
            dir,
            &base,
            ext,
            kind,
            &bytes,
            Some(spec_sha.clone()),
        )?);
    }
    Ok(out)
}

fn attach_in(
    dir: &Path,
    source: &Path,
    invoice_number: &str,
    customer_label: &str,
) -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
    let ext = source
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|e| matches!(e.as_str(), "pdf" | "xlsx" | "xls"))
        .ok_or_else(|| io_err("Only .pdf, .xlsx and .xls invoice files can be attached"))?;
    let bytes =
        fs::read(source).map_err(|e| io_err(format!("cannot read {}: {e}", source.display())))?;
    let base = format!(
        "{}_{} (original)",
        sanitize_component(invoice_number),
        sanitize_component(customer_label)
    );
    archive_bytes(dir, &base, &ext, ArchivedFileKind::Attachment, &bytes, None)
}

fn read_logo(path: &Path) -> Result<String, InvoiceArchiveError> {
    let meta = fs::metadata(path).map_err(|_| InvoiceArchiveError::InvalidLogo)?;
    if !meta.is_file() || meta.len() > MAX_LOGO_BYTES {
        return Err(InvoiceArchiveError::InvalidLogo);
    }
    let bytes = fs::read(path).map_err(|_| InvoiceArchiveError::InvalidLogo)?;
    if bytes.len() as u64 > MAX_LOGO_BYTES || !bytes.starts_with(&PNG_SIGNATURE) {
        return Err(InvoiceArchiveError::InvalidLogo);
    }
    Ok(encode_base64(&bytes))
}

#[tauri::command]
pub fn archive_invoice_documents(
    state: State<'_, OpenBookState>,
    spec: InvoiceRenderSpec,
    formats: Vec<InvoiceFileFormat>,
    customer_label: String,
    year: i32,
    existing: Vec<ExistingInvoiceDocument>,
) -> Result<Vec<ArchivedInvoiceFile>, InvoiceArchiveError> {
    let dir = current_dir(&state, &customer_label, year)?;
    archive_documents_in(&dir, &spec, &formats, &customer_label, &existing)
}

#[tauri::command]
pub fn attach_invoice_file(
    state: State<'_, OpenBookState>,
    source_path: String,
    invoice_number: String,
    customer_label: String,
    year: i32,
) -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
    let dir = current_dir(&state, &customer_label, year)?;
    attach_in(
        &dir,
        Path::new(&source_path),
        &invoice_number,
        &customer_label,
    )
}

#[tauri::command]
pub fn read_logo_png(path: String) -> Result<String, InvoiceArchiveError> {
    read_logo(Path::new(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPEC_FIXTURE: &str = include_str!("../../tests/fixtures/business/render-spec.json");
    const ERRORS_FIXTURE: &str = include_str!("../../tests/fixtures/business/ipc-errors.json");

    fn round_trip<T: Serialize + for<'de> Deserialize<'de>>(part: serde_json::Value) {
        let parsed: T = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), part);
    }

    #[test]
    fn archived_and_existing_fixtures_round_trip() {
        let doc: serde_json::Value = serde_json::from_str(SPEC_FIXTURE).unwrap();
        round_trip::<ArchivedInvoiceFile>(doc["archived"].clone());
        round_trip::<ExistingInvoiceDocument>(doc["existing"].clone());
    }

    #[test]
    fn archive_error_fixture_round_trips() {
        let doc: serde_json::Value = serde_json::from_str(ERRORS_FIXTURE).unwrap();
        round_trip::<Vec<InvoiceArchiveError>>(doc["archive"].clone());
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let d = std::env::temp_dir().join(format!(
            "fin-app-invoice-{tag}-{nanos}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn fixture_spec() -> InvoiceRenderSpec {
        let doc: serde_json::Value = serde_json::from_str(SPEC_FIXTURE).unwrap();
        serde_json::from_value(doc["spec"].clone()).unwrap()
    }

    const BOTH: [InvoiceFileFormat; 2] = [InvoiceFileFormat::Pdf, InvoiceFileFormat::Xlsx];

    #[test]
    fn dir_layout_and_no_book() {
        let book = Path::new("/books/main.db");
        let dir = invoice_dir(None, Some(book), "Acme/Co", 2026).unwrap();
        assert_eq!(dir, Path::new("/books/invoices/Acme_Co/2026"));
        let shared = Path::new("/shared/x.db");
        let dir = invoice_dir(Some(shared), Some(book), "A", 2025).unwrap();
        assert_eq!(dir, Path::new("/shared/invoices/A/2025"));
        assert_eq!(
            invoice_dir(None, None, "A", 2026),
            Err(InvoiceArchiveError::NoBookOpen)
        );
    }

    #[test]
    fn archive_layout_dedup_and_versions() {
        let tmp = temp_dir("bytes");
        let dir = tmp.join("invoices/Cust/2026");
        let a = archive_bytes(&dir, "1_Cust", "pdf", ArchivedFileKind::Pdf, b"one", None).unwrap();
        assert!(a.archived_path.ends_with("1_Cust.pdf"));
        assert_eq!((a.version, a.deduplicated), (1, false));
        let same =
            archive_bytes(&dir, "1_Cust", "pdf", ArchivedFileKind::Pdf, b"one", None).unwrap();
        assert!(same.deduplicated);
        assert_eq!(same.archived_path, a.archived_path);
        let b = archive_bytes(&dir, "1_Cust", "pdf", ArchivedFileKind::Pdf, b"two", None).unwrap();
        assert!(b.archived_path.ends_with("1_Cust (v2).pdf"));
        assert_eq!((b.version, b.deduplicated), (2, false));
        let c =
            archive_bytes(&dir, "1_Cust", "pdf", ArchivedFileKind::Pdf, b"three", None).unwrap();
        assert_eq!(c.version, 3);
        // identical to v2 -> deduplicated, reports version 2
        let d = archive_bytes(&dir, "1_Cust", "pdf", ArchivedFileKind::Pdf, b"two", None).unwrap();
        assert!(d.deduplicated);
        assert_eq!(d.version, 2);
        // never overwritten
        assert_eq!(fs::read(&a.archived_path).unwrap(), b"one");
        assert_eq!(fs::read(&b.archived_path).unwrap(), b"two");
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn attach_copies_and_leaves_source() {
        let tmp = temp_dir("attach");
        let src = tmp.join("old.PDF");
        fs::write(&src, b"%PDF-old").unwrap();
        let before = sha256_file(&src).unwrap();
        let dir = tmp.join("invoices/Cust/2024");
        let r = attach_in(&dir, &src, "INV/9", "Cust").unwrap();
        assert!(r.archived_path.ends_with("INV_9_Cust (original).pdf"));
        assert_eq!(r.kind, ArchivedFileKind::Attachment);
        assert_eq!(r.spec_sha256, None);
        assert_eq!(sha256_file(&src).unwrap(), before);
        assert_eq!(fs::read(&r.archived_path).unwrap(), b"%PDF-old");
        let again = attach_in(&dir, &src, "INV/9", "Cust").unwrap();
        assert!(again.deduplicated);
        fs::write(&src, b"%PDF-new").unwrap();
        let v2 = attach_in(&dir, &src, "INV/9", "Cust").unwrap();
        assert!(v2.archived_path.ends_with("(original) (v2).pdf"));
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn attach_rejects_other_extensions() {
        let tmp = temp_dir("attach-bad");
        let src = tmp.join("old.docx");
        fs::write(&src, b"x").unwrap();
        let err = attach_in(&tmp.join("out"), &src, "1", "C").unwrap_err();
        assert!(matches!(err, InvoiceArchiveError::Io { .. }));
        assert!(!tmp.join("out").exists());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn logo_checks() {
        let tmp = temp_dir("logo");
        let good = tmp.join("a.png");
        let mut bytes = PNG_SIGNATURE.to_vec();
        bytes.extend_from_slice(b"rest");
        fs::write(&good, &bytes).unwrap();
        assert_eq!(read_logo(&good).unwrap(), encode_base64(&bytes));
        let bad = tmp.join("b.png");
        fs::write(&bad, b"not a png").unwrap();
        assert_eq!(read_logo(&bad), Err(InvoiceArchiveError::InvalidLogo));
        assert_eq!(
            read_logo(&tmp.join("missing.png")),
            Err(InvoiceArchiveError::InvalidLogo)
        );
        let mut big = PNG_SIGNATURE.to_vec();
        big.resize(MAX_LOGO_BYTES as usize + 1, 0);
        let big_path = tmp.join("big.png");
        fs::write(&big_path, &big).unwrap();
        assert_eq!(read_logo(&big_path), Err(InvoiceArchiveError::InvalidLogo));
        big.truncate(MAX_LOGO_BYTES as usize);
        fs::write(&big_path, &big).unwrap();
        assert!(read_logo(&big_path).is_ok());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn regenerate_uses_existing_then_versions_on_change() {
        let tmp = temp_dir("regen");
        let dir = tmp.join("invoices/Sample Customer/2026");
        let spec = fixture_spec();
        assert!(spec.business.logo_png_base64.is_some());
        let first = archive_documents_in(&dir, &spec, &BOTH, "Sample Customer", &[]).unwrap();
        assert_eq!(first.len(), 2);
        assert!(first.iter().all(|f| !f.deduplicated && f.version == 1));
        assert!(first.iter().all(|f| f.spec_sha256.is_some()));
        let existing: Vec<ExistingInvoiceDocument> = first
            .iter()
            .map(|f| ExistingInvoiceDocument {
                kind: if f.kind == ArchivedFileKind::Pdf {
                    InvoiceFileFormat::Pdf
                } else {
                    InvoiceFileFormat::Xlsx
                },
                spec_sha256: f.spec_sha256.clone(),
                archived_path: f.archived_path.clone(),
            })
            .collect();
        let second =
            archive_documents_in(&dir, &spec, &BOTH, "Sample Customer", &existing).unwrap();
        assert!(second.iter().all(|f| f.deduplicated && f.version == 1));
        assert_eq!(second[0].sha256, first[0].sha256);
        assert!(!fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().contains("(v2)")));

        let mut changed = spec.clone();
        changed.lines[0].description = "Changed line".into();
        let third =
            archive_documents_in(&dir, &changed, &BOTH, "Sample Customer", &existing).unwrap();
        assert!(third
            .iter()
            .all(|f| !f.deduplicated && f.version == 2 && f.archived_path.contains("(v2)")));
        assert_ne!(third[0].spec_sha256, first[0].spec_sha256);

        fs::remove_file(&first[0].archived_path).unwrap();
        let fourth =
            archive_documents_in(&dir, &spec, &BOTH, "Sample Customer", &existing).unwrap();
        assert!(!fourth[0].deduplicated);
        assert!(fourth[1].deduplicated);
        assert!(Path::new(&fourth[0].archived_path).is_file());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn invalid_logo_render_writes_nothing() {
        let tmp = temp_dir("badlogo");
        let dir = tmp.join("out");
        let mut spec = fixture_spec();
        spec.business.logo_png_base64 = Some("!!!notbase64".into());
        let err = archive_documents_in(&dir, &spec, &BOTH, "C", &[]).unwrap_err();
        assert!(matches!(err, InvoiceArchiveError::Render { .. }));
        assert!(!dir.exists());
        fs::remove_dir_all(&tmp).unwrap();
    }
}
