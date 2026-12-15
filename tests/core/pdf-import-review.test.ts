import { describe, expect, it } from "vitest";
import {
  pdfBalanceGap,
  pdfBalanceState,
  pdfImportAllowed,
  pdfReviewReadiness,
  splitPdfUnparsed,
} from "../../src/core/pdf-import/review";
import type { PdfReviewReadiness } from "../../src/core/pdf-import/types";
import type { PdfGateCheck, PdfGateResult, PdfParseOutcome } from "../../src/core/pdf-types";
import type { AccountStatement } from "../../src/core/statement-types";

function check(id: PdfGateCheck["id"], ok: boolean, detail = "ok"): PdfGateCheck {
  return { id, ok, detail };
}

function gate(overrides: Partial<Record<PdfGateCheck["id"], string>> = {}): PdfGateResult {
  const ids: PdfGateCheck["id"][] = ["balance_equation", "running_balance", "coverage", "period"];
  const checks = ids.map((id) =>
    overrides[id] === undefined ? check(id, true) : check(id, false, overrides[id]),
  );
  return { ok: checks.every((c) => c.ok), checks };
}

function statement(overrides: Partial<AccountStatement> = {}): AccountStatement {
  return {
    key: null,
    currency: "USD",
    period_start: "2024-01-01",
    period_end: "2024-01-31",
    ledger_balance: { amount_cents: 291565, date: "2024-01-31" },
    opening_balance: { amount_cents: 164025, date: "2024-01-01" },
    lines: [],
    unparsed: [],
    ...overrides,
  };
}

function okOutcome(g: PdfGateResult): PdfParseOutcome {
  return {
    status: "ok",
    statement: statement(),
    layout: {
      columns: {
        date: [0, 1],
        description: [1, 2],
        amount: [2, 3],
        debit: null,
        credit: null,
        balance: null,
      },
      date_format: "MM/DD",
      year_hint: "period_end",
      sign: "bank",
      opening_labels: [],
      closing_labels: [],
      period_labels: [],
      skip_patterns: [],
    },
    fingerprint: "fp",
    content_hash: "hash",
    method: "vision",
    gate: g,
    classified_runs: 0,
    unparsed: [],
  };
}

function failedOutcome(
  stmt: AccountStatement | null,
  g: PdfGateResult | null,
  message = "Gate failed.",
): PdfParseOutcome {
  return {
    status: stmt === null ? "unknown_layout" : "gate_failed",
    statement: stmt,
    layout: null,
    fingerprint: "fp",
    content_hash: "hash",
    method: "vision",
    gate: g,
    unparsed: [],
    message,
  };
}

describe("pdfReviewReadiness", () => {
  it("blocks a null outcome with the default reason", () => {
    expect(pdfReviewReadiness(null)).toEqual({
      level: "blocked",
      reason: "No statement could be read from this PDF.",
    });
  });

  it("blocks an outcome without a statement, using its message", () => {
    expect(pdfReviewReadiness(failedOutcome(null, null, "No text layer."))).toEqual({
      level: "blocked",
      reason: "No text layer.",
    });
  });

  it("blocks an outcome without a statement and an empty message with the default reason", () => {
    expect(pdfReviewReadiness(failedOutcome(null, null, ""))).toEqual({
      level: "blocked",
      reason: "No statement could be read from this PDF.",
    });
  });

  it("is ready when every check passes", () => {
    expect(pdfReviewReadiness(okOutcome(gate()))).toEqual({ level: "ready" });
  });

  it("gives labelled warnings when the balance equation passes and other checks fail", () => {
    const g = gate({
      running_balance: "row 3 off",
      coverage: "2 unread items",
      period: "no dates",
    });
    expect(pdfReviewReadiness(failedOutcome(statement(), g))).toEqual({
      level: "warnings",
      warnings: [
        "Running balance: row 3 off",
        "Coverage: 2 unread items",
        "Statement period: no dates",
      ],
    });
  });

  it("needs confirmation when the balance equation fails", () => {
    const g = gate({ balance_equation: "off by 100", coverage: "1 unread item" });
    expect(pdfReviewReadiness(failedOutcome(statement(), g))).toEqual({
      level: "needs_confirmation",
      reasons: ["Balance equation: off by 100", "Coverage: 1 unread item"],
    });
  });

  it("needs confirmation when the balance equation check is missing", () => {
    const g: PdfGateResult = { ok: false, checks: [check("coverage", false, "1 unread item")] };
    expect(pdfReviewReadiness(failedOutcome(statement(), g))).toEqual({
      level: "needs_confirmation",
      reasons: ["Coverage: 1 unread item"],
    });
  });

  it("needs confirmation with no gate, naming each missing balance once", () => {
    const stmt = statement({ opening_balance: null, ledger_balance: null });
    expect(pdfReviewReadiness(failedOutcome(stmt, null))).toEqual({
      level: "needs_confirmation",
      reasons: ["The opening balance was not found.", "The closing balance was not found."],
    });
  });

  it("adds only the missing balance to the failed checks", () => {
    const g = gate({ balance_equation: "no opening balance" });
    const stmt = statement({ opening_balance: null });
    expect(pdfReviewReadiness(failedOutcome(stmt, g))).toEqual({
      level: "needs_confirmation",
      reasons: ["Balance equation: no opening balance", "The opening balance was not found."],
    });
  });
});

