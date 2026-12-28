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
});
