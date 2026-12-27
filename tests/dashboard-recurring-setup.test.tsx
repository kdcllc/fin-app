// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RecurringSetup } from "../src/pages/dashboard/RecurringSetup";
import { formatLongDate } from "../src/components/date-utils";
import type { RecurringBillSuggestion } from "../src/core";
import { openTestDb } from "./support/test-db";

afterEach(cleanup);

// Invented payee and date only.
const suggestion: RecurringBillSuggestion = {
  payee_id: 1,
  payee_name: "Sample Utility Co",
  frequency: "monthly",
  expected_amount_cents: 12_000,
  due_day: 5,
  anchor_month: 1,
  anchor_phase: 0,
  sample_payment_count: 4,
  last_payment_date: "2026-11-20",
};

function setup(suggestions: RecurringBillSuggestion[]) {
  const t = openTestDb();
  const view = render(
    <RecurringSetup
      repos={t.repos}
      recurringBills={[]}
      payees={[]}
      suggestions={suggestions}
      toleranceText="3"
      onToleranceChange={vi.fn()}
      open
      onOpenChange={vi.fn()}
      onChanged={async () => undefined}
      onStatus={vi.fn()}
      onError={vi.fn()}
    />,
  );
  return { t, view };
}

describe("RecurringSetup polish", () => {
  it("shows a suggestion's last payment date as a long date, not the ISO text", () => {
    const { t } = setup([suggestion]);
    const expected = formatLongDate({ y: 2026, m: 11, d: 20 });
    const summary = screen.getByText(/suggestion/, { selector: "div" });
    expect(summary.textContent).toContain(`(last ${expected}).`);
    expect(summary.textContent).not.toContain("2026-11-20");
    t.close();
  });

  it("leaves a non-ISO last payment date as given", () => {
    const { t } = setup([{ ...suggestion, last_payment_date: "sometime" }]);
    expect(screen.getByText(/suggestion/, { selector: "div" }).textContent).toContain(
      "(last sometime).",
    );
    t.close();
  });

  it("the expected-amount placeholder is an example that ends in an ellipsis", () => {
    const { t } = setup([]);
    const input = screen.getByLabelText("Recurring expected amount") as HTMLInputElement;
    expect(input.placeholder).toBe("For example 120.00…");
    t.close();
  });
});
