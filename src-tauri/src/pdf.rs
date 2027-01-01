//! PDF text extraction and page rendering through PDFium (commands implemented in task 03).
//!
//! Text-run geometry is f32 PDF points; it is layout data only, never money.

use pdfium_render::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct PdfTextRun {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub font_size: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct PdfTextPage {
    pub index: u32,
    pub width: f32,
    pub height: f32,
    pub runs: Vec<PdfTextRun>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct PdfTextDocument {
    pub page_count: u32,
    pub pages: Vec<PdfTextPage>,
    pub has_text_layer: bool,
    /// Lowercase hex SHA-256 of the file bytes.
    pub sha256: String,
}

static RESOURCE_DIR: OnceLock<PathBuf> = OnceLock::new();
/// Maximum PDF size and page count (mirror of `PDF_MAX_BYTES` / `PDF_MAX_PAGES` in `pdf-types.ts`).
pub(crate) const PDF_MAX_BYTES: u64 = 25 * 1024 * 1024;
pub(crate) const PDF_MAX_PAGES: u32 = 60;
const PASSWORD_MSG: &str = "This PDF is password-protected; remove the password and try again.";
const NOT_PDF_MSG: &str = "not a PDF";

/// PDFium is not thread-safe: every PDFium call in this module holds this lock.
static PDFIUM_LOCK: Mutex<()> = Mutex::new(());
/// Process-wide PDFium binding. Only a successful bind is kept, for the life of the process;
/// a failed bind is not stored, so the next call retries the candidate directories (PDFium
/// fetched while the app runs is found without a restart).
static PDFIUM: OnceLock<Pdfium> = OnceLock::new();
/// Serialises bind attempts so two threads never bind at once. Deliberately separate from
/// `PDFIUM_LOCK`: callers call `pdfium()` while holding that lock, so taking it here would deadlock.
static PDFIUM_INIT: Mutex<()> = Mutex::new(());

/// Record the Tauri resource `pdfium/` directory (called once at app setup).
pub(crate) fn set_resource_dir(dir: PathBuf) {
    let _ = RESOURCE_DIR.set(dir);
}

/// Candidate directories in lookup order (goal D14): Tauri resource dir, `src-tauri/pdfium/`,
/// then `PDFIUM_DYNAMIC_LIB_PATH`.
fn candidate_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(d) = RESOURCE_DIR.get() {
        dirs.push(d.clone());
    }
    dirs.push(Path::new(env!("CARGO_MANIFEST_DIR")).join("pdfium"));
    if let Some(env) = std::env::var_os("PDFIUM_DYNAMIC_LIB_PATH") {
        if !env.is_empty() {
            dirs.push(PathBuf::from(env));
        }
    }
    dirs
}

/// Try each directory in order; the error names every path tried.
fn bind_from(dirs: &[PathBuf]) -> Result<Pdfium, String> {
    let mut tried = Vec::new();
    for dir in dirs {
        let lib = Pdfium::pdfium_platform_library_name_at_path(dir);
        match Pdfium::bind_to_library(&lib) {
            Ok(bindings) => return Ok(Pdfium::new(bindings)),
            Err(e) => tried.push(format!("{} ({e})", lib.display())),
        }
    }
    Err(format!(
        "PDFium library not found; tried: {}",
        tried.join("; ")
    ))
}

/// Return the value in `cell`, or run `init` under `guard` and store its value on `Ok`.
/// An `Err` is returned without storing anything, so a later call runs `init` again.
fn get_or_try_init<'a, T>(
    cell: &'a OnceLock<T>,
    guard: &Mutex<()>,
    init: impl FnOnce() -> Result<T, String>,
) -> Result<&'a T, String> {
    if let Some(v) = cell.get() {
        return Ok(v);
    }
    let _g = guard.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(v) = cell.get() {
        return Ok(v);
    }
    let value = init()?;
    Ok(cell.get_or_init(|| value))
}

/// Lazy, process-wide PDFium binding. A success is kept for the life of the process; a
/// failure is not cached and is retried on the next call. Takes `PDFIUM_INIT`, never
/// `PDFIUM_LOCK`, so it is safe to call while holding `lock_pdfium()`.
pub(crate) fn pdfium() -> Result<&'static Pdfium, String> {
    get_or_try_init(&PDFIUM, &PDFIUM_INIT, || bind_from(&candidate_dirs()))
}

/// Hold for every direct PDFium call, including test helpers in other modules
/// (unlocked parallel use crashed the test binary with a double free). Not reentrant:
/// never call a locking `pdf::` function while holding the guard.
pub(crate) fn lock_pdfium() -> std::sync::MutexGuard<'static, ()> {
    PDFIUM_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// Read a PDF (read-only), enforcing existence, size cap and the `%PDF-` header.
fn read_pdf_bytes(path: &Path) -> Result<Vec<u8>, String> {
    if !path.exists() {
        return Err(format!("PDF file not found: {}", path.display()));
    }
    let meta = std::fs::metadata(path).map_err(|e| format!("cannot read PDF: {e}"))?;
    if meta.is_dir() {
        return Err(format!(
            "cannot read PDF: {} is a directory",
            path.display()
        ));
    }
    if meta.len() > PDF_MAX_BYTES {
        return Err(format!(
            "PDF is too large: {} bytes (limit {PDF_MAX_BYTES})",
            meta.len()
        ));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("cannot read PDF: {e}"))?;
    // PDF readers accept the header anywhere in the first 1024 bytes.
    let head = &bytes[..bytes.len().min(1024)];
    if !head.windows(5).any(|w| w == b"%PDF-") {
        return Err(NOT_PDF_MSG.into());
    }
    Ok(bytes)
}

