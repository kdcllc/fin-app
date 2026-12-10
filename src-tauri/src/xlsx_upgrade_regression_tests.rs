//! Characterization tests for the xlsx reader and report exporter, pinned before the
//! xlsx crate upgrade. Expected values were captured from the pre-upgrade reader.
//! Only fin-app's own types are used so the file is independent of crate versions.

use crate::report_xlsx::{export_report_xlsx, ReportXlsxRow, ReportXlsxSpec, XlsxCell};
use crate::xlsx_reader::{
    read_xlsx_workbook_raw, RawSheetData, RawWorkbookPayload, ReadWorkbookError, WorkbookWarning,
};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn fixture_path(file_name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("tests")
        .join("fixtures")
        .join("excel")
        .join(file_name)
}

fn unique_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time went backwards")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "fin-app-xlsx-upgrade-{label}-{nanos}-{}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("temp dir should be created");
    dir
}

fn strs(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| (*v).to_string()).collect()
}

/// Asserts the rows matrix equals `expected`, that the non-empty cell list is exactly the
/// non-empty entries of the matrix in row-major order, and that every cell's 1-based
/// coordinates index back into the matrix (the alignment ImportPage.tsx relies on).
fn assert_sheet(sheet: &RawSheetData, expected: &[&[&str]]) {
    assert_eq!(sheet.rows.len(), expected.len(), "row count");
    for (r, expected_row) in expected.iter().enumerate() {
        assert_eq!(sheet.rows[r], strs(expected_row), "row {}", r + 1);
    }

    let mut expected_cells = Vec::new();
    for (r, row) in expected.iter().enumerate() {
        for (c, value) in row.iter().enumerate() {
            if !value.is_empty() {
                expected_cells.push((r as u32 + 1, c as u32 + 1, (*value).to_string()));
            }
        }
    }
    let actual_cells: Vec<(u32, u32, String)> = sheet
        .non_empty_cells
        .iter()
        .map(|cell| (cell.row, cell.col, cell.value.clone()))
        .collect();
    assert_eq!(actual_cells, expected_cells);

    for cell in &sheet.non_empty_cells {
        assert!(cell.row >= 1 && cell.col >= 1);
        assert_eq!(
            sheet.rows[cell.row as usize - 1][cell.col as usize - 1],
            cell.value,
            "rows[{}][{}] alignment",
            cell.row - 1,
            cell.col - 1
        );
    }
}

fn read_ok(path: &std::path::Path) -> RawWorkbookPayload {
    read_xlsx_workbook_raw(path.display().to_string()).expect("workbook should read")
}

#[test]
fn xlsx_upgrade_regression_reader_fixture_payload_is_pinned() {
    let payload = read_ok(&fixture_path("task-02-1-reader.xlsx"));

    assert_eq!(
        payload.file_sha256,
        "17a4ba44f6b22417921b0870fc1f97c5b44974e71894da3e74a5c569c4092572"
    );
    let names: Vec<&str> = payload.sheets.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(names, vec!["2024"]);

    let sheet = &payload.sheets[0];
    assert_eq!(sheet.non_empty_cells.len(), 7);
    assert_sheet(
        sheet,
        &[
            &["Payee", "Jan", "Feb"],
            &["Water", "01/08 $48.58", ""],
            &["Rent", "", "1200"],
        ],
    );

    assert_eq!(payload.warnings.len(), 1);
    match &payload.warnings[0] {
        WorkbookWarning::SkippedNonYearSheet { sheet_name, reason } => {
            assert_eq!(sheet_name, "Summary");
            assert_eq!(reason, "sheet name is not a 4-digit year");
        }
    }
}

