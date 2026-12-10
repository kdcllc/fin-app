//! Synthetic PDF statement fixtures (task 10): generator (`--ignored generate_pdf_fixtures`) and
//! checks that the committed dumps match fresh extraction (and OCR recall on the scans).
//!
//! All money here is integer cents; geometry is f32 PDF points (layout only).

use crate::pdf::{self, PdfTextDocument};
use pdfium_render::prelude::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const PAGE_W: f32 = 612.0;
const PAGE_H: f32 = 792.0;
const SCAN_DPI: u32 = 200;

const TEXT_PDFS: [&str; 5] = [
    "bank-columns",
    "bank-signed",
    "card",
    "bank-columns-multipage",
    "bank-columns-bad-total",
];
const SCAN_PDFS: [(&str, &str); 2] = [("bank-columns-scan", "bank-columns"), ("card-scan", "card")];

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/statements/pdf")
}

// ---------------------------------------------------------------------------------------------
// Drawing model
// ---------------------------------------------------------------------------------------------

struct Item {
    x: f32,
    y: f32, // baseline, from the page bottom
    text: String,
    size: f32,
}

fn item(x: f32, y: f32, text: &str, size: f32) -> Item {
    Item {
        x,
        y,
        text: text.to_string(),
        size,
    }
}

/// Approximate Helvetica width (points) of numeric/amount strings, used for right alignment.
fn text_width(s: &str, size: f32) -> f32 {
    s.chars()
        .map(|c| match c {
            '0'..='9' | '$' => 0.556,
            '.' | ',' | ' ' => 0.278,
            '-' | '(' | ')' => 0.333,
            'C' | 'R' => 0.722,
            _ => 0.6,
        })
        .sum::<f32>()
        * size
}

fn right(x_right: f32, y: f32, text: &str, size: f32) -> Item {
    item(x_right - text_width(text, size), y, text, size)
}

/// `1234567` -> `12,345.67` (non-negative cents only).
fn money(cents: i64) -> String {
    let c = cents.abs();
    let whole = (c / 100).to_string();
    let mut grouped = String::new();
    for (i, ch) in whole.chars().enumerate() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            grouped.push(',');
        }
        grouped.push(ch);
    }
    format!("{grouped}.{:02}", c % 100)
}

struct Row {
    month: u32,
    day: u32,
    desc: Vec<&'static str>,
    cents: i64, // money into the account positive, out negative (both bank and card)
}

fn row(month: u32, day: u32, desc: &'static str, cents: i64) -> Row {
    Row {
        month,
        day,
        desc: vec![desc],
        cents,
    }
}

fn year_of(month: u32) -> u32 {
    if month == 12 {
        2024
    } else {
        2025
    }
}

struct Spec {
    pages: Vec<Vec<Item>>,
    expected: Value,
}

fn expected_json(
    sign: i64,
    period: ((u32, u32), (u32, u32)),
    opening: i64,
    closing: i64,
    rows: &[Row],
) -> Value {
    let sum: i64 = rows.iter().map(|r| r.cents).sum();
    let gate_ok = opening + sign * sum == closing;
    let lines: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "date": format!("{:04}-{:02}-{:02}", year_of(r.month), r.month, r.day),
                "amount_cents": r.cents,
                "payee": r.desc.join(" "),
            })
        })
        .collect();
    let ymd = |(m, d): (u32, u32)| format!("{:04}-{:02}-{:02}", year_of(m), m, d);
    json!({
        "sign": sign,
        "period_start": ymd(period.0),
        "period_end": ymd(period.1),
        "opening_cents": opening,
        "closing_cents": closing,
        "gate_ok": gate_ok,
        "lines": lines,
    })
}

// ---------------------------------------------------------------------------------------------
// Statement layouts
// ---------------------------------------------------------------------------------------------

