/**
 * Receipt library logic: read merchant, date and total from receipt text, suggest the
 * transaction a receipt documents, and name archived receipt files (the missing-receipts list
 * lives in the receipts module). Money is integer cents parsed from digits; no SQL here.
 */
import { sanitizeLabel } from "./bill-files";
import type { Repositories } from "./index";
import type { ExtractedReceiptFields, Receipt, ReceiptTxnCandidate } from "./receipt-types";
import { normalizeText } from "./text-match";

/** IRS documentary-evidence threshold for most travel, gift and transport expenses. */
export const RECEIPT_EVIDENCE_THRESHOLD_CENTS = 7_500;
const MATCH_DAYS = 7;
const MAX_CANDIDATES = 5;
const DAY_MS = 86_400_000;

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  sept: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const AMOUNT = /(?:^|[^\d.,])\$?\s?(\d{1,3}(?:,\d{3})+|\d+)\.(\d{2})(?![\d])/g;
const TOTAL_LABELS: RegExp[] = [
  /\bgrand\s*total\b/i,
  /\b(?:amount|total)\s*(?:paid|charged|due)\b/i,
  /\bbalance\s*due\b/i,
  /\btotal\b/i,
];
const NOT_TOTAL = /\bsub\s*-?\s*total\b|\btotal\s*(?:tax|savings|discount|items?|qty|quantity)\b/i;

function amountsIn(line: string): number[] {
  const out: number[] = [];
  for (const m of line.matchAll(AMOUNT)) {
    const whole = Number(m[1].replace(/,/g, ""));
    if (Number.isSafeInteger(whole)) out.push(whole * 100 + Number(m[2]));
  }
  return out;
}

function isoDate(y: number, m: number, d: number): string | null {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2200) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1) return null;
  return date.toISOString().slice(0, 10);
}

function firstDate(text: string): string | null {
  const patterns: [RegExp, (m: RegExpExecArray) => string | null][] = [
    [/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/, (m) => isoDate(+m[1], +m[2], +m[3])],
    [/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})\b/, (m) => isoDate(+m[3], +m[1], +m[2])],
    [
      /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i,
      (m) => isoDate(+m[3], MONTHS[m[1].toLowerCase()], +m[2]),
    ],
  ];
  let best: { index: number; value: string } | null = null;
  for (const [re, toIso] of patterns) {
    const m = re.exec(text);
    const value = m === null ? null : toIso(m);
    if (m !== null && value !== null && (best === null || m.index < best.index)) {
      best = { index: m.index, value };
    }
  }
  return best?.value ?? null;
}

function merchantGuess(lines: string[]): string | null {
  for (const raw of lines.slice(0, 8)) {
    const line = raw.replace(/\s+/g, " ").trim();
    const letters = (line.match(/[A-Za-z]/g) ?? []).length;
    if (letters < 3 || letters < line.replace(/\s/g, "").length / 2) continue;
    if (/^(receipt|invoice|order|welcome|thank you)/i.test(line)) continue;
    return line.slice(0, 60);
  }
  return null;
}

/** Merchant, date and total read from receipt text; each null when not found. */
export function extractReceiptFields(text: string): ExtractedReceiptFields {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  let totalCents: number | null = null;
  for (const label of TOTAL_LABELS) {
    // The last labelled line wins: a receipt repeats "Total" in its summary at the bottom.
    for (let i = lines.length - 1; i >= 0 && totalCents === null; i -= 1) {
      const line = lines[i];
      if (!label.test(line) || NOT_TOTAL.test(line)) continue;
      const here = amountsIn(line);
      const next = here.length > 0 ? here : amountsIn(lines[i + 1] ?? "");
      if (next.length > 0) totalCents = next[next.length - 1];
    }
    if (totalCents !== null) break;
  }
  if (totalCents === null) {
    const all = lines.flatMap(amountsIn);
    totalCents = all.length > 0 ? Math.max(...all) : null;
  }
  return { merchant: merchantGuess(lines), date: firstDate(text), totalCents };
}

const dayMs = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
const addDays = (iso: string, n: number): string =>
  new Date(dayMs(iso) + n * DAY_MS).toISOString().slice(0, 10);

/**
 * Transactions this receipt may document: same total within a week, not already linked to a
 * receipt; the receipt's payee (or merchant text) first, then the nearest date.
 */