fn round_trip_spec() -> ReportXlsxSpec {
    let text = |s: &str| XlsxCell::Text {
        value: s.to_string(),
    };
    ReportXlsxSpec {
        sheet_name: "2026".to_string(),
        headers: strs(&["Date", "Payee", "Amount", "Count"]),
        rows: vec![
            ReportXlsxRow {
                cells: vec![
                    XlsxCell::Date {
                        iso: "2026-01-08".to_string(),
                    },
                    text("Water"),
                    XlsxCell::Cents { amount_cents: 4858 },
                    XlsxCell::Integer { value: 3 },
                ],
            },
            ReportXlsxRow {
                cells: vec![
                    XlsxCell::Date {
                        iso: "2026-12-31".to_string(),
                    },
                    text("Refund"),
                    XlsxCell::Cents {
                        amount_cents: -1999,
                    },
                    XlsxCell::Integer { value: -2 },
                ],
            },
            ReportXlsxRow {
                cells: vec![
                    XlsxCell::Date {
                        iso: "2024-02-29".to_string(),
                    },
                    text("Zero"),
                    XlsxCell::Cents { amount_cents: 0 },
                    XlsxCell::Integer { value: 0 },
                ],
            },
        ],
    }
}

#[test]
fn xlsx_upgrade_regression_export_then_reimport_round_trip() {
    let dir = unique_temp_dir("roundtrip");
    let output = dir.join("report.xlsx");
    export_report_xlsx(output.display().to_string(), round_trip_spec())
        .expect("export should succeed");

    let payload = read_ok(&output);
    assert!(
        payload.warnings.is_empty(),
        "year-named sheet must not be skipped"
    );
    assert_eq!(payload.sheets.len(), 1);
    let sheet = &payload.sheets[0];
    assert_eq!(sheet.name, "2026");
    assert_eq!(sheet.non_empty_cells.len(), 16);

    // Dates surface as Excel serial numbers, cents as plain decimals, integers bare.
    assert_sheet(
        sheet,
        &[
            &["Date", "Payee", "Amount", "Count"],
            &["46030", "Water", "48.58", "3"],
            &["46387", "Refund", "-19.99", "-2"],
            &["45351", "Zero", "0", "0"],
        ],
    );

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn xlsx_upgrade_regression_error_paths_return_same_variants() {
    let dir = unique_temp_dir("errors");

    let txt = dir.join("notes.txt");
    fs::write(&txt, "anything").expect("write txt");
    assert_eq!(
        read_xlsx_workbook_raw(txt.display().to_string()).err(),
        Some(ReadWorkbookError::NonXlsx {
            path: txt.display().to_string()
        })
    );

    let missing = dir.join("missing.xlsx");
    assert_eq!(
        read_xlsx_workbook_raw(missing.display().to_string()).err(),
        Some(ReadWorkbookError::MissingFile {
            path: missing.display().to_string()
        })
    );

    let corrupt = dir.join("corrupt.xlsx");
    fs::write(&corrupt, "not a real xlsx").expect("write corrupt");
    match read_xlsx_workbook_raw(corrupt.display().to_string()) {
        Err(ReadWorkbookError::OpenFailed { path, .. }) => {
            assert_eq!(path, corrupt.display().to_string());
        }
        other => panic!("expected OpenFailed, got {other:?}"),
    }

    let _ = fs::remove_dir_all(dir);
}

#[test]
fn xlsx_upgrade_regression_cell_display_variants_are_pinned() {
    let payload = read_ok(&fixture_path("display-variants.xlsx"));
    assert!(payload.warnings.is_empty());
    assert_eq!(payload.sheets.len(), 1);
    let sheet = &payload.sheets[0];
    assert_eq!(sheet.name, "2026");
    assert_eq!(sheet.non_empty_cells.len(), 12);

    assert_sheet(
        sheet,
        &[
            &["true"],        // A1 boolean TRUE
            &["false"],       // A2 boolean FALSE
            &["#DIV/0!"],     // A3 error cell
            &["#N/A"],        // A4 error cell
            &["48.58"],       // A5 fractional float
            &["1200"],        // A6 whole number stored as float
            &["46030"],       // A7 date-formatted serial (2026-01-08)
            &["46030.5625"],  // A8 date-time-formatted serial (13:30)
            &["Shared text"], // A9 shared string
            &["Inline text"], // A10 inline string
            &["007"],         // A11 numeric-looking text, leading zeros kept
            &["1200"],        // A12 numeric-looking text, same as A6 output
        ],
    );
}