fn bank_columns_rows() -> Vec<Row> {
    let mut rows = vec![
        row(3, 3, "POS PURCHASE GROCERY MART", -6423),
        row(3, 4, "ACH DEPOSIT PAYROLL EXAMPLE CO", 250000),
        row(3, 5, "CHECK 1041", -45000),
        row(3, 7, "ONLINE TRANSFER TO CHECKING", -100000),
        row(3, 10, "ATM WITHDRAWAL MAIN ST", -6000),
        row(3, 12, "INTEREST PAID", 312),
        row(3, 17, "POS PURCHASE FUEL STOP", -4218),
        row(3, 19, "MONTHLY SERVICE FEE", -1200),
        row(3, 21, "ACH DEPOSIT REFUND", 8999),
        row(3, 24, "UTILITY BILL ELECTRIC", -11876),
        row(3, 26, "POS PURCHASE PHARMACY", -2315),
        row(3, 28, "CHECK 1042", -30000),
        row(3, 31, "ACH DEPOSIT PAYROLL EXAMPLE CO", 250000),
    ];
    rows.insert(
        6,
        Row {
            month: 3,
            day: 14,
            desc: vec!["WIRE TRANSFER FROM", "EXAMPLE HOLDINGS LLC REF 8841"],
            cents: 150000,
        },
    );
    rows
}

const BANK_OPENING: i64 = 123456;

fn bank_header(items: &mut Vec<Item>) {
    items.push(item(50.0, 740.0, "Example Savings Bank", 14.0));
}

fn bank_table_header(items: &mut Vec<Item>, y: f32) {
    items.push(item(50.0, y, "Date", 10.0));
    items.push(item(110.0, y, "Description", 10.0));
    items.push(item(340.0, y, "Withdrawals", 10.0));
    items.push(item(420.0, y, "Deposits", 10.0));
    items.push(item(500.0, y, "Balance", 10.0));
}

/// Draw one bank-columns row at `y`; returns the y of the next row. `balance` is the running balance.
fn bank_row(items: &mut Vec<Item>, y: f32, r: &Row, balance: i64) -> f32 {
    items.push(item(50.0, y, &format!("{:02}/{:02}", r.month, r.day), 10.0));
    items.push(item(110.0, y, r.desc[0], 10.0));
    let amt = money(r.cents);
    if r.cents < 0 {
        items.push(right(400.0, y, &amt, 10.0));
    } else {
        items.push(right(470.0, y, &amt, 10.0));
    }
    items.push(right(550.0, y, &money(balance), 10.0));
    let mut next = y - 16.0;
    for extra in &r.desc[1..] {
        items.push(item(110.0, y - 11.0, extra, 10.0));
        next -= 11.0;
    }
    next
}

fn bank_columns(multipage: bool, bad_total: bool) -> Spec {
    let rows = bank_columns_rows();
    let sum: i64 = rows.iter().map(|r| r.cents).sum();
    let true_closing = BANK_OPENING + sum;
    let closing = if bad_total {
        true_closing + 1
    } else {
        true_closing
    };

    let mut p1 = Vec::new();
    bank_header(&mut p1);
    p1.push(item(
        50.0,
        722.0,
        "Statement Period: 03/01/2025 - 03/31/2025",
        10.0,
    ));
    p1.push(item(50.0, 704.0, "Beginning Balance", 10.0));
    p1.push(right(
        250.0,
        704.0,
        &format!("${}", money(BANK_OPENING)),
        10.0,
    ));
    bank_table_header(&mut p1, 670.0);

    let mut pages = Vec::new();
    let mut cur = p1;
    let mut y = 650.0;
    let mut balance = BANK_OPENING;
    let page1_rows = 8; // multipage: rows before the footer
    for (i, r) in rows.iter().enumerate() {
        balance += r.cents;
        if multipage && i == page1_rows {
            // One transaction row placed after (below) the page-1 footer.
            cur.push(item(280.0, 40.0, "Page 1 of 2", 9.0));
            bank_row(&mut cur, 24.0, r, balance);
            pages.push(std::mem::take(&mut cur));
            continue;
        }
        if multipage && i == page1_rows + 1 {
            bank_header(&mut cur);
            bank_table_header(&mut cur, 700.0);
            y = 680.0;
        }
        y = bank_row(&mut cur, y, r, balance);
    }
    cur.push(item(50.0, y - 14.0, "Ending Balance", 10.0));
    cur.push(right(
        250.0,
        y - 14.0,
        &format!("${}", money(closing)),
        10.0,
    ));
    if multipage {
        cur.push(item(280.0, 40.0, "Page 2 of 2", 9.0));
    }
    pages.push(cur);

    Spec {
        pages,
        expected: expected_json(1, ((3, 1), (3, 31)), BANK_OPENING, closing, &rows),
    }
}

