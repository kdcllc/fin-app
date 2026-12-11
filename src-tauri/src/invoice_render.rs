//! Invoice rendering (PDF and xlsx) from a fully resolved `InvoiceRenderSpec`.
//!
//! The IPC types and renderer signatures are frozen by task 01. Money is integer cents, rates are basis points, quantities are thousandths.

use printpdf::{
    BuiltinFont, Mm, Op, PdfDocument, PdfFontHandle, PdfPage, PdfSaveOptions, Point, Pt, RawImage,
    TextItem, XObjectTransform,
};
use rust_xlsxwriter::{
    DocProperties, ExcelDateTime, Format, FormatAlign, Formula, Image, Workbook,
};
use serde::{Deserialize, Serialize};
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum InvoiceTitle {
    #[serde(rename = "Invoice")]
    Invoice,
    #[serde(rename = "Credit Note")]
    CreditNote,
    #[serde(rename = "Estimate")]
    Estimate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RenderLineKind {
    Hourly,
    Item,
    Expense,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderBusiness {
    pub name: String,
    pub address_lines: Vec<String>,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub website: Option<String>,
    pub tax_id: Option<String>,
    pub slogan: Option<String>,
    pub logo_png_base64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderCustomer {
    pub name: String,
    pub company: Option<String>,
    pub address_lines: Vec<String>,
    pub emails: Vec<String>,
    pub phone: Option<String>,
    pub external_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderLine {
    pub kind: RenderLineKind,
    pub date: Option<String>,
    pub description: String,
    pub quantity_milli: i64,
    pub unit_price_cents: i64,
    pub amount_cents: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderCustomField {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvoiceRenderSpec {
    pub title: InvoiceTitle,
    pub currency: String,
    pub business: RenderBusiness,
    pub number: Option<String>,
    pub issue_date: Option<String>,
    pub due_date: Option<String>,
    pub customer: RenderCustomer,
    pub period_start: Option<String>,
    pub period_end: Option<String>,
    pub hourly_rate_cents: Option<i64>,
    pub lines: Vec<RenderLine>,
    pub custom_fields: Vec<RenderCustomField>,
    pub subtotal_cents: i64,
    pub discount_cents: i64,
    pub discount_label: Option<String>,
    pub tax_rate_bp: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
    pub paid_cents: i64,
    pub balance_cents: i64,
    pub payment_instructions: Option<String>,
    pub remit_to: Option<String>,
    pub notes: Option<String>,
    pub terms_text: Option<String>,
    pub thank_you_message: Option<String>,
}

/// Renderer failures.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderError {
    InvalidLogo,
    Pdf(String),
    Xlsx(String),
}

impl fmt::Display for RenderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RenderError::InvalidLogo => write!(f, "invalid logo image"),
            RenderError::Pdf(m) => write!(f, "pdf render failed: {m}"),
            RenderError::Xlsx(m) => write!(f, "xlsx render failed: {m}"),
        }
    }
}

impl std::error::Error for RenderError {}

// ---------------------------------------------------------------- money formatting

fn group_thousands(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

fn currency_prefix(currency: &str) -> String {
    if currency.eq_ignore_ascii_case("USD") || currency.is_empty() {
        "$".to_string()
    } else {
        format!("{} ", currency.to_ascii_uppercase())
    }
}

/// `$1,234.56`, `-$5.00`, `EUR 1,234.56` — integer arithmetic only.
pub(crate) fn format_money(cents: i64, currency: &str) -> String {
    let abs = cents.unsigned_abs();
    let sign = if cents < 0 { "-" } else { "" };
    format!(
        "{sign}{}{}.{:02}",
        currency_prefix(currency),
        group_thousands(abs / 100),
        abs % 100
    )
}

/// Plain decimal text (`-12.30`) used for formula literals and cached results.
fn plain_decimal(cents: i64) -> String {
    let abs = cents.unsigned_abs();
    let sign = if cents < 0 { "-" } else { "" };
    format!("{sign}{}.{:02}", abs / 100, abs % 100)
}

/// Basis points as a decimal fraction literal (825 -> `0.0825`).
fn bp_fraction(bp: i64) -> String {
    let abs = bp.unsigned_abs();
    let sign = if bp < 0 { "-" } else { "" };
    format!("{sign}{}.{:04}", abs / 10_000, abs % 10_000)
}

/// Quantity thousandths as text (`8.5`, `1`, `0.25`).
fn format_qty(milli: i64) -> String {
    let abs = milli.unsigned_abs();
    let sign = if milli < 0 { "-" } else { "" };
    let whole = abs / 1000;
    let frac = abs % 1000;
    if frac == 0 {
        format!("{sign}{whole}")
    } else {
        let f = format!("{frac:03}");
        format!("{sign}{whole}.{}", f.trim_end_matches('0'))
    }
}

fn format_bp(bp: i64) -> String {
    let abs = bp.unsigned_abs();
    let sign = if bp < 0 { "-" } else { "" };
    let whole = abs / 100;
    let frac = abs % 100;
    if frac == 0 {
        format!("{sign}{whole}%")
    } else {
        let f = format!("{frac:02}");
        format!("{sign}{whole}.{}%", f.trim_end_matches('0'))
    }
}

fn wrap_text(text: &str, max_chars: usize) -> Vec<String> {
    let mut out = Vec::new();
    for para in text.split('\n') {
        let mut line = String::new();
        for word in para.split_whitespace() {
            if !line.is_empty() && line.chars().count() + 1 + word.chars().count() > max_chars {
                out.push(std::mem::take(&mut line));
            }
            if !line.is_empty() {
                line.push(' ');
            }
            line.push_str(word);
        }
        out.push(line);
    }
    out
}

/// Wrap every line of a block to `width` characters; a word longer than `width` is
/// hard-split so no piece exceeds it. Each wrapped continuation is its own line.
pub(crate) fn wrap_block(lines: &[String], width: usize) -> Vec<String> {
    let width = width.max(1);
    let mut out = Vec::new();
    for line in lines {
        let prepared: Vec<String> = line
            .split('\n')
            .map(|para| {
                para.split_whitespace()
                    .flat_map(|w| {
                        let chars: Vec<char> = w.chars().collect();
                        chars
                            .chunks(width)
                            .map(|c| c.iter().collect::<String>())
                            .collect::<Vec<_>>()
                    })
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .collect();
        out.extend(wrap_text(&prepared.join("\n"), width));
    }
    out
}

pub(crate) fn non_empty(v: &Option<String>) -> Option<&str> {
    v.as_deref().map(str::trim).filter(|s| !s.is_empty())
}

fn period_text(spec: &InvoiceRenderSpec) -> Option<String> {
    match (non_empty(&spec.period_start), non_empty(&spec.period_end)) {
        (Some(a), Some(b)) => Some(format!("{a} to {b}")),
        (Some(a), None) => Some(format!("from {a}")),
        (None, Some(b)) => Some(format!("through {b}")),
        (None, None) => None,
    }
}

fn decode_logo(spec: &InvoiceRenderSpec) -> Result<Option<Vec<u8>>, RenderError> {
    match non_empty(&spec.business.logo_png_base64) {
        None => Ok(None),
        Some(b64) => {
            let bytes =
                crate::import_archive::decode_base64(b64).map_err(|_| RenderError::InvalidLogo)?;
            Ok(Some(bytes))
        }
    }
}

// ---------------------------------------------------------------- PDF

pub(crate) const PAGE_W: f32 = 215.9;
pub(crate) const PAGE_H: f32 = 279.4;
pub(crate) const LEFT: f32 = 20.0;
pub(crate) const RIGHT: f32 = PAGE_W - 20.0;
pub(crate) const TOP: f32 = PAGE_H - 18.0;
pub(crate) const BOTTOM: f32 = 22.0;
const COL_DATE: f32 = LEFT;
const COL_DESC: f32 = LEFT + 26.0;
const COL_QTY: f32 = 140.0;
pub(crate) const LINE_H: f32 = 5.0;
const MM_TO_PT: f32 = 72.0 / 25.4;
/// Characters per line in the business block (left of the title block).
pub(crate) const BIZ_WRAP: usize = 42;
/// Characters per line in the bill-to block.
pub(crate) const BILL_WRAP: usize = 70;

pub(crate) struct PdfCanvas {
    pub(crate) pages: Vec<Vec<Op>>,
    pub(crate) ops: Vec<Op>,
    pub(crate) y: f32,
}

impl PdfCanvas {
    pub(crate) fn new() -> Self {
        PdfCanvas {
            pages: Vec::new(),
            ops: Vec::new(),
            y: TOP,
        }
    }

    pub(crate) fn new_page(&mut self) {
        let done = std::mem::take(&mut self.ops);
        self.pages.push(done);
        self.y = TOP;
    }

    pub(crate) fn text_at(&mut self, text: &str, x: f32, y: f32, size: f32, bold: bool) {
        let font = if bold {
            BuiltinFont::HelveticaBold
        } else {
            BuiltinFont::Helvetica
        };
        self.ops.push(Op::StartTextSection);
        self.ops.push(Op::SetTextCursor {
            pos: Point::new(Mm(x), Mm(y)),
        });
        self.ops.push(Op::SetFont {
            font: PdfFontHandle::Builtin(font),
            size: Pt(size),
        });
        self.ops.push(Op::ShowText {
            items: vec![TextItem::Text(text.to_string())],
        });
        self.ops.push(Op::EndTextSection);
    }

    /// Right-aligned text; Helvetica width is approximated (layout geometry only).
    pub(crate) fn text_right(&mut self, text: &str, right_x: f32, y: f32, size: f32, bold: bool) {
        let width_mm = text.chars().count() as f32 * size * 0.52 * 25.4 / 72.0;
        self.text_at(text, right_x - width_mm, y, size, bold);
    }

    pub(crate) fn line(&mut self, text: &str, x: f32, size: f32, bold: bool) {
        self.text_at(text, x, self.y, size, bold);
        self.y -= LINE_H;
    }

    pub(crate) fn ensure(&mut self, needed: f32) -> bool {
        if self.y - needed < BOTTOM {
            self.new_page();
            true
        } else {
            false
        }
    }
}

fn table_header(c: &mut PdfCanvas) {
    c.text_at("Date", COL_DATE, c.y, 10.0, true);
    c.text_at("Description", COL_DESC, c.y, 10.0, true);
    c.text_at("Hours/Qty", COL_QTY, c.y, 10.0, true);
    c.text_right("Line Total", RIGHT, c.y, 10.0, true);
    c.y -= LINE_H + 1.0;
}

pub(crate) fn draw_logo(
    c: &mut PdfCanvas,
    doc: &mut PdfDocument,
    png: &[u8],
) -> Result<f32, RenderError> {
    let mut warnings = Vec::new();
    let image =
        RawImage::decode_from_bytes(png, &mut warnings).map_err(|_| RenderError::InvalidLogo)?;
    if image.width == 0 || image.height == 0 {
        return Err(RenderError::InvalidLogo);
    }
    let image_id = doc.add_image(&image);
    // Layout geometry only (mm); never money.
    let dpi = 96.0_f32;
    let w_mm = image.width as f32 / dpi * 25.4;
    let h_mm = image.height as f32 / dpi * 25.4;
    let scale = (38.1 / w_mm).min(25.4 / h_mm).min(1.0);
    let drawn_h = h_mm * scale;
    c.ops.push(Op::UseXobject {
        id: image_id,
        transform: XObjectTransform {
            translate_x: Some(Pt(LEFT * MM_TO_PT)),
            translate_y: Some(Pt((TOP - drawn_h) * MM_TO_PT)),
            scale_x: Some(scale),
            scale_y: Some(scale),
            dpi: Some(dpi),
            ..Default::default()
        },
    });
    Ok(drawn_h)
}

pub(crate) fn render_invoice_pdf(spec: &InvoiceRenderSpec) -> Result<Vec<u8>, RenderError> {
    let logo = decode_logo(spec)?;
    let cur = spec.currency.as_str();
    let title = match spec.title {
        InvoiceTitle::Invoice => "Invoice",
        InvoiceTitle::CreditNote => "Credit Note",
        InvoiceTitle::Estimate => "Estimate",
    };
    let mut doc = PdfDocument::new(&format!("{title} {}", spec.number.as_deref().unwrap_or("")));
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

    // Top-right: title / date / number / customer id.
    let mut ry = TOP;
    c.text_right(title, RIGHT, ry, 20.0, true);
    ry -= 9.0;
    let mut right_rows: Vec<String> = Vec::new();
    if let Some(d) = non_empty(&spec.issue_date) {
        right_rows.push(format!("Date: {d}"));
    }
    if let Some(n) = non_empty(&spec.number) {
        right_rows.push(format!("{title} #: {n}"));
    }
    if let Some(d) = non_empty(&spec.due_date) {
        let label = if spec.title == InvoiceTitle::Estimate {
            "Valid until"
        } else {
            "Due date"
        };
        right_rows.push(format!("{label}: {d}"));
    }
    if let Some(id) = non_empty(&spec.customer.external_id) {
        right_rows.push(format!("Customer ID: {id}"));
    }
    for r in &right_rows {
        c.text_right(r, RIGHT, ry, 10.0, false);
        ry -= LINE_H;
    }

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
    c.y -= 3.0;

    if let Some(p) = period_text(spec) {
        c.line(&format!("Period: {p}"), LEFT, 10.0, false);
    }
    if let Some(rate) = spec.hourly_rate_cents {
        c.line(
            &format!("Rate: {}/hour", format_money(rate, cur)),
            LEFT,
            10.0,
            false,
        );
    }
    c.y -= 3.0;

    // Line table.
    table_header(&mut c);
    for l in &spec.lines {
        let desc = wrap_text(&l.description, 58);
        let needed = LINE_H * desc.len() as f32;
        if c.ensure(needed + LINE_H) {
            table_header(&mut c);
        }
        let y = c.y;
        c.text_at(non_empty(&l.date).unwrap_or(""), COL_DATE, y, 9.0, false);
        c.text_at(&format_qty(l.quantity_milli), COL_QTY, y, 9.0, false);
        c.text_right(&format_money(l.amount_cents, cur), RIGHT, y, 9.0, false);
        for (i, d) in desc.iter().enumerate() {
            c.text_at(d, COL_DESC, y - LINE_H * i as f32, 9.0, false);
        }
        c.y -= needed;
    }
    c.y -= 3.0;

    // Totals.
    let mut totals: Vec<(String, String, bool)> = vec![(
        "Subtotal".into(),
        format_money(spec.subtotal_cents, cur),
        false,
    )];
    if spec.discount_cents != 0 {
        let label = non_empty(&spec.discount_label).unwrap_or("Discount");
        totals.push((
            label.to_string(),
            format_money(-spec.discount_cents, cur),
            false,
        ));
    }
    if spec.tax_rate_bp != 0 {
        totals.push((
            format!("Tax ({})", format_bp(spec.tax_rate_bp)),
            format_money(spec.tax_cents, cur),
            false,
        ));
    }
    totals.push(("Total".into(), format_money(spec.total_cents, cur), true));
    if spec.paid_cents > 0 && spec.title != InvoiceTitle::Estimate {
        totals.push(("Paid".into(), format_money(-spec.paid_cents, cur), false));
        totals.push((
            "Balance due".into(),
            format_money(spec.balance_cents, cur),
            true,
        ));
    }
    c.ensure(LINE_H * totals.len() as f32 + 2.0);
    for (label, value, bold) in &totals {
        c.text_at(label, COL_QTY - 10.0, c.y, 10.0, *bold);
        c.text_right(value, RIGHT, c.y, 10.0, *bold);
        c.y -= LINE_H;
    }
    c.y -= 4.0;

    // Footer blocks.
    let mut blocks: Vec<(Option<&str>, String)> = Vec::new();
    if let Some(p) = non_empty(&spec.payment_instructions) {
        blocks.push((Some("Payment instructions"), p.to_string()));
    }
    if let Some(r) = non_empty(&spec.remit_to) {
        blocks.push((None, format!("Make all checks payable to: {r}")));
    }
    for f in &spec.custom_fields {
        blocks.push((None, format!("{}: {}", f.label, f.value)));
    }
    if let Some(n) = non_empty(&spec.notes) {
        blocks.push((Some("Notes"), n.to_string()));
    }
    if let Some(t) = non_empty(&spec.terms_text) {
        blocks.push((Some("Terms"), t.to_string()));
    }
    if let Some(t) = non_empty(&spec.thank_you_message) {
        blocks.push((None, t.to_string()));
    }
    for (heading, text) in &blocks {
        if let Some(h) = heading {
            c.ensure(LINE_H * 2.0);
            c.line(h, LEFT, 10.0, true);
        }
        for l in wrap_text(text, 95) {
            c.ensure(LINE_H);
            c.line(&l, LEFT, 10.0, false);
        }
        c.y -= 2.0;
    }

    c.new_page();
    let pages: Vec<PdfPage> = c
        .pages
        .into_iter()
        .map(|ops| PdfPage::new(Mm(PAGE_W), Mm(PAGE_H), ops))
        .collect();
    let mut warnings = Vec::new();
    let bytes = doc
        .with_pages(pages)
        .save(&PdfSaveOptions::default(), &mut warnings);
    if bytes.is_empty() {
        return Err(RenderError::Pdf("empty output".into()));
    }
    Ok(bytes)
}

// ---------------------------------------------------------------- XLSX

fn xerr(e: rust_xlsxwriter::XlsxError) -> RenderError {
    RenderError::Xlsx(e.to_string())
}

fn parse_ymd(iso: &str) -> Option<ExcelDateTime> {
    let b = iso.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: u16 = iso.get(0..4)?.parse().ok()?;
    let m: u8 = iso.get(5..7)?.parse().ok()?;
    let d: u8 = iso.get(8..10)?.parse().ok()?;
    ExcelDateTime::from_ymd(y, m, d).ok()
}

/// The only place cents/milli become `f64`: xlsx cell values (cents -> dollars).
fn cents_cell_value(cents: i64) -> f64 {
    cents as f64 / 100.0
}

/// The only place cents/milli become `f64`: xlsx cell values (milli -> units).
fn qty_cell_value(milli: i64) -> f64 {
    milli as f64 / 1000.0
}

fn money_format(currency: &str) -> Format {
    let prefix = currency_prefix(currency);
    let pos = format!("\"{prefix}\"#,##0.00");
    Format::new().set_num_format(format!("{pos};-{pos}"))
}

fn write_formula(
    ws: &mut rust_xlsxwriter::Worksheet,
    row: u32,
    col: u16,
    formula: String,
    cents: i64,
    fmt: &Format,
) -> Result<(), RenderError> {
    let f = Formula::new(formula).set_result(plain_decimal(cents));
    ws.write_formula_with_format(row, col, f, fmt)
        .map_err(xerr)?;
    Ok(())
}

pub(crate) fn render_invoice_xlsx(spec: &InvoiceRenderSpec) -> Result<Vec<u8>, RenderError> {
    let logo = decode_logo(spec)?;
    let cur = spec.currency.as_str();
    let title = match spec.title {
        InvoiceTitle::Invoice => "Invoice",
        InvoiceTitle::CreditNote => "Credit Note",
        InvoiceTitle::Estimate => "Estimate",
    };
    let money = money_format(cur);
    let money_bold = money.clone().set_bold();
    let bold = Format::new().set_bold();
    let right = Format::new().set_align(FormatAlign::Right);
    let title_fmt = Format::new()
        .set_bold()
        .set_font_size(20)
        .set_align(FormatAlign::Right);
    let qty_fmt = Format::new().set_num_format("0.###");
    let head_fmt = Format::new()
        .set_bold()
        .set_border_bottom(rust_xlsxwriter::FormatBorder::Thin);

    let mut wb = Workbook::new();
    let created = spec
        .issue_date
        .as_deref()
        .and_then(parse_ymd)
        .or_else(|| ExcelDateTime::from_ymd(2000, 1, 1).ok())
        .ok_or_else(|| RenderError::Xlsx("cannot build creation date".into()))?;
    wb.set_properties(&DocProperties::new().set_creation_datetime(&created));
    let ws = wb.add_worksheet();
    ws.set_name(title).map_err(xerr)?;
    ws.set_column_width(0, 2).map_err(xerr)?;
    ws.set_column_width(1, 14).map_err(xerr)?;
    ws.set_column_width(2, 50).map_err(xerr)?;
    ws.set_column_width(3, 14).map_err(xerr)?;
    ws.set_column_width(4, 18).map_err(xerr)?;

    if let Some(bytes) = &logo {
        let mut img = Image::new_from_buffer(bytes).map_err(|_| RenderError::InvalidLogo)?;
        // Layout geometry only: fit within 1.5in x 1in (144 x 96 px), never upscale.
        let scale = (144.0 / img.width()).min(96.0 / img.height()).min(1.0);
        img = img.set_scale_width(scale).set_scale_height(scale);
        ws.insert_image(0, 1, &img).map_err(xerr)?;
    }

    // Right block (E column), rows 2..
    ws.write_string_with_format(1, 4, title, &title_fmt)
        .map_err(xerr)?;
    let mut right_rows: Vec<(&str, String)> = Vec::new();
    if let Some(d) = non_empty(&spec.issue_date) {
        right_rows.push(("Date", d.to_string()));
    }
    if let Some(n) = non_empty(&spec.number) {
        right_rows.push(("Number", n.to_string()));
    }
    if let Some(d) = non_empty(&spec.due_date) {
        let label = if spec.title == InvoiceTitle::Estimate {
            "Valid until"
        } else {
            "Due date"
        };
        right_rows.push((label, d.to_string()));
    }
    if let Some(id) = non_empty(&spec.customer.external_id) {
        right_rows.push(("Customer ID", id.to_string()));
    }
    for (rr, (label, value)) in (2u32..).zip(right_rows.iter()) {
        ws.write_string_with_format(rr, 3, *label, &right)
            .map_err(xerr)?;
        ws.write_string_with_format(rr, 4, value, &right)
            .map_err(xerr)?;
    }

    // Business block under the logo area.
    let mut r = 6u32;
    ws.write_string_with_format(r, 1, &spec.business.name, &bold)
        .map_err(xerr)?;
    r += 1;
    let mut biz: Vec<String> = spec.business.address_lines.clone();
    for v in [
        &spec.business.email,
        &spec.business.phone,
        &spec.business.website,
    ] {
        if let Some(t) = non_empty(v) {
            biz.push(t.to_string());
        }
    }
    if let Some(t) = non_empty(&spec.business.tax_id) {
        biz.push(format!("Tax ID: {t}"));
    }
    if let Some(t) = non_empty(&spec.business.slogan) {
        biz.push(t.to_string());
    }
    for l in &biz {
        ws.write_string(r, 1, l).map_err(xerr)?;
        r += 1;
    }
    r += 1;

    ws.write_string_with_format(r, 1, "Bill to:", &bold)
        .map_err(xerr)?;
    r += 1;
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
    for l in &bill {
        ws.write_string(r, 1, l).map_err(xerr)?;
        r += 1;
    }
    r += 1;

    if let Some(p) = period_text(spec) {
        ws.write_string(r, 1, "Period").map_err(xerr)?;
        ws.write_string(r, 2, &p).map_err(xerr)?;
        r += 1;
    }
    let mut rate_ref: Option<String> = None;
    if let Some(rate) = spec.hourly_rate_cents {
        ws.write_string(r, 1, "Rate").map_err(xerr)?;
        ws.write_number_with_format(r, 2, cents_cell_value(rate), &money)
            .map_err(xerr)?;
        rate_ref = Some(format!("$C${}", r + 1));
        r += 1;
    }
    r += 1;

    // Line table.
    let header_row = r;
    for (col, h) in ["Date", "Description", "Hours/Qty", "Line Total"]
        .iter()
        .enumerate()
    {
        ws.write_string_with_format(r, 1 + col as u16, *h, &head_fmt)
            .map_err(xerr)?;
    }
    r += 1;
    let first = r;
    for l in &spec.lines {
        let xr = r + 1;
        if let Some(d) = non_empty(&l.date) {
            ws.write_string(r, 1, d).map_err(xerr)?;
        }
        ws.write_string(r, 2, &l.description).map_err(xerr)?;
        ws.write_number_with_format(r, 3, qty_cell_value(l.quantity_milli), &qty_fmt)
            .map_err(xerr)?;
        match l.kind {
            RenderLineKind::Expense => {
                ws.write_number_with_format(r, 4, cents_cell_value(l.amount_cents), &money)
                    .map_err(xerr)?;
            }
            RenderLineKind::Hourly => {
                let factor = match (&rate_ref, spec.hourly_rate_cents) {
                    (Some(cell), Some(rate)) if rate == l.unit_price_cents => cell.clone(),
                    _ => plain_decimal(l.unit_price_cents),
                };
                write_formula(ws, r, 4, format!("=D{xr}*{factor}"), l.amount_cents, &money)?;
            }
            RenderLineKind::Item => {
                let price = plain_decimal(l.unit_price_cents);
                write_formula(ws, r, 4, format!("=D{xr}*{price}"), l.amount_cents, &money)?;
            }
        }
        r += 1;
    }
    // The 0-based index after the final line row equals that row's 1-based number. Capture it
    // before the spacer row advances `r`, so the SUM range stops at the last line row.
    let last_line_row_1based = first + spec.lines.len() as u32;
    r += 1;

    // Totals.
    let (sum_from, sum_to) = if spec.lines.is_empty() {
        (header_row + 1, header_row + 1)
    } else {
        (first + 1, last_line_row_1based)
    };
    let sub_row = r;
    ws.write_string_with_format(r, 3, "Subtotal", &right)
        .map_err(xerr)?;
    write_formula(
        ws,
        r,
        4,
        format!("=SUM(E{sum_from}:E{sum_to})"),
        spec.subtotal_cents,
        &money,
    )?;
    r += 1;
    let mut disc_row: Option<u32> = None;
    if spec.discount_cents != 0 {
        let label = non_empty(&spec.discount_label).unwrap_or("Discount");
        ws.write_string_with_format(r, 3, label, &right)
            .map_err(xerr)?;
        ws.write_number_with_format(r, 4, cents_cell_value(spec.discount_cents), &money)
            .map_err(xerr)?;
        disc_row = Some(r);
        r += 1;
    }
    let mut tax_row: Option<u32> = None;
    if spec.tax_rate_bp != 0 {
        ws.write_string_with_format(
            r,
            3,
            format!("Tax ({})", format_bp(spec.tax_rate_bp)),
            &right,
        )
        .map_err(xerr)?;
        let base = match disc_row {
            Some(d) => format!("(E{}-E{})", sub_row + 1, d + 1),
            None => format!("E{}", sub_row + 1),
        };
        write_formula(
            ws,
            r,
            4,
            format!("=ROUND({base}*{},2)", bp_fraction(spec.tax_rate_bp)),
            spec.tax_cents,
            &money,
        )?;
        tax_row = Some(r);
        r += 1;
    }
    let total_row = r;
    let mut total_formula = format!("=E{}", sub_row + 1);
    if let Some(d) = disc_row {
        total_formula.push_str(&format!("-E{}", d + 1));
    }
    if let Some(t) = tax_row {
        total_formula.push_str(&format!("+E{}", t + 1));
    }
    ws.write_string_with_format(
        r,
        3,
        "Total",
        &Format::new().set_bold().set_align(FormatAlign::Right),
    )
    .map_err(xerr)?;
    write_formula(ws, r, 4, total_formula, spec.total_cents, &money_bold)?;
    r += 1;
    if spec.paid_cents > 0 && spec.title != InvoiceTitle::Estimate {
        ws.write_string_with_format(r, 3, "Paid", &right)
            .map_err(xerr)?;
        ws.write_number_with_format(r, 4, cents_cell_value(spec.paid_cents), &money)
            .map_err(xerr)?;
        let paid_row = r;
        r += 1;
        ws.write_string_with_format(
            r,
            3,
            "Balance due",
            &Format::new().set_bold().set_align(FormatAlign::Right),
        )
        .map_err(xerr)?;
        write_formula(
            ws,
            r,
            4,
            format!("=E{}-E{}", total_row + 1, paid_row + 1),
            spec.balance_cents,
            &money_bold,
        )?;
        r += 1;
    }
    r += 1;

    // Footer.
    let put = |ws: &mut rust_xlsxwriter::Worksheet, r: &mut u32, text: &str, f: Option<&Format>| {
        for l in wrap_text(text, 95) {
            let res = match f {
                Some(f) => ws.write_string_with_format(*r, 1, &l, f).map(|_| ()),
                None => ws.write_string(*r, 1, &l).map(|_| ()),
            };
            *r += 1;
            res.map_err(xerr)?;
        }
        Ok::<(), RenderError>(())
    };
    if let Some(p) = non_empty(&spec.payment_instructions) {
        put(ws, &mut r, "Payment instructions", Some(&bold))?;
        put(ws, &mut r, p, None)?;
    }
    if let Some(p) = non_empty(&spec.remit_to) {
        put(
            ws,
            &mut r,
            &format!("Make all checks payable to: {p}"),
            None,
        )?;
    }
    for f in &spec.custom_fields {
        put(ws, &mut r, &format!("{}: {}", f.label, f.value), None)?;
    }
    if let Some(n) = non_empty(&spec.notes) {
        put(ws, &mut r, "Notes", Some(&bold))?;
        put(ws, &mut r, n, None)?;
    }
    if let Some(t) = non_empty(&spec.terms_text) {
        put(ws, &mut r, "Terms", Some(&bold))?;
        put(ws, &mut r, t, None)?;
    }
    if let Some(t) = non_empty(&spec.thank_you_message) {
        r += 1;
        put(ws, &mut r, t, Some(&bold))?;
    }

    ws.set_print_area(0, 0, r.max(1), 4).map_err(xerr)?;
    ws.set_print_fit_to_pages(1, 0);
    ws.set_paper_size(1);
    wb.save_to_buffer().map_err(xerr)
}

#[cfg(test)]
mod tests {
    use super::*;
    use calamine::{Data, Reader, Xlsx};
    use std::io::Cursor;

    const FIXTURE: &str = include_str!("../../tests/fixtures/business/render-spec.json");

    fn fixture_spec() -> InvoiceRenderSpec {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        serde_json::from_value(doc["spec"].clone()).unwrap()
    }

    /// printpdf writes text containing parentheses as a hex string, so match either form.
    fn contains(hay: &[u8], needle: &str) -> bool {
        let hex: String = needle.bytes().map(|b| format!("{b:02X}")).collect();
        let text = String::from_utf8_lossy(hay);
        text.contains(needle) || text.contains(&hex)
    }

    fn page_count(bytes: &[u8]) -> usize {
        String::from_utf8_lossy(bytes)
            .matches("/Type /Page\n")
            .count()
            .max(
                String::from_utf8_lossy(bytes)
                    .matches("/Type/Page/")
                    .count(),
            )
    }

    #[test]
    fn render_spec_fixture_round_trips() {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let part = doc["spec"].clone();
        let spec: InvoiceRenderSpec = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(serde_json::to_value(&spec).unwrap(), part);
    }

    #[test]
    fn money_formatting_cases() {
        assert_eq!(format_money(0, "USD"), "$0.00");
        assert_eq!(format_money(5, "USD"), "$0.05");
        assert_eq!(format_money(123_456_789, "USD"), "$1,234,567.89");
        assert_eq!(format_money(-500, "USD"), "-$5.00");
        assert_eq!(format_money(123_456, "EUR"), "EUR 1,234.56");
        assert!(format_money(i64::MIN, "USD").len() > 5);
    }

    #[test]
    fn pdf_contains_number_customer_and_total() {
        let bytes = render_invoice_pdf(&fixture_spec()).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert!(contains(&bytes, "20260001"));
        assert!(contains(&bytes, "Sample Customer"));
        assert!(contains(&bytes, "$733.19"));
        assert!(contains(&bytes, "Make all checks payable to"));
        assert!(contains(&bytes, "Balance due"));
        assert!(contains(&bytes, "Tax (8.25%)"));
    }

    #[test]
    fn pdf_omits_optional_rows() {
        let mut spec = fixture_spec();
        spec.tax_rate_bp = 0;
        spec.tax_cents = 0;
        spec.discount_cents = 0;
        spec.paid_cents = 0;
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(!contains(&bytes, "Tax (8.25%)"));
        assert!(!contains(&bytes, "Tax (0%)"));
        assert!(!contains(&bytes, "Loyalty discount"));
        assert!(!contains(&bytes, "Balance due"));
        assert!(!contains(&bytes, "Paid"));
    }

    #[test]
    fn pdf_paginates_sixty_lines() {
        let mut spec = fixture_spec();
        let line = spec.lines[0].clone();
        spec.lines = (0..60).map(|_| line.clone()).collect();
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(page_count(&bytes) > 1, "pages: {}", page_count(&bytes));
        let one = render_invoice_pdf(&fixture_spec()).unwrap();
        assert_eq!(page_count(&one), 1);
    }

    #[test]
    fn empty_lines_still_render() {
        let mut spec = fixture_spec();
        spec.lines.clear();
        spec.subtotal_cents = 0;
        spec.discount_cents = 0;
        spec.tax_cents = 0;
        spec.total_cents = 0;
        spec.paid_cents = 0;
        spec.balance_cents = 0;
        assert!(render_invoice_pdf(&spec).unwrap().starts_with(b"%PDF"));
        assert!(!render_invoice_xlsx(&spec).unwrap().is_empty());
    }

    #[test]
    fn invalid_logo_is_an_error() {
        let mut spec = fixture_spec();
        spec.business.logo_png_base64 = Some("AAAA".into());
        assert_eq!(render_invoice_pdf(&spec), Err(RenderError::InvalidLogo));
        assert_eq!(render_invoice_xlsx(&spec), Err(RenderError::InvalidLogo));
        spec.business.logo_png_base64 = Some("not base64 !!".into());
        assert_eq!(render_invoice_pdf(&spec), Err(RenderError::InvalidLogo));
    }

    fn open_sheet(bytes: &[u8]) -> Xlsx<Cursor<Vec<u8>>> {
        calamine::open_workbook_from_rs(Cursor::new(bytes.to_vec())).unwrap()
    }

    #[test]
    fn xlsx_reopens_with_values_and_formulas() {
        let spec = fixture_spec();
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let mut wb = open_sheet(&bytes);
        assert_eq!(wb.sheet_names(), vec!["Invoice".to_string()]);
        let range = wb.worksheet_range("Invoice").unwrap();
        let cells: Vec<&Data> = range.used_cells().map(|(_, _, d)| d).collect();
        let has_text = |t: &str| {
            cells
                .iter()
                .any(|d| matches!(d, Data::String(s) if s.contains(t)))
        };
        assert!(has_text("20260001"));
        assert!(has_text("Sample Customer"));
        assert!(has_text("Consulting"));
        assert!(has_text("Setup fee"));
        assert!(has_text("Make all checks payable to"));
        let total = cents_cell_value(spec.total_cents);
        assert!(cells
            .iter()
            .any(|d| matches!(d, Data::Float(f) if (*f - total).abs() < 1e-9)));
        let formulas = wb.worksheet_formula("Invoice").unwrap();
        let fs: Vec<String> = formulas.used_cells().map(|(_, _, f)| f.clone()).collect();
        assert!(fs.iter().any(|f| f.starts_with("SUM(E")));
        assert!(fs.iter().any(|f| f.contains("D") && f.contains("*$C$")));
        assert!(fs.len() >= 5, "{fs:?}");
    }

    #[test]
    fn xlsx_is_byte_deterministic() {
        let spec = fixture_spec();
        let first = render_invoice_xlsx(&spec).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert_eq!(first, render_invoice_xlsx(&spec).unwrap());
    }

    fn estimate_spec() -> InvoiceRenderSpec {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        serde_json::from_value(doc["estimateSpec"].clone()).unwrap()
    }

    #[test]
    fn estimate_spec_fixture_round_trips() {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let part = doc["estimateSpec"].clone();
        let spec: InvoiceRenderSpec = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(spec.title, InvoiceTitle::Estimate);
        assert_eq!(serde_json::to_value(&spec).unwrap(), part);
    }

    #[test]
    fn estimate_pdf_shows_valid_until_not_due_date() {
        let bytes = render_invoice_pdf(&estimate_spec()).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert!(contains(&bytes, "Estimate"));
        assert!(contains(&bytes, "Valid until: 2026-03-31"));
        assert!(!contains(&bytes, "Due date:"));
    }

    #[test]
    fn invoice_pdf_still_shows_due_date() {
        let bytes = render_invoice_pdf(&fixture_spec()).unwrap();
        assert!(contains(&bytes, "Due date: 2026-03-31"));
        assert!(!contains(&bytes, "Valid until"));
    }

    #[test]
    fn estimate_xlsx_uses_valid_until_label() {
        let bytes = render_invoice_xlsx(&estimate_spec()).unwrap();
        let mut wb = open_sheet(&bytes);
        let name = wb.sheet_names()[0].clone();
        let range = wb.worksheet_range(&name).unwrap();
        let has_text = |t: &str| {
            range
                .used_cells()
                .any(|(_, _, d)| matches!(d, Data::String(s) if s.contains(t)))
        };
        assert!(has_text("Valid until"));
        assert!(!has_text("Due date"));
    }

    #[test]
    fn estimate_pdf_title_number_and_no_paid_rows() {
        let mut spec = estimate_spec();
        spec.paid_cents = 5000;
        spec.balance_cents = spec.total_cents - 5000;
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(contains(&bytes, "Estimate #: "));
        assert!(contains(&bytes, spec.number.as_deref().unwrap()));
        assert!(contains(&bytes, "Valid until: 2026-03-31"));
        assert!(!contains(&bytes, "Due date"));
        assert!(!contains(&bytes, "Balance due"));
        assert!(!contains(&bytes, "Paid"));
    }

    #[test]
    fn credit_note_pdf_keeps_due_date_label() {
        let mut spec = fixture_spec();
        spec.title = InvoiceTitle::CreditNote;
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(contains(&bytes, "Due date: 2026-03-31"));
        assert!(!contains(&bytes, "Valid until"));
    }

    #[test]
    fn estimate_xlsx_sheet_and_no_paid_rows() {
        let mut spec = estimate_spec();
        spec.paid_cents = 5000;
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let mut wb = open_sheet(&bytes);
        assert_eq!(wb.sheet_names(), vec!["Estimate".to_string()]);
        let range = wb.worksheet_range("Estimate").unwrap();
        let has_text = |t: &str| {
            range
                .used_cells()
                .any(|(_, _, d)| matches!(d, Data::String(s) if s == t))
        };
        assert!(has_text("Valid until"));
        assert!(!has_text("Paid"));
        assert!(!has_text("Balance due"));
        let formulas = wb.worksheet_formula("Estimate").unwrap();
        assert!(formulas
            .used_cells()
            .any(|(_, _, f)| f.starts_with("SUM(E")));
        assert!(!has_text("Due date"));
    }

    #[test]
    fn estimate_xlsx_is_byte_deterministic() {
        let spec = estimate_spec();
        let first = render_invoice_xlsx(&spec).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        assert_eq!(first, render_invoice_xlsx(&spec).unwrap());
    }

    #[test]
    fn credit_note_xlsx_keeps_due_date_label() {
        let mut spec = fixture_spec();
        spec.title = InvoiceTitle::CreditNote;
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let mut wb = open_sheet(&bytes);
        let range = wb.worksheet_range("Credit Note").unwrap();
        assert!(range
            .used_cells()
            .any(|(_, _, d)| matches!(d, Data::String(s) if s == "Due date")));
    }

    #[test]
    fn wrap_block_wraps_and_preserves_words() {
        let words: Vec<String> = (0..40).map(|i| format!("w{i}x")).collect();
        let long = words.join(" ");
        assert!(long.len() >= 150);
        let out = wrap_block(std::slice::from_ref(&long), 42);
        assert!(out.len() > 1);
        assert!(out.iter().all(|p| p.chars().count() <= 42), "{out:?}");
        assert_eq!(out.join(" "), long);
    }

    #[test]
    fn wrap_block_hard_splits_long_words() {
        let word = "x".repeat(100);
        let out = wrap_block(std::slice::from_ref(&word), 42);
        assert!(out.iter().all(|p| p.chars().count() <= 42));
        assert_eq!(out.concat(), word);
        let multi = "é".repeat(90);
        let out = wrap_block(std::slice::from_ref(&multi), 42);
        assert_eq!(out.concat(), multi);
        assert_eq!(wrap_block(&[String::new()], 42), vec![String::new()]);
        assert!(wrap_block(&[], 42).is_empty());
    }

    #[test]
    fn long_addresses_render_and_stay_one_page() {
        let mut spec = fixture_spec();
        let long: String = (0..50)
            .map(|i| format!("wd{i}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(long.len() >= 200);
        spec.business.address_lines = vec![long.clone()];
        spec.customer.address_lines = vec![long.clone()];
        spec.customer.emails = (0..3).map(|i| format!("someone{i}@example.test")).collect();
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(bytes.starts_with(b"%PDF"));
        assert_eq!(page_count(&bytes), 1);
        // The unwrapped line is never drawn as one string; its wrapped head is.
        assert!(!contains(&bytes, &long));
        assert!(contains(
            &bytes,
            &wrap_block(std::slice::from_ref(&long), 42)[0]
        ));
    }

    fn sum_formula(spec: &InvoiceRenderSpec) -> (String, u32) {
        let bytes = render_invoice_xlsx(spec).unwrap();
        let mut wb = open_sheet(&bytes);
        let name = wb.sheet_names()[0].clone();
        let range = wb.worksheet_range(&name).unwrap();
        let header = range
            .used_cells()
            .find(|(_, _, d)| matches!(d, Data::String(s) if s == "Line Total"))
            .map(|(r, _, _)| r as u32 + range.start().unwrap().0)
            .unwrap();
        let formulas = wb.worksheet_formula(&name).unwrap();
        let f = formulas
            .used_cells()
            .map(|(_, _, f)| f.clone())
            .find(|f| f.starts_with("SUM(E"))
            .unwrap();
        (f, header)
    }

    #[test]
    fn sum_range_is_exact_for_n_lines() {
        for n in [2usize, 60] {
            let mut spec = fixture_spec();
            let line = spec.lines[0].clone();
            spec.lines = (0..n).map(|_| line.clone()).collect();
            let (f, header) = sum_formula(&spec);
            // header is 0-based; first line 1-based = header + 2.
            let first_1 = header + 2;
            assert_eq!(f, format!("SUM(E{first_1}:E{})", first_1 + n as u32 - 1));
        }
    }

    #[test]
    fn sum_range_for_empty_lines_is_single_row() {
        let mut spec = fixture_spec();
        spec.lines.clear();
        let (f, header) = sum_formula(&spec);
        assert_eq!(f, format!("SUM(E{0}:E{0})", header + 1));
    }
}
