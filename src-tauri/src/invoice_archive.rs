//! Archive generated invoice files and attachments next to the book.
//!
//! The IPC types and command signatures are frozen by task 01.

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
    render_invoice_pdf, render_invoice_xlsx, InvoiceRenderSpec, InvoiceTitle, RenderError,
};
use crate::shared_types::BookKind;
use crate::statement_render::{render_statement_pdf, StatementRenderSpec};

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
        match e {
            // One code for a bad logo on the invoice, estimate and statement paths.
            RenderError::InvalidLogo => InvoiceArchiveError::InvalidLogo,
            other => InvoiceArchiveError::Render {
                message: other.to_string(),
            },
        }
    }
}

/// Pure resolution of an archive folder `<book dir>/invoices/<customer>[/<section>]/<year>`;
/// `NoBookOpen` when there is no book.
fn section_dir(
    shared_path: Option<&Path>,
    book_path: Option<&Path>,
    customer_label: &str,
    section: Option<&str>,
    year: i32,
) -> Result<PathBuf, InvoiceArchiveError> {
    let book_dir =
        resolve_book_dir(shared_path, book_path).ok_or(InvoiceArchiveError::NoBookOpen)?;
    let mut dir = book_dir
        .join("invoices")
        .join(sanitize_component(customer_label));
    if let Some(section) = section {
        dir = dir.join(section);
    }
    Ok(dir.join(year.to_string()))
}

/// Pure resolution of the invoice archive folder; `NoBookOpen` when there is no book.
fn invoice_dir(
    shared_path: Option<&Path>,
    book_path: Option<&Path>,
    customer_label: &str,
    year: i32,
) -> Result<PathBuf, InvoiceArchiveError> {
    section_dir(shared_path, book_path, customer_label, None, year)
}

/// The open book's invoice archive folder (`<book dir>/invoices`); `None` without a book.
pub(crate) fn invoice_archive_root(state: &OpenBookState) -> Option<PathBuf> {
    let shared = match db::book_kind(state).ok()? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(state);
    resolve_book_dir(shared.as_deref(), book.as_deref()).map(|d| d.join("invoices"))
}

