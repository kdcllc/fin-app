//! Read an invoice-tracker xlsx workbook into typed cells (task 08 implements the reader).

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use calamine::{open_workbook_auto, Data, Range, Reader};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackerCellKind {
    Number,
    Date,
    String,
    Bool,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackerCell {
    pub row: u32,
    pub col: u32,
    pub kind: TrackerCellKind,
    pub text: String,
    pub iso_date: Option<String>,
    pub formula: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackerSheet {
    pub name: String,
    pub cells: Vec<TrackerCell>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackerWorkbook {
    pub file_sha256: String,
    pub sheets: Vec<TrackerSheet>,
}

/// Command error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TrackerReadError {
    MissingFile {
        path: String,
    },
    NonXlsx {
        path: String,
    },
    OpenFailed {
        path: String,
        message: String,
    },
    ReadFailed {
        path: String,
        sheet_name: String,
        message: String,
    },
    NotImplemented,
}

#[tauri::command]
pub fn read_tracker_workbook(path: String) -> Result<TrackerWorkbook, TrackerReadError> {
    let workbook_path = PathBuf::from(&path);
    if !workbook_path.is_file() {
        return Err(TrackerReadError::MissingFile { path });
    }
    if !has_xlsx_extension(&workbook_path) {
        return Err(TrackerReadError::NonXlsx { path });
    }
    let file_sha256 =
        compute_file_sha256(&workbook_path).map_err(|e| TrackerReadError::OpenFailed {
            path: path.clone(),
            message: e.to_string(),
        })?;
    let mut workbook =
        open_workbook_auto(&workbook_path).map_err(|e| TrackerReadError::OpenFailed {
            path: path.clone(),
            message: e.to_string(),
        })?;

    let mut sheets = Vec::new();
    for name in workbook.sheet_names() {
        let read_failed = |message: String| TrackerReadError::ReadFailed {
            path: path.clone(),
            sheet_name: name.clone(),
            message,
        };
        let range = workbook
            .worksheet_range(&name)
            .map_err(|e| read_failed(e.to_string()))?;
        let formulas = workbook
            .worksheet_formula(&name)
            .map_err(|e| read_failed(e.to_string()))?;

        let cells = merge_cells(&range, &formulas);
        sheets.push(TrackerSheet { name, cells });
    }

    Ok(TrackerWorkbook {
        file_sha256,
        sheets,
    })
}

/// Merge value cells and formula cells into one sorted list; formula-only cells
/// (empty cached value) are kept as empty strings with the formula set.
fn merge_cells(range: &Range<Data>, formulas: &Range<String>) -> Vec<TrackerCell> {
    let mut cells: HashMap<(u32, u32), TrackerCell> = HashMap::new();
    if let Some((r0, c0)) = range.start() {
        for (r, row) in range.rows().enumerate() {
            for (c, data) in row.iter().enumerate() {
                if matches!(data, Data::Empty) {
                    continue;
                }
                let (row_i, col_i) = (r0 + r as u32, c0 + c as u32);
                cells.insert((row_i, col_i), convert_cell(row_i, col_i, data));
            }
        }
    }
    if let Some((r0, c0)) = formulas.start() {
        for (r, row) in formulas.rows().enumerate() {
            for (c, text) in row.iter().enumerate() {
                if text.is_empty() {
                    continue;
                }
                let (row_i, col_i) = (r0 + r as u32, c0 + c as u32);
                cells
                    .entry((row_i, col_i))
                    .or_insert_with(|| TrackerCell {
                        row: row_i,
                        col: col_i,
                        kind: TrackerCellKind::String,
                        text: String::new(),
                        iso_date: None,
                        formula: None,
                    })
                    .formula = Some(text.clone());
            }
        }
    }
    let mut cells: Vec<TrackerCell> = cells.into_values().collect();
    cells.sort_by_key(|c| (c.row, c.col));
    cells
}

fn convert_cell(row: u32, col: u32, data: &Data) -> TrackerCell {
    let (kind, text, iso_date) = match data {
        Data::Int(_) | Data::Float(_) => (TrackerCellKind::Number, data.to_string(), None),
        Data::String(s) => (TrackerCellKind::String, s.clone(), None),
        Data::Bool(b) => (
            TrackerCellKind::Bool,
            if *b { "TRUE" } else { "FALSE" }.to_string(),
            None,
        ),
        Data::DateTime(dt) if dt.is_datetime() => (
            TrackerCellKind::Date,
            data.to_string(),
            serial_to_iso_date(dt.as_f64()),
        ),
        Data::DateTime(_) => (TrackerCellKind::Number, data.to_string(), None),
        Data::DateTimeIso(s) => (TrackerCellKind::Date, s.clone(), iso_prefix(s)),
        Data::DurationIso(s) => (TrackerCellKind::String, s.clone(), None),
        Data::Error(e) => (TrackerCellKind::Error, e.to_string(), None),
        Data::Empty => (TrackerCellKind::String, String::new(), None),
    };
    TrackerCell {
        row,
        col,
        kind,
        text,
        iso_date,
        formula: None,
    }
}

fn iso_prefix(s: &str) -> Option<String> {
    let head = s.get(..10)?;
    let b = head.as_bytes();
    let ok = b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, ch)| i == 4 || i == 7 || ch.is_ascii_digit());
    ok.then(|| head.to_string())
}