export async function receiptCandidates(
  repos: Repositories,
  receipt: Pick<Receipt, "id" | "receipt_date" | "total_cents" | "payee_id" | "merchant">,
): Promise<ReceiptTxnCandidate[]> {
  if (receipt.receipt_date === null || receipt.total_cents === null) return [];
  const date = receipt.receipt_date;
  const [pool, linked] = await Promise.all([
    repos.bills.listCandidateTransactions({
      from: addDays(date, -MATCH_DAYS),
      to: addDays(date, MATCH_DAYS),
    }),
    repos.receipts.linkedTransactionIds(),
  ]);
  const merchant = normalizeText(receipt.merchant ?? "");
  const named = (c: { payee_id: number | null; payee_name: string | null; memo: string | null }) =>
    (receipt.payee_id !== null && c.payee_id === receipt.payee_id) ||
    (merchant !== "" &&
      (normalizeText(c.payee_name ?? "").includes(merchant) ||
        normalizeText(c.memo ?? "").includes(merchant)));
  return pool
    .filter((c) => c.amount_cents === receipt.total_cents && !linked.has(c.transaction_id))
    .map((c) => ({
      transaction_id: c.transaction_id,
      date: c.date,
      payee_name: c.payee_name,
      memo: c.memo,
      amount_cents: c.amount_cents,
      day_gap: Math.abs(dayMs(c.date) - dayMs(date)) / DAY_MS,
      named: named(c),
    }))
    .sort((a, b) => Number(b.named) - Number(a.named) || a.day_gap - b.day_gap)
    .slice(0, MAX_CANDIDATES)
    .map((c) => ({
      transaction_id: c.transaction_id,
      date: c.date,
      payee_name: c.payee_name,
      memo: c.memo,
      amount_cents: c.amount_cents,
      day_gap: c.day_gap,
    }));
}

/** Folder labels below `receipts/`: the business (or Personal), then the year (or Undated). */
export function receiptFolder(businessName: string | null, date: string | null): string[] {
  return [businessName ?? "Personal", date === null ? "Undated" : date.slice(0, 4)];
}

/** `YYYY-MM-DD <merchant>.ext`; Rust adds ` (n)` on a name collision. */
export function receiptFileName(date: string | null, merchant: string | null, ext: string): string {
  const e = ext.toLowerCase().replace(/[^a-z0-9]/g, "");
  const who = merchant === null ? "receipt" : sanitizeLabel(merchant).slice(0, 60);
  return `${date ?? "undated"} ${who}${e === "" ? "" : `.${e}`}`;
}

/**
 * Where a receipt's file belongs: `receipts/<business or Personal>/<year>/<date> <name>.<ext>`,
 * named after the payee when one is set, else the merchant (as the receipt is listed), and
 * keeping the file's own extension.
 */
export function receiptFileTarget(r: {
  archived_path: string;
  business_name: string | null;
  receipt_date: string | null;
  payee_name: string | null;
  merchant: string | null;
}): { folder: string[]; targetName: string } {
  const file = r.archived_path.split("/").pop() ?? "";
  const ext = file.includes(".") ? file.slice(file.lastIndexOf(".") + 1) : "";
  const name = r.payee_name?.trim() || r.merchant?.trim() || null;
  return {
    folder: receiptFolder(r.business_name, r.receipt_date),
    targetName: receiptFileName(r.receipt_date, name, ext),
  };
}