fn map_load_error(e: PdfiumError) -> String {
    match e {
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::PasswordError) => {
            PASSWORD_MSG.into()
        }
        PdfiumError::PdfiumLibraryInternalError(PdfiumInternalError::FormatError) => {
            NOT_PDF_MSG.into()
        }
        other => format!("cannot open PDF: {other}"),
    }
}

fn check_page_count(count: u32) -> Result<(), String> {
    if count > PDF_MAX_PAGES {
        return Err(format!(
            "PDF has {count} pages; the limit is {PDF_MAX_PAGES}"
        ));
    }
    Ok(())
}

/// One visible (non-whitespace) character with PDF-space bounds (origin bottom-left).
struct Glyph {
    c: char,
    left: f32,
    right: f32,
    top: f32,
    bottom: f32,
    baseline: f32,
    size: f32,
    /// A whitespace character preceded this glyph in the content stream.
    space_before: bool,
}

/// The text a glyph without a Unicode mapping is shown as, so it reaches the caller as
/// visible, unparseable text instead of vanishing (importers never drop cells silently).
const UNMAPPED_GLYPH: char = '\u{FFFD}';

/// The character to use for one PDFium glyph: its own Unicode char, or [`UNMAPPED_GLYPH`] when
/// PDFium has none for a glyph the page really draws (not one PDFium generated itself).
fn resolve_glyph_char(unicode: Option<char>, generated: bool) -> Option<char> {
    match unicode {
        Some(c) => Some(c),
        None if generated => None,
        None => Some(UNMAPPED_GLYPH),
    }
}

fn collect_glyphs(page: &PdfPage) -> Result<Vec<Glyph>, String> {
    let text = page
        .text()
        .map_err(|e| format!("cannot read PDF text: {e}"))?;
    let mut glyphs = Vec::new();
    let mut pending_space = false;
    let mut unmapped = 0usize;
    for ch in text.chars().iter() {
        let generated = ch.is_generated().unwrap_or(false);
        let Some(c) = resolve_glyph_char(ch.unicode_char(), generated) else {
            continue;
        };
        if c.is_control() || generated {
            continue;
        }
        if c == UNMAPPED_GLYPH {
            unmapped += 1;
        }
        if c.is_whitespace() {
            pending_space = true;
            continue;
        }
        let size = ch.scaled_font_size().value;
        let baseline = ch.origin_y().map(|v| v.value).ok();
        let b = ch.loose_bounds().or_else(|_| ch.tight_bounds());
        let (left, right, top, bottom) = match b {
            Ok(r) => (
                r.left().value,
                r.right().value,
                r.top().value,
                r.bottom().value,
            ),
            Err(_) => {
                // Never drop a visible character: fall back to origin + font size.
                let ox = ch.origin_x().map(|v| v.value).unwrap_or(0.0);
                let oy = baseline.unwrap_or(0.0);
                (ox, ox + size * 0.5, oy + size, oy)
            }
        };
        glyphs.push(Glyph {
            c,
            left,
            right,
            top,
            bottom,
            baseline: baseline.unwrap_or(bottom),
            size,
            space_before: pending_space,
        });
        pending_space = false;
    }
    if unmapped > 0 {
        eprintln!("pdf: {unmapped} glyph(s) without a Unicode mapping kept as U+FFFD on this page");
    }
    Ok(glyphs)
}

/// Group glyphs into lines (same baseline) and split each line into runs at gaps
/// > 1.5 x average glyph width. Output is top-to-bottom, then left-to-right; y is top-left origin.
fn build_runs(mut glyphs: Vec<Glyph>, page_height: f32) -> Vec<PdfTextRun> {
    glyphs.sort_by(|a, b| b.baseline.total_cmp(&a.baseline));
    let mut lines: Vec<Vec<Glyph>> = Vec::new();
    for g in glyphs {
        match lines.last_mut() {
            Some(line)
                if (line[0].baseline - g.baseline).abs() <= 0.3 * g.size.max(line[0].size) =>
            {
                line.push(g)
            }
            _ => lines.push(vec![g]),
        }
    }
    let mut runs = Vec::new();
    for mut line in lines {
        line.sort_by(|a, b| a.left.total_cmp(&b.left));
        let avg = line.iter().map(|g| g.right - g.left).sum::<f32>() / line.len() as f32;
        let mut cur: Vec<Glyph> = Vec::new();
        let mut text = String::new();
        let flush = |cur: &mut Vec<Glyph>, text: &mut String, runs: &mut Vec<PdfTextRun>| {
            if cur.is_empty() {
                return;
            }
            let left = cur.iter().map(|g| g.left).fold(f32::MAX, f32::min);
            let right = cur.iter().map(|g| g.right).fold(f32::MIN, f32::max);
            let top = cur.iter().map(|g| g.top).fold(f32::MIN, f32::max);
            let bottom = cur.iter().map(|g| g.bottom).fold(f32::MAX, f32::min);
            let size = cur.iter().map(|g| g.size).fold(0.0, f32::max);
            runs.push(PdfTextRun {
                text: std::mem::take(text),
                x: left,
                y: page_height - top,
                width: right - left,
                height: top - bottom,
                font_size: size,
            });
            cur.clear();
        };
        for g in line {
            if let Some(prev) = cur.last() {
                let gap = g.left - prev.right;
                if gap > 1.5 * avg {
                    flush(&mut cur, &mut text, &mut runs);
                } else if g.space_before || gap > 0.2 * avg {
                    text.push(' ');
                }
            }
            text.push(g.c);
            cur.push(g);
        }
        flush(&mut cur, &mut text, &mut runs);
    }
    runs.sort_by(|a, b| a.y.total_cmp(&b.y).then(a.x.total_cmp(&b.x)));
    runs
}

