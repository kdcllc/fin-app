import { describe, expect, it } from "vitest";
import {
  assembleVisionStatement,
  flipStatementLines,
  majorityKind,
  recheckPdfBalance,
  type StatementKind,
  type VisionChunkRaw,
  type VisionRawRead,
} from "../../src/core";

// ---------------------------------------------------------------------------
// Raw-read builders (no model call: assembly is local)

const NULLS = {
  period_start: null,
  period_end: null,
  opening_balance: null,
  closing_balance: null,
};

function chunk(
  first: number,
  last: number,
  kind: StatementKind,
  o: Partial<VisionChunkRaw> = {},
): VisionChunkRaw {
  return { first_page: first, last_page: last, statement_kind: kind, ...NULLS, lines: [], ...o };
}

function read(pageCount: number, chunks: VisionChunkRaw[]): VisionRawRead {
  return { page_count: pageCount, chunks, fingerprint: "vision", content_hash: "ab".repeat(32) };
}

/** A synthetic statement: pages 1-3 labelled bank, pages 4-6 labelled card. */
function syntheticMixedRead(): VisionRawRead {
  return read(6, [
    chunk(1, 3, "bank", { period_start: "2026-11-01", opening_balance: "1,640.25" }),
    chunk(4, 6, "card", {
      period_end: "2026-11-30",
      closing_balance: "2,915.65",
      lines: [{ date: "2026-11-15", description: "DEPOSIT", amount: "1,275.40", page: 5 }],
    }),
  ]);
}