describe("pdfImportAllowed", () => {
  const cases: [PdfReviewReadiness, boolean, boolean][] = [
    [{ level: "ready" }, false, true],
    [{ level: "ready" }, true, true],
    [{ level: "warnings", warnings: ["Coverage: x"] }, false, true],
    [{ level: "warnings", warnings: ["Coverage: x"] }, true, true],
    [{ level: "needs_confirmation", reasons: ["r"] }, false, false],
    [{ level: "needs_confirmation", reasons: ["r"] }, true, true],
    [{ level: "blocked", reason: "r" }, false, false],
    [{ level: "blocked", reason: "r" }, true, false],
  ];
  it.each(cases)("%o with confirmed=%s → %s", (readiness, confirmed, expected) => {
    expect(pdfImportAllowed(readiness, confirmed)).toBe(expected);
  });
});

describe("splitPdfUnparsed", () => {
  const items = [
    { raw: "plain words", reason: "text outside the table (not a transaction row)", location: "a" },
    { raw: "paid 04/18", reason: "other", location: "b" },
    { raw: "words only", reason: "other", location: "c" },
  ];
  it("sends every item to attention for vision", () => {
    const r = splitPdfUnparsed("vision", items);
    expect(r.attention).toEqual(items);
    expect(r.other).toEqual([]);
  });
  it.each(["text", "ocr", "layout_ai"] as const)("splits by missed-line risk for %s", (m) => {
    const r = splitPdfUnparsed(m, items);
    expect(r.attention.map((u) => u.location)).toEqual(["b"]);
    expect(r.other.map((u) => u.location)).toEqual(["a", "c"]);
    expect(r.attention.length + r.other.length).toBe(items.length);
  });
  it("handles an empty list", () => {
    expect(splitPdfUnparsed("text", [])).toEqual({ attention: [], other: [] });
  });
});

describe("pdfBalanceState", () => {
  it("is unknown without an outcome, statement or gate", () => {
    expect(pdfBalanceState(null)).toBe("unknown");
    expect(pdfBalanceState(failedOutcome(null, null))).toBe("unknown");
    expect(pdfBalanceState(failedOutcome(statement(), null))).toBe("unknown");
  });
  it("is match when the balance equation is ok", () => {
    expect(pdfBalanceState(okOutcome(gate()))).toBe("match");
  });
  it("is mismatch when the equation fails", () => {
    expect(
      pdfBalanceState(failedOutcome(statement(), gate({ balance_equation: "off by 1.00" }))),
    ).toBe("mismatch");
  });
  it("is unknown when a balance was not found", () => {
    expect(
      pdfBalanceState(
        failedOutcome(statement(), gate({ balance_equation: "opening balance not found" })),
      ),
    ).toBe("unknown");
    expect(
      pdfBalanceState(
        failedOutcome(statement(), gate({ balance_equation: "closing balance not found" })),
      ),
    ).toBe("unknown");
  });
});

describe("pdfBalanceGap", () => {
  const line = (cents: number) => ({
    line_key: `k${cents}`,
    date: "2024-01-05",
    amount_cents: cents,
    payee: null,
    memo: null,
    check_number: null,
    raw: "",
  });

  it("gives the expected and stated closing for a mismatch", () => {
    const stmt = statement({ lines: [line(1000), line(-250)] });
    expect(pdfBalanceGap(failedOutcome(stmt, gate({ balance_equation: "off by 1.00" })))).toEqual({
      expected_cents: 164025 + 750,
      stated_cents: 291565,
    });
  });

  it("is null for a match, unknown balances, a missing balance or no outcome", () => {
    expect(pdfBalanceGap(okOutcome(gate()))).toBeNull();
    expect(pdfBalanceGap(null)).toBeNull();
    const notFound = gate({ balance_equation: "opening balance not found" });
    expect(pdfBalanceGap(failedOutcome(statement(), notFound))).toBeNull();
    const noOpening = statement({ opening_balance: null });
    expect(
      pdfBalanceGap(failedOutcome(noOpening, gate({ balance_equation: "off by 1.00" }))),
    ).toBeNull();
  });
});