fn extract_text_blocking(path: &Path) -> Result<PdfTextDocument, String> {
    let bytes = read_pdf_bytes(path)?;
    let sha256 = Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let pdfium = pdfium()?;
    let _guard = lock_pdfium();
    let doc = pdfium
        .load_pdf_from_byte_slice(&bytes, None)
        .map_err(map_load_error)?;
    let page_count = doc.pages().len() as u32;
    check_page_count(page_count)?;
    let mut pages = Vec::with_capacity(page_count as usize);
    let mut has_text_layer = false;
    for (i, page) in doc.pages().iter().enumerate() {
        let (width, height) = (page.width().value, page.height().value);
        let glyphs = collect_glyphs(&page)?;
        has_text_layer |= !glyphs.is_empty();
        pages.push(PdfTextPage {
            index: i as u32,
            width,
            height,
            runs: build_runs(glyphs, height),
        });
    }
    Ok(PdfTextDocument {
        page_count,
        pages,
        has_text_layer,
        sha256,
    })
}

/// Render one page to RGB at `dpi` (clamped to 72..=300) on a white background.
pub(crate) fn render_page_rgb(
    path: &Path,
    page_index: u32,
    dpi: u32,
) -> Result<image::RgbImage, String> {
    let dpi = dpi.clamp(72, 300);
    let bytes = read_pdf_bytes(path)?;
    let pdfium = pdfium()?;
    let _guard = lock_pdfium();
    let doc = pdfium
        .load_pdf_from_byte_slice(&bytes, None)
        .map_err(map_load_error)?;
    let count = doc.pages().len() as u32;
    check_page_count(count)?;
    if page_index >= count {
        return Err(format!(
            "page {page_index} is out of range (document has {count} pages)"
        ));
    }
    let page = doc
        .pages()
        .get(page_index as u16)
        .map_err(|e| format!("cannot load page: {e}"))?;
    let scale = dpi as f32 / 72.0;
    let w = ((page.width().value * scale).round() as i32).max(1);
    let h = ((page.height().value * scale).round() as i32).max(1);
    let config = PdfRenderConfig::new()
        .set_fixed_size(w, h)
        .set_clear_color(PdfColor::WHITE);
    let bitmap = page
        .render_with_config(&config)
        .map_err(|e| format!("cannot render page: {e}"))?;
    let rgba = bitmap.as_rgba_bytes();
    let (bw, bh) = (bitmap.width() as u32, bitmap.height() as u32);
    let mut rgb = Vec::with_capacity((bw * bh * 3) as usize);
    let (pixels, _remainder) = rgba.as_chunks::<4>();
    for px in pixels {
        rgb.extend_from_slice(&px[..3]);
    }
    image::RgbImage::from_raw(bw, bh, rgb).ok_or_else(|| "rendered bitmap size mismatch".into())
}

fn render_png_blocking(path: &Path, page_index: u32, dpi: u32) -> Result<Vec<u8>, String> {
    let img = render_page_rgb(path, page_index, dpi)?;
    let mut out = std::io::Cursor::new(Vec::new());
    img.write_to(&mut out, image::ImageFormat::Png)
        .map_err(|e| format!("cannot encode PNG: {e}"))?;
    Ok(out.into_inner())
}

/// A new PDF holding pages `first..=last` (0-based) of the PDF at `path`; the source is only read.
/// Used to save each receipt of a multi-receipt scan as its own file.
pub(crate) fn page_range_pdf_blocking(
    path: &Path,
    first: u32,
    last: u32,
) -> Result<Vec<u8>, String> {
    let bytes = read_pdf_bytes(path)?;
    let pdfium = pdfium()?;
    let _guard = lock_pdfium();
    let src = pdfium
        .load_pdf_from_byte_slice(&bytes, None)
        .map_err(map_load_error)?;
    let count = src.pages().len() as u32;
    check_page_count(count)?;
    if first > last || last >= count {
        return Err(format!(
            "pages {}-{} are out of range (document has {count} pages)",
            first + 1,
            last + 1
        ));
    }
    let mut out = pdfium
        .create_new_pdf()
        .map_err(|e| format!("cannot create PDF: {e}"))?;
    out.pages_mut()
        .copy_page_range_from_document(&src, (first as u16)..=(last as u16), 0)
        .map_err(|e| format!("cannot copy pages: {e}"))?;
    let bytes = out
        .save_to_bytes()
        .map_err(|e| format!("cannot save PDF: {e}"))?;
    Ok(with_fixed_creation_date(bytes))
}

/// PDFium stamps a new PDF with the current time (`/CreationDate(D:YYYYMMDDHHMMSS)`), so the
/// same input saved a second apart gave different bytes and a re-added scan was not found as a
/// duplicate. The 14 digits are overwritten with a fixed date of the same length, so every
/// offset in the file stays valid.
fn with_fixed_creation_date(mut bytes: Vec<u8>) -> Vec<u8> {
    const KEY: &[u8] = b"/CreationDate(D:";
    const FIXED: &[u8; 14] = b"20000101000000";
    if let Some(at) = bytes.windows(KEY.len()).position(|w| w == KEY) {
        let start = at + KEY.len();
        let digits = bytes.get(start..start + FIXED.len());
        if digits.is_some_and(|d| d.iter().all(u8::is_ascii_digit)) {
            bytes[start..start + FIXED.len()].copy_from_slice(FIXED);
        }
    }
    bytes
}

