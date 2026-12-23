//! OCR model management and page OCR through `ocrs` (task 04).
//!
//! Models are downloaded on demand into `app_local_data_dir()/ocr-models/` (never bundled).
//! Geometry returned to the UI is f32 PDF points (top-left origin, y grows downward); it is
//! layout data only, never money.

use crate::pdf::{self, PdfTextPage, PdfTextRun};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::Manager;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct OcrModelEntry {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    pub present: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct OcrModelStatus {
    pub installed: bool,
    pub dir: String,
    pub models: Vec<OcrModelEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub struct OcrDownloadProgress {
    pub name: String,
    pub received: u64,
    pub total: u64,
}

/// One pinned model file.
#[derive(Debug, Clone)]
struct ModelSpec {
    /// File name inside the model dir; also the name reported to the UI.
    name: String,
    url: String,
    bytes: u64,
    sha256: String,
}

// Pinned `ocrs` 0.14 models (rten 0.28 loads the ONNX files directly). Source: the ocrs
// project's `examples/download-models.sh` at crate version 0.14.0, i.e.
// https://ocrs-models.s3-accelerate.amazonaws.com/text-detection.onnx and
// https://ocrs-models.s3-accelerate.amazonaws.com/text-recognition.onnx.
// Size and SHA-256 computed from a real download on 2026-12-09.
// `scripts/fetch-ocr-models.mjs` duplicates this list; a unit test keeps them equal.
const MODEL_DEFS: [(&str, &str, u64, &str); 2] = [
    (
        "text-detection.onnx",
        "https://ocrs-models.s3-accelerate.amazonaws.com/text-detection.onnx",
        2_499_479,
        "a917b23dbd9524b465df7e922641b3ff2981623df4ded5a0234004ef2fee7cfe",
    ),
    (
        "text-recognition.onnx",
        "https://ocrs-models.s3-accelerate.amazonaws.com/text-recognition.onnx",
        9_713_177,
        "86c145c2edb96c8caed5b1ebb8f44d706408922211451c309c625157dd6061c5",
    ),
];

const DETECTION_FILE: &str = MODEL_DEFS[0].0;
const RECOGNITION_FILE: &str = MODEL_DEFS[1].0;

const NOT_INSTALLED: &str =
    "OCR models are not installed. Download them in Settings → AI assistant.";
const ALREADY_RUNNING: &str = "A model download is already running";
const PROGRESS_STEP: u64 = 256 * 1024;

fn pinned_models() -> Vec<ModelSpec> {
    MODEL_DEFS
        .iter()
        .map(|(name, url, bytes, sha256)| ModelSpec {
            name: (*name).to_string(),
            url: (*url).to_string(),
            bytes: *bytes,
            sha256: (*sha256).to_string(),
        })
        .collect()
}

fn models_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|d| d.join("ocr-models"))
        .map_err(|e| format!("Cannot resolve the OCR model directory: {e}"))
}

fn is_present(dir: &Path, spec: &ModelSpec) -> bool {
    fs::metadata(dir.join(&spec.name))
        .map(|m| m.is_file() && m.len() == spec.bytes)
        .unwrap_or(false)
}

fn status_in(dir: &Path, specs: &[ModelSpec]) -> OcrModelStatus {
    let models: Vec<OcrModelEntry> = specs
        .iter()
        .map(|s| OcrModelEntry {
            name: s.name.clone(),
            bytes: s.bytes,
            sha256: s.sha256.clone(),
            present: is_present(dir, s),
        })
        .collect();
    OcrModelStatus {
        installed: models.iter().all(|m| m.present),
        dir: dir.display().to_string(),
        models,
    }
}

/// Releases the single-download flag on drop.
struct DownloadGuard<'a>(&'a AtomicBool);

impl<'a> DownloadGuard<'a> {
    fn acquire(flag: &'a AtomicBool) -> Result<Self, String> {
        flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| ALREADY_RUNNING.to_string())?;
        Ok(Self(flag))
    }
}

impl Drop for DownloadGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

static DOWNLOADING: AtomicBool = AtomicBool::new(false);

fn download_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(10))
        .connect_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| format!("Model download failed: {e}"))
}