/// Convert an Excel 1900-system serial to `YYYY-MM-DD` (time-of-day is dropped).
fn serial_to_iso_date(serial: f64) -> Option<String> {
    if !serial.is_finite() || serial < 0.0 {
        return None;
    }
    let whole = serial.floor() as i64;
    // Serials below 61 predate Excel's fictitious 1900-02-29.
    let unix_days = whole - if whole < 61 { 25568 } else { 25569 };
    let z = unix_days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    Some(format!("{y:04}-{m:02}-{d:02}"))
}

fn compute_file_sha256(path: &Path) -> Result<String, std::io::Error> {
    let bytes = std::fs::read(path)?;
    let digest = Sha256::digest(bytes);
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

fn has_xlsx_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("xlsx"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const WORKBOOK_FIXTURE: &str =
        include_str!("../../tests/fixtures/business/tracker-workbook.json");
    const ERRORS_FIXTURE: &str = include_str!("../../tests/fixtures/business/ipc-errors.json");

    #[test]
    fn workbook_fixture_round_trips() {
        let part: serde_json::Value = serde_json::from_str(WORKBOOK_FIXTURE).unwrap();
        let parsed: TrackerWorkbook = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), part);
    }

    #[test]
    fn error_fixture_round_trips() {
        let doc: serde_json::Value = serde_json::from_str(ERRORS_FIXTURE).unwrap();
        let part = doc["tracker"].clone();
        let parsed: Vec<TrackerReadError> = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), part);
    }

    use rust_xlsxwriter::{Format, Workbook};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "fin-app-tracker-{nanos}-{}-{tag}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn build_workbook(path: &Path) {
        let mut wb = Workbook::new();
        let date_fmt = Format::new().set_num_format("yyyy-mm-dd");
        let ws = wb.add_worksheet();
        ws.set_name("Invoices 2025-2026").unwrap();
        ws.write_number_with_format(0, 0, 46017.0, &date_fmt)
            .unwrap();
        ws.write_number(0, 1, 1200.0).unwrap();
        ws.write_number(1, 1, 99.5).unwrap();
        ws.write_string(2, 0, "2026 YEAR").unwrap();
        ws.write_formula(3, 1, "=SUM(B1:B2)").unwrap();
        ws.write_boolean(5, 0, true).unwrap();
        ws.write_formula(6, 0, "=A1").unwrap();
        wb.add_worksheet().set_name("Sheet1").unwrap();
        let ws = wb.worksheet_from_name("Sheet1").unwrap();
        ws.write_string(0, 0, "x").unwrap();
        let ws = wb.add_worksheet();
        ws.set_name("2026").unwrap();
        ws.write_number(2, 3, 7.0).unwrap();
        wb.save(path).unwrap();
    }

    #[test]
    fn reads_all_sheets_cells_dates_and_formulas() {
        let dir = temp_dir("ok");
        let file = dir.join("t.xlsx");
        build_workbook(&file);
        let wb = read_tracker_workbook(file.to_string_lossy().into_owned()).unwrap();
        assert_eq!(wb.file_sha256.len(), 64);
        let names: Vec<&str> = wb.sheets.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["Invoices 2025-2026", "Sheet1", "2026"]);
        let cells = &wb.sheets[0].cells;
        let at = |r, c| cells.iter().find(|x| x.row == r && x.col == c);
        let d = at(0, 0).unwrap();
        assert_eq!(d.kind, TrackerCellKind::Date);
        assert_eq!(d.iso_date.as_deref(), Some("2025-12-26"));
        let n = at(0, 1).unwrap();
        assert_eq!((n.kind, n.text.as_str()), (TrackerCellKind::Number, "1200"));
        assert_eq!(n.iso_date, None);
        assert_eq!(at(1, 1).unwrap().text, "99.5");
        let y = at(2, 0).unwrap();
        assert_eq!(
            (y.kind, y.text.as_str()),
            (TrackerCellKind::String, "2026 YEAR")
        );
        let f = at(3, 1).unwrap();
        assert_eq!(f.formula.as_deref(), Some("SUM(B1:B2)"));
        assert!(at(4, 0).is_none() && at(4, 1).is_none());
        let b = at(5, 0).unwrap();
        assert_eq!((b.kind, b.text.as_str()), (TrackerCellKind::Bool, "TRUE"));
        assert!(at(6, 0).unwrap().formula.is_some());
        assert_eq!(wb.sheets[1].cells.len(), 1);
        let last = &wb.sheets[2].cells[0];
        assert_eq!((last.row, last.col), (2, 3));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn serial_conversion_matches_known_dates() {
        assert_eq!(serial_to_iso_date(46017.0).as_deref(), Some("2025-12-26"));
        assert_eq!(serial_to_iso_date(61.0).as_deref(), Some("1900-03-01"));
        assert_eq!(serial_to_iso_date(25569.5).as_deref(), Some("1970-01-01"));
    }

    #[test]
    fn missing_and_non_xlsx_errors() {
        let dir = temp_dir("err");
        let missing = dir.join("nope.xlsx").to_string_lossy().into_owned();
        assert_eq!(
            read_tracker_workbook(missing.clone()),
            Err(TrackerReadError::MissingFile { path: missing })
        );
        let txt = dir.join("a.txt");
        std::fs::write(&txt, "hi").unwrap();
        let p = txt.to_string_lossy().into_owned();
        assert_eq!(
            read_tracker_workbook(p.clone()),
            Err(TrackerReadError::NonXlsx { path: p })
        );
        let bad = dir.join("bad.xlsx");
        std::fs::write(&bad, "not a zip").unwrap();
        assert!(matches!(
            read_tracker_workbook(bad.to_string_lossy().into_owned()),
            Err(TrackerReadError::OpenFailed { .. })
        ));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn file_sha256_matches_known_vector() {
        let dir = temp_dir("sha");
        let file = dir.join("abc.xlsx");
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(
            compute_file_sha256(&file).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        std::fs::write(&file, b"").unwrap();
        assert_eq!(
            compute_file_sha256(&file).unwrap(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn false_and_error_cells_keep_their_documented_text() {
        let f = convert_cell(1, 2, &Data::Bool(false));
        assert_eq!((f.kind, f.text.as_str()), (TrackerCellKind::Bool, "FALSE"));
        assert_eq!((f.row, f.col, f.iso_date), (1, 2, None));
        let e = convert_cell(0, 0, &Data::Error(calamine::CellErrorType::Div0));
        assert_eq!(
            (e.kind, e.text.as_str()),
            (TrackerCellKind::Error, "#DIV/0!")
        );
        let na = convert_cell(0, 0, &Data::Error(calamine::CellErrorType::NA));
        assert_eq!(
            (na.kind, na.text.as_str()),
            (TrackerCellKind::Error, "#N/A")
        );
        assert_eq!(e.iso_date, None);
    }

    #[test]
    fn iso_datetime_cell_converts_to_the_iso_date() {
        let cell = convert_cell(0, 0, &Data::DateTimeIso("2026-03-25T10:30:00".to_string()));
        assert_eq!(cell.kind, TrackerCellKind::Date);
        assert_eq!(cell.iso_date.as_deref(), Some("2026-03-25"));
        assert_eq!(cell.text, "2026-03-25T10:30:00");
        let bad = convert_cell(0, 0, &Data::DateTimeIso("garbage".to_string()));
        assert_eq!((bad.kind, bad.iso_date), (TrackerCellKind::Date, None));
    }

    #[test]
    fn corrupt_worksheet_data_is_a_read_failed_error() {
        let dir = temp_dir("corrupt");
        let file = dir.join("t.xlsx");
        build_workbook(&file);
        let mut bytes = std::fs::read(&file).unwrap();
        let name = b"xl/worksheets/sheet1.xml";
        let at = bytes.windows(name.len()).position(|w| w == name).unwrap();
        let extra = u16::from_le_bytes([bytes[at - 4], bytes[at - 3]]) as usize;
        let data = at + name.len() + extra;
        for byte in &mut bytes[data..data + 8] {
            *byte ^= 0xFF;
        }
        let bad = dir.join("corrupt.xlsx");
        std::fs::write(&bad, &bytes).unwrap();
        let path = bad.to_string_lossy().into_owned();
        match read_tracker_workbook(path.clone()) {
            Err(TrackerReadError::ReadFailed {
                path: p,
                sheet_name,
                message,
            }) => {
                assert_eq!(p, path);
                assert_eq!(sheet_name, "Invoices 2025-2026");
                assert!(!message.is_empty());
            }
            other => panic!("expected read_failed, got {other:?}"),
        }
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn merge_keeps_formula_only_cell_with_empty_cache() {
        let mut values: Range<Data> = Range::new((0, 0), (1, 1));
        values.set_value((0, 0), Data::Float(2.0));
        values.set_value((1, 1), Data::Empty);
        let mut formulas: Range<String> = Range::new((0, 0), (1, 1));
        formulas.set_value((0, 0), "A2*2".to_string());
        formulas.set_value((1, 1), "B1+1".to_string());
        let cells = merge_cells(&values, &formulas);
        assert_eq!(cells.len(), 2);
        assert_eq!(cells[0].formula.as_deref(), Some("A2*2"));
        assert_eq!(cells[0].text, "2");
        let only = &cells[1];
        assert_eq!((only.row, only.col), (1, 1));
        assert_eq!(
            (only.kind, only.text.as_str()),
            (TrackerCellKind::String, "")
        );
        assert_eq!(only.formula.as_deref(), Some("B1+1"));
    }
}