/// Part of a page, as fractions (0..=1) of the page as shown, measured from its top-left corner.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct PageRegion {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// Resolution an area of a scanned page is kept at (enough to read and OCR a receipt again).
const REGION_DPI: u32 = 200;
/// Smallest area side, as a fraction of the page.
const MIN_REGION_SIDE: f32 = 0.02;

pub(crate) fn check_region(r: &PageRegion) -> Result<(), String> {
    let finite = [r.x, r.y, r.width, r.height].iter().all(|v| v.is_finite());
    let tol = 1e-3;
    if !finite
        || r.x < -tol
        || r.y < -tol
        || r.width < MIN_REGION_SIDE
        || r.height < MIN_REGION_SIDE
        || r.x + r.width > 1.0 + tol
        || r.y + r.height > 1.0 + tol
    {
        return Err("the receipt area must lie inside the page".to_string());
    }
    Ok(())
}

/// A new one-page PDF holding a picture of `region` of page `page_index` (0-based), as the page
/// is shown (rotation applied). Only that area is kept, so nothing else on the scanned page
/// goes with it; the source is only read. Used for several receipts scanned on one page.
pub(crate) fn page_region_pdf_blocking(
    path: &Path,
    page_index: u32,
    region: &PageRegion,
) -> Result<Vec<u8>, String> {
    check_region(region)?;
    // Renders under the PDFium lock and releases it before the new document is built.
    let img = render_page_rgb(path, page_index, REGION_DPI)?;
    let (w, h) = img.dimensions();
    let px = |f: f32, size: u32| ((f.clamp(0.0, 1.0) * size as f32).round() as u32).min(size);
    let (x0, y0) = (px(region.x, w), px(region.y, h));
    let (x1, y1) = (
        px(region.x + region.width, w),
        px(region.y + region.height, h),
    );
    let (cw, ch) = ((x1 - x0).max(1), (y1 - y0).max(1));
    let crop = image::imageops::crop_imm(&img, x0.min(w - 1), y0.min(h - 1), cw, ch).to_image();
    let (cw, ch) = crop.dimensions();
    let to_points = |px: u32| PdfPoints::new(px as f32 * 72.0 / REGION_DPI as f32);

    let pdfium = pdfium()?;
    let _guard = lock_pdfium();
    let mut out = pdfium
        .create_new_pdf()
        .map_err(|e| format!("cannot create PDF: {e}"))?;
    let mut page = out
        .pages_mut()
        .create_page_at_end(PdfPagePaperSize::from_points(to_points(cw), to_points(ch)))
        .map_err(|e| format!("cannot create page: {e}"))?;
    page.objects_mut()
        .create_image_object(
            PdfPoints::ZERO,
            PdfPoints::ZERO,
            &image::DynamicImage::ImageRgb8(crop),
            Some(to_points(cw)),
            Some(to_points(ch)),
        )
        .map_err(|e| format!("cannot add the receipt picture: {e}"))?;
    drop(page);
    let bytes = out
        .save_to_bytes()
        .map_err(|e| format!("cannot save PDF: {e}"))?;
    Ok(with_fixed_creation_date(bytes))
}

/// One area of a page as a new PDF, base64-encoded for `bills_archive_file`'s base64 source.
#[tauri::command]
pub async fn pdf_extract_page_region(
    path: String,
    page_index: u32,
    region: PageRegion,
) -> Result<String, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        page_region_pdf_blocking(Path::new(&path), page_index, &region)
    })
    .await
    .map_err(|e| format!("PDF task failed: {e}"))??;
    Ok(crate::import_archive::encode_base64(&bytes))
}

/// Pages `first_page..=last_page` (0-based) of a PDF as a new PDF, base64-encoded for
/// `bills_archive_file`'s base64 source.
#[tauri::command]
pub async fn pdf_extract_page_range(
    path: String,
    first_page: u32,
    last_page: u32,
) -> Result<String, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        page_range_pdf_blocking(Path::new(&path), first_page, last_page)
    })
    .await
    .map_err(|e| format!("PDF task failed: {e}"))??;
    Ok(crate::import_archive::encode_base64(&bytes))
}

#[tauri::command]
pub async fn pdf_extract_text(path: String) -> Result<PdfTextDocument, String> {
    tauri::async_runtime::spawn_blocking(move || extract_text_blocking(Path::new(&path)))
        .await
        .map_err(|e| format!("PDF task failed: {e}"))?
}