fn current_section_dir(
    state: &OpenBookState,
    customer_label: &str,
    section: Option<&str>,
    year: i32,
) -> Result<PathBuf, InvoiceArchiveError> {
    let shared = match db::book_kind(state).map_err(|e| io_err(e.to_string()))? {
        Some((BookKind::Shared { shared_path }, _)) => Some(shared_path),
        _ => None,
    };
    let book = db::open_book_path(state);
    match section {
        None => invoice_dir(shared.as_deref(), book.as_deref(), customer_label, year),
        Some(section) => section_dir(
            shared.as_deref(),
            book.as_deref(),
            customer_label,
            Some(section),
            year,
        ),
    }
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

/// Whether `name` is `<base>.<ext>` or `<base> (vN).<ext>` (N >= 2).
fn in_family(name: &str, base: &str, ext: &str) -> bool {
    name == versioned_name(base, ext, 1)
        || (name.starts_with(&format!("{base} (v"))
            && name.ends_with(&format!(").{ext}"))
            && version_of_path(Path::new(name)) >= 2)
}

/// The `existing` document's file, only when it is safe to reuse: it exists, it lies directly
/// inside the (canonicalised) target directory, and its name belongs to this document family.
/// Anything else (outside the archive, symlink escapes, other families) is ignored.
fn confined_existing(dir: &Path, archived_path: &str, base: &str, ext: &str) -> Option<PathBuf> {
    let canon_dir = fs::canonicalize(dir).ok()?;
    let canon = fs::canonicalize(archived_path).ok()?;
    if canon.parent() != Some(canon_dir.as_path()) || !canon.is_file() {
        return None;
    }
    let name = canon.file_name()?.to_str()?;
    if !in_family(name, base, ext) {
        return None;
    }
    Some(PathBuf::from(archived_path))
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
            if in_family(name, base, ext)
                && path.is_file()
                && sha256_file(&path).ok().as_deref() == Some(&sha)
            {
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

fn render_document(
    format: InvoiceFileFormat,
    spec: &InvoiceRenderSpec,
) -> Result<Vec<u8>, RenderError> {
    match format {
        InvoiceFileFormat::Pdf => render_invoice_pdf(spec),
        InvoiceFileFormat::Xlsx => {
            #[cfg(test)]
            if tests::FAIL_XLSX.with(|f| f.get()) {
                return Err(RenderError::Xlsx("forced failure".into()));
            }
            render_invoice_xlsx(spec)
        }
    }
}

/// A requested format resolved to either an existing file to reuse or freshly rendered bytes.
enum Planned {
    Reuse(PathBuf),
    Render(Vec<u8>),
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
    // Phase 1: resolve reuse and render EVERY requested format into memory, so a failing
    // render leaves nothing on disk.
    let mut planned: Vec<(ArchivedFileKind, &str, Planned)> = Vec::new();
    for format in formats {
        let (kind, ext) = match format {
            InvoiceFileFormat::Pdf => (ArchivedFileKind::Pdf, "pdf"),
            InvoiceFileFormat::Xlsx => (ArchivedFileKind::Xlsx, "xlsx"),
        };
        let reuse = existing
            .iter()
            .filter(|e| e.kind == *format && e.spec_sha256.as_deref() == Some(spec_sha.as_str()))
            .find_map(|e| confined_existing(dir, &e.archived_path, &base, ext));
        let plan = match reuse {
            Some(path) => Planned::Reuse(path),
            None => Planned::Render(render_document(*format, spec)?),
        };
        planned.push((kind, ext, plan));
    }
    // Phase 2: write. If a later write fails, remove the files this call created (never
    // reused files) so a failed call leaves nothing new behind.
    let mut out: Vec<ArchivedInvoiceFile> = Vec::new();
    for (kind, ext, plan) in planned {
        let step = (|| -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
            match plan {
                Planned::Reuse(path) => {
                    let sha = sha256_file(&path).map_err(|err| io_err(err.to_string()))?;
                    Ok(ArchivedInvoiceFile {
                        kind,
                        version: version_of_path(&path),
                        archived_path: path.to_string_lossy().into_owned(),
                        sha256: sha,
                        deduplicated: true,
                        spec_sha256: Some(spec_sha.clone()),
                    })
                }
                Planned::Render(bytes) => {
                    #[cfg(test)]
                    if kind == ArchivedFileKind::Xlsx && tests::FAIL_WRITE.with(|f| f.get()) {
                        return Err(io_err("forced write failure"));
                    }
                    archive_bytes(dir, &base, ext, kind, &bytes, Some(spec_sha.clone()))
                }
            }
        })();
        match step {
            Ok(file) => out.push(file),
            Err(e) => {
                for created in out.iter().filter(|f| !f.deduplicated) {
                    let _ = fs::remove_file(&created.archived_path);
                }
                return Err(e);
            }
        }
    }
    Ok(out)
}

fn require_title(
    spec: &InvoiceRenderSpec,
    estimate: bool,
    command: &str,
) -> Result<(), InvoiceArchiveError> {
    if (spec.title == InvoiceTitle::Estimate) == estimate {
        return Ok(());
    }
    Err(InvoiceArchiveError::Render {
        message: if estimate {
            format!("{command} requires an Estimate spec")
        } else {
            format!("{command} does not accept an Estimate spec")
        },
    })
}

fn archive_invoice_in(
    dir: &Path,
    spec: &InvoiceRenderSpec,
    formats: &[InvoiceFileFormat],
    customer_label: &str,
    existing: &[ExistingInvoiceDocument],
) -> Result<Vec<ArchivedInvoiceFile>, InvoiceArchiveError> {
    require_title(spec, false, "archive_invoice_documents")?;
    archive_documents_in(dir, spec, formats, customer_label, existing)
}

fn archive_estimate_in(
    dir: &Path,
    spec: &InvoiceRenderSpec,
    formats: &[InvoiceFileFormat],
    customer_label: &str,
    existing: &[ExistingInvoiceDocument],
) -> Result<Vec<ArchivedInvoiceFile>, InvoiceArchiveError> {
    require_title(spec, true, "archive_estimate_documents")?;
    archive_documents_in(dir, spec, formats, customer_label, existing)
}

fn archive_statement_in(
    dir: &Path,
    spec: &StatementRenderSpec,
    customer_label: &str,
) -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
    let spec_json = serde_json::to_vec(spec).map_err(|e| io_err(e.to_string()))?;
    let spec_sha = sha256_bytes(&spec_json);
    let base = format!(
        "Statement_{}_{}",
        sanitize_component(customer_label),
        sanitize_component(&spec.as_of)
    );
    let bytes = render_statement_pdf(spec)?;
    archive_bytes(
        dir,
        &base,
        "pdf",
        ArchivedFileKind::Pdf,
        &bytes,
        Some(spec_sha),
    )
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
    let dir = current_section_dir(&state, &customer_label, None, year)?;
    archive_invoice_in(&dir, &spec, &formats, &customer_label, &existing)
}

#[tauri::command]
pub fn attach_invoice_file(
    state: State<'_, OpenBookState>,
    source_path: String,
    invoice_number: String,
    customer_label: String,
    year: i32,
) -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
    let dir = current_section_dir(&state, &customer_label, None, year)?;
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

/// Archive an estimate's PDF/xlsx files with the invoice archive's never-overwrite/dedup
/// semantics.
///
/// Target folder: `invoices/<customer>/estimates/<year>/`.
#[tauri::command]
pub fn archive_estimate_documents(
    state: State<'_, OpenBookState>,
    spec: InvoiceRenderSpec,
    formats: Vec<InvoiceFileFormat>,
    customer_label: String,
    year: i32,
    existing: Vec<ExistingInvoiceDocument>,
) -> Result<Vec<ArchivedInvoiceFile>, InvoiceArchiveError> {
    let dir = current_section_dir(&state, &customer_label, Some("estimates"), year)?;
    archive_estimate_in(&dir, &spec, &formats, &customer_label, &existing)
}

/// Archive a customer statement PDF; identical bytes dedup, changed content versions.
///
/// Target file: `invoices/<customer>/statements/<year>/Statement_<customer>_<asOf>.pdf`.
#[tauri::command]
pub fn archive_statement_pdf(
    state: State<'_, OpenBookState>,
    spec: StatementRenderSpec,
    customer_label: String,
    year: i32,
) -> Result<ArchivedInvoiceFile, InvoiceArchiveError> {
    let dir = current_section_dir(&state, &customer_label, Some("statements"), year)?;
    archive_statement_in(&dir, &spec, &customer_label)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        /// Test hook: force the xlsx renderer to fail after the PDF succeeded.
        pub(super) static FAIL_XLSX: Cell<bool> = const { Cell::new(false) };
        /// Test hook: force the xlsx file write to fail after the PDF file was written.
        pub(super) static FAIL_WRITE: Cell<bool> = const { Cell::new(false) };
    }

    const STATEMENT_FIXTURE: &str =
        include_str!("../../tests/fixtures/business/statement-spec.json");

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
        assert_eq!(err, InvoiceArchiveError::InvalidLogo);
        assert!(!dir.exists());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn invalid_logo_maps_to_one_code_on_invoice_estimate_and_statement_paths() {
        assert_eq!(
            InvoiceArchiveError::from(RenderError::InvalidLogo),
            InvoiceArchiveError::InvalidLogo
        );
        assert!(matches!(
            InvoiceArchiveError::from(RenderError::Pdf("x".into())),
            InvoiceArchiveError::Render { .. }
        ));
        let tmp = temp_dir("badlogo-all");
        let dir = tmp.join("out");
        let mut spec = fixture_spec();
        spec.business.logo_png_base64 = Some("!!!notbase64".into());
        assert_eq!(
            archive_invoice_in(&dir, &spec, &BOTH, "C", &[]).unwrap_err(),
            InvoiceArchiveError::InvalidLogo
        );
        let mut est = estimate_spec();
        est.business.logo_png_base64 = Some("!!!notbase64".into());
        assert_eq!(
            archive_estimate_in(&dir, &est, &BOTH, "C", &[]).unwrap_err(),
            InvoiceArchiveError::InvalidLogo
        );
        fs::remove_dir_all(&tmp).ok();
    }

    fn estimate_spec() -> InvoiceRenderSpec {
        let doc: serde_json::Value = serde_json::from_str(SPEC_FIXTURE).unwrap();
        serde_json::from_value(doc["estimateSpec"].clone()).unwrap()
    }

    fn statement_spec() -> StatementRenderSpec {
        serde_json::from_str(STATEMENT_FIXTURE).unwrap()
    }

    fn file_count(dir: &Path) -> usize {
        fs::read_dir(dir).map(|d| d.flatten().count()).unwrap_or(0)
    }

    fn existing_of(files: &[ArchivedInvoiceFile]) -> Vec<ExistingInvoiceDocument> {
        files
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
            .collect()
    }

    #[test]
    fn section_dir_layout() {
        let book = Path::new("/books/main.db");
        assert_eq!(
            section_dir(None, Some(book), "Acme/Co", Some("estimates"), 2026).unwrap(),
            Path::new("/books/invoices/Acme_Co/estimates/2026")
        );
        assert_eq!(
            section_dir(None, Some(book), "Acme", Some("statements"), 2025).unwrap(),
            Path::new("/books/invoices/Acme/statements/2025")
        );
        assert_eq!(
            section_dir(None, Some(book), "Acme", None, 2026).unwrap(),
            invoice_dir(None, Some(book), "Acme", 2026).unwrap()
        );
        assert_eq!(
            section_dir(None, None, "A", Some("statements"), 2026),
            Err(InvoiceArchiveError::NoBookOpen)
        );
    }

    #[test]
    fn estimate_archive_writes_reuses_versions_and_dedups() {
        let tmp = temp_dir("estimate");
        let dir = section_dir(
            None,
            Some(&tmp.join("book.db")),
            "Sample Customer",
            Some("estimates"),
            2026,
        )
        .unwrap();
        assert!(dir.ends_with("invoices/Sample Customer/estimates/2026"));
        let spec = estimate_spec();
        let first = archive_estimate_in(&dir, &spec, &BOTH, "Sample Customer", &[]).unwrap();
        assert_eq!(first.len(), 2);
        assert!(first
            .iter()
            .all(|f| !f.deduplicated && f.version == 1 && f.archived_path.contains("estimates")));
        let existing = existing_of(&first);
        let again = archive_estimate_in(&dir, &spec, &BOTH, "Sample Customer", &existing).unwrap();
        assert!(again.iter().all(|f| f.deduplicated && f.version == 1));
        assert_eq!(file_count(&dir), 2);
        // Without `existing`, identical bytes still dedup (xlsx is deterministic).
        let xlsx_only = archive_estimate_in(
            &dir,
            &spec,
            &[InvoiceFileFormat::Xlsx],
            "Sample Customer",
            &[],
        )
        .unwrap();
        assert!(xlsx_only[0].deduplicated);
        let mut changed = spec.clone();
        changed.lines[0].description = "Changed".into();
        let third =
            archive_estimate_in(&dir, &changed, &BOTH, "Sample Customer", &existing).unwrap();
        assert!(third
            .iter()
            .all(|f| !f.deduplicated && f.version == 2 && f.archived_path.contains("(v2)")));
        assert_eq!(file_count(&dir), 4);
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn estimate_and_invoice_commands_reject_wrong_titles() {
        let tmp = temp_dir("titles");
        let dir = tmp.join("out");
        let err = archive_estimate_in(&dir, &fixture_spec(), &BOTH, "C", &[]).unwrap_err();
        assert_eq!(
            err,
            InvoiceArchiveError::Render {
                message: "archive_estimate_documents requires an Estimate spec".into()
            }
        );
        let err = archive_invoice_in(&dir, &estimate_spec(), &BOTH, "C", &[]).unwrap_err();
        assert!(matches!(err, InvoiceArchiveError::Render { .. }));
        assert!(!dir.exists());
        assert!(archive_invoice_in(&dir, &fixture_spec(), &BOTH, "C", &[]).is_ok());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn statement_archive_creates_dedups_and_versions() {
        let tmp = temp_dir("statement");
        let dir = section_dir(
            None,
            Some(&tmp.join("book.db")),
            "Acme/Co",
            Some("statements"),
            2026,
        )
        .unwrap();
        assert!(dir.ends_with("invoices/Acme_Co/statements/2026"));
        let spec = statement_spec();
        let first = archive_statement_in(&dir, &spec, "Acme/Co").unwrap();
        assert!(first
            .archived_path
            .ends_with("Statement_Acme_Co_2026-04-15.pdf"));
        assert_eq!(first.kind, ArchivedFileKind::Pdf);
        assert_eq!((first.version, first.deduplicated), (1, false));
        let expected_sha = sha256_bytes(&serde_json::to_vec(&spec).unwrap());
        assert_eq!(first.spec_sha256.as_deref(), Some(expected_sha.as_str()));
        let v1_bytes = fs::read(&first.archived_path).unwrap();

        let second = archive_statement_in(&dir, &spec, "Acme/Co").unwrap();
        assert!(second.deduplicated);
        assert_eq!(second.archived_path, first.archived_path);
        assert_eq!(file_count(&dir), 1);

        let mut changed = spec.clone();
        changed.open_invoices[0].balance_cents = 1;
        changed.total_due_cents = 20_001;
        let third = archive_statement_in(&dir, &changed, "Acme/Co").unwrap();
        assert!(third.archived_path.ends_with("(v2).pdf"));
        assert_eq!((third.version, third.deduplicated), (2, false));
        assert_eq!(fs::read(&first.archived_path).unwrap(), v1_bytes);
        assert_eq!(file_count(&dir), 2);
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn statement_archive_maps_logo_errors() {
        let tmp = temp_dir("statement-logo");
        let dir = tmp.join("out");
        let mut spec = statement_spec();
        spec.business.logo_png_base64 = Some("AAAA".into());
        assert_eq!(
            archive_statement_in(&dir, &spec, "C"),
            Err(InvoiceArchiveError::InvalidLogo)
        );
        assert!(!dir.exists());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn failing_second_format_leaves_no_files() {
        let tmp = temp_dir("orphan");
        let dir = tmp.join("out");
        FAIL_XLSX.with(|f| f.set(true));
        let err = archive_documents_in(&dir, &fixture_spec(), &BOTH, "C", &[]).unwrap_err();
        FAIL_XLSX.with(|f| f.set(false));
        assert!(matches!(err, InvoiceArchiveError::Render { .. }));
        assert_eq!(file_count(&dir), 0);
        let ok = archive_documents_in(&dir, &fixture_spec(), &BOTH, "C", &[]).unwrap();
        assert_eq!(ok.len(), 2);
        assert_eq!(file_count(&dir), 2);
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn failing_second_write_removes_the_first_new_file() {
        let tmp = temp_dir("write-fail");
        let dir = tmp.join("out");
        let spec = fixture_spec();
        // A pre-existing PDF (reused below) must survive; only new files are cleaned up.
        let first = archive_documents_in(&dir, &spec, &[InvoiceFileFormat::Pdf], "C", &[]).unwrap();
        let existing = existing_of(&first);
        let mut changed = spec.clone();
        changed.lines[0].description = "Changed".into();
        FAIL_WRITE.with(|f| f.set(true));
        let err = archive_documents_in(&dir, &changed, &BOTH, "C", &[]).unwrap_err();
        let reuse_err = archive_documents_in(&dir, &spec, &BOTH, "C", &existing).unwrap_err();
        FAIL_WRITE.with(|f| f.set(false));
        assert!(matches!(err, InvoiceArchiveError::Io { .. }));
        assert!(matches!(reuse_err, InvoiceArchiveError::Io { .. }));
        // Only the pre-existing v1 PDF remains: the new (v2) PDF was removed, the reused one kept.
        assert_eq!(file_count(&dir), 1);
        assert!(Path::new(&first[0].archived_path).is_file());
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn existing_outside_the_target_dir_is_not_reused() {
        let tmp = temp_dir("confine");
        let dir = tmp.join("out");
        let spec = fixture_spec();
        let spec_sha = sha256_bytes(&serde_json::to_vec(&spec).unwrap());
        let outside = tmp.join("20260001_Sample Customer.pdf");
        fs::write(&outside, b"not an invoice").unwrap();
        // A `..` path that resolves outside the target dir.
        fs::create_dir_all(&dir).unwrap();
        let traversal = dir.join("..").join("20260001_Sample Customer.pdf");
        for path in [&outside, &traversal] {
            fs::create_dir_all(&dir).unwrap();
            let existing = vec![ExistingInvoiceDocument {
                kind: InvoiceFileFormat::Pdf,
                spec_sha256: Some(spec_sha.clone()),
                archived_path: path.to_string_lossy().into_owned(),
            }];
            let out = archive_documents_in(
                &dir,
                &spec,
                &[InvoiceFileFormat::Pdf],
                "Sample Customer",
                &existing,
            )
            .unwrap();
            assert!(!out[0].deduplicated);
            assert!(out[0].archived_path.starts_with(dir.to_str().unwrap()));
            assert!(fs::read(&out[0].archived_path)
                .unwrap()
                .starts_with(b"%PDF"));
            fs::remove_dir_all(&dir).unwrap();
        }
        assert_eq!(fs::read(&outside).unwrap(), b"not an invoice");
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn existing_in_dir_but_wrong_family_is_not_reused() {
        let tmp = temp_dir("family");
        let dir = tmp.join("out");
        fs::create_dir_all(&dir).unwrap();
        let spec = fixture_spec();
        let spec_sha = sha256_bytes(&serde_json::to_vec(&spec).unwrap());
        let stray = dir.join("other.pdf");
        fs::write(&stray, b"stray").unwrap();
        let existing = vec![ExistingInvoiceDocument {
            kind: InvoiceFileFormat::Pdf,
            spec_sha256: Some(spec_sha),
            archived_path: stray.to_string_lossy().into_owned(),
        }];
        let out = archive_documents_in(
            &dir,
            &spec,
            &[InvoiceFileFormat::Pdf],
            "Sample Customer",
            &existing,
        )
        .unwrap();
        assert!(!out[0].deduplicated);
        assert_eq!(fs::read(&stray).unwrap(), b"stray");
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escaping_the_target_dir_is_not_reused() {
        let tmp = temp_dir("symlink");
        let dir = tmp.join("out");
        fs::create_dir_all(&dir).unwrap();
        let spec = fixture_spec();
        let spec_sha = sha256_bytes(&serde_json::to_vec(&spec).unwrap());
        let target = tmp.join("20260001_Sample Customer.pdf");
        fs::write(&target, b"secret").unwrap();
        let link = dir.join("20260001_Sample Customer.pdf");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        let existing = vec![ExistingInvoiceDocument {
            kind: InvoiceFileFormat::Pdf,
            spec_sha256: Some(spec_sha),
            archived_path: link.to_string_lossy().into_owned(),
        }];
        let out = archive_documents_in(
            &dir,
            &spec,
            &[InvoiceFileFormat::Pdf],
            "Sample Customer",
            &existing,
        )
        .unwrap();
        assert!(!out[0].deduplicated);
        assert_eq!(fs::read(&target).unwrap(), b"secret");
        fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn in_family_matches_only_base_and_versions() {
        assert!(in_family("1_C.pdf", "1_C", "pdf"));
        assert!(in_family("1_C (v2).pdf", "1_C", "pdf"));
        assert!(!in_family("1_C (v1).pdf", "1_C", "pdf"));
        assert!(!in_family("1_C.xlsx", "1_C", "pdf"));
        assert!(!in_family("2_C.pdf", "1_C", "pdf"));
    }
}