fn bank_signed() -> Spec {
    let rows = vec![
        row(12, 16, "COFFEE HOUSE", -475),
        row(12, 18, "PAYROLL DEPOSIT EXAMPLE CO", 300000),
        row(12, 20, "GROCERY MART", -8742),
        row(12, 24, "HOLIDAY GIFT SHOP", -15999),
        row(12, 31, "INTEREST", 421),
        row(1, 2, "RENT PAYMENT", -120000),
        row(1, 3, "STREAMING SERVICE", -1599),
        row(1, 6, "PAYROLL DEPOSIT EXAMPLE CO", 300000),
        row(1, 8, "CAR INSURANCE", -9250),
        row(1, 10, "RESTAURANT BISTRO", -6480),
        row(1, 12, "ATM CASH", -4000),
        row(1, 14, "REFUND ONLINE STORE", 2350),
    ];
    let opening = 500000;
    let closing = opening + rows.iter().map(|r| r.cents).sum::<i64>();
    let mut p = Vec::new();
    p.push(item(50.0, 740.0, "Example Credit Union", 14.0));
    p.push(item(
        50.0,
        722.0,
        "Statement Period: Dec 15, 2024 - Jan 14, 2025",
        10.0,
    ));
    p.push(item(50.0, 704.0, "Beginning Balance", 10.0));
    p.push(right(250.0, 704.0, &format!("${}", money(opening)), 10.0));
    p.push(item(50.0, 670.0, "Date", 10.0));
    p.push(item(110.0, 670.0, "Description", 10.0));
    p.push(item(500.0, 670.0, "Amount", 10.0));
    let mon = |m: u32| if m == 12 { "Dec" } else { "Jan" };
    let mut y = 650.0;
    for (i, r) in rows.iter().enumerate() {
        p.push(item(50.0, y, &format!("{} {}", mon(r.month), r.day), 10.0));
        p.push(item(110.0, y, r.desc[0], 10.0));
        let amt = if r.cents >= 0 {
            money(r.cents)
        } else if i % 2 == 0 {
            format!("-{}", money(r.cents))
        } else {
            format!("({})", money(r.cents))
        };
        p.push(right(550.0, y, &amt, 10.0));
        y -= 16.0;
    }
    p.push(item(50.0, y - 14.0, "Ending Balance", 10.0));
    p.push(right(
        250.0,
        y - 14.0,
        &format!("${}", money(closing)),
        10.0,
    ));
    Spec {
        pages: vec![p],
        expected: expected_json(1, ((12, 15), (1, 14)), opening, closing, &rows),
    }
}

fn card() -> Spec {
    let rows = vec![
        row(2, 2, "ONLINE MARKETPLACE", -4520),
        row(2, 5, "GAS STATION 4412", -3875),
        row(2, 8, "RESTAURANT BISTRO", -6210),
        row(2, 11, "PAYMENT THANK YOU", 50000),
        row(2, 14, "STREAMING SERVICE", -1599),
        row(2, 18, "GROCERY MART", -12034),
        row(2, 22, "AIRLINE EXAMPLE AIR", -45800),
        row(2, 26, "PHARMACY", -1875),
    ];
    let opening = 123456; // owed
    let closing = opening - rows.iter().map(|r| r.cents).sum::<i64>();
    let mut p = Vec::new();
    p.push(item(50.0, 740.0, "Example Card Services", 14.0));
    p.push(item(
        50.0,
        722.0,
        "Statement Period: 02/01/2025 - 02/28/2025",
        10.0,
    ));
    p.push(item(50.0, 704.0, "Previous Balance", 10.0));
    p.push(right(250.0, 704.0, &format!("${}", money(opening)), 10.0));
    p.push(item(50.0, 688.0, "New Balance", 10.0));
    p.push(right(250.0, 688.0, &format!("${}", money(closing)), 10.0));
    p.push(item(50.0, 654.0, "Trans Date", 10.0));
    p.push(item(130.0, 654.0, "Description", 10.0));
    p.push(item(500.0, 654.0, "Amount", 10.0));
    let mut y = 634.0;
    for r in &rows {
        p.push(item(50.0, y, &format!("{:02}/{:02}", r.month, r.day), 10.0));
        p.push(item(130.0, y, r.desc[0], 10.0));
        let amt = if r.cents > 0 {
            format!("{} CR", money(r.cents))
        } else {
            money(r.cents)
        };
        p.push(right(550.0, y, &amt, 10.0));
        y -= 16.0;
    }
    Spec {
        pages: vec![p],
        expected: expected_json(-1, ((2, 1), (2, 28)), opening, closing, &rows),
    }
}

