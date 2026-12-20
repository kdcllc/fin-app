//! Receipt photos (PNG, JPEG): a small preview, and one area cut out of a photo holding
//! several receipts. Photos are only read; areas are fractions of the decoded image (the
//! same pixels OCR reads, so boxes drawn on the preview match the text positions).

use std::io::Cursor;
use std::path::Path;

use image::{DynamicImage, ImageFormat};

use crate::pdf::PageRegion;

/// Largest photo file read for a preview or a split.
const MAX_PHOTO_BYTES: u64 = 40 * 1024 * 1024;
const JPEG_QUALITY: u8 = 90;

fn photo_format(path: &Path) -> Result<ImageFormat, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => Ok(ImageFormat::Png),
        "jpg" | "jpeg" => Ok(ImageFormat::Jpeg),
        _ => Err("Only PNG and JPEG photos can be split.".to_string()),
    }
}

fn open_photo(path: &Path) -> Result<(DynamicImage, ImageFormat), String> {
    let format = photo_format(path)?;
    let meta = std::fs::metadata(path).map_err(|e| format!("Could not read the image: {e}"))?;
    if !meta.is_file() || meta.len() > MAX_PHOTO_BYTES {
        return Err("Could not read the image: not a file or too large".to_string());
    }
    let img = image::open(path).map_err(|e| format!("Could not read the image: {e}"))?;
    Ok((img, format))
}

/// The photo scaled to fit `max_side` pixels, as PNG.
pub(crate) fn preview_png(path: &Path, max_side: u32) -> Result<Vec<u8>, String> {
    let (img, _) = open_photo(path)?;
    let side = max_side.clamp(64, 2000);
    let small = if img.width().max(img.height()) > side {
        img.resize(side, side, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    let mut out = Cursor::new(Vec::new());
    small
        .to_rgb8()
        .write_to(&mut out, ImageFormat::Png)
        .map_err(|e| format!("cannot encode the preview: {e}"))?;
    Ok(out.into_inner())
}

/// `region` of the photo, in the photo's own format (JPEG at quality 90, or PNG).
pub(crate) fn region_bytes(path: &Path, region: &PageRegion) -> Result<Vec<u8>, String> {
    crate::pdf::check_region(region)?;
    let (img, format) = open_photo(path)?;
    let (w, h) = (img.width(), img.height());
    let px = |f: f32, size: u32| ((f.clamp(0.0, 1.0) * size as f32).round() as u32).min(size);
    let (x0, y0) = (px(region.x, w), px(region.y, h));
    let (x1, y1) = (
        px(region.x + region.width, w),
        px(region.y + region.height, h),
    );
    let crop = img.crop_imm(
        x0.min(w.saturating_sub(1)),
        y0.min(h.saturating_sub(1)),
        (x1 - x0).max(1),
        (y1 - y0).max(1),
    );
    let mut out = Cursor::new(Vec::new());
    match format {
        ImageFormat::Jpeg => {
            let mut enc =
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, JPEG_QUALITY);
            enc.encode_image(&crop.to_rgb8())
                .map_err(|e| format!("cannot encode the receipt: {e}"))?;
        }
        _ => crop
            .to_rgba8()
            .write_to(&mut out, ImageFormat::Png)
            .map_err(|e| format!("cannot encode the receipt: {e}"))?,
    }
    Ok(out.into_inner())
}

#[tauri::command]
pub async fn image_preview_png(
    path: String,
    max_side: u32,
) -> Result<tauri::ipc::Response, String> {
    let png = tauri::async_runtime::spawn_blocking(move || preview_png(Path::new(&path), max_side))
        .await
        .map_err(|e| format!("image task failed: {e}"))??;
    Ok(tauri::ipc::Response::new(png))
}

/// One area of a receipt photo, base64-encoded for `bills_archive_file`'s base64 source.
#[tauri::command]
pub async fn image_extract_region(path: String, region: PageRegion) -> Result<String, String> {
    let bytes =
        tauri::async_runtime::spawn_blocking(move || region_bytes(Path::new(&path), &region))
            .await
            .map_err(|e| format!("image task failed: {e}"))??;
    Ok(crate::import_archive::encode_base64(&bytes))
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
        let d = std::env::temp_dir().join(format!("fin-app-rimg-{nanos}-{}", std::process::id()));
        std::fs::create_dir_all(&d).expect("mkdir");
        d
    }

    /// 200x100: red on the left half, blue on the right half.
    fn two_colour(dir: &Path, name: &str, format: ImageFormat) -> std::path::PathBuf {
        let img = image::RgbImage::from_fn(200, 100, |x, _| {
            if x < 100 {
                image::Rgb([255, 0, 0])
            } else {
                image::Rgb([0, 0, 255])
            }
        });
        let path = dir.join(name);
        img.save_with_format(&path, format).unwrap();
        path
    }

    fn right_half() -> PageRegion {
        PageRegion {
            x: 0.55,
            y: 0.1,
            width: 0.4,
            height: 0.8,
        }
    }

    #[test]
    fn png_region_keeps_only_that_area_as_png() {
        let dir = temp_dir();
        let src = two_colour(&dir, "photo.png", ImageFormat::Png);
        let before = std::fs::read(&src).unwrap();
        let bytes = region_bytes(&src, &right_half()).unwrap();
        assert_eq!(image::guess_format(&bytes).unwrap(), ImageFormat::Png);
        let out = image::load_from_memory(&bytes).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (80, 80));
        assert!(out.pixels().all(|p| p.0 == [0, 0, 255]));
        assert_eq!(
            region_bytes(&src, &right_half()).unwrap(),
            bytes,
            "same bytes each time"
        );
        assert_eq!(
            std::fs::read(&src).unwrap(),
            before,
            "source must not change"
        );
    }

    #[test]
    fn jpeg_region_stays_jpeg() {
        let dir = temp_dir();
        let src = two_colour(&dir, "photo.JPG", ImageFormat::Jpeg);
        let bytes = region_bytes(&src, &right_half()).unwrap();
        assert_eq!(image::guess_format(&bytes).unwrap(), ImageFormat::Jpeg);
        let out = image::load_from_memory(&bytes).unwrap().to_rgb8();
        assert_eq!(out.dimensions(), (80, 80));
        assert!(
            out.pixels().all(|p| p.0[2] > 180 && p.0[0] < 80),
            "blue only"
        );
    }

    #[test]
    fn preview_fits_the_size_and_refuses_other_files() {
        let dir = temp_dir();
        let src = two_colour(&dir, "photo.png", ImageFormat::Png);
        let png = preview_png(&src, 100).unwrap();
        let out = image::load_from_memory(&png).unwrap();
        assert_eq!((out.width(), out.height()), (100, 50));
        let pdf = dir.join("scan.pdf");
        std::fs::write(&pdf, b"%PDF-1.4").unwrap();
        assert!(preview_png(&pdf, 100).unwrap_err().contains("PNG and JPEG"));
        assert!(region_bytes(&dir.join("missing.png"), &right_half()).is_err());
        let bad = PageRegion {
            x: 0.9,
            y: 0.0,
            width: 0.5,
            height: 0.5,
        };
        assert!(region_bytes(&src, &bad)
            .unwrap_err()
            .contains("inside the page"));
    }
}