/// Download one model to `<name>.part`, verify its SHA-256, then atomically rename.
async fn download_one(
    client: &reqwest::Client,
    dir: &Path,
    spec: &ModelSpec,
    on_progress: &mut (dyn FnMut(OcrDownloadProgress) + Send),
) -> Result<(), String> {
    use futures_util::StreamExt;

    let net_err = |e: &dyn std::fmt::Display| format!("Model download failed: {} ({e})", spec.name);
    let part = dir.join(format!("{}.part", spec.name));
    let final_path = dir.join(&spec.name);

    let resp = client
        .get(&spec.url)
        .send()
        .await
        .map_err(|e| net_err(&e))?;
    if !resp.status().is_success() {
        return Err(net_err(&format!("HTTP {}", resp.status())));
    }
    let total = progress_total(resp.content_length(), spec.bytes);

    // Hashing and file writes happen on a blocking thread; chunks arrive over a bounded channel.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(8);
    let part_for_writer = part.clone();
    let writer = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        use std::io::Write;
        let mut file = fs::File::create(&part_for_writer).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        while let Some(chunk) = rx.blocking_recv() {
            hasher.update(&chunk);
            file.write_all(&chunk).map_err(|e| e.to_string())?;
        }
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(hex(&hasher.finalize()))
    });

    let mut received: u64 = 0;
    let mut last_emitted: u64 = 0;
    let mut stream = resp.bytes_stream();
    let mut stream_err: Option<String> = None;
    while let Some(item) = stream.next().await {
        match item {
            Ok(chunk) => {
                received += chunk.len() as u64;
                if received > spec.bytes {
                    stream_err = Some(net_err(&format!(
                        "larger than the expected {} bytes",
                        spec.bytes
                    )));
                    break;
                }
                if tx.send(chunk.to_vec()).await.is_err() {
                    break; // writer failed; its error is reported below
                }
                if received - last_emitted >= PROGRESS_STEP {
                    last_emitted = received;
                    on_progress(OcrDownloadProgress {
                        name: spec.name.clone(),
                        received,
                        total,
                    });
                }
            }
            Err(e) => {
                stream_err = Some(net_err(&e));
                break;
            }
        }
    }
    drop(tx);
    let written = match writer.await {
        Ok(w) => w,
        Err(e) => {
            // The writer thread panicked or was cancelled: it may have left a partial file.
            remove_part(&part).await;
            return Err(format!("Model download failed: {} ({e})", spec.name));
        }
    };

    if let Some(e) = stream_err {
        remove_part(&part).await;
        return Err(e);
    }
    let digest = match written {
        Ok(d) => d,
        Err(e) => {
            remove_part(&part).await;
            return Err(net_err(&e));
        }
    };
    on_progress(OcrDownloadProgress {
        name: spec.name.clone(),
        received,
        total: total.max(received),
    });
    if !digest.eq_ignore_ascii_case(&spec.sha256) {
        remove_part(&part).await;
        return Err(format!(
            "Model download failed: checksum mismatch for {}",
            spec.name
        ));
    }
    let (from, to) = (part.clone(), final_path);
    let renamed = tauri::async_runtime::spawn_blocking(move || fs::rename(from, to))
        .await
        .map_err(|e| net_err(&e))?;
    renamed.map_err(|e| {
        let _ = fs::remove_file(&part);
        net_err(&e)
    })
}

/// The total shown in download progress: the server's Content-Length, but never more than the
/// pinned size (a larger body is refused anyway), and the pinned size when it sends none.
fn progress_total(content_length: Option<u64>, expected: u64) -> u64 {
    content_length.unwrap_or(expected).min(expected)
}

/// Remove a leftover `<name>.part` on a blocking thread (best effort).
async fn remove_part(part: &Path) {
    let part = part.to_path_buf();
    let _ = tauri::async_runtime::spawn_blocking(move || fs::remove_file(part)).await;
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Download every model not already present into `dir`. `flag` enforces a single running download.
async fn download_models(
    dir: &Path,
    specs: &[ModelSpec],
    flag: &AtomicBool,
    mut on_progress: impl FnMut(OcrDownloadProgress) + Send,
) -> Result<OcrModelStatus, String> {
    let _guard = DownloadGuard::acquire(flag)?;
    let dir_owned = dir.to_path_buf();
    tauri::async_runtime::spawn_blocking(move || fs::create_dir_all(&dir_owned))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| {
            format!(
                "Model download failed: cannot create {} ({e})",
                dir.display()
            )
        })?;
    let client = download_client()?;
    for spec in specs {
        let (check_dir, check_spec) = (dir.to_path_buf(), spec.clone());
        let present =
            tauri::async_runtime::spawn_blocking(move || is_present(&check_dir, &check_spec))
                .await
                .map_err(|e| e.to_string())?;
        if present {
            continue;
        }
        download_one(&client, dir, spec, &mut on_progress).await?;
    }
    Ok(status_in(dir, specs))
}

