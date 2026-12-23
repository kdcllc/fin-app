use crate::invoice_render::pdf_save_options;
use printpdf::{
    BuiltinFont, Mm, Op, PdfDocument, PdfFontHandle, PdfPage, Point, Pt, RawImage, TextItem,
    XObjectTransform,
};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportPdfTableRow {
    pub label: String,
    #[serde(default)]
    pub total_cents: i64,
    /// Omitted or null: the count column stays empty for the row.
    #[serde(default)]
    pub count: Option<i64>,
    /// `data` (default) shows label, amount and count; `section` is a bold heading row and
    /// `note` a plain text row; both show the label only.
    #[serde(default)]
    pub kind: ReportPdfRowKind,
}

#[derive(Debug, Deserialize, Default, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ReportPdfRowKind {
    #[default]
    Data,
    Section,
    Note,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportPdfSpec {
    pub title: String,
    pub period_label: String,
    pub column_headers: Vec<String>,
    pub table_rows: Vec<ReportPdfTableRow>,
    #[serde(default)]
    pub chart_png_bytes: Option<Vec<u8>>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ExportReportPdfError {
    WriteFailed { path: String, message: String },
    InvalidChartImage { message: String },
}

const PAGE_WIDTH: Mm = Mm(210.0);
const PAGE_HEIGHT: Mm = Mm(297.0);
const MARGIN_LEFT: Mm = Mm(20.0);
const COL_TOTAL_X: Mm = Mm(120.0);
const COL_COUNT_X: Mm = Mm(165.0);
const LINE_HEIGHT: Mm = Mm(6.0);
const BOTTOM_MARGIN: Mm = Mm(20.0);
/// Label column width in points (about 95 mm of the 100 mm before the amount column).
const LABEL_MAX_PT: f32 = 270.0;
/// Width for heading and note rows, which have no amount column (170 mm page text width).
const FULL_MAX_PT: f32 = 470.0;

fn format_cents(cents: i64) -> String {
    let sign = if cents < 0 { "-" } else { "" };
    let abs = cents.unsigned_abs();
    let dollars = abs / 100;
    let cents_part = abs % 100;
    format!("{sign}${dollars}.{cents_part:02}")
}

fn push_text_line(ops: &mut Vec<Op>, text: &str, x: Mm, y: Mm, size: Pt) {
    ops.push(Op::StartTextSection);
    ops.push(Op::SetTextCursor {
        pos: Point::new(x, y),
    });
    ops.push(Op::SetFont {
        font: PdfFontHandle::Builtin(BuiltinFont::Helvetica),
        size,
    });
    ops.push(Op::ShowText {
        items: vec![TextItem::Text(text.to_string())],
    });
    ops.push(Op::EndTextSection);
}

fn build_pdf_bytes(spec: &ReportPdfSpec) -> Result<Vec<u8>, ExportReportPdfError> {
    let mut doc = PdfDocument::new(&spec.title);
    let mut ops = Vec::new();
    let mut y = Mm(270.0);

    push_text_line(&mut ops, &spec.title, MARGIN_LEFT, y, Pt(18.0));
    y -= LINE_HEIGHT * 2.0;
    push_text_line(&mut ops, &spec.period_label, MARGIN_LEFT, y, Pt(12.0));
    y -= LINE_HEIGHT * 2.0;

    if let Some(png_bytes) = spec.chart_png_bytes.as_ref() {
        if !png_bytes.is_empty() {
            let mut warnings = Vec::new();
            let image = RawImage::decode_from_bytes(png_bytes, &mut warnings)
                .map_err(|message| ExportReportPdfError::InvalidChartImage { message })?;
            let image_id = doc.add_image(&image);

            let max_width_mm = 170.0_f32;
            let dpi = 96.0_f32;
            let width_pt = (image.width as f32 / dpi) * 72.0;
            let height_pt = (image.height as f32 / dpi) * 72.0;
            let width_mm = width_pt * 25.4 / 72.0;
            let height_mm = height_pt * 25.4 / 72.0;
            let scale = if width_mm > max_width_mm {
                max_width_mm / width_mm
            } else {
                1.0
            };
            let scaled_height_mm = height_mm * scale;
            y -= Mm(scaled_height_mm + 4.0);

            ops.push(Op::UseXobject {
                id: image_id,
                transform: XObjectTransform {
                    translate_x: Some(Pt(MARGIN_LEFT.0 * 72.0 / 25.4)),
                    translate_y: Some(Pt(y.0 * 72.0 / 25.4)),
                    scale_x: Some(scale),
                    scale_y: Some(scale),
                    dpi: Some(dpi),
                    ..Default::default()
                },
            });
            y -= LINE_HEIGHT;
        }
    }

    let headers: [String; 3] = if spec.column_headers.len() >= 3 {
        [
            spec.column_headers[0].clone(),
            spec.column_headers[1].clone(),
            spec.column_headers[2].clone(),
        ]
    } else {
        [
            "Group".to_string(),
            "Total".to_string(),
            "Count".to_string(),
        ]
    };

    let mut pages: Vec<PdfPage> = Vec::new();
    push_headers(&mut ops, &headers, y);
    y -= LINE_HEIGHT;

    let layouts: Vec<(Pt, Vec<String>)> = spec
        .table_rows
        .iter()
        .map(|row| {
            let (size, max_pt) = match row.kind {
                ReportPdfRowKind::Data => (Pt(10.0), LABEL_MAX_PT),
                ReportPdfRowKind::Section => (Pt(12.0), FULL_MAX_PT),
                ReportPdfRowKind::Note => (Pt(9.0), FULL_MAX_PT),
            };
            (size, wrap_label(&row.label, max_pt, size.0))
        })
        .collect();

    for (row_index, row) in spec.table_rows.iter().enumerate() {
        let (size, lines) = &layouts[row_index];
        let size = *size;
        // A wrapped row is kept whole on one page (rows never split, and are never dropped).
        // A section heading also needs room for the first line of the row after it, so it is
        // never the last line of a page.
        let mut needed = LINE_HEIGHT * (lines.len() as f32);
        if row.kind == ReportPdfRowKind::Section {
            for (next, (_, next_lines)) in spec.table_rows.iter().zip(&layouts).skip(row_index + 1)
            {
                needed += LINE_HEIGHT * (next_lines.len() as f32);
                if next.kind != ReportPdfRowKind::Section {
                    break;
                }
            }
        }
        if y - needed < BOTTOM_MARGIN {
            pages.push(PdfPage::new(
                PAGE_WIDTH,
                PAGE_HEIGHT,
                std::mem::take(&mut ops),
            ));
            y = Mm(270.0);
            push_headers(&mut ops, &headers, y);
            y -= LINE_HEIGHT;
        }
        for (index, line) in lines.iter().enumerate() {
            // Non-breaking spaces keep words together while wrapping; print them as plain spaces.
            push_text_line(&mut ops, &line.replace('\u{a0}', " "), MARGIN_LEFT, y, size);
            if index == 0 && row.kind == ReportPdfRowKind::Data {
                push_text_line(
                    &mut ops,
                    &format_cents(row.total_cents),
                    COL_TOTAL_X,
                    y,
                    Pt(10.0),
                );
                if let Some(count) = row.count {
                    push_text_line(&mut ops, &count.to_string(), COL_COUNT_X, y, Pt(10.0));
                }
            }
            y -= LINE_HEIGHT;
        }
    }

    pages.push(PdfPage::new(PAGE_WIDTH, PAGE_HEIGHT, ops));
    let mut warnings = Vec::new();
    Ok(doc
        .with_pages(pages)
        .save(&pdf_save_options(), &mut warnings))
}

fn push_headers(ops: &mut Vec<Op>, headers: &[String; 3], y: Mm) {
    push_text_line(ops, &headers[0], MARGIN_LEFT, y, Pt(11.0));
    push_text_line(ops, &headers[1], COL_TOTAL_X, y, Pt(11.0));
    push_text_line(ops, &headers[2], COL_COUNT_X, y, Pt(11.0));
}

/// Helvetica advance widths (1/1000 em) for ASCII 32..=126.
const HELVETICA_WIDTHS: [u16; 95] = [
    278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556,
    556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667,
    611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667,
    667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500,
    222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

fn char_width_pt(c: char, size: f32) -> f32 {
    let units = match c {
        '\u{a0}' => 278,
        ' '..='~' => HELVETICA_WIDTHS[(c as usize) - 32],
        // Anything else is measured as a wide letter so it never overruns.
        _ => 1000,
    };
    f32::from(units) * size / 1000.0
}

fn text_width_pt(text: &str, size: f32) -> f32 {
    text.chars().map(|c| char_width_pt(c, size)).sum()
}

/// Splits a label into lines no wider than `max_pt` at `size` points, breaking at spaces (a
/// non-breaking space never breaks). Always returns at least one line; no character is dropped.
fn wrap_label(label: &str, max_pt: f32, size: f32) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    let mut current = String::new();
    for word in label.split(' ') {
        let mut word = word.to_string();
        // A word wider than a line is cut into line-sized pieces.
        while text_width_pt(&word, size) > max_pt && word.chars().count() > 1 {
            if !current.is_empty() {
                lines.push(std::mem::take(&mut current));
            }
            let mut head = String::new();
            let mut rest = String::new();
            for c in word.chars() {
                if rest.is_empty()
                    && (head.is_empty()
                        || text_width_pt(&head, size) + char_width_pt(c, size) <= max_pt)
                {
                    head.push(c);
                } else {
                    rest.push(c);
                }
            }
            lines.push(head);
            word = rest;
        }
        let candidate = if current.is_empty() {
            word.clone()
        } else {
            format!("{current} {word}")
        };
        if !current.is_empty() && text_width_pt(&candidate, size) > max_pt {
            lines.push(std::mem::take(&mut current));
            current = word;
        } else {
            current = candidate;
        }
    }
    lines.push(current);
    lines
}

#[tauri::command]
pub fn export_report_pdf(path: String, spec: ReportPdfSpec) -> Result<(), ExportReportPdfError> {
    let pdf_bytes = build_pdf_bytes(&spec)?;
    write_pdf_file(Path::new(&path), &pdf_bytes)
}

fn write_pdf_file(path: &Path, pdf_bytes: &[u8]) -> Result<(), ExportReportPdfError> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|error| ExportReportPdfError::WriteFailed {
                path: path.display().to_string(),
                message: format!("cannot create parent folder: {error}"),
            })?;
        }
    }

    fs::write(path, pdf_bytes).map_err(|error| ExportReportPdfError::WriteFailed {
        path: path.display().to_string(),
        message: error.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_pdf_bytes, export_report_pdf, text_width_pt, wrap_label, write_pdf_file,
        ExportReportPdfError, ReportPdfRowKind, ReportPdfSpec, ReportPdfTableRow,
    };
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_test_path(suffix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time went backwards")
            .as_nanos();
        std::env::temp_dir().join(format!(
            "fin-app-report-pdf-{nanos}-{}-{suffix}",
            std::process::id()
        ))
    }

    fn fixture_spec() -> ReportPdfSpec {
        ReportPdfSpec {
            title: "Where the money goes".to_string(),
            period_label: "Calendar year 2026".to_string(),
            column_headers: vec![
                "Group".to_string(),
                "Total".to_string(),
                "Count".to_string(),
            ],
            table_rows: vec![
                ReportPdfTableRow {
                    label: "Utilities".to_string(),
                    total_cents: 5_000,
                    count: Some(1),
                    kind: ReportPdfRowKind::Data,
                },
                ReportPdfTableRow {
                    label: "Uncategorized".to_string(),
                    total_cents: 1_200,
                    count: Some(1),
                    kind: ReportPdfRowKind::Data,
                },
                ReportPdfTableRow {
                    label: "Legacy".to_string(),
                    total_cents: -3_300,
                    count: Some(2),
                    kind: ReportPdfRowKind::Data,
                },
            ],
            chart_png_bytes: None,
        }
    }

    fn assert_valid_pdf(bytes: &[u8]) {
        assert!(bytes.starts_with(b"%PDF"));
        let text = String::from_utf8_lossy(bytes);
        assert!(text.contains("%%EOF"));
    }

    #[test]
    fn writes_valid_pdf_for_fixture_spec() {
        let output = unique_test_path("report.pdf");
        export_report_pdf(output.display().to_string(), fixture_spec())
            .expect("export should succeed");

        let bytes = fs::read(&output).expect("pdf file should exist");
        assert_valid_pdf(&bytes);

        let _ = fs::remove_file(output);
    }

    #[test]
    fn formats_known_cents_in_pdf_bytes() {
        let bytes = build_pdf_bytes(&fixture_spec()).expect("pdf bytes should build");
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.contains("$50.00"));
        assert!(text.contains("$12.00"));
        assert!(text.contains("-$33.00"));
    }

    #[test]
    fn writes_valid_pdf_with_fixture_png() {
        let png_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("report")
            .join("chart-mini.png");
        let png_bytes = fs::read(&png_path).expect("fixture png must exist");

        let mut spec = fixture_spec();
        spec.chart_png_bytes = Some(png_bytes);

        let output = unique_test_path("report-with-chart.pdf");
        export_report_pdf(output.display().to_string(), spec).expect("export should succeed");

        let bytes = fs::read(&output).expect("pdf file should exist");
        assert_valid_pdf(&bytes);

        let _ = fs::remove_file(output);
    }

    #[test]
    fn write_failed_for_unwritable_directory() {
        let blocked = unique_test_path("blocked/report.pdf");
        let _ = fs::create_dir_all(blocked.parent().expect("parent"));
        let _ = fs::write(&blocked, b"block");
        let _ = fs::remove_file(&blocked);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                blocked.parent().expect("parent"),
                fs::Permissions::from_mode(0o444),
            )
            .expect("chmod should succeed");

            let result = write_pdf_file(&blocked, b"%PDF-1.4\n%%EOF");
            assert!(matches!(
                result,
                Err(ExportReportPdfError::WriteFailed { .. })
            ));

            fs::set_permissions(
                blocked.parent().expect("parent"),
                fs::Permissions::from_mode(0o755),
            )
            .expect("restore permissions");
            let _ = fs::remove_dir_all(blocked.parent().expect("parent"));
        }

        #[cfg(not(unix))]
        {
            let result = write_pdf_file(Path::new("/dev/null/report.pdf"), b"%PDF-1.4\n%%EOF");
            assert!(matches!(
                result,
                Err(ExportReportPdfError::WriteFailed { .. })
            ));
        }
    }

    fn many_rows(n: usize) -> ReportPdfSpec {
        let mut spec = fixture_spec();
        spec.table_rows = (0..n)
            .map(|i| ReportPdfTableRow {
                label: format!("Row-label-{i:03}"),
                total_cents: 100 * i as i64,
                count: Some(1),
                kind: ReportPdfRowKind::Data,
            })
            .collect();
        spec
    }

    fn page_count(bytes: &[u8]) -> usize {
        String::from_utf8_lossy(bytes)
            .matches("/Type/Page/")
            .count()
            + String::from_utf8_lossy(bytes)
                .matches("/Type /Page\n")
                .count()
    }

    #[test]
    fn two_hundred_rows_continue_on_new_pages_with_first_and_last_label() {
        let bytes = build_pdf_bytes(&many_rows(200)).expect("pdf bytes should build");
        let doc = lopdf_free_text(&bytes);
        assert!(doc.contains("Row-label-000"));
        assert!(doc.contains("Row-label-199"));
        assert!(page_count(&bytes) >= 3, "expected several pages");
    }

    #[test]
    fn headers_repeat_on_every_page() {
        let mut spec = many_rows(200);
        spec.column_headers = vec!["HdrAlpha".into(), "HdrBeta".into(), "HdrGamma".into()];
        let bytes = build_pdf_bytes(&spec).expect("pdf bytes should build");
        let text = lopdf_free_text(&bytes);
        assert!(text.matches("HdrAlpha").count() >= page_count(&bytes));
    }

    #[test]
    fn section_and_note_rows_show_label_only() {
        let mut spec = fixture_spec();
        spec.table_rows = vec![
            ReportPdfTableRow {
                label: "SectionHeadingX".into(),
                total_cents: 999_999,
                count: Some(77),
                kind: ReportPdfRowKind::Section,
            },
            ReportPdfTableRow {
                label: "NoteTextY".into(),
                total_cents: 888_888,
                count: Some(66),
                kind: ReportPdfRowKind::Note,
            },
        ];
        let text = lopdf_free_text(&build_pdf_bytes(&spec).expect("pdf"));
        assert!(text.contains("SectionHeadingX"));
        assert!(text.contains("NoteTextY"));
        assert!(!text.contains("9999.99"));
        assert!(!text.contains("8888.88"));
    }

    #[test]
    fn long_labels_wrap_and_keep_every_character() {
        let long = "Expenses:Office supplies and equipment:Computers and peripherals:Monitors and docks for the second location".to_string();
        let lines = wrap_label(&long, 270.0, 10.0);
        assert!(lines.len() >= 2);
        assert!(lines.iter().all(|l| text_width_pt(l, 10.0) <= 270.0));
        assert_eq!(lines.join(" "), long);
        let unbroken = "x".repeat(120);
        let pieces = wrap_label(&unbroken, 270.0, 10.0);
        assert!(pieces.len() > 1);
        assert_eq!(pieces.concat(), unbroken);
    }

    #[test]
    fn capital_letter_labels_stay_out_of_the_amount_column() {
        let caps = "INVENTED WAREHOUSE MEMBERSHIP COMPANY OF MAINE";
        assert!(caps.chars().count() <= 46);
        let lines = wrap_label(caps, 270.0, 10.0);
        assert!(
            lines.len() >= 2,
            "wide capitals must wrap even under 46 characters"
        );
        assert!(lines.iter().all(|l| text_width_pt(l, 10.0) <= 270.0));
        let ms = "M".repeat(46);
        let m_lines = wrap_label(&ms, 270.0, 10.0);
        assert!(m_lines.iter().all(|l| text_width_pt(l, 10.0) <= 270.0));
        assert_eq!(m_lines.concat(), ms);
    }

    #[test]
    fn short_labels_stay_on_one_line() {
        assert_eq!(
            wrap_label("Office supplies", 270.0, 10.0),
            vec!["Office supplies"]
        );
    }

    #[test]
    fn non_breaking_space_keeps_words_together() {
        let label = format!("{} check\u{a0}1234", "word ".repeat(12).trim_end());
        let lines = wrap_label(&label, 150.0, 10.0);
        assert!(lines.iter().any(|l| l.contains("check\u{a0}1234")));
    }

    #[test]
    fn a_section_heading_is_never_the_last_line_of_a_page() {
        // Find a row count where the heading would land on the last line of page one, then
        // check the heading is not followed by a page break (its next row is on its page).
        for filler in 30..60 {
            let mut spec = many_rows(filler);
            spec.table_rows.push(ReportPdfTableRow {
                label: "EmptyHeadingY".into(),
                total_cents: 0,
                count: None,
                kind: ReportPdfRowKind::Section,
            });
            spec.table_rows.push(ReportPdfTableRow {
                label: "HeadingZed".into(),
                total_cents: 0,
                count: None,
                kind: ReportPdfRowKind::Section,
            });
            spec.table_rows.push(ReportPdfTableRow {
                label: "AfterHeadingRow".into(),
                total_cents: 1,
                count: None,
                kind: ReportPdfRowKind::Data,
            });
            let text = lopdf_free_text(&build_pdf_bytes(&spec).expect("pdf"));
            let heading_at = text.find("EmptyHeadingY").expect("heading present");
            let next_at = text.find("AfterHeadingRow").expect("row present");
            let between = &text[heading_at..next_at];
            assert!(
                !between.contains("/Type/Page/") && !between.contains("endstream"),
                "heading separated from its first row at filler={filler}"
            );
        }
    }

    #[test]
    fn legacy_rows_without_kind_deserialize_as_data() {
        let row: ReportPdfTableRow =
            serde_json::from_str(r#"{"label":"A","totalCents":5,"count":1}"#).expect("row");
        assert_eq!(row.kind, ReportPdfRowKind::Data);
    }

    /// Page content streams are uncompressed in these files, so labels appear as plain text.
    fn lopdf_free_text(bytes: &[u8]) -> String {
        String::from_utf8_lossy(bytes).into_owned()
    }

    fn text_contains(hay: &[u8], needle: &str) -> bool {
        let hex: String = needle.bytes().map(|b| format!("{b:02X}")).collect();
        let text = String::from_utf8_lossy(hay);
        text.contains(needle) || text.contains(&hex)
    }

    /// Characterization (printpdf bump): every page's MediaBox, as printpdf wrote it.
    fn media_boxes(bytes: &[u8]) -> Vec<Vec<f32>> {
        let text = String::from_utf8_lossy(bytes);
        let mut out = Vec::new();
        let mut rest: &str = &text;
        while let Some(at) = rest.find("/MediaBox") {
            rest = &rest[at + "/MediaBox".len()..];
            let open = rest.find('[').expect("MediaBox array");
            let close = rest.find(']').expect("MediaBox array end");
            out.push(
                rest[open + 1..close]
                    .split_whitespace()
                    .map(|n| n.parse::<f32>().expect("MediaBox number"))
                    .collect(),
            );
        }
        out
    }

    #[test]
    fn characterization_report_pdf_page_boxes() {
        let bytes = build_pdf_bytes(&fixture_spec()).expect("pdf");
        let boxes = media_boxes(&bytes);
        assert_eq!(boxes.len(), 1);
        assert_eq!(boxes[0].len(), 4);
        // A4 in points (210 x 297 mm).
        let want = [0.0_f32, 0.0, 595.28, 841.89];
        for (got, w) in boxes[0].iter().zip(want) {
            assert!((got - w).abs() < 0.05, "box {:?}", boxes[0]);
        }
        assert!(text_contains(&bytes, "Where the money goes"));
    }
}
