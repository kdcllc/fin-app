//! Customer statement rendering (PDF) from a fully resolved `StatementRenderSpec`.
//!
//! Task 01 freezes the IPC types and the renderer signature. Money is integer cents.

use serde::{Deserialize, Serialize};

use printpdf::{Mm, PdfDocument, PdfPage};

use crate::invoice_render::{
    draw_logo, format_money, non_empty, pdf_save_options, wrap_block, PdfCanvas, RenderBusiness,
    RenderCustomer, RenderError, BILL_WRAP, BIZ_WRAP, BOTTOM, LEFT, LINE_H, PAGE_H, PAGE_W, RIGHT,
    TOP,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatementInvoiceRow {
    pub number: Option<String>,
    pub issue_date: Option<String>,
    pub due_date: Option<String>,
    pub total_cents: i64,
    pub paid_cents: i64,
    pub credited_cents: i64,
    pub balance_cents: i64,
    pub days_overdue: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatementAgingBucket {
    pub label: String,
    pub amount_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatementPaymentRow {
    pub paid_date: String,
    pub invoice_number: Option<String>,
    pub amount_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatementRenderSpec {
    pub currency: String,
    pub as_of: String,
    pub business: RenderBusiness,
    pub customer: RenderCustomer,
    pub open_invoices: Vec<StatementInvoiceRow>,
    pub aging: Vec<StatementAgingBucket>,
    pub recent_payments: Vec<StatementPaymentRow>,
    pub payments_since: String,
    pub total_due_cents: i64,
    pub payment_instructions: Option<String>,
    pub remit_to: Option<String>,
}

// Table column anchors (mm). Text columns are left-aligned, money columns right-aligned.
const COL_NUMBER: f32 = LEFT;
const COL_ISSUED: f32 = LEFT + 30.0;
const COL_DUE: f32 = LEFT + 56.0;
const COL_TOTAL_R: f32 = 128.0;
const COL_BALANCE_R: f32 = 156.0;
const COL_DAYS_R: f32 = RIGHT;
const AGING_COL_W: f32 = (RIGHT - LEFT) / 5.0;

fn invoice_header(c: &mut PdfCanvas) {
    let y = c.y;
    c.text_at("Invoice #", COL_NUMBER, y, 10.0, true);
    c.text_at("Issued", COL_ISSUED, y, 10.0, true);
    c.text_at("Due", COL_DUE, y, 10.0, true);
    c.text_right("Total", COL_TOTAL_R, y, 10.0, true);
    c.text_right("Balance", COL_BALANCE_R, y, 10.0, true);
    c.text_right("Days past due", COL_DAYS_R, y, 10.0, true);
    c.y -= LINE_H + 1.0;
}

fn payments_header(c: &mut PdfCanvas) {
    let y = c.y;
    c.text_at("Date", COL_NUMBER, y, 10.0, true);
    c.text_at("Invoice #", COL_ISSUED, y, 10.0, true);
    c.text_right("Amount", COL_TOTAL_R, y, 10.0, true);
    c.y -= LINE_H + 1.0;
}

/// Render a statement PDF (Letter pages, built-in Helvetica, integer-cents money).
///
/// Output is deterministic for a given spec: random image names and trailer ids are
/// normalised after saving, so the archive's content-hash dedup works across renders.
pub(crate) fn render_statement_pdf(spec: &StatementRenderSpec) -> Result<Vec<u8>, RenderError> {
    let logo = match non_empty(&spec.business.logo_png_base64) {
        None => None,
        Some(b64) => {
            Some(crate::import_archive::decode_base64(b64).map_err(|_| RenderError::InvalidLogo)?)
        }
    };
    let cur = spec.currency.as_str();
    let mut doc = PdfDocument::new(&format!("Statement {} {}", spec.customer.name, spec.as_of));
    let mut c = PdfCanvas::new();

    // Top-left: logo + business block.
    let logo_h = match &logo {
        Some(bytes) => draw_logo(&mut c, &mut doc, bytes)? + 3.0,
        None => 0.0,
    };
    let mut biz_y = TOP - logo_h;
    let mut biz_lines: Vec<(String, bool)> = vec![(spec.business.name.clone(), true)];
    biz_lines.extend(
        spec.business
            .address_lines
            .iter()
            .map(|l| (l.clone(), false)),
    );
    for v in [
        &spec.business.email,
        &spec.business.phone,
        &spec.business.website,
    ] {
        if let Some(t) = non_empty(v) {
            biz_lines.push((t.to_string(), false));
        }
    }
    if let Some(t) = non_empty(&spec.business.tax_id) {
        biz_lines.push((format!("Tax ID: {t}"), false));
    }
    if let Some(t) = non_empty(&spec.business.slogan) {
        biz_lines.push((t.to_string(), false));
    }
    for (text, bold) in &biz_lines {
        for piece in wrap_block(std::slice::from_ref(text), BIZ_WRAP) {
            c.text_at(&piece, LEFT, biz_y, 10.0, *bold);
            biz_y -= LINE_H;
        }
    }

    // Top-right: title and as-of date.
    c.text_right("Statement", RIGHT, TOP, 20.0, true);
    let as_of = format!("As of: {}", spec.as_of);
    c.text_right(&as_of, RIGHT, TOP - 9.0, 10.0, false);
    let ry = TOP - 9.0 - LINE_H;

    c.y = biz_y.min(ry) - 6.0;

    // Bill to.
    c.line("Bill to:", LEFT, 10.0, true);
    let mut bill: Vec<String> = vec![spec.customer.name.clone()];
    if let Some(co) = non_empty(&spec.customer.company) {
        bill.push(co.to_string());
    }
    bill.extend(spec.customer.address_lines.iter().cloned());
    if !spec.customer.emails.is_empty() {
        bill.push(spec.customer.emails.join(", "));
    }
    if let Some(p) = non_empty(&spec.customer.phone) {
        bill.push(p.to_string());
    }
    for l in &wrap_block(&bill, BILL_WRAP) {
        c.ensure(LINE_H);
        c.line(l, LEFT, 10.0, false);
    }
    c.y -= 4.0;

    // Open invoices.
    c.ensure(LINE_H * 3.0);
    c.line("Open invoices", LEFT, 11.0, true);
    if spec.open_invoices.is_empty() {
        c.line("No open invoices", LEFT, 10.0, false);
    } else {
        invoice_header(&mut c);
        for row in &spec.open_invoices {
            if c.ensure(LINE_H * 2.0) {
                invoice_header(&mut c);
            }
            let y = c.y;
            c.text_at(
                non_empty(&row.number).unwrap_or(""),
                COL_NUMBER,
                y,
                9.0,
                false,
            );
            c.text_at(
                non_empty(&row.issue_date).unwrap_or(""),
                COL_ISSUED,
                y,
                9.0,
                false,
            );
            c.text_at(
                non_empty(&row.due_date).unwrap_or(""),
                COL_DUE,
                y,
                9.0,
                false,
            );
            c.text_right(
                &format_money(row.total_cents, cur),
                COL_TOTAL_R,
                y,
                9.0,
                false,
            );
            c.text_right(
                &format_money(row.balance_cents, cur),
                COL_BALANCE_R,
                y,
                9.0,
                false,
            );
            c.text_right(
                &row.days_overdue.max(0).to_string(),
                COL_DAYS_R,
                y,
                9.0,
                false,
            );
            c.y -= LINE_H;
        }
    }
    c.y -= 4.0;

    // Aging summary.
    if !spec.aging.is_empty() {
        c.ensure(LINE_H * 4.0);
        c.line("Aging summary", LEFT, 11.0, true);
        let y = c.y;
        for (i, b) in spec.aging.iter().enumerate() {
            c.text_at(&b.label, LEFT + AGING_COL_W * i as f32, y, 10.0, true);
        }
        c.y -= LINE_H;
        let y = c.y;
        for (i, b) in spec.aging.iter().enumerate() {
            c.text_at(
                &format_money(b.amount_cents, cur),
                LEFT + AGING_COL_W * i as f32,
                y,
                10.0,
                false,
            );
        }
        c.y -= LINE_H + 4.0;
    }

    // Payments received.
    c.ensure(LINE_H * 4.0);
    c.line("Payments received (last 90 days)", LEFT, 11.0, true);
    if spec.recent_payments.is_empty() {
        c.line("No payments received", LEFT, 10.0, false);
    } else {
        payments_header(&mut c);
        for p in &spec.recent_payments {
            if c.ensure(LINE_H * 2.0) {
                payments_header(&mut c);
            }
            let y = c.y;
            c.text_at(&p.paid_date, COL_NUMBER, y, 9.0, false);
            c.text_at(
                non_empty(&p.invoice_number).unwrap_or(""),
                COL_ISSUED,
                y,
                9.0,
                false,
            );
            c.text_right(
                &format_money(p.amount_cents, cur),
                COL_TOTAL_R,
                y,
                9.0,
                false,
            );
            c.y -= LINE_H;
        }
    }
    c.y -= 4.0;

    // Total due.
    c.ensure(LINE_H * 2.0);
    let total = format!("Total due {}", format_money(spec.total_due_cents, cur));
    let y = c.y;
    c.text_right(&total, RIGHT, y, 12.0, true);
    c.y -= LINE_H + 4.0;

    // Footer blocks.
    let mut blocks: Vec<(Option<&str>, String)> = Vec::new();
    if let Some(p) = non_empty(&spec.payment_instructions) {
        blocks.push((Some("Payment instructions"), p.to_string()));
    }
    if let Some(r) = non_empty(&spec.remit_to) {
        blocks.push((None, format!("Make all checks payable to: {r}")));
    }
    for (heading, text) in &blocks {
        if let Some(h) = heading {
            c.ensure(LINE_H * 2.0);
            c.line(h, LEFT, 10.0, true);
        }
        for l in wrap_block(std::slice::from_ref(text), 95) {
            c.ensure(LINE_H);
            c.line(&l, LEFT, 10.0, false);
        }
        c.y -= 2.0;
    }
    debug_assert!(c.y > BOTTOM - LINE_H * 6.0);

    c.new_page();
    let pages: Vec<PdfPage> = c
        .pages
        .into_iter()
        .map(|ops| PdfPage::new(Mm(PAGE_W), Mm(PAGE_H), ops))
        .collect();
    let mut warnings = Vec::new();
    let bytes = doc
        .with_pages(pages)
        .save(&pdf_save_options(), &mut warnings);
    if bytes.is_empty() {
        return Err(RenderError::Pdf("empty output".into()));
    }
    Ok(make_deterministic(bytes))
}

/// printpdf draws randomness into the output: image XObject names (32 random letters, used
/// in the page resources and the `<name> Do` operator) and the two trailer `/ID` strings.
/// Rewrite them in place with fixed same-length values (so xref offsets stay valid) so
/// identical specs render identical bytes and the archive's content-hash dedup works.
fn make_deterministic(mut bytes: Vec<u8>) -> Vec<u8> {
    const NAME_LEN: usize = 32;
    // 1. Image names: `/<32 chars> Do`.
    let mut names: Vec<Vec<u8>> = Vec::new();
    let mut i = NAME_LEN + 1;
    while i + 3 <= bytes.len() {
        if &bytes[i..i + 3] == b" Do" && bytes[i - NAME_LEN - 1] == b'/' {
            let name = bytes[i - NAME_LEN..i].to_vec();
            if !names.contains(&name) {
                names.push(name);
            }
        }
        i += 1;
    }
    for (n, name) in names.iter().enumerate() {
        let fixed = format!("{:0>width$}", format!("Im{n}"), width = NAME_LEN).into_bytes();
        let mut at = 0;
        while at + NAME_LEN <= bytes.len() {
            if bytes[at..at + NAME_LEN] == name[..] {
                bytes[at..at + NAME_LEN].copy_from_slice(&fixed);
                at += NAME_LEN;
            } else {
                at += 1;
            }
        }
    }
    // 2. Trailer `/ID[(<32>)(<32>)]`.
    const MARK: &[u8] = b"/ID[(";
    let Some(pos) = bytes.windows(MARK.len()).rposition(|w| w == MARK) else {
        return bytes;
    };
    let start = pos + MARK.len();
    let end = start + NAME_LEN + 2 + NAME_LEN;
    if bytes.len() <= end
        || bytes[start + NAME_LEN..start + NAME_LEN + 2] != *b")("
        || bytes[end] != b')'
    {
        return bytes;
    }
    let digest = crate::import_archive::sha256_bytes(&bytes[..pos]);
    let id = digest.as_bytes();
    bytes[start..start + NAME_LEN].copy_from_slice(&id[..NAME_LEN]);
    bytes[start + NAME_LEN + 2..end].copy_from_slice(&id[..NAME_LEN]);
    bytes
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE: &str = include_str!("../../tests/fixtures/business/statement-spec.json");

    #[test]
    fn statement_spec_fixture_round_trips() {
        let part: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let spec: StatementRenderSpec = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(serde_json::to_value(&spec).unwrap(), part);
    }

    #[test]
    fn statement_spec_rejects_unknown_keys() {
        let mut part: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        part["extra"] = serde_json::json!(1);
        assert!(serde_json::from_value::<StatementRenderSpec>(part).is_err());
    }

    fn fixture_spec() -> StatementRenderSpec {
        serde_json::from_str(FIXTURE).unwrap()
    }

    /// printpdf writes text containing parentheses as a hex string, so match either form.
    fn contains(hay: &[u8], needle: &str) -> bool {
        let hex: String = needle.bytes().map(|b| format!("{b:02X}")).collect();
        let text = String::from_utf8_lossy(hay);
        text.contains(needle) || text.contains(&hex)
    }

    fn page_count(bytes: &[u8]) -> usize {
        let text = String::from_utf8_lossy(bytes);
        text.matches("/Type /Page\n")
            .count()
            .max(text.matches("/Type/Page/").count())
    }

    #[test]
    fn statement_pdf_contains_expected_text() {
        let bytes = render_statement_pdf(&fixture_spec()).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert!(contains(&bytes, "Sample Customer"));
        assert!(contains(&bytes, "As of: 2026-04-15"));
        assert!(contains(&bytes, "20260001"));
        assert!(contains(&bytes, "Total due $833.19"));
        assert!(contains(&bytes, "Payments received (last 90 days)"));
        assert!(contains(&bytes, "$633.19"));
        assert!(contains(&bytes, "61-90"));
        assert!(!contains(&bytes, "No open invoices"));
        assert_eq!(page_count(&bytes), 1);
    }

    #[test]
    fn empty_open_list_prints_no_open_invoices() {
        let mut spec = fixture_spec();
        spec.open_invoices.clear();
        spec.total_due_cents = 0;
        let bytes = render_statement_pdf(&spec).unwrap();
        assert!(contains(&bytes, "No open invoices"));
        assert!(contains(&bytes, "Total due $0.00"));
    }

    #[test]
    fn seventy_open_invoices_paginate() {
        let mut spec = fixture_spec();
        let row = spec.open_invoices[0].clone();
        spec.open_invoices = (0..70).map(|_| row.clone()).collect();
        let bytes = render_statement_pdf(&spec).unwrap();
        assert!(page_count(&bytes) > 1, "pages: {}", page_count(&bytes));
        // The table header repeats on each page.
        let text = String::from_utf8_lossy(&bytes);
        assert!(text.matches("Days past due").count() >= 2);
    }

    #[test]
    fn invalid_logo_is_an_error() {
        let mut spec = fixture_spec();
        spec.business.logo_png_base64 = Some("AAAA".into());
        assert_eq!(render_statement_pdf(&spec), Err(RenderError::InvalidLogo));
        spec.business.logo_png_base64 = Some("not base64 !!".into());
        assert_eq!(render_statement_pdf(&spec), Err(RenderError::InvalidLogo));
    }

    #[test]
    fn negative_amounts_are_formatted() {
        let mut spec = fixture_spec();
        spec.total_due_cents = -2500;
        let bytes = render_statement_pdf(&spec).unwrap();
        assert!(contains(&bytes, "Total due -$25.00"));
    }

    #[test]
    fn long_addresses_wrap() {
        let mut spec = fixture_spec();
        let long = (0..50)
            .map(|i| format!("wd{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        spec.business.address_lines = vec![long.clone()];
        spec.customer.address_lines = vec![long];
        assert!(render_statement_pdf(&spec).unwrap().starts_with(b"%PDF"));
    }

    #[test]
    fn statement_pdf_without_logo_is_byte_deterministic() {
        let mut spec = fixture_spec();
        spec.business.logo_png_base64 = None;
        let first = render_statement_pdf(&spec).unwrap();
        assert_eq!(first, render_statement_pdf(&spec).unwrap());
    }

    #[test]
    fn statement_pdf_is_byte_deterministic() {
        let spec = fixture_spec();
        let first = render_statement_pdf(&spec).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert_eq!(first, render_statement_pdf(&spec).unwrap());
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
    fn characterization_statement_pdf_page_boxes() {
        let bytes = render_statement_pdf(&fixture_spec()).unwrap();
        let boxes = media_boxes(&bytes);
        assert_eq!(boxes.len(), 1);
        assert_eq!(boxes[0].len(), 4);
        // US Letter in points (8.5 x 11 in).
        let want = [0.0_f32, 0.0, 612.0, 792.0];
        for (got, w) in boxes[0].iter().zip(want) {
            assert!((got - w).abs() < 0.05, "box {:?}", boxes[0]);
        }
    }
}
