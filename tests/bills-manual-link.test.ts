import { describe, expect, it } from "vitest";
import {
  filterManualCandidates,
  manualWindow,
  type ManualCandidate,
} from "../src/pages/bills/bill-matching-data";

const bill = {
  payee_id: 1,
  payee_name: "Lumen Satellite",
  amount_due_cents: 4500,
  anchor: "2026-11-15",
};

function row(over: Partial<ManualCandidate> & { transaction_id: number }): ManualCandidate {
  return {
    date: "2026-11-10",
    account: "Invented Checking",
    payee_id: 1,
    payee: "Lumen Satellite",
    memo: "",
    amount_cents: 1000,
    ...over,
  };
}

describe("manualWindow", () => {
  it("uses the bill's month when it has no dates", () => {
    expect(
      manualWindow({ period: "2026-11", due_date: null, statement_date: null }, "bill"),
    ).toEqual({ from: "2026-10-22", to: "2026-12-20" });
  });

  it("spans statement to due date with slack, and reaches back a year for 12m", () => {
    const b = { period: "2026-11", due_date: "2026-11-25", statement_date: "2026-11-05" };
    expect(manualWindow(b, "bill")).toEqual({ from: "2026-10-26", to: "2026-12-15" });
    expect(manualWindow(b, "12m").from).toBe("2025-11-05");
  });
});

describe("filterManualCandidates", () => {
  // Fails if the picker shows every outflow in the range instead of the bill's payee.
  it("shows only the bill's payee by default, by id, name key or memo", () => {
    const rows = [
      row({ transaction_id: 1 }),
      row({ transaction_id: 2, payee_id: 9, payee: "LUMEN SATELLITE 4411" }),
      row({ transaction_id: 3, payee_id: null, payee: "", memo: "ACH Lumen Satellite autopay" }),
      row({ transaction_id: 4, payee_id: 8, payee: "Corner Grocer" }),
    ];
    const ids = (r: ManualCandidate[]) => r.map((x) => x.transaction_id).sort();
    expect(ids(filterManualCandidates(rows, bill, { allPayees: false, search: "" }))).toEqual([
      1, 2, 3,
    ]);
    expect(ids(filterManualCandidates(rows, bill, { allPayees: true, search: "" }))).toEqual([
      1, 2, 3, 4,
    ]);
  });

  it("searches payee, memo, account and amount, every word", () => {
    const rows = [
      row({ transaction_id: 1, payee_id: 8, payee: "Corner Grocer", amount_cents: 1234 }),
      row({ transaction_id: 2, payee_id: 8, payee: "Corner Grocer", amount_cents: 999 }),
    ];
    const found = filterManualCandidates(rows, bill, { allPayees: true, search: "grocer 12.34" });
    expect(found.map((r) => r.transaction_id)).toEqual([1]);
  });

  it("puts the amount due first, then the date nearest the bill", () => {
    const rows = [
      row({ transaction_id: 1, date: "2026-11-14" }),
      row({ transaction_id: 2, date: "2026-11-01", amount_cents: 4500 }),
      row({ transaction_id: 3, date: "2026-10-20" }),
    ];
    const found = filterManualCandidates(rows, bill, { allPayees: false, search: "" });
    expect(found.map((r) => r.transaction_id)).toEqual([2, 1, 3]);
  });
});