// ---------------------------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------------------------

fn write_text_pdf(path: &Path, pages: &[Vec<Item>]) {
    let _guard = pdf::lock_pdfium();
    let p = pdf::pdfium().expect("PDFium is required to generate fixtures");
    let mut doc = p.create_new_pdf().unwrap();
    let font = doc.fonts_mut().helvetica();
    for items in pages {
        let mut page = doc
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::from_points(
                PdfPoints::new(PAGE_W),
                PdfPoints::new(PAGE_H),
            ))
            .unwrap();
        for it in items {
            page.objects_mut()
                .create_text_object(
                    PdfPoints::new(it.x),
                    PdfPoints::new(it.y),
                    &it.text,
                    font,
                    PdfPoints::new(it.size),
                )
                .unwrap();
        }
    }
    doc.save_to_file(path).unwrap();
}

/// Image-only PDF: each page of `src` rendered at `SCAN_DPI` and placed as a full-page image.
fn write_scan_pdf(src: &Path, dst: &Path, page_count: u32) {
    let images: Vec<image::DynamicImage> = (0..page_count)
        .map(|i| {
            let rgb = pdf::render_page_rgb(src, i, SCAN_DPI).expect("render page");
            image::DynamicImage::ImageLuma8(image::imageops::grayscale(&rgb))
        })
        .collect();
    let _guard = pdf::lock_pdfium(); // after render_page_rgb, which locks internally
    let p = pdf::pdfium().expect("PDFium is required to generate fixtures");
    let mut doc = p.create_new_pdf().unwrap();
    for img in &images {
        let mut page = doc
            .pages_mut()
            .create_page_at_end(PdfPagePaperSize::from_points(
                PdfPoints::new(PAGE_W),
                PdfPoints::new(PAGE_H),
            ))
            .unwrap();
        page.objects_mut()
            .create_image_object(
                PdfPoints::new(0.0),
                PdfPoints::new(0.0),
                img,
                Some(PdfPoints::new(PAGE_W)),
                Some(PdfPoints::new(PAGE_H)),
            )
            .unwrap();
    }
    doc.save_to_file(dst).unwrap();
}

fn extract(path: &Path) -> PdfTextDocument {
    tauri::async_runtime::block_on(pdf::pdf_extract_text(path.to_string_lossy().into_owned()))
        .expect("extract text")
}

fn write_json(path: &Path, v: &impl serde::Serialize) {
    let mut s = serde_json::to_string_pretty(v).unwrap();
    s.push('\n');
    std::fs::write(path, s).unwrap();
}

fn read_json(path: &Path) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).unwrap_or_else(|e| {
        panic!("cannot read {}: {e}", path.display());
    }))
    .unwrap()
}

