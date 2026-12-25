/** Small shared helpers for the Bills UI (labels, dates, error text). No data access here. */
import type { BillDocument, BillDocumentKind, BillStatus, DueBill } from "../../core";

export const MONTH_NAMES_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export function periodOf(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, "0")}`;
}

export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Dollars text for an input box from integer cents (string arithmetic, no float math). */
export function centsToInputText(cents: number | null): string {
  if (cents === null) return "";
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

export const STATUS_LABEL: Record<BillStatus, string> = {
  none: "No bill",
  due: "Due",
  paid: "Paid",
  partial: "Partly paid",
  overdue: "Overdue",
};

export const STATUS_ICON: Record<BillStatus, string> = {
  none: "-",
  due: "\u25CB",
  paid: "\u2713",
  partial: "\u25D0",
  overdue: "!",
};

export function kindLabel(kind: BillDocumentKind): string {
  return kind === "statement" ? "Statement" : kind === "payment" ? "Payment" : "Other";
}

/** "Text not read" / "3 pages not read" / "All pages read". */
export function pagesReadText(doc: Pick<BillDocument, "pages_unread" | "page_count">): string {
  if (doc.pages_unread > 0 && doc.page_count === null) return "Text not read";
  if (doc.pages_unread > 0) {
    return `${doc.pages_unread} ${doc.pages_unread === 1 ? "page" : "pages"} not read`;
  }
  return doc.page_count === null ? "No pages" : `${doc.page_count} pages read`;
}

export function baseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file."));
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

export const MONTH_OPTIONS = MONTH_NAMES_LONG.map((name, i) => ({ value: i + 1, name }));

/** A first guess of a file's kind from its name; the person can change it. */
export function guessBillKind(
  name: string,
  fallback: "statement" | "payment" | "other",
): "statement" | "payment" | "other" {
  if (/pa(id|yment)|confirmation|receipt|autopay/i.test(name)) return "payment";
  if (/statement|bill|invoice/i.test(name)) return "statement";
  return fallback;
}

/** Whole days from `from` to `to` (ISO dates), without float money or time-zone drift. */
export function daysBetween(from: string, to: string): number {
  const day = (iso: string) => {
    const [y, m, d] = iso.split("-").map(Number);
    return Date.UTC(y, m - 1, d) / 86_400_000;
  };
  return Math.round(day(to) - day(from));
}

/** "3 days late", "Due today", "Due in 5 days". */
export function dueText(bill: Pick<DueBill, "due_date">, today: string): string {
  const days = daysBetween(today, bill.due_date);
  if (days < 0) return `${-days} ${days === -1 ? "day" : "days"} late`;
  if (days === 0) return "Due today";
  if (days === 1) return "Due tomorrow";
  return `Due in ${days} days`;
}
