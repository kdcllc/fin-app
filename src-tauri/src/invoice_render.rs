//! Invoice rendering (PDF and xlsx) from a fully resolved `InvoiceRenderSpec`.
//!
//! The IPC types and renderer signatures are frozen by task 01. Money is integer cents, rates are basis points, quantities are thousandths.

use printpdf::{
    BuiltinFont, Color, Line, LinePoint, Mm, Op, PaintMode, PdfDocument, PdfFontHandle, PdfPage,
    PdfSaveOptions, Point, Polygon, PolygonRing, Pt, RawImage, Rgb, TextItem, WindingOrder,
    XObject, XObjectId, XObjectTransform,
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

/// Optional document status drawn as a stamp on page 1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RenderStatus {
    Draft,
    Paid,
    Void,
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
    /// An inserted date-only day row (`blank`): only the date prints. Older specs omit it.
    #[serde(default)]
    pub blank: bool,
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
    /// Sum of every real line's quantity thousandths (`totalQuantityMilli`); older specs omit it.
    #[serde(default)]
    pub total_quantity_milli: i64,
    pub custom_fields: Vec<RenderCustomField>,
    pub subtotal_cents: i64,
    pub discount_cents: i64,
    pub discount_label: Option<String>,
    pub tax_rate_bp: i64,
    pub tax_cents: i64,
    pub total_cents: i64,
    pub paid_cents: i64,
    /// Donated services credited to the invoice (`donatedCents`); omitted from the JSON when 0
    /// so specs without donations serialize exactly as before.
    #[serde(default, skip_serializing_if = "is_zero_cents")]
    pub donated_cents: i64,
    pub balance_cents: i64,
    pub payment_instructions: Option<String>,
    pub remit_to: Option<String>,
    pub notes: Option<String>,
    pub terms_text: Option<String>,
    pub thank_you_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<RenderStatus>,
}

/// Save options shared by the three PDF renderers. printpdf 0.13 compresses content streams and
/// merges glyph runs by default; the renderers keep uncompressed streams so the output stays
/// byte-deterministic (`stabilise_trailer_id`, `make_deterministic`) and text-searchable, as it
/// was before the 0.13 bump.
pub(crate) fn pdf_save_options() -> PdfSaveOptions {
    PdfSaveOptions {
        optimize: false,
        ..PdfSaveOptions::default()
    }
}

fn is_zero_cents(cents: &i64) -> bool {
    *cents == 0
}