#[tauri::command]
pub async fn pdf_render_page(
    path: String,
    page_index: u32,
    dpi: u32,
) -> Result<tauri::ipc::Response, String> {
    let png = tauri::async_runtime::spawn_blocking(move || {
        render_png_blocking(Path::new(&path), page_index, dpi)
    })
    .await
    .map_err(|e| format!("PDF task failed: {e}"))??;
    Ok(tauri::ipc::Response::new(png))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn ci() -> bool {
        std::env::var_os("CI").is_some()
    }

    /// `Some(())` when PDFium is available; skips (None) locally, panics under `CI`.
    fn pdfium_or_skip(name: &str) -> Option<()> {
        match pdfium() {
            Ok(_) => Some(()),
            Err(e) => {
                assert!(!ci(), "{name}: PDFium unavailable under CI: {e}");
                eprintln!("SKIP {name}: PDFium library absent ({e})");
                None
            }
        }
    }

    /// A per-test scratch directory that is removed when the test ends (also on a panic).
    struct TempDir(PathBuf);

    impl std::ops::Deref for TempDir {
        type Target = Path;
        fn deref(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir() -> TempDir {
        // A process-wide counter makes the directory unique even when parallel tests read the
        // same clock tick (the timestamp alone can repeat on a coarse clock).
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let d =
            std::env::temp_dir().join(format!("fin-app-pdf-{nanos}-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&d).expect("mkdir");
        TempDir(d)
    }

    #[test]
    fn temp_dir_is_removed_when_dropped() {
        let dir = temp_dir();
        let path = dir.to_path_buf();
        std::fs::write(path.join("x.bin"), b"x").unwrap();
        assert!(path.is_dir());
        drop(dir);
        assert!(!path.exists());
    }

    /// Text placements: (x, baseline y from bottom, text, font size).
    fn make_text_pdf(dir: &Path, name: &str, items: &[(f32, f32, &str, f32)]) -> PathBuf {
        let _g = lock_pdfium();
        let p = pdfium().unwrap();
        let mut doc = p.create_new_pdf().unwrap();
        let font = doc.fonts_mut().helvetica();
        let mut page = doc
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::from_points(
                PdfPoints::new(612.0),
                PdfPoints::new(792.0),
            ))
            .unwrap();
        for (x, y, t, s) in items {
            page.objects_mut()
                .create_text_object(
                    PdfPoints::new(*x),
                    PdfPoints::new(*y),
                    t,
                    font,
                    PdfPoints::new(*s),
                )
                .unwrap();
        }
        let path = dir.join(name);
        doc.save_to_file(&path).unwrap();
        path
    }

    fn make_image_pdf(dir: &Path) -> PathBuf {
        let _g = lock_pdfium();
        let p = pdfium().unwrap();
        let mut doc = p.create_new_pdf().unwrap();
        let mut page = doc
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::from_points(
                PdfPoints::new(200.0),
                PdfPoints::new(100.0),
            ))
            .unwrap();
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            10,
            10,
            image::Rgb([200, 0, 0]),
        ));
        page.objects_mut()
            .create_image_object(
                PdfPoints::new(10.0),
                PdfPoints::new(10.0),
                &img,
                Some(PdfPoints::new(50.0)),
                Some(PdfPoints::new(50.0)),
            )
            .unwrap();
        let path = dir.join("image-only.pdf");
        doc.save_to_file(&path).unwrap();
        path
    }

    fn make_blank_pdf(dir: &Path, name: &str, pages: usize) -> PathBuf {
        let _g = lock_pdfium();
        let p = pdfium().unwrap();
        let mut doc = p.create_new_pdf().unwrap();
        for _ in 0..pages {
            doc.pages_mut()
                .create_page_at_end(PdfPagePaperSize::from_points(
                    PdfPoints::new(100.0),
                    PdfPoints::new(100.0),
                ))
                .unwrap();
        }
        let path = dir.join(name);
        doc.save_to_file(&path).unwrap();
        path
    }

    #[test]
    fn missing_library_error_lists_tried_paths() {
        let a = std::env::temp_dir().join("fin-app-no-pdfium-a");
        let b = std::env::temp_dir().join("fin-app-no-pdfium-b");
        let err = bind_from(&[a.clone(), b.clone()]).err().unwrap();
        assert!(err.contains("PDFium library not found"), "{err}");
        for d in [&a, &b] {
            let lib = Pdfium::pdfium_platform_library_name_at_path(d);
            assert!(err.contains(&format!("{} (", lib.display())), "{err}");
        }
    }

    #[test]
    fn pdfium_binds_fetched_library() {
        let dirs = candidate_dirs();
        assert!(dirs
            .iter()
            .any(|d| d.ends_with("pdfium") && d.starts_with(env!("CARGO_MANIFEST_DIR"))));
        let _g = lock_pdfium();
        match pdfium() {
            Ok(_) => {}
            Err(e) if ci() => panic!("pdfium should bind under CI: {e}"),
            Err(e) => eprintln!("SKIP pdfium_binds_fetched_library: {e}"),
        }
    }

    #[test]
    fn get_or_try_init_does_not_cache_a_failure() {
        let cell: OnceLock<u32> = OnceLock::new();
        let guard = Mutex::new(());
        let calls = Cell::new(0);
        let err = get_or_try_init(&cell, &guard, || {
            calls.set(calls.get() + 1);
            Err("PDFium library not found; tried: x".to_string())
        });
        assert_eq!(err, Err("PDFium library not found; tried: x".to_string()));
        assert!(cell.get().is_none());
        let ok = get_or_try_init(&cell, &guard, || {
            calls.set(calls.get() + 1);
            Ok(7)
        });
        assert_eq!(ok, Ok(&7));
        assert_eq!(cell.get(), Some(&7));
        assert_eq!(calls.get(), 2);
    }

    #[test]
    fn get_or_try_init_keeps_a_success_without_running_init_again() {
        let cell: OnceLock<u32> = OnceLock::new();
        let guard = Mutex::new(());
        let calls = Cell::new(0);
        let first = get_or_try_init(&cell, &guard, || {
            calls.set(calls.get() + 1);
            Ok(1)
        });
        assert_eq!(first, Ok(&1));
        let second = get_or_try_init(&cell, &guard, || {
            calls.set(calls.get() + 1);
            Ok(2)
        });
        assert_eq!(second, Ok(&1));
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn document_serializes_snake_case() {
        let d = PdfTextDocument {
            page_count: 1,
            pages: vec![],
            has_text_layer: false,
            sha256: "ab".into(),
        };
        let v = serde_json::to_value(&d).unwrap();
        assert_eq!(v["page_count"], 1);
        assert_eq!(v["has_text_layer"], false);
    }

    #[test]
    fn refuses_missing_directory_and_oversize() {
        let dir = temp_dir();
        let e = extract_text_blocking(&dir.join("nope.pdf")).unwrap_err();
        assert!(e.contains("not found"), "{e}");
        let e = extract_text_blocking(&dir).unwrap_err();
        assert!(e.contains("is a directory"), "{e}");
        let big = dir.join("big.pdf");
        let f = std::fs::File::create(&big).unwrap();
        f.set_len(PDF_MAX_BYTES + 1).unwrap();
        let e = extract_text_blocking(&big).unwrap_err();
        assert!(e.contains("too large"), "{e}");
    }

    #[test]
    fn refuses_non_pdf_bytes() {
        let dir = temp_dir();
        let p = dir.join("x.pdf");
        std::fs::write(&p, b"hello, definitely not a pdf").unwrap();
        assert_eq!(extract_text_blocking(&p).unwrap_err(), "not a PDF");
        assert_eq!(render_page_rgb(&p, 0, 72).unwrap_err(), "not a PDF");
    }

    #[test]
    fn password_and_format_errors_map_to_messages() {
        assert_eq!(
            map_load_error(PdfiumError::PdfiumLibraryInternalError(
                PdfiumInternalError::PasswordError
            )),
            "This PDF is password-protected; remove the password and try again."
        );
        assert_eq!(
            map_load_error(PdfiumError::PdfiumLibraryInternalError(
                PdfiumInternalError::FormatError
            )),
            "not a PDF"
        );
    }

    #[test]
    fn glyphs_without_a_unicode_char_are_surfaced_not_dropped() {
        assert_eq!(resolve_glyph_char(Some('A'), false), Some('A'));
        assert_eq!(resolve_glyph_char(None, false), Some(UNMAPPED_GLYPH));
        assert_eq!(resolve_glyph_char(None, true), None);
        // The placeholder is visible text: not whitespace and not a control char.
        assert!(!UNMAPPED_GLYPH.is_whitespace() && !UNMAPPED_GLYPH.is_control());
    }

    #[test]
    fn page_limit_message() {
        assert!(check_page_count(PDF_MAX_PAGES).is_ok());
        let e = check_page_count(PDF_MAX_PAGES + 1).unwrap_err();
        assert!(e.contains("61 pages") && e.contains("limit is 60"), "{e}");
    }

    #[test]
    fn build_runs_orders_by_y_then_x_with_mixed_font_sizes() {
        let g = |c: char, left: f32, baseline: f32, size: f32| Glyph {
            c,
            left,
            right: left + 5.0,
            top: baseline + size * 0.8,
            bottom: baseline,
            baseline,
            size,
            space_before: false,
        };
        // Small run sits left on a slightly higher baseline; big run is to the right
        // with a taller glyph box, so its top-left y is smaller despite the lower baseline.
        let glyphs = vec![g('a', 0.0, 102.0, 10.0), g('B', 100.0, 100.0, 20.0)];
        let runs = build_runs(glyphs, 800.0);
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].text, "B");
        assert_eq!(runs[1].text, "a");
        assert!(runs[0].y < runs[1].y);
    }

    #[test]
    fn build_runs_merges_mixed_size_glyphs_into_one_run() {
        let g = |c: char, left: f32, baseline: f32, size: f32| Glyph {
            c,
            left,
            right: left + 5.0,
            top: baseline + size * 0.8,
            bottom: baseline,
            baseline,
            size,
            space_before: false,
        };
        let glyphs = vec![g('B', 5.0, 100.0, 20.0), g('a', 0.0, 104.0, 10.0)];
        let runs = build_runs(glyphs, 800.0);
        assert_eq!(runs.len(), 1, "{runs:?}");
        assert_eq!(runs[0].text, "aB");
        assert_eq!(runs[0].font_size, 20.0);
        assert!((runs[0].y - 684.0).abs() < 0.01, "{}", runs[0].y);
        assert!((runs[0].width - 10.0).abs() < 0.01, "{}", runs[0].width);
    }

    #[test]
    fn password_protected_pdf_is_refused_with_the_password_message() {
        if pdfium_or_skip("password_protected_pdf_is_refused_with_the_password_message").is_none() {
            return;
        }
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/statements/pdf/encrypted-rc4.pdf");
        assert_eq!(extract_text_blocking(&path).unwrap_err(), PASSWORD_MSG);
    }

    #[test]
    fn extracts_runs_in_order_with_geometry() {
        if pdfium_or_skip("extracts_runs_in_order_with_geometry").is_none() {
            return;
        }
        let dir = temp_dir();
        // Placed out of reading order on purpose; "Total" and "12.34" are far apart (separate runs).
        let path = make_text_pdf(
            &dir,
            "t.pdf",
            &[
                (72.0, 600.0, "Total", 12.0),
                (400.0, 600.0, "12.34", 12.0),
                (72.0, 700.0, "Hello World", 12.0),
            ],
        );
        let doc = extract_text_blocking(&path).unwrap();
        assert_eq!(doc.page_count, 1);
        assert!(doc.has_text_layer);
        assert_eq!(doc.sha256.len(), 64);
        let bytes = std::fs::read(&path).unwrap();
        let expect = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        assert_eq!(doc.sha256, expect);
        let page = &doc.pages[0];
        assert_eq!((page.width, page.height), (612.0, 792.0));
        let texts: Vec<&str> = page.runs.iter().map(|r| r.text.as_str()).collect();
        assert_eq!(texts, ["Hello World", "Total", "12.34"]);
        // Every character covered exactly once.
        let covered: String = page
            .runs
            .iter()
            .flat_map(|r| r.text.chars())
            .filter(|c| !c.is_whitespace())
            .collect();
        assert_eq!(covered, "HelloWorldTotal12.34");
        // Geometry: x within 1 pt; baseline (bottom of loose box is below it by <= font size).
        let xs = [72.0, 72.0, 400.0];
        let baselines = [700.0, 600.0, 600.0];
        for ((r, x), b) in page.runs.iter().zip(xs).zip(baselines) {
            assert!((r.x - x).abs() <= 1.0, "x {} vs {x}", r.x);
            let top_pdf = 792.0 - r.y;
            let bottom_pdf = top_pdf - r.height;
            assert!(
                bottom_pdf <= b + 1.0 && b - bottom_pdf <= 12.0,
                "{r:?} baseline {b}"
            );
            assert!(top_pdf >= b && top_pdf - b <= 14.0, "{r:?}");
            assert!(r.width > 0.0 && (r.font_size - 12.0).abs() < 0.5);
        }
        // y ascending (top-left origin).
        assert!(page.runs[0].y < page.runs[1].y);
    }

    #[test]
    fn image_only_pdf_has_no_text_layer() {
        if pdfium_or_skip("image_only_pdf_has_no_text_layer").is_none() {
            return;
        }
        let dir = temp_dir();
        let doc = extract_text_blocking(&make_image_pdf(&dir)).unwrap();
        assert!(!doc.has_text_layer);
        assert!(doc.pages[0].runs.is_empty());
        assert_eq!((doc.pages[0].width, doc.pages[0].height), (200.0, 100.0));
    }

    /// One page per label, each with that label as its only text.
    fn make_pages_pdf(dir: &Path, name: &str, labels: &[&str]) -> PathBuf {
        let _g = lock_pdfium();
        let p = pdfium().unwrap();
        let mut doc = p.create_new_pdf().unwrap();
        let font = doc.fonts_mut().helvetica();
        for label in labels {
            let mut page = doc
                .pages_mut()
                .create_page_at_end(PdfPagePaperSize::from_points(
                    PdfPoints::new(300.0),
                    PdfPoints::new(400.0),
                ))
                .unwrap();
            page.objects_mut()
                .create_text_object(
                    PdfPoints::new(20.0),
                    PdfPoints::new(300.0),
                    label,
                    font,
                    PdfPoints::new(14.0),
                )
                .unwrap();
        }
        let path = dir.join(name);
        doc.save_to_file(&path).unwrap();
        path
    }

    fn page_texts(path: &Path) -> Vec<String> {
        extract_text_blocking(path)
            .unwrap()
            .pages
            .iter()
            .map(|pg| {
                pg.runs
                    .iter()
                    .map(|r| r.text.clone())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect()
    }

    #[test]
    fn page_range_copies_only_the_chosen_pages_and_leaves_the_source() {
        if pdfium_or_skip("page_range_copies_only_the_chosen_pages_and_leaves_the_source").is_none()
        {
            return;
        }
        let dir = temp_dir();
        let src = make_pages_pdf(&dir, "scan.pdf", &["Alpha", "Bravo", "Charlie"]);
        let before = std::fs::read(&src).unwrap();

        let out = page_range_pdf_blocking(&src, 1, 2).unwrap();
        let part = dir.join("part.pdf");
        std::fs::write(&part, &out).unwrap();
        assert_eq!(page_texts(&part), vec!["Bravo", "Charlie"]);

        let one = page_range_pdf_blocking(&src, 0, 0).unwrap();
        let first = dir.join("first.pdf");
        std::fs::write(&first, &one).unwrap();
        assert_eq!(page_texts(&first), vec!["Alpha"]);

        assert_eq!(
            std::fs::read(&src).unwrap(),
            before,
            "source must not change"
        );
    }

    #[test]
    fn page_range_refuses_bad_ranges() {
        if pdfium_or_skip("page_range_refuses_bad_ranges").is_none() {
            return;
        }
        let dir = temp_dir();
        let src = make_pages_pdf(&dir, "two.pdf", &["One", "Two"]);
        let err = page_range_pdf_blocking(&src, 0, 2).unwrap_err();
        assert!(err.contains("out of range"), "{err}");
        assert!(page_range_pdf_blocking(&src, 1, 0).is_err());
        assert!(page_range_pdf_blocking(&dir.join("missing.pdf"), 0, 0).is_err());
    }

    /// One 200x100 pt page: red on the left half, blue on the right half.
    fn make_two_colour_pdf(dir: &Path) -> PathBuf {
        let _g = lock_pdfium();
        let p = pdfium().unwrap();
        let mut doc = p.create_new_pdf().unwrap();
        let mut page = doc
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::from_points(
                PdfPoints::new(200.0),
                PdfPoints::new(100.0),
            ))
            .unwrap();
        let img = image::RgbImage::from_fn(20, 10, |x, _| {
            if x < 10 {
                image::Rgb([255, 0, 0])
            } else {
                image::Rgb([0, 0, 255])
            }
        });
        page.objects_mut()
            .create_image_object(
                PdfPoints::ZERO,
                PdfPoints::ZERO,
                &image::DynamicImage::ImageRgb8(img),
                Some(PdfPoints::new(200.0)),
                Some(PdfPoints::new(100.0)),
            )
            .unwrap();
        drop(page);
        let path = dir.join("two-colour.pdf");
        doc.save_to_file(&path).unwrap();
        path
    }

    #[test]
    fn page_region_keeps_only_that_area_of_the_page() {
        if pdfium_or_skip("page_region_keeps_only_that_area_of_the_page").is_none() {
            return;
        }
        let dir = temp_dir();
        let src = make_two_colour_pdf(&dir);
        let before = std::fs::read(&src).unwrap();
        let right = PageRegion {
            x: 0.6,
            y: 0.1,
            width: 0.3,
            height: 0.8,
        };

        let out = page_region_pdf_blocking(&src, 0, &right).unwrap();
        let part = dir.join("right.pdf");
        std::fs::write(&part, &out).unwrap();
        let doc = extract_text_blocking(&part).unwrap();
        assert_eq!(doc.page_count, 1);
        // 30% x 80% of a 200x100 pt page.
        assert!(
            (doc.pages[0].width - 60.0).abs() < 1.0,
            "{}",
            doc.pages[0].width
        );
        assert!(
            (doc.pages[0].height - 80.0).abs() < 1.0,
            "{}",
            doc.pages[0].height
        );
        let img = render_page_rgb(&part, 0, 72).unwrap();
        let blue = |p: &image::Rgb<u8>| p.0[2] > 200 && p.0[0] < 60;
        assert!(img.pixels().all(blue), "only the blue half is kept");

        assert_eq!(
            page_region_pdf_blocking(&src, 0, &right).unwrap(),
            out,
            "the same area gives the same bytes, so a re-added scan is found as a duplicate"
        );
        assert_eq!(
            std::fs::read(&src).unwrap(),
            before,
            "source must not change"
        );
    }

    #[test]
    fn saved_pdfs_do_not_carry_the_time_they_were_made() {
        if pdfium_or_skip("saved_pdfs_do_not_carry_the_time_they_were_made").is_none() {
            return;
        }
        let dir = temp_dir();
        let src = make_two_colour_pdf(&dir);
        let right = PageRegion {
            x: 0.6,
            y: 0.1,
            width: 0.3,
            height: 0.8,
        };
        let a = page_region_pdf_blocking(&src, 0, &right).unwrap();
        // Past a second boundary, so an unfixed date would differ.
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let b = page_region_pdf_blocking(&src, 0, &right).unwrap();
        assert_eq!(a, b);
        let text = String::from_utf8_lossy(&a).to_string();
        assert!(text.contains("/CreationDate(D:20000101000000)"));
        let range_a = page_range_pdf_blocking(&src, 0, 0).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert_eq!(range_a, page_range_pdf_blocking(&src, 0, 0).unwrap());
        // Still a readable PDF: the offsets did not move.
        let path = dir.join("fixed.pdf");
        std::fs::write(&path, &a).unwrap();
        assert_eq!(extract_text_blocking(&path).unwrap().page_count, 1);
    }

    #[test]
    fn page_region_refuses_areas_outside_the_page() {
        if pdfium_or_skip("page_region_refuses_areas_outside_the_page").is_none() {
            return;
        }
        let dir = temp_dir();
        let src = make_two_colour_pdf(&dir);
        for bad in [
            PageRegion {
                x: 0.5,
                y: 0.0,
                width: 0.6,
                height: 0.5,
            },
            PageRegion {
                x: -0.2,
                y: 0.0,
                width: 0.5,
                height: 0.5,
            },
            PageRegion {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.5,
            },
            PageRegion {
                x: f32::NAN,
                y: 0.0,
                width: 0.5,
                height: 0.5,
            },
        ] {
            let err = page_region_pdf_blocking(&src, 0, &bad).unwrap_err();
            assert!(err.contains("inside the page"), "{err}");
        }
        let ok = PageRegion {
            x: 0.0,
            y: 0.0,
            width: 0.5,
            height: 0.5,
        };
        assert!(page_region_pdf_blocking(&src, 3, &ok)
            .unwrap_err()
            .contains("out of range"));
    }

    #[test]
    fn refuses_documents_over_page_limit() {
        if pdfium_or_skip("refuses_documents_over_page_limit").is_none() {
            return;
        }
        let dir = temp_dir();
        let p = make_blank_pdf(&dir, "many.pdf", 61);
        let e = extract_text_blocking(&p).unwrap_err();
        assert!(e.contains("61 pages") && e.contains("limit is 60"), "{e}");
        let ok = make_blank_pdf(&dir, "sixty.pdf", 60);
        assert_eq!(extract_text_blocking(&ok).unwrap().page_count, 60);
    }

    #[test]
    fn render_size_follows_dpi_and_clamps() {
        if pdfium_or_skip("render_size_follows_dpi_and_clamps").is_none() {
            return;
        }
        let dir = temp_dir();
        let p = make_image_pdf(&dir); // 200 x 100 pt
        let img = render_page_rgb(&p, 0, 144).unwrap();
        assert_eq!((img.width(), img.height()), (400, 200));
        assert_eq!(img.get_pixel(1, 1).0, [255, 255, 255]); // white background
                                                            // Image at (10..60, 10..60) pt from bottom: red pixel inside it.
        let red = img.get_pixel(60, 200 - 60);
        assert!(red.0[0] > 150 && red.0[1] < 80, "{red:?}");
        let low = render_page_rgb(&p, 0, 10).unwrap();
        assert_eq!((low.width(), low.height()), (200, 100));
        let high = render_page_rgb(&p, 0, 9999).unwrap();
        assert_eq!((high.width(), high.height()), (833, 417));
        let e = render_page_rgb(&p, 1, 72).unwrap_err();
        assert!(e.contains("out of range"), "{e}");
    }

    #[test]
    fn render_png_bytes_decode_to_page_size() {
        if pdfium_or_skip("render_png_bytes_decode_to_page_size").is_none() {
            return;
        }
        let dir = temp_dir();
        let p = make_image_pdf(&dir);
        let png = render_png_blocking(&p, 0, 72).unwrap();
        assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
        let img = image::load_from_memory(&png).unwrap();
        assert_eq!((img.width(), img.height()), (200, 100));
    }
}