#[test]
#[ignore = "regenerates the committed fixtures; run with --ignored generate_pdf_fixtures"]
fn generate_pdf_fixtures() {
    let dir = fixture_dir();
    std::fs::create_dir_all(&dir).unwrap();
    let specs: Vec<(&str, Spec)> = vec![
        ("bank-columns", bank_columns(false, false)),
        ("bank-signed", bank_signed()),
        ("card", card()),
        ("bank-columns-multipage", bank_columns(true, false)),
        ("bank-columns-bad-total", bank_columns(false, true)),
    ];
    for (name, spec) in &specs {
        let path = dir.join(format!("{name}.pdf"));
        write_text_pdf(&path, &spec.pages);
        write_json(&dir.join(format!("{name}.runs.json")), &extract(&path));
        write_json(&dir.join(format!("{name}.expected.json")), &spec.expected);
    }
    for (scan, base) in SCAN_PDFS {
        let src = dir.join(format!("{base}.pdf"));
        let dst = dir.join(format!("{scan}.pdf"));
        let pages = extract(&src).page_count;
        write_scan_pdf(&src, &dst, pages);
        write_json(&dir.join(format!("{scan}.runs.json")), &extract(&dst));
        let expected = read_json(&dir.join(format!("{base}.expected.json")));
        write_json(&dir.join(format!("{scan}.expected.json")), &expected);
    }
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------

fn ci() -> bool {
    std::env::var_os("CI").is_some()
}

/// `Some(())` when PDFium is available; skips (None) locally, panics under `CI`.
fn pdfium_or_skip(name: &str) -> Option<()> {
    match pdf::pdfium() {
        Ok(_) => Some(()),
        Err(e) => {
            assert!(!ci(), "{name}: PDFium unavailable under CI: {e}");
            eprintln!("SKIP {name}: PDFium library absent ({e})");
            None
        }
    }
}

fn all_names() -> Vec<&'static str> {
    TEXT_PDFS
        .iter()
        .copied()
        .chain(SCAN_PDFS.iter().map(|(s, _)| *s))
        .collect()
}

fn committed_runs(name: &str) -> PdfTextDocument {
    serde_json::from_value(read_json(&fixture_dir().join(format!("{name}.runs.json"))))
        .unwrap_or_else(|e| panic!("{name}.runs.json does not parse: {e}"))
}

#[test]
fn fixture_files_are_well_formed() {
    let dir = fixture_dir();
    assert!(dir.join("README.md").exists(), "README.md missing");
    for name in all_names() {
        let pdf_path = dir.join(format!("{name}.pdf"));
        let bytes = std::fs::read(&pdf_path).unwrap_or_else(|e| panic!("{name}.pdf: {e}"));
        let hash: String = Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let runs = committed_runs(name);
        assert_eq!(runs.sha256, hash, "{name}: runs.json sha256 != PDF hash");
        let exp = read_json(&dir.join(format!("{name}.expected.json")));
        for key in [
            "sign",
            "period_start",
            "period_end",
            "opening_cents",
            "closing_cents",
            "gate_ok",
            "lines",
        ] {
            assert!(exp.get(key).is_some(), "{name}: expected.json lacks {key}");
        }
        let lines = exp["lines"].as_array().unwrap();
        let sum: i64 = lines
            .iter()
            .map(|l| l["amount_cents"].as_i64().unwrap())
            .sum();
        let gate = exp["opening_cents"].as_i64().unwrap() + exp["sign"].as_i64().unwrap() * sum
            == exp["closing_cents"].as_i64().unwrap();
        assert_eq!(exp["gate_ok"].as_bool().unwrap(), gate, "{name}: gate_ok");
    }
    let bad = read_json(&dir.join("bank-columns-bad-total.expected.json"));
    assert_eq!(bad["gate_ok"], json!(false));
    let good = read_json(&dir.join("bank-columns.expected.json"));
    assert_eq!(good["gate_ok"], json!(true));
    assert_eq!(good["lines"].as_array().unwrap().len(), 14);
    assert_eq!(
        bad["closing_cents"].as_i64().unwrap(),
        good["closing_cents"].as_i64().unwrap() + 1
    );
    assert_eq!(committed_runs("bank-columns-multipage").page_count, 2);
}

#[test]
fn fresh_extraction_matches_committed_runs() {
    if pdfium_or_skip("fresh_extraction_matches_committed_runs").is_none() {
        return;
    }
    let dir = fixture_dir();
    for name in all_names() {
        let fresh = extract(&dir.join(format!("{name}.pdf")));
        assert_eq!(
            fresh,
            committed_runs(name),
            "{name}: fresh extraction differs from committed runs.json"
        );
        let is_scan = name.ends_with("-scan");
        assert_eq!(fresh.has_text_layer, !is_scan, "{name}: has_text_layer");
        if !is_scan {
            assert!(
                fresh.pages.iter().all(|p| !p.runs.is_empty()),
                "{name}: a text page has no runs"
            );
        }
    }
}