/// Footer line on an invoice whose whole balance was donated.
const DONATED_NO_PAYMENT: &str = "Donated services: no payment due";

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
/// Line-table column edges (mm): date, description, qty, rate, amount.
const TABLE_EDGES: [f32; 6] = [LEFT, 42.0, 120.0, 140.0, 168.0, RIGHT];
const CELL_PAD: f32 = 1.5;
/// Where the totals block labels start.
const TOTALS_X: f32 = 130.0;
/// Left edge of the meta grid (right of the bill-to block).
const META_X: f32 = 138.0;
const NAVY: (u8, u8, u8) = (0x1E, 0x3A, 0x5F);
const GRID_GREY: (u8, u8, u8) = (0x9C, 0xA3, 0xAF);
const HEADER_FILL: (u8, u8, u8) = (0xE5, 0xE7, 0xEB);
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
        self.text_font(text, x, y, size, font);
    }

    pub(crate) fn text_font(&mut self, text: &str, x: f32, y: f32, size: f32, font: BuiltinFont) {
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

    /// Right-aligned text in an arbitrary builtin font; `factor` is the average glyph width
    /// as a fraction of the font size (layout geometry only).
    fn text_right_font(
        &mut self,
        text: &str,
        right_x: f32,
        y: f32,
        size: f32,
        font: BuiltinFont,
        factor: f32,
    ) {
        let width_mm = text.chars().count() as f32 * size * factor * 25.4 / 72.0;
        self.text_font(text, right_x - width_mm, y, size, font);
    }

    /// Right-aligned Helvetica using per-glyph width classes (layout geometry only).
    fn text_right_helv(&mut self, text: &str, right_x: f32, y: f32, size: f32, bold: bool) {
        let em: f32 = text.chars().map(helv_width).sum::<f32>() * if bold { 1.07 } else { 1.0 };
        let width_mm = em * size * 25.4 / 72.0;
        self.text_at(text, right_x - width_mm, y, size, bold);
    }

    fn hline(&mut self, x0: f32, x1: f32, y: f32, thickness_pt: f32, col: (u8, u8, u8)) {
        self.segment(x0, y, x1, y, thickness_pt, col);
    }

    fn segment(
        &mut self,
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        thickness_pt: f32,
        col: (u8, u8, u8),
    ) {
        self.ops.push(Op::SaveGraphicsState);
        self.ops.push(Op::SetOutlineColor { col: rgb(col) });
        self.ops.push(Op::SetOutlineThickness {
            pt: Pt(thickness_pt),
        });
        self.ops.push(Op::DrawLine {
            line: Line {
                points: vec![lp(x0, y0, false), lp(x1, y1, false)],
                is_closed: false,
            },
        });
        self.ops.push(Op::RestoreGraphicsState);
    }

    fn fill_rect(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, col: (u8, u8, u8)) {
        self.ops.push(Op::SaveGraphicsState);
        self.ops.push(Op::SetFillColor { col: rgb(col) });
        self.ops.push(Op::DrawPolygon {
            polygon: Polygon {
                rings: vec![PolygonRing {
                    points: vec![
                        lp(x0, y0, false),
                        lp(x1, y0, false),
                        lp(x1, y1, false),
                        lp(x0, y1, false),
                    ],
                }],
                mode: PaintMode::Fill,
                winding_order: WindingOrder::NonZero,
            },
        });
        self.ops.push(Op::RestoreGraphicsState);
    }

    fn stroke_rect(
        &mut self,
        x0: f32,
        y0: f32,
        x1: f32,
        y1: f32,
        thickness_pt: f32,
        col: (u8, u8, u8),
    ) {
        self.ops.push(Op::SaveGraphicsState);
        self.ops.push(Op::SetOutlineColor { col: rgb(col) });
        self.ops.push(Op::SetOutlineThickness {
            pt: Pt(thickness_pt),
        });
        self.ops.push(Op::DrawLine {
            line: Line {
                points: vec![
                    lp(x0, y0, false),
                    lp(x1, y0, false),
                    lp(x1, y1, false),
                    lp(x0, y1, false),
                ],
                is_closed: true,
            },
        });
        self.ops.push(Op::RestoreGraphicsState);
    }

    /// Outlined rounded box with centred bold text (the status stamp).
    fn stamp(&mut self, text: &str, x0: f32, y0: f32, x1: f32, y1: f32, col: (u8, u8, u8)) {
        const K: f32 = 0.5523;
        let r = 3.0_f32;
        let k = r * K;
        let pts = vec![
            lp(x0 + r, y0, false),
            lp(x1 - r, y0, false),
            lp(x1 - r + k, y0, true),
            lp(x1, y0 + r - k, true),
            lp(x1, y0 + r, false),
            lp(x1, y1 - r, false),
            lp(x1, y1 - r + k, true),
            lp(x1 - r + k, y1, true),
            lp(x1 - r, y1, false),
            lp(x0 + r, y1, false),
            lp(x0 + r - k, y1, true),
            lp(x0, y1 - r + k, true),
            lp(x0, y1 - r, false),
            lp(x0, y0 + r, false),
            lp(x0, y0 + r - k, true),
            lp(x0 + r - k, y0, true),
        ];
        self.ops.push(Op::SaveGraphicsState);
        self.ops.push(Op::SetOutlineColor { col: rgb(col) });
        self.ops.push(Op::SetOutlineThickness { pt: Pt(1.6) });
        self.ops.push(Op::DrawLine {
            line: Line {
                points: pts,
                is_closed: true,
            },
        });
        self.ops.push(Op::SetFillColor { col: rgb(col) });
        let size = 20.0_f32;
        let text_w = text.chars().count() as f32 * size * 0.62 * 25.4 / 72.0;
        let tx = (x0 + x1) / 2.0 - text_w / 2.0;
        let ty = (y0 + y1) / 2.0 - size * 0.35 * 25.4 / 72.0;
        self.text_font(text, tx, ty, size, BuiltinFont::HelveticaBold);
        self.ops.push(Op::RestoreGraphicsState);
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

/// Approximate Helvetica advance width in em for one glyph.
fn helv_width(ch: char) -> f32 {
    match ch {
        '0'..='9' | '$' | '#' | '_' => 0.556,
        ' ' | '.' | ',' | ':' | ';' | '/' | '!' | '|' | 'f' | 't' | 'I' => 0.278,
        'i' | 'j' | 'l' => 0.222,
        'r' | '-' | '(' | ')' | '[' | ']' => 0.333,
        'm' => 0.833,
        'w' => 0.722,
        'M' => 0.833,
        'W' => 0.944,
        '@' => 1.015,
        '%' => 0.889,
        'A'..='Z' => 0.68,
        _ => 0.5,
    }
}

fn rgb(c: (u8, u8, u8)) -> Color {
    Color::Rgb(Rgb::new(
        f32::from(c.0) / 255.0,
        f32::from(c.1) / 255.0,
        f32::from(c.2) / 255.0,
        None,
    ))
}

fn lp(x: f32, y: f32, bezier: bool) -> LinePoint {
    LinePoint {
        p: Point::new(Mm(x), Mm(y)),
        bezier,
    }
}

const HEADER_H: f32 = 7.0;
/// Height of the Total qty row under the line table.
const QTY_ROW_H: f32 = LINE_H - 0.6;
/// Drop from the Total qty row's top border to its text baseline.
const QTY_TEXT_DROP: f32 = 3.4;
/// Clearance from the Total qty row's bottom border to the first totals baseline: the row's
/// grid line spans the full width, so a smaller gap strikes through "Subtotal".
const TOTALS_GAP: f32 = 3.0;

/// Shaded, bordered header row of the line table; advances `c.y` past it.
fn table_header(c: &mut PdfCanvas) {
    let top = c.y;
    let bot = top - HEADER_H;
    c.fill_rect(LEFT, bot, RIGHT, top, HEADER_FILL);
    c.stroke_rect(LEFT, bot, RIGHT, top, 0.5, GRID_GREY);
    for x in &TABLE_EDGES[1..5] {
        c.segment(*x, bot, *x, top, 0.5, GRID_GREY);
    }
    let y = bot + 2.3;
    c.text_at("Date", TABLE_EDGES[0] + CELL_PAD, y, 9.0, true);
    c.text_at("Description", TABLE_EDGES[1] + CELL_PAD, y, 9.0, true);
    c.text_right_helv("Qty", TABLE_EDGES[3] - CELL_PAD, y, 9.0, true);
    c.text_right_helv("Rate", TABLE_EDGES[4] - CELL_PAD, y, 9.0, true);
    c.text_right_helv("Amount", TABLE_EDGES[5] - CELL_PAD, y, 9.0, true);
    c.y = bot;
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
    // Fixed id (not `add_image`'s random one) so identical specs give identical bytes.
    let image_id = XObjectId("FinAppLogo".to_string());
    doc.resources
        .xobjects
        .map
        .insert(image_id.clone(), XObject::Image(image.clone()));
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
    let is_estimate = spec.title == InvoiceTitle::Estimate;
    let mut doc = PdfDocument::new(&format!("{title} {}", spec.number.as_deref().unwrap_or("")));
    let mut c = PdfCanvas::new();

    // Letterhead: logo left, business block right-aligned, navy rule below.
    let logo_h = match &logo {
        Some(bytes) => draw_logo(&mut c, &mut doc, bytes)?,
        None => 0.0,
    };
    let mut by = TOP - 4.0;
    for piece in wrap_block(std::slice::from_ref(&spec.business.name), 40) {
        c.text_right_font(&piece, RIGHT, by, 16.0, BuiltinFont::TimesBold, 0.54);
        by -= 6.5;
    }
    let mut biz_lines: Vec<String> = spec.business.address_lines.clone();
    for v in [
        &spec.business.email,
        &spec.business.phone,
        &spec.business.website,
    ] {
        if let Some(t) = non_empty(v) {
            biz_lines.push(t.to_string());
        }
    }
    if let Some(t) = non_empty(&spec.business.tax_id) {
        biz_lines.push(format!("Tax ID: {t}"));
    }
    if let Some(t) = non_empty(&spec.business.slogan) {
        biz_lines.push(t.to_string());
    }
    for piece in wrap_block(&biz_lines, BIZ_WRAP) {
        c.text_right_helv(&piece, RIGHT, by, 9.0, false);
        by -= LINE_H - 1.0;
    }
    let rule_y = (TOP - logo_h).min(by) - 1.0;
    c.hline(LEFT, RIGHT, rule_y, 1.4, NAVY);

    // Title (left) and status stamp (right, page 1 only).
    let title_y = rule_y - 11.0;
    c.text_font(
        &title.to_uppercase(),
        LEFT,
        title_y,
        26.0,
        BuiltinFont::TimesBold,
    );
    if let Some(status) = spec.status {
        let (text, col) = match status {
            RenderStatus::Draft => ("DRAFT", (0x6B, 0x72, 0x80)),
            RenderStatus::Paid => ("PAID", (0x05, 0x96, 0x69)),
            RenderStatus::Void => ("VOID", (0xDC, 0x26, 0x26)),
        };
        c.stamp(text, RIGHT - 38.0, title_y - 3.0, RIGHT, title_y + 9.0, col);
    }
    let grid_top = title_y - 9.0;

    // Bill to (left).
    let mut ly = grid_top;
    c.text_font("Bill to", LEFT, ly, 11.0, BuiltinFont::TimesBold);
    ly -= LINE_H;
    let mut first = true;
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
    for l in &wrap_block(&bill, BILL_WRAP.min(58)) {
        if first {
            c.text_font(l, LEFT, ly, 12.0, BuiltinFont::TimesRoman);
            first = false;
        } else {
            c.text_at(l, LEFT, ly, 10.0, false);
        }
        ly -= LINE_H;
    }

    // Meta grid (right).
    let mut meta: Vec<String> = Vec::new();
    if let Some(n) = non_empty(&spec.number) {
        meta.push(format!("{title} #: {n}"));
    }
    if let Some(d) = non_empty(&spec.issue_date) {
        meta.push(format!("Issue date: {d}"));
    }
    if let Some(d) = non_empty(&spec.due_date) {
        let label = if is_estimate {
            "Valid until"
        } else {
            "Due date"
        };
        meta.push(format!("{label}: {d}"));
    }
    if let Some(p) = period_text(spec) {
        meta.push(format!("Period: {p}"));
    }
    if let Some(rate) = spec.hourly_rate_cents {
        meta.push(format!("Rate: {}/hour", format_money(rate, cur)));
    }
    if let Some(id) = non_empty(&spec.customer.external_id) {
        meta.push(format!("Customer ID: {id}"));
    }
    // Short single-line terms live in the grid; longer terms stay in the footer.
    let terms_in_grid = non_empty(&spec.terms_text)
        .filter(|t| t.chars().count() <= 40 && !t.contains('\n'))
        .map(str::to_string);
    if let Some(t) = &terms_in_grid {
        meta.push(format!("Terms: {t}"));
    }
    let mut my = grid_top;
    for m in &meta {
        for (i, piece) in wrap_block(std::slice::from_ref(m), 35).iter().enumerate() {
            let x = if i == 0 { META_X } else { META_X + 3.0 };
            c.text_at(piece, x, my, 9.0, false);
            my -= LINE_H - 0.4;
        }
    }
    c.y = ly.min(my) - 2.0;

    // Line table.
    table_header(&mut c);
    for l in &spec.lines {
        let desc = wrap_text(&l.description, 44);
        let row_h = LINE_H * desc.len() as f32 + 2.0;
        if c.ensure(row_h) {
            table_header(&mut c);
        }
        let top = c.y;
        let bot = top - row_h;
        c.stroke_rect(LEFT, bot, RIGHT, top, 0.5, GRID_GREY);
        for x in &TABLE_EDGES[1..5] {
            c.segment(*x, bot, *x, top, 0.5, GRID_GREY);
        }
        let y = top - 4.0;
        c.text_at(
            non_empty(&l.date).unwrap_or(""),
            TABLE_EDGES[0] + CELL_PAD,
            y,
            9.0,
            false,
        );
        for (i, d) in desc.iter().enumerate() {
            c.text_at(
                d,
                TABLE_EDGES[1] + CELL_PAD,
                y - LINE_H * i as f32,
                9.0,
                false,
            );
        }
        if !l.blank {
            c.text_right_helv(
                &format_qty(l.quantity_milli),
                TABLE_EDGES[3] - CELL_PAD,
                y,
                9.0,
                false,
            );
            c.text_right_helv(
                &format_money(l.unit_price_cents, cur),
                TABLE_EDGES[4] - CELL_PAD,
                y,
                9.0,
                false,
            );
            c.text_right_helv(
                &format_money(l.amount_cents, cur),
                TABLE_EDGES[5] - CELL_PAD,
                y,
                9.0,
                false,
            );
        }
        c.y = bot;
    }
    // Total quantity row under the lines.
    {
        let row_h = QTY_ROW_H;
        if c.ensure(row_h) {
            table_header(&mut c);
        }
        let top = c.y;
        let bot = top - row_h;
        c.stroke_rect(LEFT, bot, RIGHT, top, 0.5, GRID_GREY);
        let y = top - QTY_TEXT_DROP;
        c.text_at("Total qty", TABLE_EDGES[1] + CELL_PAD, y, 9.0, true);
        c.text_right_helv(
            &format_qty(spec.total_quantity_milli),
            TABLE_EDGES[3] - CELL_PAD,
            y,
            9.0,
            true,
        );
        c.y = bot;
    }
    c.y -= TOTALS_GAP;

    // Totals: right-aligned block, double rule, bold final row.
    let mut totals: Vec<(String, String)> =
        vec![("Subtotal".into(), format_money(spec.subtotal_cents, cur))];
    if spec.discount_cents != 0 {
        let label = non_empty(&spec.discount_label).unwrap_or("Discount");
        totals.push((label.to_string(), format_money(-spec.discount_cents, cur)));
    }
    if spec.tax_rate_bp != 0 {
        totals.push((
            format!("Tax ({})", format_bp(spec.tax_rate_bp)),
            format_money(spec.tax_cents, cur),
        ));
    }
    let has_paid = spec.paid_cents > 0 && !is_estimate;
    let has_donated = spec.donated_cents > 0 && !is_estimate;
    if has_paid || has_donated {
        totals.push(("Total".into(), format_money(spec.total_cents, cur)));
    }
    if has_paid {
        totals.push(("Paid".into(), format_money(-spec.paid_cents, cur)));
    }
    if has_donated {
        totals.push(("Donated".into(), format_money(-spec.donated_cents, cur)));
    }
    let (final_label, final_cents) = if is_estimate {
        ("Total", spec.total_cents)
    } else if has_paid || has_donated {
        ("Amount due", spec.balance_cents)
    } else {
        ("Amount due", spec.total_cents)
    };
    c.ensure(LINE_H * totals.len() as f32 + 14.0);
    for (label, value) in &totals {
        c.text_at(label, TOTALS_X, c.y, 10.0, false);
        c.text_right_helv(value, RIGHT, c.y, 10.0, false);
        c.y -= LINE_H;
    }
    c.y += LINE_H - 2.0;
    c.hline(TOTALS_X, RIGHT, c.y, 0.6, NAVY);
    c.hline(TOTALS_X, RIGHT, c.y - 0.9, 0.6, NAVY);
    c.y -= 6.5;
    c.text_at(final_label, TOTALS_X, c.y, 12.0, true);
    c.text_right_helv(&format_money(final_cents, cur), RIGHT, c.y, 12.0, true);
    c.y -= 5.0;

    // Footer sections.
    let mut blocks: Vec<(Option<&str>, String, bool)> = Vec::new();
    if has_donated && spec.balance_cents == 0 {
        blocks.push((None, DONATED_NO_PAYMENT.to_string(), false));
    }
    if let Some(p) = non_empty(&spec.payment_instructions) {
        blocks.push((Some("Payment instructions"), p.to_string(), false));
    }
    if let Some(r) = non_empty(&spec.remit_to) {
        blocks.push((
            Some("Remit to"),
            format!("Make all checks payable to: {r}"),
            false,
        ));
    }
    for f in &spec.custom_fields {
        blocks.push((None, format!("{}: {}", f.label, f.value), false));
    }
    if let Some(n) = non_empty(&spec.notes) {
        blocks.push((Some("Notes"), n.to_string(), false));
    }
    if terms_in_grid.is_none() {
        if let Some(t) = non_empty(&spec.terms_text) {
            blocks.push((Some("Terms"), t.to_string(), false));
        }
    }
    if let Some(t) = non_empty(&spec.thank_you_message) {
        blocks.push((None, t.to_string(), true));
    }
    for (heading, text, serif) in &blocks {
        if let Some(h) = heading {
            c.ensure(LINE_H * 2.0);
            c.text_font(h, LEFT, c.y, 11.0, BuiltinFont::TimesBold);
            c.y -= LINE_H;
        }
        for l in wrap_text(text, 95) {
            c.ensure(LINE_H);
            if *serif {
                c.text_font(&l, LEFT, c.y, 11.0, BuiltinFont::TimesRoman);
                c.y -= LINE_H;
            } else {
                c.line(&l, LEFT, 10.0, false);
            }
        }
        c.y -= 1.0;
    }

    c.new_page();
    let total_pages = c.pages.len();
    for (i, ops) in c.pages.iter_mut().enumerate() {
        let label = format!("Page {} of {}", i + 1, total_pages);
        let x = PAGE_W / 2.0 - label.len() as f32 * 9.0 * 0.52 * 25.4 / 72.0 / 2.0;
        ops.push(Op::StartTextSection);
        ops.push(Op::SetTextCursor {
            pos: Point::new(Mm(x), Mm(12.0)),
        });
        ops.push(Op::SetFont {
            font: PdfFontHandle::Builtin(BuiltinFont::Helvetica),
            size: Pt(9.0),
        });
        ops.push(Op::ShowText {
            items: vec![TextItem::Text(label)],
        });
        ops.push(Op::EndTextSection);
    }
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
    Ok(stabilise_trailer_id(bytes))
}

/// printpdf writes a random 2 x 32 byte `/ID` into the trailer. Replace both with a digest of
/// the rest of the file (same length, so every xref offset stays valid) so identical specs give
/// identical bytes.
fn stabilise_trailer_id(mut bytes: Vec<u8>) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    const TAG: &[u8] = b"/ID[(";
    let Some(pos) = bytes.windows(TAG.len()).rposition(|w| w == TAG) else {
        return bytes;
    };
    let first = pos + TAG.len();
    let second = first + 32 + 2;
    if second + 32 > bytes.len() || &bytes[first + 32..second] != b")(" {
        return bytes;
    }
    bytes[first..first + 32].fill(b'0');
    bytes[second..second + 32].fill(b'0');
    let digest = Sha256::digest(&bytes);
    let hex: String = digest[..16].iter().map(|b| format!("{b:02x}")).collect();
    bytes[first..first + 32].copy_from_slice(hex.as_bytes());
    bytes[second..second + 32].copy_from_slice(hex.as_bytes());
    bytes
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
        if l.blank {
            r += 1;
            continue;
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
    // Total quantity row directly under the lines (also the spacer row before the totals).
    ws.write_string(r, 2, "Total qty").map_err(xerr)?;
    ws.write_number_with_format(r, 3, qty_cell_value(spec.total_quantity_milli), &qty_fmt)
        .map_err(xerr)?;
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
    let xlsx_paid = spec.paid_cents > 0 && spec.title != InvoiceTitle::Estimate;
    let xlsx_donated = spec.donated_cents > 0 && spec.title != InvoiceTitle::Estimate;
    if xlsx_paid || xlsx_donated {
        let mut balance_formula = format!("=E{}", total_row + 1);
        if xlsx_paid {
            ws.write_string_with_format(r, 3, "Paid", &right)
                .map_err(xerr)?;
            ws.write_number_with_format(r, 4, cents_cell_value(spec.paid_cents), &money)
                .map_err(xerr)?;
            balance_formula.push_str(&format!("-E{}", r + 1));
            r += 1;
        }
        if xlsx_donated {
            ws.write_string_with_format(r, 3, "Donated", &right)
                .map_err(xerr)?;
            ws.write_number_with_format(r, 4, cents_cell_value(spec.donated_cents), &money)
                .map_err(xerr)?;
            balance_formula.push_str(&format!("-E{}", r + 1));
            r += 1;
        }
        ws.write_string_with_format(
            r,
            3,
            "Balance due",
            &Format::new().set_bold().set_align(FormatAlign::Right),
        )
        .map_err(xerr)?;
        write_formula(ws, r, 4, balance_formula, spec.balance_cents, &money_bold)?;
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
    if xlsx_donated && spec.balance_cents == 0 {
        put(ws, &mut r, DONATED_NO_PAYMENT, Some(&bold))?;
    }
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
        assert!(contains(&bytes, "Amount due"));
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
        assert!(!contains(&bytes, "Amount due"));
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

    #[test]
    fn long_business_name_is_wrapped_not_drawn_as_one_string() {
        let mut spec = fixture_spec();
        let name: String = (0..14)
            .map(|i| format!("Name{i:02}"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(name.chars().count() >= 70);
        spec.business.name = name.clone();
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(!contains(&bytes, &name));
        let pieces = wrap_block(std::slice::from_ref(&name), 40);
        assert!(pieces.len() > 1);
        assert!(contains(&bytes, &pieces[0]));
        assert!(contains(&bytes, pieces.last().unwrap()));
        assert_eq!(page_count(&bytes), 1);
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

    fn blank_day_spec() -> InvoiceRenderSpec {
        let mut spec = fixture_spec();
        let blank = RenderLine {
            kind: RenderLineKind::Hourly,
            date: Some("2026-02-12".into()),
            description: String::new(),
            quantity_milli: 777,
            unit_price_cents: 4242,
            amount_cents: 4243,
            blank: true,
        };
        spec.lines.insert(1, blank);
        spec.total_quantity_milli = 9500;
        spec
    }

    #[test]
    fn spec_without_blank_or_total_quantity_still_parses() {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let mut part = doc["spec"].clone();
        part.as_object_mut().unwrap().remove("totalQuantityMilli");
        for line in part["lines"].as_array_mut().unwrap() {
            line.as_object_mut().unwrap().remove("blank");
        }
        let spec: InvoiceRenderSpec = serde_json::from_value(part).unwrap();
        assert_eq!(spec.total_quantity_milli, 0);
        assert!(spec.lines.iter().all(|l| !l.blank));
    }

    #[test]
    fn pdf_shows_total_quantity_row_and_blank_day_date() {
        let spec = blank_day_spec();
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(contains(&bytes, "Total qty"));
        assert!(contains(&bytes, "9.5"));
        assert!(contains(&bytes, "2026-02-12"));
        // Sentinel values on the blank line must not print.
        assert!(!contains(&bytes, "0.777"));
        assert!(!contains(&bytes, "42.42"));
        assert!(!contains(&bytes, "42.43"));
    }

    /// Baseline y (mm) of the first `(text) Tj` in an uncompressed PDF, from its `x y Td`.
    fn text_baseline_mm(bytes: &[u8], text: &str) -> f32 {
        let s = String::from_utf8_lossy(bytes);
        let at = s.find(&format!("({text}) Tj")).expect(text);
        let td = s[..at].rfind(" Td").unwrap();
        let line = s[..td].rsplit('\n').next().unwrap();
        let y_pt: f32 = line.split_whitespace().nth(1).unwrap().parse().unwrap();
        y_pt / MM_TO_PT
    }

    #[test]
    fn invoice_totals_clear_the_total_qty_row() {
        let mut long = fixture_spec();
        long.customer.emails = (0..3).map(|i| format!("someone{i}@example.test")).collect();
        for spec in [
            fixture_spec(),
            blank_day_spec(),
            paid_spec(),
            estimate_spec(),
            long,
        ] {
            let bytes = render_invoice_pdf(&spec).unwrap();
            let qty_y = text_baseline_mm(&bytes, "Total qty");
            let row_bottom = qty_y - (QTY_ROW_H - QTY_TEXT_DROP);
            let subtotal_y = text_baseline_mm(&bytes, "Subtotal");
            assert!(
                row_bottom - subtotal_y >= 3.0 - 0.01,
                "Subtotal baseline only {:.2} mm below the Total qty row",
                row_bottom - subtotal_y
            );
        }
    }

    #[test]
    fn xlsx_blank_rows_are_empty_and_total_qty_row_exists() {
        let spec = blank_day_spec();
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let mut wb = open_sheet(&bytes);
        let range = wb.worksheet_range("Invoice").unwrap();
        let (r0, c0) = range.start().unwrap();
        let cell = |r: u32, c: u32| range.get_value((r, c)).cloned();
        let (date_row, _, _) = range
            .used_cells()
            .find(|(_, _, d)| matches!(d, Data::String(s) if s == "2026-02-12"))
            .unwrap();
        let row = date_row as u32 + r0;
        for col in [2u32, 3, 4] {
            assert!(
                matches!(cell(row, col), None | Some(Data::Empty)),
                "col {col}: {:?}",
                cell(row, col)
            );
        }
        let (tr, tc, _) = range
            .used_cells()
            .find(|(_, _, d)| matches!(d, Data::String(s) if s == "Total qty"))
            .unwrap();
        let total = range
            .get_value((tr as u32 + r0, tc as u32 + c0 + 1))
            .cloned();
        assert!(
            matches!(total, Some(Data::Float(f)) if (f - 9.5).abs() < 1e-9),
            "{total:?}"
        );
    }

    const FIXTURE_PAID: &str = include_str!("../../tests/fixtures/business/render-spec-paid.json");

    fn paid_spec() -> InvoiceRenderSpec {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE_PAID).unwrap();
        serde_json::from_value(doc["spec"].clone()).unwrap()
    }

    fn count(hay: &[u8], needle: &str) -> usize {
        String::from_utf8_lossy(hay).matches(needle).count()
    }

    fn sixty_line_spec() -> InvoiceRenderSpec {
        let mut spec = fixture_spec();
        let line = spec.lines[0].clone();
        spec.lines = (0..60).map(|_| line.clone()).collect();
        spec
    }

    #[test]
    fn paid_fixture_round_trips_with_status() {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE_PAID).unwrap();
        let part = doc["spec"].clone();
        let spec: InvoiceRenderSpec = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(spec.status, Some(RenderStatus::Paid));
        assert_eq!(serde_json::to_value(&spec).unwrap()["status"], "paid");
        // The legacy fixture has no status and still deserializes.
        assert_eq!(fixture_spec().status, None);
    }

    #[test]
    fn status_stamp_text_appears_per_status_and_is_absent_without() {
        let none = render_invoice_pdf(&fixture_spec()).unwrap();
        for stamp in ["DRAFT", "PAID", "VOID"] {
            assert!(!contains(&none, stamp), "{stamp} without status");
        }
        for (status, stamp) in [
            (RenderStatus::Paid, "PAID"),
            (RenderStatus::Void, "VOID"),
            (RenderStatus::Draft, "DRAFT"),
        ] {
            let mut spec = fixture_spec();
            spec.status = Some(status);
            let bytes = render_invoice_pdf(&spec).unwrap();
            assert!(contains(&bytes, stamp), "{stamp} missing");
            for other in ["DRAFT", "PAID", "VOID"] {
                if other != stamp {
                    assert!(!contains(&bytes, other), "{other} leaked into {stamp}");
                }
            }
        }
    }

    #[test]
    fn status_stamp_is_on_first_page_only() {
        let mut spec = sixty_line_spec();
        spec.status = Some(RenderStatus::Paid);
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert_eq!(count(&bytes, "(PAID)"), 1, "stamp text drawn once");
    }

    #[test]
    fn pdf_shows_page_x_of_y_on_every_page() {
        let one = render_invoice_pdf(&fixture_spec()).unwrap();
        assert!(contains(&one, "Page 1 of 1"));
        let many = render_invoice_pdf(&sixty_line_spec()).unwrap();
        let pages = page_count(&many);
        assert!(pages > 1);
        assert!(contains(&many, "Page 1 of"));
        assert!(contains(&many, &format!("Page {pages} of {pages}")));
    }

    #[test]
    fn pdf_references_times_and_helvetica_fonts() {
        let bytes = render_invoice_pdf(&fixture_spec()).unwrap();
        assert!(contains(&bytes, "Times-Roman"));
        assert!(contains(&bytes, "Times-Bold"));
        assert!(contains(&bytes, "Helvetica"));
    }

    #[test]
    fn table_header_repeats_on_continuation_pages() {
        let bytes = render_invoice_pdf(&sixty_line_spec()).unwrap();
        let pages = page_count(&bytes);
        assert!(pages > 1);
        assert_eq!(count(&bytes, "(Description)"), pages);
        assert_eq!(count(&bytes, "(Amount)"), pages);
    }

    #[test]
    fn pdf_is_deterministic_with_status() {
        let spec = paid_spec();
        assert_eq!(
            render_invoice_pdf(&spec).unwrap(),
            render_invoice_pdf(&spec).unwrap()
        );
        let mut void = fixture_spec();
        void.status = Some(RenderStatus::Void);
        assert_eq!(
            render_invoice_pdf(&void).unwrap(),
            render_invoice_pdf(&void).unwrap()
        );
    }

    #[test]
    fn estimate_pdf_is_byte_deterministic() {
        let spec = estimate_spec();
        assert_eq!(
            render_invoice_pdf(&spec).unwrap(),
            render_invoice_pdf(&spec).unwrap()
        );
    }

    #[test]
    fn pdf_shows_amount_due_and_estimate_shows_total() {
        let inv = render_invoice_pdf(&fixture_spec()).unwrap();
        assert!(contains(&inv, "Amount due"));
        let est = render_invoice_pdf(&estimate_spec()).unwrap();
        assert!(!contains(&est, "Amount due"));
        assert!(contains(&est, "ESTIMATE"));
    }

    // ------------------------------------------------------------ donated services

    /// Fixture invoice with `paid` received and `donated` given; every amount is invented.
    fn donated_spec(paid: i64, donated: i64) -> InvoiceRenderSpec {
        let mut spec = fixture_spec();
        spec.paid_cents = paid;
        spec.donated_cents = donated;
        spec.balance_cents = spec.total_cents - paid - donated;
        spec
    }

    #[test]
    fn spec_without_donated_cents_parses_as_zero_and_serializes_unchanged() {
        let doc: serde_json::Value = serde_json::from_str(FIXTURE).unwrap();
        let part = doc["spec"].clone();
        assert!(part.get("donatedCents").is_none());
        let spec: InvoiceRenderSpec = serde_json::from_value(part.clone()).unwrap();
        assert_eq!(spec.donated_cents, 0);
        assert!(serde_json::to_value(&spec)
            .unwrap()
            .get("donatedCents")
            .is_none());

        let mut with = part.clone();
        with["donatedCents"] = serde_json::json!(4321);
        let spec: InvoiceRenderSpec = serde_json::from_value(with.clone()).unwrap();
        assert_eq!(spec.donated_cents, 4321);
        assert_eq!(serde_json::to_value(&spec).unwrap(), with);

        let mut typo = part;
        typo["donatedCent"] = serde_json::json!(1);
        assert!(serde_json::from_value::<InvoiceRenderSpec>(typo).is_err());
    }

    #[test]
    fn fully_donated_pdf_shows_donated_and_no_payment_line() {
        let total = fixture_spec().total_cents;
        let spec = donated_spec(0, total);
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(contains(&bytes, "Total"));
        assert!(contains(&bytes, "Donated"));
        assert!(!contains(&bytes, "Paid"));
        assert!(contains(&bytes, &format_money(-total, &spec.currency)));
        assert!(contains(&bytes, "Amount due"));
        assert!(contains(&bytes, &format_money(0, &spec.currency)));
        assert!(contains(&bytes, DONATED_NO_PAYMENT));
    }

    #[test]
    fn partly_donated_pdf_shows_donated_and_amount_due_without_no_payment_line() {
        let spec = donated_spec(1500, 2500);
        assert!(spec.balance_cents > 0);
        let bytes = render_invoice_pdf(&spec).unwrap();
        assert!(contains(&bytes, "Paid"));
        assert!(contains(&bytes, "Donated"));
        assert!(contains(&bytes, &format_money(-2500, &spec.currency)));
        assert!(contains(&bytes, "Amount due"));
        assert!(contains(
            &bytes,
            &format_money(spec.balance_cents, &spec.currency)
        ));
        assert!(!contains(&bytes, DONATED_NO_PAYMENT));
    }

    #[test]
    fn pdf_without_donation_has_no_donated_text() {
        let bytes = render_invoice_pdf(&fixture_spec()).unwrap();
        assert!(!contains(&bytes, "Donated"));
        let bytes = render_invoice_xlsx(&fixture_spec()).unwrap();
        let mut wb = open_sheet(&bytes);
        let range = wb.worksheet_range("Invoice").unwrap();
        assert!(!range
            .used_cells()
            .any(|(_, _, d)| matches!(d, Data::String(s) if s.contains("Donated"))));
    }

    #[test]
    fn estimate_ignores_donated_cents() {
        let mut spec = estimate_spec();
        spec.donated_cents = 2500;
        assert!(!contains(&render_invoice_pdf(&spec).unwrap(), "Donated"));
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let mut wb = open_sheet(&bytes);
        let name = wb.sheet_names()[0].clone();
        let range = wb.worksheet_range(&name).unwrap();
        assert!(!range
            .used_cells()
            .any(|(_, _, d)| matches!(d, Data::String(s) if s.contains("Donated"))));
    }

    /// Value in column E of the row whose column D reads `label`, and that row's formula.
    fn xlsx_row(bytes: &[u8], label: &str) -> (Data, Option<String>) {
        let mut wb = open_sheet(bytes);
        let range = wb.worksheet_range("Invoice").unwrap();
        let (row, col) = range
            .cells()
            .find(|(_, _, d)| matches!(d, Data::String(s) if s == label))
            .map(|(r, c, _)| (r, c))
            .unwrap_or_else(|| panic!("no {label} row"));
        let value = range.get((row, col + 1)).cloned().unwrap_or(Data::Empty);
        let start = range.start().unwrap();
        let formulas = wb.worksheet_formula("Invoice").unwrap();
        let abs = (start.0 + row as u32, start.1 + col as u32 + 1);
        let fs = formulas.start().unwrap_or((0, 0));
        let formula = formulas
            .cells()
            .find(|(r, c, _)| (fs.0 + *r as u32, fs.1 + *c as u32) == abs)
            .map(|(_, _, f)| f.clone());
        (value, formula)
    }

    fn sheet_has_text(bytes: &[u8], text: &str) -> bool {
        let mut wb = open_sheet(bytes);
        let range = wb.worksheet_range("Invoice").unwrap();
        let found = range
            .used_cells()
            .any(|(_, _, d)| matches!(d, Data::String(s) if s.contains(text)));
        found
    }

    #[test]
    fn fully_donated_xlsx_has_donated_row_zero_balance_and_no_payment_line() {
        let total = fixture_spec().total_cents;
        let spec = donated_spec(0, total);
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let (donated, _) = xlsx_row(&bytes, "Donated");
        assert_eq!(donated, Data::Float(cents_cell_value(total)));
        let (balance, formula) = xlsx_row(&bytes, "Balance due");
        assert_eq!(balance, Data::Float(cents_cell_value(spec.balance_cents)));
        let formula = formula.expect("balance formula");
        assert_eq!(formula.matches("-E").count(), 1, "{formula}");
        assert!(!sheet_has_text(&bytes, "Paid"));
        assert!(sheet_has_text(&bytes, DONATED_NO_PAYMENT));
    }

    #[test]
    fn partly_donated_xlsx_subtracts_paid_and_donated_rows() {
        let spec = donated_spec(1500, 2500);
        let bytes = render_invoice_xlsx(&spec).unwrap();
        let (paid, _) = xlsx_row(&bytes, "Paid");
        assert_eq!(paid, Data::Float(cents_cell_value(1500)));
        let (donated, _) = xlsx_row(&bytes, "Donated");
        assert_eq!(donated, Data::Float(cents_cell_value(2500)));
        let (balance, formula) = xlsx_row(&bytes, "Balance due");
        assert_eq!(balance, Data::Float(cents_cell_value(spec.balance_cents)));
        let formula = formula.expect("balance formula");
        assert_eq!(formula.matches("-E").count(), 2, "{formula}");
        assert!(!sheet_has_text(&bytes, DONATED_NO_PAYMENT));
    }

    /// Writes visual samples for manual inspection; run with `--ignored`.
    #[test]
    #[ignore]
    fn write_visual_samples() {
        let dir = std::path::Path::new("/tmp/fin-app-t07");
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(
            dir.join("sample-paid.pdf"),
            render_invoice_pdf(&paid_spec()).unwrap(),
        )
        .unwrap();
        std::fs::write(
            dir.join("sample-60.pdf"),
            render_invoice_pdf(&sixty_line_spec()).unwrap(),
        )
        .unwrap();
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
    fn characterization_invoice_pdf_page_boxes() {
        let bytes = render_invoice_pdf(&fixture_spec()).unwrap();
        let boxes = media_boxes(&bytes);
        assert_eq!(boxes.len(), page_count(&bytes));
        assert_eq!(boxes.len(), 1);
        assert_eq!(boxes[0].len(), 4);
        // US Letter in points (8.5 x 11 in).
        let want = [0.0_f32, 0.0, 612.0, 792.0];
        for (got, w) in boxes[0].iter().zip(want) {
            assert!((got - w).abs() < 0.05, "box {:?}", boxes[0]);
        }
    }
}
