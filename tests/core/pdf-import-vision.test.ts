import { describe, expect, it } from "vitest";
import {
  assembleVisionStatement,
  majorityKind,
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
      ["vision page 1 item 1", "unreadable date"],
      ["vision page 1 item 2", "unreadable amount"],
      ["vision page 1 item 3", "not an object"],
      ["vision page 4 period end", "unreadable period end"],
      ["vision page 4 item 1", "amount is not a string as printed"],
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