#[tauri::command]
pub async fn ocr_models_status(app: tauri::AppHandle) -> Result<OcrModelStatus, String> {
    let dir = models_dir(&app)?;
    // File-size checks run on a blocking thread, off the main thread.
    tauri::async_runtime::spawn_blocking(move || status_in(&dir, &pinned_models()))
        .await
        .map_err(|e| format!("Could not read the OCR model status: {e}"))
}

#[tauri::command]
pub async fn ocr_models_download(
    app: tauri::AppHandle,
    on_progress: Channel<OcrDownloadProgress>,
) -> Result<OcrModelStatus, String> {
    let dir = models_dir(&app)?;
    download_models(&dir, &pinned_models(), &DOWNLOADING, move |p| {
        let _ = on_progress.send(p);
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// OCR
// ---------------------------------------------------------------------------------------------

/// Character box in pixels (top-left origin), independent of the `ocrs` types.
#[derive(Debug, Clone, PartialEq)]
struct CharBox {
    ch: char,
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
}

/// Group one recognized line into runs (same rule as task 03: a gap wider than 1.5 x the average
/// character width starts a new run), converting pixels to points. Empty runs are dropped.
fn line_to_runs(chars: &[CharBox], dpi: u32) -> Vec<PdfTextRun> {
    let scale = 72.0 / dpi.max(1) as f32;
    let glyphs: Vec<&CharBox> = chars.iter().filter(|c| !c.ch.is_whitespace()).collect();
    if glyphs.is_empty() {
        return Vec::new();
    }
    let avg_w = glyphs.iter().map(|c| c.right - c.left).sum::<f32>() / glyphs.len() as f32;
    let line_top = glyphs.iter().map(|c| c.top).fold(f32::MAX, f32::min);
    let line_bottom = glyphs.iter().map(|c| c.bottom).fold(f32::MIN, f32::max);
    let font_size = (line_bottom - line_top) * scale;

    let mut runs: Vec<PdfTextRun> = Vec::new();
    // (text, left, top, right, bottom) of the run being built
    let mut cur: Option<(String, f32, f32, f32, f32)> = None;
    let mut pending_space = false;
    let mut prev_right = 0.0_f32;
    let flush = |cur: &mut Option<(String, f32, f32, f32, f32)>, runs: &mut Vec<PdfTextRun>| {
        if let Some((text, l, t, r, b)) = cur.take() {
            if !text.trim().is_empty() {
                runs.push(PdfTextRun {
                    text,
                    x: l * scale,
                    y: t * scale,
                    width: (r - l) * scale,
                    height: (b - t) * scale,
                    font_size,
                });
            }
        }
    };
    for c in chars {
        if c.ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        let new_run = match &cur {
            Some(_) => c.left - prev_right > 1.5 * avg_w,
            None => true,
        };
        if new_run {
            flush(&mut cur, &mut runs);
            cur = Some((c.ch.to_string(), c.left, c.top, c.right, c.bottom));
        } else if let Some((text, _, t, r, b)) = cur.as_mut() {
            if pending_space {
                text.push(' ');
            }
            text.push(c.ch);
            *r = r.max(c.right);
            *t = t.min(c.top);
            *b = b.max(c.bottom);
        }
        pending_space = false;
        prev_right = c.right;
    }
    flush(&mut cur, &mut runs);
    runs
}

static ENGINE: Mutex<Option<Arc<ocrs::OcrEngine>>> = Mutex::new(None);

fn load_engine(dir: &Path) -> Result<ocrs::OcrEngine, String> {
    let load = |file: &str| {
        rten::Model::load_file(dir.join(file))
            .map_err(|e| format!("Cannot load OCR model {file}: {e}"))
    };
    ocrs::OcrEngine::new(ocrs::OcrEngineParams {
        detection_model: Some(load(DETECTION_FILE)?),
        recognition_model: Some(load(RECOGNITION_FILE)?),
        ..Default::default()
    })
    .map_err(|e| format!("Cannot start the OCR engine: {e}"))
}

/// Process-wide engine, loaded on first use (only a successful load is cached).
fn engine(dir: &Path) -> Result<Arc<ocrs::OcrEngine>, String> {
    let mut slot = ENGINE
        .lock()
        .map_err(|_| "OCR engine lock poisoned".to_string())?;
    if let Some(e) = slot.as_ref() {
        return Ok(Arc::clone(e));
    }
    let e = Arc::new(load_engine(dir)?);
    *slot = Some(Arc::clone(&e));
    Ok(e)
}

/// OCR an already-rendered page image. `dpi` is the resolution the image was rendered at.
pub(crate) fn ocr_image(
    engine: &ocrs::OcrEngine,
    img: &image::RgbImage,
    page_index: u32,
    dpi: u32,
) -> Result<PdfTextPage, String> {
    use ocrs::{ImageSource, TextItem};
    let err = |e: &dyn std::fmt::Display| format!("OCR failed: {e}");
    let (w, h) = img.dimensions();
    let source = ImageSource::from_bytes(img.as_raw(), (w, h)).map_err(|e| err(&e))?;
    let input = engine.prepare_input(source).map_err(|e| err(&e))?;
    let words = engine.detect_words(&input).map_err(|e| err(&e))?;
    let lines = engine.find_text_lines(&input, &words);
    let texts = engine.recognize_text(&input, &lines).map_err(|e| err(&e))?;

    let scale = 72.0 / dpi.max(1) as f32;
    let mut runs = Vec::new();
    for line in texts.into_iter().flatten() {
        let boxes: Vec<CharBox> = line
            .chars()
            .iter()
            .map(|c| CharBox {
                ch: c.char,
                left: c.rect.left() as f32,
                top: c.rect.top() as f32,
                right: c.rect.right() as f32,
                bottom: c.rect.bottom() as f32,
            })
            .collect();
        runs.extend(line_to_runs(&boxes, dpi));
    }
    Ok(PdfTextPage {
        index: page_index,
        width: w as f32 * scale,
        height: h as f32 * scale,
        runs,
    })
}

fn ocr_page_in(
    dir: &Path,
    specs: &[ModelSpec],
    path: &Path,
    page_index: u32,
    dpi: u32,
) -> Result<PdfTextPage, String> {
    if !status_in(dir, specs).installed {
        return Err(NOT_INSTALLED.to_string());
    }
    let engine = engine(dir)?;
    let (img, dpi) = render_for_ocr(path, page_index, dpi)?;
    ocr_image(&engine, &img, page_index, dpi)
}

/// Largest receipt photo side OCR'd at full size; bigger photos are scaled down first.
const MAX_PHOTO_SIDE: u32 = 4000;
/// Nominal resolution for a photo (it has no real dpi); used only to scale run geometry.
const PHOTO_DPI: u32 = 300;

/// OCR a photo or scan (PNG or JPEG) as one page.
fn ocr_image_file_in(dir: &Path, specs: &[ModelSpec], path: &Path) -> Result<PdfTextPage, String> {
    if !status_in(dir, specs).installed {
        return Err(NOT_INSTALLED.to_string());
    }
    let decoded = image::open(path).map_err(|e| format!("Could not read the image: {e}"))?;
    let decoded = if decoded.width().max(decoded.height()) > MAX_PHOTO_SIDE {
        decoded.resize(
            MAX_PHOTO_SIDE,
            MAX_PHOTO_SIDE,
            image::imageops::FilterType::Triangle,
        )
    } else {
        decoded
    };
    let engine = engine(dir)?;
    ocr_image(&engine, &decoded.to_rgb8(), 0, PHOTO_DPI)
}

/// OCR an image file (a receipt photo); the text comes back as one page of runs.
#[tauri::command]
pub async fn ocr_image_file(app: tauri::AppHandle, path: String) -> Result<PdfTextPage, String> {
    let dir = models_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        ocr_image_file_in(&dir, &pinned_models(), Path::new(&path))
    })
    .await
    .map_err(|e| format!("OCR task failed: {e}"))?
}

/// Render a page for OCR; returns the image and the dpi actually rendered (the renderer
/// clamps to 72..=300, and geometry must be scaled by that, not the requested value).
fn render_for_ocr(
    path: &Path,
    page_index: u32,
    dpi: u32,
) -> Result<(image::RgbImage, u32), String> {
    let dpi = dpi.clamp(72, 300);
    Ok((pdf::render_page_rgb(path, page_index, dpi)?, dpi))
}

#[tauri::command]
pub async fn ocr_pdf_page(
    app: tauri::AppHandle,
    path: String,
    page_index: u32,
    dpi: u32,
) -> Result<PdfTextPage, String> {
    let dir = models_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        ocr_page_in(&dir, &pinned_models(), Path::new(&path), page_index, dpi)
    })
    .await
    .map_err(|e| format!("OCR task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn scratch(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("fin-app-ocr-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn sha(bytes: &[u8]) -> String {
        hex(&Sha256::digest(bytes))
    }

    /// Local server: `/redirect/<f>` answers 302 to `/files/<f>`, which serves `body`.
    async fn serve(body: Vec<u8>) -> (u16, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let hits = Arc::new(AtomicUsize::new(0));
        let hits2 = Arc::clone(&hits);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let body = body.clone();
                let hits = Arc::clone(&hits2);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let target = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    if let Some(file) = target.strip_prefix("/redirect/") {
                        let head = format!(
                            "HTTP/1.1 302 Found\r\nLocation: /files/{file}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        );
                        let _ = sock.write_all(head.as_bytes()).await;
                    } else {
                        hits.fetch_add(1, Ordering::SeqCst);
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = sock.write_all(head.as_bytes()).await;
                        let _ = sock.write_all(&body).await;
                    }
                    let _ = sock.shutdown().await;
                });
            }
        });
        (port, hits)
    }

    fn spec(port: u16, name: &str, body: &[u8]) -> ModelSpec {
        ModelSpec {
            name: name.into(),
            url: format!("http://127.0.0.1:{port}/redirect/{name}"),
            bytes: body.len() as u64,
            sha256: sha(body),
        }
    }

    fn body_600k() -> Vec<u8> {
        (0..600 * 1024).map(|i| (i % 251) as u8).collect()
    }

    #[tokio::test]
    async fn download_follows_redirect_reports_progress_and_installs_atomically() {
        let body = body_600k();
        let (port, hits) = serve(body.clone()).await;
        let dir = scratch("ok");
        let specs = vec![spec(port, "a.onnx", &body)];
        let flag = AtomicBool::new(false);
        let mut events = Vec::new();
        let st = download_models(&dir, &specs, &flag, |p| events.push(p))
            .await
            .unwrap();
        assert!(st.installed);
        assert_eq!(fs::read(dir.join("a.onnx")).unwrap(), body);
        assert!(
            !dir.join("a.onnx.part").exists(),
            "part file must be renamed away"
        );
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        assert!(events.len() >= 2, "600 KiB needs >= 2 events: {events:?}");
        let last = events.last().unwrap();
        assert_eq!(
            (last.received, last.total),
            (body.len() as u64, body.len() as u64)
        );
        assert!(events.windows(2).all(|w| w[0].received <= w[1].received));
        assert!(!flag.load(Ordering::SeqCst), "flag released");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn small_download_reports_exactly_one_completion_event() {
        let body: Vec<u8> = (0..10 * 1024).map(|i| (i % 251) as u8).collect();
        let (port, _) = serve(body.clone()).await;
        let dir = scratch("small");
        let flag = AtomicBool::new(false);
        let mut events = Vec::new();
        download_models(&dir, &[spec(port, "s.onnx", &body)], &flag, |p| {
            events.push((p.received, p.total))
        })
        .await
        .unwrap();
        let len = body.len() as u64;
        assert_eq!(events, vec![(len, len)]);
        let _ = fs::remove_dir_all(&dir);
    }

    /// T@24: progress never reports a total above the pinned size.
    #[test]
    fn progress_total_is_capped_at_the_pinned_size() {
        assert_eq!(progress_total(Some(5_000), 1_000), 1_000);
        assert_eq!(progress_total(Some(800), 1_000), 800);
        assert_eq!(progress_total(None, 1_000), 1_000);
    }

    /// T@21: the leftover `.part` is removed (also what a failed writer thread triggers).
    #[tokio::test]
    async fn remove_part_deletes_a_leftover_part_file() {
        let dir = scratch("remove-part");
        let part = dir.join("w.onnx.part");
        fs::write(&part, b"partial").unwrap();
        remove_part(&part).await;
        assert!(!part.exists());
        remove_part(&part).await; // already gone: no panic
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn oversized_download_is_aborted_and_part_removed() {
        let body = body_600k();
        let (port, _) = serve(body.clone()).await;
        let dir = scratch("big");
        let mut s = spec(port, "o.onnx", &body);
        s.bytes = 1024; // server sends far more than the pinned size
        let flag = AtomicBool::new(false);
        let err = download_models(&dir, &[s], &flag, |_| {})
            .await
            .unwrap_err();
        assert!(
            err.starts_with("Model download failed: o.onnx") && err.contains("larger than"),
            "{err}"
        );
        assert!(!dir.join("o.onnx.part").exists());
        assert!(!dir.join("o.onnx").exists());
        assert!(!flag.load(Ordering::SeqCst), "flag released");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn checksum_mismatch_deletes_part_and_reports_name() {
        let body = body_600k();
        let (port, _) = serve(body.clone()).await;
        let dir = scratch("bad");
        let mut s = spec(port, "b.onnx", &body);
        s.sha256 = sha(b"something else");
        let flag = AtomicBool::new(false);
        let err = download_models(&dir, &[s], &flag, |_| {})
            .await
            .unwrap_err();
        assert_eq!(err, "Model download failed: checksum mismatch for b.onnx");
        assert!(!dir.join("b.onnx.part").exists());
        assert!(!dir.join("b.onnx").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn network_error_names_the_model() {
        let dir = scratch("net");
        let s = ModelSpec {
            name: "c.onnx".into(),
            url: "http://127.0.0.1:1/c.onnx".into(),
            bytes: 1,
            sha256: sha(b"x"),
        };
        let flag = AtomicBool::new(false);
        let err = download_models(&dir, &[s], &flag, |_| {})
            .await
            .unwrap_err();
        assert!(err.starts_with("Model download failed: c.onnx"), "{err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn present_models_are_skipped() {
        let body = body_600k();
        let (port, hits) = serve(body.clone()).await;
        let dir = scratch("skip");
        fs::write(dir.join("d.onnx"), &body).unwrap();
        let flag = AtomicBool::new(false);
        let mut n = 0;
        let st = download_models(&dir, &[spec(port, "d.onnx", &body)], &flag, |_| n += 1)
            .await
            .unwrap();
        assert!(st.installed);
        assert_eq!((hits.load(Ordering::SeqCst), n), (0, 0));
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn concurrent_download_is_refused() {
        let dir = scratch("conc");
        let flag = AtomicBool::new(true);
        let err = download_models(&dir, &[], &flag, |_| {}).await.unwrap_err();
        assert_eq!(err, "A model download is already running");
        assert!(
            flag.load(Ordering::SeqCst),
            "refused call must not clear the running flag"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_reflects_missing_and_present_models() {
        let dir = scratch("status");
        let specs = vec![
            ModelSpec {
                name: "x".into(),
                url: String::new(),
                bytes: 3,
                sha256: "h".into(),
            },
            ModelSpec {
                name: "y".into(),
                url: String::new(),
                bytes: 2,
                sha256: "h".into(),
            },
        ];
        let s = status_in(&dir, &specs);
        assert!(!s.installed);
        assert!(s.models.iter().all(|m| !m.present));
        fs::write(dir.join("x"), b"abc").unwrap();
        fs::write(dir.join("y"), b"toolong").unwrap(); // wrong size => not present
        let s = status_in(&dir, &specs);
        assert_eq!(
            s.models.iter().map(|m| m.present).collect::<Vec<_>>(),
            vec![true, false]
        );
        assert!(!s.installed);
        fs::write(dir.join("y"), b"ab").unwrap();
        let s = status_in(&dir, &specs);
        assert!(s.installed);
        assert_eq!(s.dir, dir.display().to_string());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ocr_page_refuses_without_models() {
        let dir = scratch("refuse");
        let err = ocr_page_in(&dir, &pinned_models(), Path::new("x.pdf"), 0, 150).unwrap_err();
        assert_eq!(
            err,
            "OCR models are not installed. Download them in Settings → AI assistant."
        );
        let _ = fs::remove_dir_all(&dir);
    }

    fn cb(ch: char, left: f32, right: f32) -> CharBox {
        CharBox {
            ch,
            left,
            top: 10.0,
            right,
            bottom: 30.0,
        }
    }

    #[test]
    fn line_to_runs_splits_on_wide_gaps_and_converts_to_points() {
        // glyph width 10 px => avg 10; gap threshold 15 px. dpi 144 => scale 0.5.
        let chars = vec![
            cb('A', 0.0, 10.0),
            cb('B', 10.0, 20.0),
            cb(' ', 20.0, 24.0),
            cb('C', 28.0, 38.0),   // gap 8 <= 15 => same run, joined with a space
            cb('D', 100.0, 110.0), // gap 62 > 15 => new run
        ];
        let runs = line_to_runs(&chars, 144);
        assert_eq!(runs.len(), 2);
        assert_eq!(runs[0].text, "AB C");
        assert_eq!(runs[1].text, "D");
        assert_eq!(
            (runs[0].x, runs[0].y, runs[0].width, runs[0].height),
            (0.0, 5.0, 19.0, 10.0)
        );
        assert_eq!(runs[0].font_size, 10.0);
        assert_eq!(runs[1].x, 50.0);
    }

    #[test]
    fn line_to_runs_drops_empty_lines_only() {
        assert!(line_to_runs(&[cb(' ', 0.0, 5.0)], 72).is_empty());
        assert!(line_to_runs(&[], 72).is_empty());
        let one = line_to_runs(&[cb('1', 0.0, 5.0)], 72);
        assert_eq!(one.len(), 1);
        assert_eq!(one[0].text, "1");
    }

    #[test]
    fn script_pins_match_rust_constants() {
        let script = fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/fetch-ocr-models.mjs"),
        )
        .expect("scripts/fetch-ocr-models.mjs must exist");
        for (name, url, bytes, sha256) in MODEL_DEFS {
            assert!(script.contains(&format!("\"{url}\"")), "url for {name}");
            assert!(
                script.contains(&format!("\"{sha256}\"")),
                "sha256 for {name}"
            );
            assert!(script.contains(&format!("\"{name}\"")), "name {name}");
            let digits = bytes.to_string();
            let grouped = {
                let mut out = String::new();
                for (i, ch) in digits.chars().enumerate() {
                    if i > 0 && (digits.len() - i) % 3 == 0 {
                        out.push('_');
                    }
                    out.push(ch);
                }
                out
            };
            assert!(
                script.contains(&format!("bytes: {grouped},")),
                "bytes for {name}"
            );
        }
    }

    // ---- recognition test (gated on OCRS_MODEL_DIR) ----

    /// True when PDFium is available; otherwise skips locally (panics under `CI`).
    fn pdfium_or_skip(name: &str) -> bool {
        match pdf::pdfium() {
            Ok(_) => true,
            Err(e) => {
                assert!(
                    std::env::var_os("CI").is_none(),
                    "{name}: PDFium unavailable under CI: {e}"
                );
                eprintln!("SKIP {name}: PDFium library absent ({e})");
                false
            }
        }
    }

    #[test]
    fn render_for_ocr_scales_by_the_dpi_actually_rendered() {
        if !pdfium_or_skip("render_for_ocr_scales") {
            return;
        }
        use pdfium_render::prelude::*;
        let dir = scratch("render");
        let path = dir.join("a4.pdf");
        {
            let _guard = pdf::lock_pdfium();
            let pdfium = pdf::pdfium().unwrap();
            let mut doc = pdfium.create_new_pdf().unwrap();
            doc.pages_mut()
                .create_page_at_end(PdfPagePaperSize::a4())
                .unwrap();
            doc.save_to_file(&path).unwrap();
        }
        let (img, used) = render_for_ocr(&path, 0, 400).unwrap();
        assert_eq!(used, 300);
        let width_pt = img.width() as f32 * 72.0 / used as f32;
        assert!((width_pt - 595.0).abs() < 2.0, "width {width_pt}pt");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Build a one-page PDF with known lines and render it at `dpi` with pdfium.
    fn render_fixture(lines: &[(&str, f32, f32, f32)], dpi: u32) -> image::RgbImage {
        use pdfium_render::prelude::*;
        let _guard = pdf::lock_pdfium();
        let pdfium = pdf::pdfium().expect("pdfium library (node scripts/fetch-pdfium.mjs)");
        let mut doc = pdfium.create_new_pdf().unwrap();
        let font = doc.fonts_mut().helvetica();
        let mut page = doc
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::a4())
            .unwrap();
        for (text, x, y_from_bottom, size) in lines {
            page.objects_mut()
                .create_text_object(
                    PdfPoints::new(*x),
                    PdfPoints::new(*y_from_bottom),
                    text,
                    font,
                    PdfPoints::new(*size),
                )
                .unwrap();
        }
        let px_w = (595.0 * dpi as f32 / 72.0) as i32;
        let bitmap = page
            .render_with_config(&PdfRenderConfig::new().set_target_width(px_w))
            .unwrap();
        let (w, h) = (bitmap.width() as u32, bitmap.height() as u32);
        let rgba = bitmap.as_rgba_bytes();
        let mut rgb = Vec::with_capacity((w * h * 3) as usize);
        let (pixels, _) = rgba.as_chunks::<4>();
        for px in pixels {
            rgb.extend_from_slice(&px[..3]);
        }
        image::RgbImage::from_raw(w, h, rgb).unwrap()
    }

    #[test]
    fn recognizes_rendered_page_when_models_are_available() {
        let Some(model_dir) = std::env::var_os("OCRS_MODEL_DIR").map(PathBuf::from) else {
            eprintln!("SKIP recognizes_rendered_page: OCRS_MODEL_DIR is not set (no OCR models)");
            return;
        };
        if !status_in(&model_dir, &pinned_models()).installed {
            // Set but incomplete: skip with a message locally, fail under CI.
            assert!(
                std::env::var_os("CI").is_none(),
                "OCRS_MODEL_DIR={} lacks the pinned models",
                model_dir.display()
            );
            eprintln!(
                "SKIP recognizes_rendered_page: OCRS_MODEL_DIR={} lacks the pinned models",
                model_dir.display()
            );
            return;
        }
        if !pdfium_or_skip("recognizes_rendered_page") {
            return;
        }
        let dpi = 200;
        // (text, x, baseline y from page bottom, font size) in points; page is 595 x 842.
        let lines = [
            ("Statement of account for January", 72.0, 760.0, 18.0),
            (
                "Opening balance 1250.00 closing balance 980.45",
                72.0,
                700.0,
                18.0,
            ),
            ("Grocery store purchase on the fifth", 72.0, 640.0, 18.0),
        ];
        let img = render_fixture(&lines, dpi);
        let engine = load_engine(&model_dir).expect("engine loads");
        let page = ocr_image(&engine, &img, 0, dpi).unwrap();
        assert!((page.width - 595.0).abs() < 2.0, "width {}", page.width);

        let got: Vec<String> = page
            .runs
            .iter()
            .flat_map(|r| r.text.split_whitespace().map(|w| w.to_lowercase()))
            .collect();
        let expected: Vec<String> = lines
            .iter()
            .flat_map(|l| l.0.split_whitespace().map(|w| w.to_lowercase()))
            .collect();
        let hit = expected.iter().filter(|w| got.contains(w)).count();
        eprintln!(
            "recognized {hit}/{} words; runs: {:#?}",
            expected.len(),
            page.runs
        );
        assert!(
            hit as f32 / expected.len() as f32 >= 0.95,
            "only {hit}/{} words recognized: {got:?}",
            expected.len()
        );

        // Geometry: the first line starts at x = 72 and its vertical centre sits near the
        // baseline minus ~0.35 em (cap-height centre).
        let first = page
            .runs
            .iter()
            .find(|r| r.text.to_lowercase().starts_with("statement"))
            .expect("first line run");
        assert!((first.x - 72.0).abs() <= 4.0, "x {}", first.x);
        let centre = first.y + first.height / 2.0;
        let want = (842.0 - 760.0) - 0.35 * 18.0;
        assert!((centre - want).abs() <= 4.0, "centre {centre} want {want}");
    }
}