// ---------------------------------------------------------------------------
describe("assembleVisionStatement", () => {
  it("assembles a bank/card-labelled statement to ok with nothing unparsed", () => {
    const raw = syntheticMixedRead();
    const { outcome, page_summary } = assembleVisionStatement(raw, majorityKind(raw));
    expect(majorityKind(raw)).toBe("bank");
    expect(outcome.status).toBe("ok");
    expect(outcome.unparsed).toEqual([]);
    expect(outcome.method).toBe("vision");
    expect(outcome.fingerprint).toBe("vision");
    expect(outcome.content_hash).toBe("ab".repeat(32));
    expect(outcome.gate?.ok).toBe(true);
    expect(outcome.gate?.checks.find((c) => c.id === "balance_equation")).toMatchObject({
      ok: true,
      detail: "opening 1640.25 + transactions 1275.40 = closing 2915.65",
    });
    expect(outcome.gate?.checks.find((c) => c.id === "coverage")).toMatchObject({
      ok: true,
      detail: "every item the model returned was read",
    });
    expect(outcome.gate?.checks.find((c) => c.id === "running_balance")).toMatchObject({
      ok: true,
      detail: "not applicable (vision)",
    });
    if (outcome.status !== "ok") return;
    expect(outcome.layout.sign).toBe("bank");
    expect(outcome.statement.lines).toHaveLength(1);
    expect(outcome.statement.lines[0]).toMatchObject({
      date: "2026-11-15",
      amount_cents: 127540,
      payee: "DEPOSIT",
    });
    expect(outcome.statement.lines[0].line_key).toMatch(/^pdf:2026-11-15:127540:[0-9a-f]{8}:0$/);
    expect(outcome.statement.opening_balance).toEqual({
      amount_cents: 164025,
      date: "2026-11-01",
    });
    expect(outcome.statement.ledger_balance).toEqual({ amount_cents: 291565, date: "2026-11-30" });
    expect(page_summary.map((r) => [r.page, r.kind_label, r.kind_mismatch])).toEqual([
      [1, "bank", false],
      [2, "bank", false],
      [3, "bank", false],
      [4, "card", true],
      [5, "card", true],
      [6, "card", true],
    ]);
  });

  it("never turns a label mismatch into an unparsed item, for either kind", () => {
    for (const kind of ["bank", "card"] as const) {
      const { outcome, page_summary } = assembleVisionStatement(syntheticMixedRead(), kind);
      expect(outcome.unparsed).toEqual([]);
      expect(outcome.statement?.unparsed).toEqual([]);
      expect(outcome.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(true);
      expect(page_summary.filter((r) => r.kind_mismatch)).toHaveLength(3);
    }
  });

  it("follows the kind argument: card flips line signs and balances", () => {
    const bank = assembleVisionStatement(syntheticMixedRead(), "bank").outcome;
    const card = assembleVisionStatement(syntheticMixedRead(), "card").outcome;
    expect(bank.status).toBe("ok");
    expect(card.status).toBe("ok");
    if (bank.status !== "ok" || card.status !== "ok") return;
    expect(bank.layout.sign).toBe("bank");
    expect(card.layout.sign).toBe("card");
    expect(bank.statement.lines[0].amount_cents).toBe(127540);
    expect(card.statement.lines[0].amount_cents).toBe(-127540);
    expect(card.statement.lines[0].line_key).toMatch(/^pdf:2026-11-15:-127540:[0-9a-f]{8}:0$/);
    expect(bank.statement.opening_balance?.amount_cents).toBe(164025);
    expect(card.statement.opening_balance?.amount_cents).toBe(-164025);
    expect(bank.statement.ledger_balance?.amount_cents).toBe(291565);
    expect(card.statement.ledger_balance?.amount_cents).toBe(-291565);
    expect(card.gate.checks.find((c) => c.id === "balance_equation")?.detail).toBe(
      "opening 1640.25 - transactions -1275.40 = closing 2915.65",
    );
  });

  it("keeps conflicting period and balance values as unparsed items and fails coverage", () => {
    const raw = read(4, [
      chunk(1, 3, "bank", { period_start: "2026-11-01", opening_balance: "10.00" }),
      chunk(4, 4, "bank", {
        period_start: "2026-11-02",
        opening_balance: "11.00",
        period_end: "2026-11-30",
        closing_balance: "10.00",
      }),
    ]);
    const { outcome, page_summary } = assembleVisionStatement(raw, "bank");
    expect(outcome.status).toBe("gate_failed");
    expect(outcome.unparsed).toEqual([
      {
        raw: "2026-11-02",
        reason: "conflicting period_start across pages",
        location: "vision page 4 period_start",
      },
      {
        raw: "11.00",
        reason: "conflicting opening_balance across pages",
        location: "vision page 4 opening_balance",
      },
    ]);
    expect(outcome.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
    expect(outcome.gate?.checks.find((c) => c.id === "balance_equation")?.ok).toBe(true);
    if (outcome.status === "gate_failed") {
      expect(outcome.message).toBe("Balance checks failed: coverage.");
      expect(outcome.layout).toBeNull();
    }
    expect(page_summary.map((r) => r.unread)).toEqual([0, 0, 0, 2]);
  });

  it("keeps the FIRST chunk's period and balances when later chunks disagree (F19)", () => {
    const raw = read(2, [
      chunk(1, 1, "bank", {
        period_start: "2026-11-01",
        period_end: "2026-11-30",
        opening_balance: "10.00",
        closing_balance: "10.00",
      }),
      chunk(2, 2, "bank", {
        period_start: "2026-11-02",
        period_end: "2026-12-01",
        opening_balance: "11.00",
        closing_balance: "12.00",
      }),
    ]);
    const { outcome } = assembleVisionStatement(raw, "bank");
    const st = outcome.statement!;
    expect(st.period_start).toBe("2026-11-01");
    expect(st.period_end).toBe("2026-11-30");
    expect(st.opening_balance).toEqual({ amount_cents: 1000, date: "2026-11-01" });
    expect(st.ledger_balance).toEqual({ amount_cents: 1000, date: "2026-11-30" });
    // Four disagreements, each reported against the later page.
    expect(outcome.unparsed.map((u) => u.reason)).toEqual([
      "conflicting period_start across pages",
      "conflicting period_end across pages",
      "conflicting opening_balance across pages",
      "conflicting closing_balance across pages",
    ]);
    expect(outcome.unparsed.every((u) => u.location.startsWith("vision page 2 "))).toBe(true);
  });

  it("fills a missing value from a later chunk without reporting a conflict", () => {
    const raw = read(2, [
      chunk(1, 1, "bank", { opening_balance: "10.00", period_start: "2026-11-01" }),
      chunk(2, 2, "bank", { closing_balance: "10.00", period_end: "2026-11-30" }),
    ]);
    const { outcome } = assembleVisionStatement(raw, "bank");
    expect(outcome.unparsed).toEqual([]);
    expect(outcome.statement!.opening_balance).toEqual({ amount_cents: 1000, date: "2026-11-01" });
    expect(outcome.statement!.ledger_balance).toEqual({ amount_cents: 1000, date: "2026-11-30" });
  });

  it("reports a line whose description is not text, for every non-string kind (F14)", () => {
    const bad: unknown[] = [42, null, ["x"], { a: 1 }];
    const raw = read(1, [
      chunk(1, 1, "bank", {
        lines: bad.map((description) => ({
          date: "2026-11-05",
          description,
          amount: "1.00",
          page: 1,
        })),
      }),
    ]);
    const { outcome, page_summary } = assembleVisionStatement(raw, "bank");
    expect(outcome.statement?.lines ?? []).toHaveLength(0);
    expect(outcome.unparsed.map((u) => [u.location, u.reason])).toEqual(
      bad.map((_, i) => [`vision page 1 item ${i + 1}`, "description is not text"]),
    );
    expect(outcome.gate?.checks.find((c) => c.id === "coverage")?.ok).toBe(false);
    expect(page_summary[0]).toMatchObject({ lines: 0, unread: 4 });
  });

  it("reports a non-string date or amount without dropping later lines (F14)", () => {
    const raw = read(1, [
      chunk(1, 1, "bank", {
        lines: [
          { date: 20261105, description: "A", amount: "1.00" },
          { date: "2026-11-05", description: "B", amount: 1 },
          { date: "2026-11-05", description: "C", amount: "1.00" },
        ],
      }),
    ]);
    const { outcome } = assembleVisionStatement(raw, "bank");
    expect(outcome.statement!.lines.map((l) => l.payee)).toEqual(["C"]);
    expect(outcome.unparsed.map((u) => u.reason)).toEqual([
      "unreadable date",
      "amount is not a string as printed",
    ]);
  });

  it("is deterministic: the same input gives deep-equal results", () => {
    const a = assembleVisionStatement(syntheticMixedRead(), "bank");
    const b = assembleVisionStatement(syntheticMixedRead(), "bank");
    expect(b).toEqual(a);
    const raw = syntheticMixedRead();
    const snapshot = JSON.stringify(raw);
    assembleVisionStatement(raw, "card");
    expect(JSON.stringify(raw)).toBe(snapshot);
  });
});

// ---------------------------------------------------------------------------
describe("majorityKind", () => {
  it("returns the label held by more chunks", () => {
    expect(
      majorityKind(read(9, [chunk(1, 3, "bank"), chunk(4, 6, "card"), chunk(7, 9, "card")])),
    ).toBe("card");
    expect(
      majorityKind(read(9, [chunk(1, 3, "card"), chunk(4, 6, "bank"), chunk(7, 9, "bank")])),
    ).toBe("bank");
  });

  it("breaks a tie with the first chunk's label", () => {
    expect(majorityKind(read(6, [chunk(1, 3, "card"), chunk(4, 6, "bank")]))).toBe("card");
    expect(majorityKind(read(6, [chunk(1, 3, "bank"), chunk(4, 6, "card")]))).toBe("bank");
  });

  it("returns bank for a read with zero chunks", () => {
    expect(majorityKind(read(0, []))).toBe("bank");
  });
});

// ---------------------------------------------------------------------------
describe("page summary", () => {
  const line = (page: unknown, n: number) => ({
    date: "2026-11-05",
    description: `ITEM ${n}`,
    amount: "1.00",
    page,
  });

  it("counts lines on valid pages, and missing or out-of-range pages on the chunk's first page", () => {
    const raw = read(5, [
      chunk(1, 3, "bank", {
        lines: [
          line(1, 1),
          line(3, 2),
          line(3, 3),
          { date: "2026-11-05", description: "NO PAGE", amount: "1.00" },
          line(4, 5), // outside chunk 1's range (belongs to chunk 2's pages)
          line(0, 6),
          line(2.5, 7),
          line("2", 8),
          line(null, 9),
        ],
      }),
      chunk(4, 5, "bank", {
        lines: [line(5, 10), line(9, 11), line(1, 12)],
      }),
    ]);
    const { outcome, page_summary } = assembleVisionStatement(raw, "bank");
    // Every line is read: an invalid page never drops a line.
    expect(outcome.statement?.lines).toHaveLength(12);
    expect(page_summary).toEqual([
      { page: 1, lines: 7, unread: 0, kind_label: "bank", kind_mismatch: false },
      { page: 2, lines: 0, unread: 0, kind_label: "bank", kind_mismatch: false },
      { page: 3, lines: 2, unread: 0, kind_label: "bank", kind_mismatch: false },
      { page: 4, lines: 2, unread: 0, kind_label: "bank", kind_mismatch: false },
      { page: 5, lines: 1, unread: 0, kind_label: "bank", kind_mismatch: false },
    ]);
  });

  it("attributes unread items to their line page, else to the chunk's first page", () => {
    const raw = read(6, [
      chunk(1, 3, "card", {
        opening_balance: "lots",
        lines: [
          { date: "Nov 5", description: "BAD DATE", amount: "1.00", page: 2 },
          { date: "2026-11-05", description: "BAD AMT", amount: "ten", page: 9 },
          "junk",
          { date: "2026-11-05", description: "OK", amount: "1.00", page: 3 },
        ],
      }),
      chunk(4, 6, "bank", {
        period_end: "30/11/2026",
        lines: [{ date: "2026-11-06", description: "FLOAT", amount: 4.5, page: 6 }],
      }),
    ]);
    const { outcome, page_summary } = assembleVisionStatement(raw, "card");
    expect(outcome.unparsed.map((u) => [u.location, u.reason])).toEqual([
      ["vision page 1 opening balance", "unreadable opening balance"],
      ["vision page 2 item 1", "unreadable date"],
      ["vision page 1 item 2", "unreadable amount"],
      ["vision page 1 item 3", "not an object"],
      ["vision page 4 period end", "unreadable period end"],
      ["vision page 6 item 1", "amount is not a string as printed"],
    ]);
    expect(page_summary.map((r) => [r.page, r.lines, r.unread, r.kind_mismatch])).toEqual([
      [1, 0, 3, false],
      [2, 0, 1, false],
      [3, 1, 0, false],
      [4, 0, 1, true],
      [5, 0, 0, true],
      [6, 0, 1, true],
    ]);
  });
});

describe("sections in a vision read", () => {
  const item = (description: string, amount: string, section?: string | null) => ({
    date: "2031-03-04",
    description,
    amount,
    ...(section === undefined ? {} : { section }),
  });
  const one = (lines: unknown[], o: Partial<VisionChunkRaw> = {}) =>
    read(1, [
      chunk(1, 1, "bank", {
        period_start: "2031-03-01",
        period_end: "2031-03-31",
        lines,
        ...o,
      }),
    ]);
  const result = (raw: VisionRawRead, kind: StatementKind = "bank") =>
    assembleVisionStatement(raw, kind).outcome.statement?.lines.map((l) => [
      l.amount_cents,
      l.direction_uncertain,
    ]);
  const TWO = [
    item("ALPHA", "90.00", "Deposits and Additions"),
    item("BETA", "40.00", "Cash Withdrawals"),
  ];

  it("gives unsigned amounts their section's direction, confirmed by the balances", () => {
    const raw = one(TWO, { opening_balance: "100.00", closing_balance: "150.00" });
    const { outcome } = assembleVisionStatement(raw, "bank");
    expect(outcome.status).toBe("ok");
    expect(result(raw)).toEqual([
      [9000, undefined],
      [-4000, undefined],
    ]);
    const line = outcome.statement?.lines[1];
    expect(line?.previous_line_key).toBe(line?.line_key.replace(":-4000:", ":4000:"));
    expect(outcome.statement?.lines[0].previous_line_key).toBeUndefined();
  });

  it("marks the lines uncertain when nothing confirms them", () => {
    expect(result(one(TWO))).toEqual([
      [9000, true],
      [-4000, true],
    ]);
    expect(result(one([item("ALPHA", "90.00"), item("BETA", "40.00", null)]))).toEqual([
      [9000, true],
      [4000, true],
    ]);
  });

  it("drops the sections when only the result without them balances", () => {
    const raw = one(TWO, { opening_balance: "100.00", closing_balance: "230.00" });
    expect(result(raw)).toEqual([
      [9000, undefined],
      [4000, undefined],
    ]);
  });

  it("ignores sections in a signed column and for a card", () => {
    expect(result(one([...TWO, item("GAMMA", "-5.00", "Fees")]))).toEqual([
      [9000, true],
      [4000, true],
      [-500, undefined],
    ]);
    expect(result(one(TWO), "card")).toEqual([
      [-9000, undefined],
      [-4000, undefined],
    ]);
  });

  it("continues a section onto the next request's pages until another is named", () => {
    const raw = read(6, [
      chunk(1, 3, "bank", { lines: [TWO[1]] }),
      chunk(4, 6, "bank", {
        lines: [item("GAMMA", "3.00"), item("DELTA", "4.00", "Deposits"), item("EPS", "5.00")],
      }),
    ]);
    expect(result(raw)?.map((r) => r[0])).toEqual([-4000, -300, 400, 500]);
  });
});

describe("recheckPdfBalance", () => {
  function unbalanced(kind: StatementKind, closing: string | null) {
    return assembleVisionStatement(
      read(1, [
        chunk(1, 1, kind, {
          period_start: "2031-03-01",
          period_end: "2031-03-31",
          opening_balance: "100.00",
          closing_balance: closing,
          lines: [{ date: "2031-03-04", description: "ALPHA", amount: "40.00" }],
        }),
      ]),
      kind,
    ).outcome;
  }
  const eq = (o: ReturnType<typeof unbalanced>) =>
    o.gate?.checks.find((c) => c.id === "balance_equation");

  it.each([
    ["bank", "60.00", "opening 100.00 + transactions -40.00 = closing 60.00", -4000],
    ["card", "60.00", "opening 100.00 - transactions 40.00 = closing 60.00", 4000],
  ] as const)(
    "turns a failed %s read into ok when the flip balances",
    (kind, closing, detail, c) => {
      const before = unbalanced(kind, closing);
      expect(before.status).toBe("gate_failed");
      if (before.statement === null) throw new Error("no statement");
      const key = before.statement.lines[0].line_key;
      const after = recheckPdfBalance(before, flipStatementLines(before.statement, [key]));
      expect(after.status).toBe("ok");
      expect(after.gate?.ok).toBe(true);
      expect(eq(after)?.detail).toBe(detail);
      expect(after.statement?.lines[0]).toMatchObject({ line_key: key, amount_cents: c });
      expect(after.layout?.sign).toBe(kind);

      // Flipping back fails again, and the running balance check follows the equation.
      if (after.statement === null) throw new Error("no statement");
      const back = recheckPdfBalance(after, flipStatementLines(after.statement, [key]));
      expect(back.status).toBe("gate_failed");
      expect(back.gate?.checks.find((x) => x.id === "running_balance")?.ok).toBe(false);
      expect("message" in back && back.message).toBe(
        "Balance checks failed: balance_equation, running_balance.",
      );
    },
  );

  it("reads the sign from the gate, never from the text of a check, when there is no layout", () => {
    const before = unbalanced("card", "60.00");
    if (before.statement === null || before.gate === null) throw new Error("no statement");
    const key = before.statement.lines[0].line_key;
    const misleading = {
      ...before,
      layout: null,
      gate: {
        ...before.gate,
        checks: before.gate.checks.map((c) =>
          c.id === "balance_equation"
            ? { ...c, detail: "opening 100.00 + transactions -40.00 = closing 60.00" }
            : c,
        ),
      },
    } as typeof before;
    const after = recheckPdfBalance(misleading, flipStatementLines(before.statement, [key]));
    expect(after.status).toBe("ok");
    expect(eq(after)?.detail).toBe("opening 100.00 - transactions 40.00 = closing 60.00");
  });

  it("says not found when a balance is not stored", () => {
    const before = unbalanced("bank", null);
    if (before.statement === null) throw new Error("no statement");
    const after = recheckPdfBalance(before, before.statement);
    expect(after.status).toBe("gate_failed");
    expect(eq(after)).toMatchObject({ ok: false, detail: "closing balance not found" });
  });
});
