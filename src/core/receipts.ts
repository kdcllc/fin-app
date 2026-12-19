/**
 * Receipt library logic: read merchant, date and total from receipt text, suggest the
 * transaction a receipt documents, and name archived receipt files (the missing-receipts list
 * lives in the receipts module). Money is integer cents parsed from digits; no SQL here.
 */
import { sanitizeLabel } from "./bill-files";
import type { Repositories } from "./index";
import type {
  ExtractedReceiptFields,
  Receipt,
  ReceiptTxnCandidate,
} from "./receipt-types";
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