/// Words of a run text for the OCR comparison. At 200 dpi a digit-grouping comma is
/// indistinguishable from a period and the spaces around a dash can vanish, so `,` is folded to `.`
/// and `-` is a word separator (applied identically to the reference and the OCR output).
fn ocr_words(text: &str) -> Vec<String> {
    text.replace(',', ".")
        .split(|c: char| c.is_whitespace() || c == '-')
        .filter(|w| !w.is_empty())
        .map(str::to_string)
        .collect()
}

fn words(doc: &PdfTextDocument) -> Vec<String> {
    doc.pages
        .iter()
        .flat_map(|p| p.runs.iter())
        .flat_map(|r| ocr_words(&r.text))
        .collect()
}

/// Multiset recall of `reference` tokens within `got`: (matched, total, ratio).
fn recall(reference: &[String], got: Vec<String>) -> (usize, usize, f64) {
    let mut counts: std::collections::HashMap<String, usize> = Default::default();
    for w in got {
        *counts.entry(w).or_default() += 1;
    }
    let matched = reference
        .iter()
        .filter(|w| match counts.get_mut(*w) {
            Some(n) if *n > 0 => {
                *n -= 1;
                true
            }
            _ => false,
        })
        .count();
    (
        matched,
        reference.len(),
        matched as f64 / reference.len() as f64,
    )
}

#[test]
fn ocr_recognizes_scan_words() {
    if pdfium_or_skip("ocr_recognizes_scan_words").is_none() {
        return;
    }
    let Some(model_dir) = std::env::var_os("OCRS_MODEL_DIR").map(PathBuf::from) else {
        assert!(
            !ci(),
            "ocr_recognizes_scan_words: OCRS_MODEL_DIR must be set under CI"
        );
        eprintln!("SKIP ocr_recognizes_scan_words: OCRS_MODEL_DIR not set");
        return;
    };
    let load = |f: &str| rten::Model::load_file(model_dir.join(f)).expect("load OCR model");
    let engine = ocrs::OcrEngine::new(ocrs::OcrEngineParams {
        detection_model: Some(load("text-detection.onnx")),
        recognition_model: Some(load("text-recognition.onnx")),
        ..Default::default()
    })
    .expect("start OCR engine");

    let dir = fixture_dir();
    for (scan, base) in SCAN_PDFS {
        let scan_path = dir.join(format!("{scan}.pdf"));
        let reference_doc = committed_runs(base);
        let mut ocr_texts: Vec<String> = Vec::new();
        let pages = extract(&scan_path).page_count;
        for i in 0..pages {
            let img = pdf::render_page_rgb(&scan_path, i, SCAN_DPI).expect("render scan");
            let page = crate::ocr::ocr_image(&engine, &img, i, SCAN_DPI).expect("ocr");
            ocr_texts.extend(page.runs.iter().map(|r| r.text.clone()));
        }
        let ref_texts: Vec<&str> = reference_doc
            .pages
            .iter()
            .flat_map(|p| p.runs.iter().map(|r| r.text.as_str()))
            .collect();

        let reference = words(&reference_doc);
        let got: Vec<String> = ocr_texts.iter().flat_map(|t| ocr_words(t)).collect();
        let (matched, total, ratio) = recall(&reference, got);
        eprintln!("{scan}: OCR recall {matched}/{total} = {ratio:.3}");
        assert!(ratio >= 0.95, "{scan}: OCR recall {ratio:.3} < 0.95");

        // Digit-only tokens, no comma folding: a decimal-separator misread cannot hide digit errors.
        let digits = |texts: &mut dyn Iterator<Item = &str>| -> Vec<String> {
            texts
                .flat_map(|t| t.split(|c: char| c.is_whitespace() || c == '-'))
                .map(|w| w.chars().filter(char::is_ascii_digit).collect::<String>())
                .filter(|w| !w.is_empty())
                .collect()
        };
        let ref_digits = digits(&mut ref_texts.iter().copied());
        let got_digits = digits(&mut ocr_texts.iter().map(String::as_str));
        let (dm, dt, dratio) = recall(&ref_digits, got_digits);
        eprintln!("{scan}: OCR digit recall {dm}/{dt} = {dratio:.3}");
        assert!(
            dratio >= 0.95,
            "{scan}: OCR digit recall {dratio:.3} < 0.95"
        );
    }
}
