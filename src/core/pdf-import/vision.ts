/**
 * Vision assembly: turns a raw vision read into a statement for a chosen kind, locally and
 * without a model call. Money is integer cents; no SQL, no I/O.
 */
import { parseStatementMoney, runPdfGate } from "../pdf-statement";
import type { PdfGateResult, PdfLayout, PdfParseOutcome } from "../pdf-types";
import { sectionDirection, writtenSign } from "../statement-direction";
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

/** One readable line of a vision read, before its direction is decided. */
interface VisionItem {
  date: string;
  desc: string;
  /** Amount as written, with no section applied. */
  cents: number;
  /** Bank amount printed with no sign, parentheses, CR or DR. */
  unsigned: boolean;
  section: "in" | "out" | "both" | null;
  raw: string;
}

/** Statement lines for `items`, unsigned amounts taking their section's direction or not. */
function visionLines(items: readonly VisionItem[], useSections: boolean): StatementLine[] {
  const seen = new Map<string, number>();
  return items.map(({ date, desc, cents, unsigned, section, raw }) => {
    const amount = useSections && unsigned && section === "out" ? 0 - cents : cents;
    const prefix = `pdf:${date}:${amount}:${fnv1a64(desc.toLowerCase()).slice(0, 8)}`;
    const n = seen.get(prefix) ?? 0;
    seen.set(prefix, n + 1);
    return {
      line_key: `${prefix}:${n}`,
      date,
      amount_cents: amount,
      payee: desc === "" ? null : desc,
      memo: null,
      check_number: null,
      raw,
    };
  });
}

/**
 * The sign kind an outcome was read with. A vision read that failed its checks has no layout; its
 * balance equation then shows the kind (a card subtracts the transactions from the amount owed).
 */
function outcomeSign(outcome: PdfParseOutcome): StatementKind {
  if (outcome.layout !== null) return outcome.layout.sign;
  const detail = outcome.gate?.checks.find((c) => c.id === "balance_equation")?.detail ?? "";
  return detail.includes(" - transactions ") ? "card" : "bank";
}

/**
 * The outcome for a corrected `statement` (see `flipStatementLines`): the balance equation is
 * worked out again from the stored balances and the running balance check takes its result.
 * Coverage and period do not depend on signs and stay as they were.
 */
export function recheckPdfBalance(
  outcome: PdfParseOutcome,
  statement: AccountStatement,
): PdfParseOutcome {
  if (outcome.statement === null || outcome.gate === null) return outcome;
  const sign = outcomeSign(outcome);
  const stated = (b: { amount_cents: number } | null | undefined): number | null =>
    b == null ? null : sign === "card" ? 0 - b.amount_cents : b.amount_cents;
  const equation = runPdfGate(
    statement,
    { opening: stated(statement.opening_balance), closing: stated(statement.ledger_balance), sign },
    [],
    { total_runs: 0, classified_runs: 0, unparsed: statement.unparsed.length },
  ).checks.find((c) => c.id === "balance_equation");
  if (equation === undefined) return outcome;
  const checks = outcome.gate.checks.map((c) => {
    if (c.id === "balance_equation") return equation;
    if (c.id !== "running_balance") return c;
    return {
      ...c,
      ok: equation.ok,
      detail: equation.ok
        ? "confirmed by the balance equation"
        : "not confirmed by the balance equation",
    };
  });
  const gate: PdfGateResult = { ok: checks.every((c) => c.ok), checks };
  const { fingerprint, content_hash, method, unparsed, layout } = outcome;
  const common = { statement, fingerprint, content_hash, method, gate, unparsed };
  if (gate.ok) {
    return {
      status: "ok",
      ...common,
      layout: layout ?? visionPlaceholderLayout(sign),
      classified_runs: outcome.status === "ok" ? outcome.classified_runs : 0,
    };
  }
  return { status: "gate_failed", ...common, layout, message: failedChecksMessage(checks) };
}

function failedChecksMessage(checks: PdfGateResult["checks"]): string {
  return `Balance checks failed: ${checks
    .filter((chk) => !chk.ok)
    .map((chk) => chk.id)
    .join(", ")}.`;
}

/** Assembles a vision read into an outcome and a per-page summary for `kind`. */
export function assembleVisionStatement(
  raw: VisionRawRead,
  kind: StatementKind,
): { outcome: PdfParseOutcome; page_summary: PdfPageSummaryRow[] } {
  const sign = kind;
  const unparsed: UnparsedLine[] = [];
  const items: VisionItem[] = [];
  /** The amounts are one column; a written minus anywhere makes it a signed column. */
  let signedColumn = false;
  /** Section still open at the end of the previous chunk. */
  let openSection: VisionItem["section"] = null;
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

    let sectionSeen = false;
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
      // A section continues onto the next request's pages until a line names another one.
      if (typeof item.section === "string" && item.section.trim() !== "") {
        sectionSeen = true;
        openSection = sectionDirection(item.section);
      } else if (sectionSeen) {
        openSection = null;
      }
      const section = openSection;
      if (
        typeof item.amount === "string" &&
        parseStatementMoney(item.amount, sign) !== null &&
        writtenSign(item.amount) === "minus"
      ) {
        signedColumn = true;
      }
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
      const unsigned = sign === "bank" && writtenSign(item.amount) === "none";
      items.push({ date, desc, cents, unsigned, section, raw: rawJson });
      bump(linesPerPage, at);
    });
  }

  const flip = sign === "card" ? -1 : 1;
  const plain: AccountStatement = {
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
    lines: visionLines(items, false),
    unparsed,
  };
  const gateOf = (s: AccountStatement) =>
    runPdfGate(s, { opening, closing, sign }, [], {
      total_runs: 0,
      classified_runs: 0,
      unparsed: unparsed.length,
    });
  const balances = (g: PdfGateResult) => g.checks.some((c) => c.id === "balance_equation" && c.ok);

  let statement = plain;
  let base = gateOf(plain);
  if (
    !signedColumn &&
    items.some((i) => i.unsigned && (i.section === "in" || i.section === "out"))
  ) {
    // Sections decide, unless only the result without them balances.
    const sectioned = { ...plain, lines: visionLines(items, true) };
    const sectionedGate = gateOf(sectioned);
    if (balances(sectionedGate) || !balances(base)) {
      statement = sectioned;
      base = sectionedGate;
    }
  }
  const before = visionLines(items, false);
  const confirmed = balances(base);
  statement.lines.forEach((line, i) => {
    if (items[i].unsigned && !confirmed) line.direction_uncertain = true;
    if (before[i].line_key !== line.line_key) line.previous_line_key = before[i].line_key;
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
        message: failedChecksMessage(checks),
      };
  return { outcome, page_summary };
}
