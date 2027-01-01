// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { parseCsvTable } from "../src/core";
import {
  guessInvestmentCsvMapping,
  type InvestmentCsvMapping,
} from "../src/core/investments/import-csv";
import { ImportCsvMappingCard } from "../src/modules/investments/ImportCsvMappingCard";

// Invented layout and FAKE ticker (CLAUDE.md rule 6).
const text = [
  "Trade Date,Action,Symbol,Description,Quantity,Amount",
  "2024-05-01,Bought,EXA,Example Alpha,5,50.00",
  "2024-05-02,Mystery,EXA,Example Alpha,,9.00",
  "2024-05-03,Paid Out,,Cash,,20.00",
].join("\n");
const table = parseCsvTable(text);
const header = table.rows[0];
const rows = table.rows.slice(1);

function Harness({ onSave }: { onSave: () => void }) {
  const [mapping, setMapping] = useState<InvestmentCsvMapping>(
    guessInvestmentCsvMapping(header, rows),
  );
  return (
    <ImportCsvMappingCard
      header={header}
      rows={rows}
      mapping={mapping}
      onChange={setMapping}
      onSave={onSave}
    />
  );
}

afterEach(cleanup);

describe("ImportCsvMappingCard", () => {
  it("previews parsed rows, counts not-imported rows and updates on change", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<Harness onSave={onSave} />);
    // Only the Bought row parses; Mystery and Paid Out are not mapped.
    expect(screen.getByText("2 rows not imported")).toBeTruthy();
    expect(screen.getAllByText("buy").length).toBeGreaterThan(0);

    await user.selectOptions(screen.getByLabelText("Action: paid out"), "cash_out");
    expect(screen.getByText("1 rows not imported")).toBeTruthy();
    expect(screen.getByText("-2000")).toBeTruthy();

    await user.selectOptions(screen.getByLabelText("Amount column"), "");
    expect(screen.getByText("3 rows not imported")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Save mapping" }));
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("E9: Amount excludes fees is unchecked by default and changes the parsed amounts when ticked", async () => {
    const feeText = [
      "Trade Date,Action,Symbol,Description,Quantity,Fees,Amount",
      "2024-05-01,Bought,EXA,Example Alpha,5,1.00,50.00",
    ].join("\n");
    const feeTable = parseCsvTable(feeText);
    function FeeHarness() {
      const [mapping, setMapping] = useState<InvestmentCsvMapping>(
        guessInvestmentCsvMapping(feeTable.rows[0], feeTable.rows.slice(1)),
      );
      return (
        <ImportCsvMappingCard
          header={feeTable.rows[0]}
          rows={feeTable.rows.slice(1)}
          mapping={mapping}
          onChange={setMapping}
          onSave={() => undefined}
        />
      );
    }
    const user = userEvent.setup();
    render(<FeeHarness />);
    const box = screen.getByRole("checkbox", { name: "Amount excludes fees" }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    // The amount already is the net cash figure: a buy of 50.00 is -5000 cents.
    expect(screen.getByText("-5000")).toBeTruthy();
    await user.click(box);
    expect(box.checked).toBe(true);
    // Fees are charged on top: 50.00 + 1.00.
    expect(screen.getByText("-5100")).toBeTruthy();
  });

  it("E9: a saved mapping's amountExcludesFees shows as ticked", () => {
    const base = guessInvestmentCsvMapping(header, rows);
    render(
      <ImportCsvMappingCard
        header={header}
        rows={rows}
        mapping={{ ...base, amountExcludesFees: true }}
        onChange={() => undefined}
        onSave={() => undefined}
      />,
    );
    expect(
      (screen.getByRole("checkbox", { name: "Amount excludes fees" }) as HTMLInputElement).checked,
    ).toBe(true);
  });
});