/** `receipts/index.csv`: one row per receipt, for reading the folder without the app. */
export function buildReceiptsIndexCsv(
  rows: readonly {
    archived_path: string;
    receipt_date: string | null;
    merchant: string | null;
    payee_name: string | null;
    business_name: string | null;
    total_cents: number | null;
    transaction_id: number | null;
    sha256: string;
    original_name: string;
  }[],
): string {
  const cell = (v: string): string => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const money = (c: number | null): string =>
    c === null ? "" : `${Math.floor(c / 100)}.${String(c % 100).padStart(2, "0")}`;
  const header = "date,merchant,business,total,linked,path,sha256,original_name";
  const body = rows.map((r) =>
    [
      r.receipt_date ?? "",
      r.payee_name ?? r.merchant ?? "",
      r.business_name ?? "Personal",
      money(r.total_cents),
      r.transaction_id === null ? "no" : "yes",
      r.archived_path,
      r.sha256,
      r.original_name,
    ]
      .map(cell)
      .join(","),
  );
  return [header, ...body].join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------
// Multi-receipt scans

/**
 * Part of a page, as fractions (0..1) of the page as shown, from its top-left corner: one
 * receipt when several were scanned on the same page.
 */
export interface PageRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * One receipt of a scanned PDF: pages `first..last` (1-based, inclusive), or with `region`
 * only that area of page `first` (then `last === first`).
 */
export interface ReceiptPageRange {
  first: number;
  last: number;
  region?: PageRegion;
}

/** A text run on a page: points from the top-left of the page as shown. */
export interface ReceiptScanRun {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  font_size: number;
}

/** Text read from one page of a scan, with where it sits when known. */
export interface ReceiptScanPage {
  page_no: number;
  text: string;
  width?: number;
  height?: number;
  runs?: ReceiptScanRun[];
}

/** Smallest area side, as a fraction of the page (mirror of `MIN_REGION_SIDE` in pdf.rs). */
export const MIN_REGION_SIDE = 0.02;

/** A "Total"-style line with an amount on it or on the next line (not a subtotal). */
function hasLabelledTotal(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  return lines.some(
    (line, i) =>
      TOTAL_LABELS.some((label) => label.test(line)) &&
      !NOT_TOTAL.test(line) &&
      (amountsIn(line).length > 0 || amountsIn(lines[i + 1] ?? "").length > 0),
  );
}

/**
 * Whether text continues the receipt before it rather than starting a new one: that receipt
 * has no labelled total line yet, and this text has no date of its own (a long receipt over
 * two pages or blocks). Unread text never continues one.
 */
function continuesReceipt(previousHasTotal: boolean, text: string): boolean {
  return !previousHasTotal && text.trim() !== "" && firstDate(text) === null;
}

/**
 * Pages where a new receipt starts in a scan of `pageCount` pages (page 1 always starts one).
 * Each page is its own receipt, except a page that continues the one before it (see
 * `continuesReceipt`). Unread pages start a new receipt; the person can merge them.
 */
export function suggestReceiptStarts(
  pageCount: number,
  pages: readonly ReceiptScanPage[],
): number[] {
  const textOf = new Map(pages.map((p) => [p.page_no, p.text]));
  const starts: number[] = [];
  let groupHasTotal = false;
  for (let page = 1; page <= pageCount; page += 1) {
    const text = textOf.get(page) ?? "";
    if (page === 1 || !continuesReceipt(groupHasTotal, text)) {
      starts.push(page);
      groupHasTotal = false;
    }
    groupHasTotal ||= hasLabelledTotal(text);
  }
  return starts;
}

/** Lines of text from runs: runs on about the same line are joined left to right. */
function runsToText(runs: readonly ReceiptScanRun[]): string {
  const sorted = [...runs].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: string[] = [];
  let lastY: number | null = null;
  let line: string[] = [];
  for (const run of sorted) {
    const t = run.text.trim();
    if (t === "") continue;
    if (lastY !== null && Math.abs(run.y - lastY) > Math.max(run.font_size, 1) / 2) {
      lines.push(line.join(" "));
      line = [];
    }
    line.push(t);
    lastY = run.y;
  }
  if (line.length > 0) lines.push(line.join(" "));
  return lines.join("\n");
}

interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** A run's box as fractions of its page; null when the page size is unknown. */
function runBox(page: ReceiptScanPage, run: ReceiptScanRun): Box | null {
  const { width, height } = page;
  if (!width || !height || width <= 0 || height <= 0) return null;
  return {
    x0: run.x / width,
    y0: run.y / height,
    x1: (run.x + Math.max(run.width, 0)) / width,
    y1: (run.y + Math.max(run.height, 0)) / height,
  };
}

/** Text of the runs whose centre lies inside `region` of `page`. */
export function regionText(page: ReceiptScanPage, region: PageRegion): string {
  const inside = (page.runs ?? []).filter((run) => {
    const box = runBox(page, run);
    if (box === null) return false;
    const cx = (box.x0 + box.x1) / 2;
    const cy = (box.y0 + box.y1) / 2;
    return (
      cx >= region.x &&
      cx <= region.x + region.width &&
      cy >= region.y &&
      cy <= region.y + region.height
    );
  });
  return runsToText(inside);
}

/** Gaps wider than this (fractions of the page) separate receipts laid side by side or stacked. */
const COLUMN_GAP = 0.04;
const ROW_GAP = 0.05;
const REGION_PAD = 0.01;
/** Blocks with fewer runs are logos or stray marks: they join the receipt next to them. */
const MIN_BLOCK_RUNS = 3;

type Item = { run: ReceiptScanRun; box: Box };

/** Widest empty band across `items` along one axis, as [cut position, gap]; null when none. */
function widestGap(items: Item[], axis: "x" | "y"): { at: number; gap: number } | null {
  const lo = (i: Item) => (axis === "x" ? i.box.x0 : i.box.y0);
  const hi = (i: Item) => (axis === "x" ? i.box.x1 : i.box.y1);
  const sorted = [...items].sort((a, b) => lo(a) - lo(b));
  let reach = hi(sorted[0]);
  let best: { at: number; gap: number } | null = null;
  for (const item of sorted.slice(1)) {
    const gap = lo(item) - reach;
    if (gap > 0 && (best === null || gap > best.gap)) best = { at: (reach + lo(item)) / 2, gap };
    reach = Math.max(reach, hi(item));
  }
  return best;
}

/** Recursive XY cut: split at the widest empty column or row band until none is wide enough. */
function cutBlocks(items: Item[]): Item[][] {
  if (items.length < 2) return [items];
  const col = widestGap(items, "x");
  const row = widestGap(items, "y");
  const colScore = col !== null && col.gap >= COLUMN_GAP ? col.gap / COLUMN_GAP : 0;
  const rowScore = row !== null && row.gap >= ROW_GAP ? row.gap / ROW_GAP : 0;
  if (colScore === 0 && rowScore === 0) return [items];
  const [axis, at] = colScore >= rowScore ? (["x", col!.at] as const) : (["y", row!.at] as const);
  const before = items.filter((i) => (axis === "x" ? i.box.x1 : i.box.y1) <= at);
  const after = items.filter((i) => (axis === "x" ? i.box.x1 : i.box.y1) > at);
  return [...cutBlocks(before), ...cutBlocks(after)];
}

function unionBox(items: Item[]): PageRegion {
  const x0 = Math.max(0, Math.min(...items.map((i) => i.box.x0)) - REGION_PAD);
  const y0 = Math.max(0, Math.min(...items.map((i) => i.box.y0)) - REGION_PAD);
  const x1 = Math.min(1, Math.max(...items.map((i) => i.box.x1)) + REGION_PAD);
  const y1 = Math.min(1, Math.max(...items.map((i) => i.box.y1)) + REGION_PAD);
  return roundRegion({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
}

/** Fractions rounded to 1/10000, so the same scan always gives the same areas (and files). */
export function roundRegion(r: PageRegion): PageRegion {
  const q = (v: number) => Math.round(v * 10_000) / 10_000;
  return { x: q(r.x), y: q(r.y), width: q(r.width), height: q(r.height) };
}

/**
 * Areas of a page that look like separate receipts, from where its text sits: blocks split
 * by wide empty bands (side by side or stacked), joined back when a block continues the
 * receipt before it (no date of its own, and that receipt has no total yet). Empty when the
 * page looks like a single receipt or its layout is unknown.
 */
export function suggestPageRegions(page: ReceiptScanPage): PageRegion[] {
  const items: Item[] = [];
  for (const run of page.runs ?? []) {
    if (run.text.trim() === "") continue;
    const box = runBox(page, run);
    if (box !== null) items.push({ run, box });
  }
  if (items.length < 2) return [];
  const groups: Item[][] = [];
  let groupHasTotal = false;
  for (const block of cutBlocks(items)) {
    const text = runsToText(block.map((i) => i.run));
    const small = block.length < MIN_BLOCK_RUNS;
    const last = groups[groups.length - 1];
    if (last !== undefined && (small || continuesReceipt(groupHasTotal, text))) {
      last.push(...block);
    } else {
      groups.push([...block]);
      groupHasTotal = false;
    }
    groupHasTotal ||= hasLabelledTotal(text);
  }
  // A small first block (a logo above the first receipt) joins the receipt after it.
  if (groups.length > 1 && groups[0].length < MIN_BLOCK_RUNS) {
    groups[1].unshift(...groups.shift()!);
  }
  return groups.length < 2 ? [] : groups.map(unionBox);
}

/** Whether `r` is a usable area of a page. */
export function isValidRegion(r: PageRegion): boolean {
  const tol = 1e-3;
  return (
    [r.x, r.y, r.width, r.height].every(Number.isFinite) &&
    r.x >= -tol &&
    r.y >= -tol &&
    r.width >= MIN_REGION_SIDE &&
    r.height >= MIN_REGION_SIDE &&
    r.x + r.width <= 1 + tol &&
    r.y + r.height <= 1 + tol
  );
}

/**
 * The receipts of a scan from the pages where receipts start (page 1 is added, others out of
 * range dropped) and the areas marked on pages holding several receipts: a page with areas is
 * one receipt per area, so a new receipt always starts on it and on the page after it.
 */
export function receiptRangesFromStarts(
  pageCount: number,
  starts: readonly number[],
  regionsByPage: Readonly<Record<number, readonly PageRegion[]>> = {},
): ReceiptPageRange[] {
  if (pageCount < 1) return [];
  const regioned = Object.entries(regionsByPage)
    .map(([page, regions]) => [Number(page), regions] as const)
    .filter(([page, regions]) => page >= 1 && page <= pageCount && regions.length > 0);
  const all = new Set([1, ...starts]);
  for (const [page] of regioned) {
    all.add(page);
    all.add(page + 1);
  }
  const sorted = [...all]
    .filter((p) => Number.isInteger(p) && p >= 1 && p <= pageCount)
    .sort((a, b) => a - b);
  const regionsOf = new Map(regioned);
  return sorted.flatMap((first, i) => {
    const regions = regionsOf.get(first);
    if (regions !== undefined) return regions.map((region) => ({ first, last: first, region }));
    return [{ first, last: i + 1 < sorted.length ? sorted[i + 1] - 1 : pageCount }];
  });
}

/**
 * Whether `ranges` cover every page of a `pageCount`-page scan exactly once, in order: page
 * ranges follow each other, and a page split into areas is only areas (each a valid area).
 */
export function coversEveryPage(pageCount: number, ranges: readonly ReceiptPageRange[]): boolean {
  if (ranges.length === 0 || pageCount < 1) return false;
  let next = 1;
  let areaPage: number | null = null;
  for (const r of ranges) {
    if (!Number.isInteger(r.first) || !Number.isInteger(r.last) || r.first > r.last) return false;
    if (r.region !== undefined) {
      if (r.first !== r.last || !isValidRegion(r.region)) return false;
      if (r.first === areaPage) continue;
      if (r.first !== next) return false;
      areaPage = r.first;
      next = r.first + 1;
      continue;
    }
    if (r.first !== next) return false;
    areaPage = null;
    next = r.last + 1;
  }
  return next === pageCount + 1;
}

/** Text of one receipt: its pages in order, or only the text inside its area. */
export function receiptRangeText(
  pages: readonly ReceiptScanPage[],
  range: ReceiptPageRange,
): string {
  if (range.region !== undefined) {
    const page = pages.find((p) => p.page_no === range.first);
    return page === undefined ? "" : regionText(page, range.region);
  }
  return pages
    .filter((p) => p.page_no >= range.first && p.page_no <= range.last)
    .sort((a, b) => a.page_no - b.page_no)
    .map((p) => p.text)
    .join("\n\n");
}

/**
 * The original name of one receipt of a scan: `scan.pdf (page 2)`, `scan.pdf (pages 2-3)`, or
 * `scan.pdf (page 4, receipt 2)` for the second area of page 4.
 */
export function receiptPartName(
  fileName: string,
  range: ReceiptPageRange,
  areaNo?: number,
): string {
  if (range.region !== undefined && areaNo !== undefined) {
    return `${fileName} (page ${range.first}, receipt ${areaNo})`;
  }
  return range.first === range.last
    ? `${fileName} (page ${range.first})`
    : `${fileName} (pages ${range.first}-${range.last})`;
}
