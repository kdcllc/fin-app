/**
 * Vision assembly: turns a raw vision read into a statement for a chosen kind, locally and
 * without a model call. Money is integer cents; no SQL, no I/O.
 */
import { parseStatementMoney, runPdfGate } from "../pdf-statement";
import type { PdfGateResult, PdfLayout, PdfParseOutcome } from "../pdf-types";
import type { AccountStatement, StatementLine, UnparsedLine } from "../statement-types";
import type { PdfPageSummaryRow, StatementKind, VisionChunkRaw, VisionRawRead } from "./types";

/** True for a plain JSON object (not null, not an array). */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Same 64-bit FNV-1a as the text parser's line keys (kept private there). */
function fnv1a64(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(text)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

function validIsoDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Vision has no column layout; this inert placeholder only satisfies the outcome type. */
function visionPlaceholderLayout(sign: StatementKind): PdfLayout {
  return {
    columns: {
      date: [0, 1],
      description: [1, 2],
      amount: null,
      debit: null,
      credit: null,
      balance: null,
    },
    date_format: "YYYY-MM-DD",
    year_hint: "period_end",
    sign,
    opening_labels: [],
    closing_labels: [],
    period_labels: [],
    skip_patterns: [],
  };
}

const isBlank = (value: unknown): boolean =>
  value === null || value === undefined || (typeof value === "string" && value.trim() === "");

/**
 * The page a line item is attributed to: its own `page` when that is an integer inside the
 * chunk's page range, else the chunk's first page (which stands for the request's range).
 */
function itemPage(item: unknown, chunk: VisionChunkRaw): number {
  if (isRecord(item)) {
    const p = item.page;
    if (
      typeof p === "number" &&
      Number.isInteger(p) &&
      p >= chunk.first_page &&
      p <= chunk.last_page
    ) {
      return p;
    }
  }
  return chunk.first_page;
}

/** Majority of the chunk labels; a tie goes to the first chunk's label. */
export function majorityKind(raw: VisionRawRead): StatementKind {
  let bank = 0;
  let card = 0;
  for (const chunk of raw.chunks) {
    if (chunk.statement_kind === "card") card += 1;
    else bank += 1;
  }
  if (bank > card) return "bank";
  if (card > bank) return "card";
  return raw.chunks.length > 0 ? raw.chunks[0].statement_kind : "bank";
}

/** Assembles a vision read into an outcome and a per-page summary for `kind`. */
export function assembleVisionStatement(
  raw: VisionRawRead,
  kind: StatementKind,
): { outcome: PdfParseOutcome; page_summary: PdfPageSummaryRow[] } {
  const sign = kind;
  const unparsed: UnparsedLine[] = [];
  const lines: StatementLine[] = [];
  const seen = new Map<string, number>();
  const linesPerPage = new Map<number, number>();
  const unreadPerPage = new Map<number, number>();
  const bump = (m: Map<number, number>, page: number) => m.set(page, (m.get(page) ?? 0) + 1);
  let periodStart: string | null = null;
  let periodEnd: string | null = null;
  let opening: number | null = null;
  let closing: number | null = null;

  for (const chunk of raw.chunks) {
    const page = chunk.first_page;
    const unread = (u: UnparsedLine, at = page) => {
      unparsed.push(u);
      bump(unreadPerPage, at);
    };
    const readBalance = (value: unknown, what: string): number | null => {
      if (isBlank(value)) return null;
      const v = typeof value === "string" ? parseStatementMoney(value, sign) : null;
      if (v === null) {
        unread({
          raw: String(value),
          reason: `unreadable ${what} balance`,
          location: `vision page ${page} ${what} balance`,
        });
        return null;
      }
      return sign === "card" ? 0 - v : v;
    };
    const readDate = (value: unknown, what: string): string | null => {
      if (isBlank(value)) return null;
      if (typeof value === "string" && validIsoDate(value.trim())) return value.trim();
      unread({
        raw: String(value),
        reason: `unreadable period ${what}`,
        location: `vision page ${page} period ${what}`,
      });
      return null;
    };
    const keep = <T>(kept: T | null, next: T | null, what: string, rawValue: unknown): T | null => {
      if (next === null) return kept;
      if (kept === null) return next;
      if (kept !== next) {
        unread({
          raw: String(rawValue),
          reason: `conflicting ${what} across pages`,
          location: `vision page ${page} ${what}`,
        });
      }
      return kept;
    };

    const ps = readDate(chunk.period_start, "start");
    const pe = readDate(chunk.period_end, "end");
    const ob = readBalance(chunk.opening_balance, "opening");
    const cb = readBalance(chunk.closing_balance, "closing");
    periodStart = keep(periodStart, ps, "period_start", chunk.period_start);
    periodEnd = keep(periodEnd, pe, "period_end", chunk.period_end);
    opening = keep(opening, ob, "opening_balance", chunk.opening_balance);
    closing = keep(closing, cb, "closing_balance", chunk.closing_balance);
    // A chunk label that differs from `kind` is only a page-summary hint, never unparsed.

    chunk.lines.forEach((item, idx) => {
      const location = `vision page ${page} item ${idx + 1}`;
      const at = itemPage(item, chunk);
      if (!isRecord(item)) {
        unread(
          { raw: JSON.stringify(item) ?? String(item), reason: "not an object", location },
          at,
        );
        return;
      }
      const rawJson = JSON.stringify(item);
      if (typeof item.date !== "string" || !validIsoDate(item.date.trim())) {
        unread({ raw: rawJson, reason: "unreadable date", location }, at);
        return;
      }
      if (typeof item.amount !== "string") {
        unread({ raw: rawJson, reason: "amount is not a string as printed", location }, at);
        return;
      }
      const cents = parseStatementMoney(item.amount, sign);
      if (cents === null) {
        unread({ raw: rawJson, reason: "unreadable amount", location }, at);
        return;
      }
      if (typeof item.description !== "string") {
        unread({ raw: rawJson, reason: "description is not text", location }, at);
        return;
      }
      const date = item.date.trim();
      const desc = item.description.replace(/\s+/g, " ").trim();
      const prefix = `pdf:${date}:${cents}:${fnv1a64(desc.toLowerCase()).slice(0, 8)}`;
      const n = seen.get(prefix) ?? 0;
      seen.set(prefix, n + 1);
      lines.push({
        line_key: `${prefix}:${n}`,
        date,
        amount_cents: cents,
        payee: desc === "" ? null : desc,
        memo: null,
        check_number: null,
        raw: rawJson,
      });
      bump(linesPerPage, at);
    });
  }

  const flip = sign === "card" ? -1 : 1;
  const statement: AccountStatement = {
    key: null,
    currency: "USD",
    period_start: periodStart,
    period_end: periodEnd,
    ledger_balance:
      closing !== null && periodEnd !== null
        ? { amount_cents: flip * closing + 0, date: periodEnd }
        : null,
    opening_balance:
      opening !== null && periodStart !== null
        ? { amount_cents: flip * opening + 0, date: periodStart }
        : null,
    lines,
    unparsed,
  };

  const base = runPdfGate(statement, { opening, closing, sign }, [], {
    total_runs: 0,
    classified_runs: 0,
    unparsed: unparsed.length,
  });
  const checks = base.checks.map((chk) => {
    if (chk.id === "running_balance") {
      return { ...chk, ok: true, detail: "not applicable (vision)" };
    }
    if (chk.id === "coverage") {
      return unparsed.length === 0
        ? { ...chk, ok: true, detail: "every item the model returned was read" }
        : {
            ...chk,
            ok: false,
            detail: `${unparsed.length} item(s) the model returned could not be read, e.g. ${unparsed[0].location}: ${unparsed[0].reason}`,
          };
    }
    return chk;
  });
  const gate: PdfGateResult = { ok: checks.every((chk) => chk.ok), checks };

  const page_summary: PdfPageSummaryRow[] = [];
  for (let p = 1; p <= raw.page_count; p++) {
    // A page outside every chunk (never in a complete read) takes `kind` with no mismatch.
    const label = raw.chunks.find((c) => p >= c.first_page && p <= c.last_page)?.statement_kind;
    const kind_label = label ?? kind;
    page_summary.push({
      page: p,
      lines: linesPerPage.get(p) ?? 0,
      unread: unreadPerPage.get(p) ?? 0,
      kind_label,
      kind_mismatch: kind_label !== kind,
    });
  }

  const common = {
    fingerprint: raw.fingerprint,
    content_hash: raw.content_hash,
    method: "vision" as const,
  };
  const outcome: PdfParseOutcome = gate.ok
    ? {
        status: "ok",
        statement,
        layout: visionPlaceholderLayout(sign),
        ...common,
        gate,
        classified_runs: 0,
        unparsed,
      }
    : {
        status: "gate_failed",
        statement,
        layout: null,
        ...common,
        gate,
        unparsed,
        message: `Balance checks failed: ${gate.checks
          .filter((chk) => !chk.ok)
          .map((chk) => chk.id)
          .join(", ")}.`,
      };
  return { outcome, page_summary };
}
