// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DataTable } from "../src/components";

interface Row {
  id: string;
  name: string;
}
const ROWS: Row[] = ["Alpha", "Bravo", "Charlie", "Delta", "Echo"].map((name) => ({
  id: name.toLowerCase(),
  name,
}));
const COLUMNS = [
  { id: "name", header: "Name", cell: (r: Row) => r.name, sortValue: (r: Row) => r.name },
];

function Harness({ selectable, zebra = false }: { selectable: boolean; zebra?: boolean }) {
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <>
      <output data-testid="checked">{[...checked].sort().join(",")}</output>
      <output data-testid="selected">{selected ?? ""}</output>
      <DataTable
        aria-label="Things"
        columns={COLUMNS}
        rows={ROWS}
        getRowId={(r) => r.id}
        zebra={zebra}
        onSelect={(id) => setSelected(id)}
        {...(selectable
          ? {
              checkedIds: checked,
              onCheckedChange: setChecked,
              checkLabel: (r: Row) => `Pick ${r.name}`,
            }
          : {})}
      />
    </>
  );
}

afterEach(cleanup);
const checkedText = () => screen.getByTestId("checked").textContent;

describe("DataTable checkbox selection", () => {
  it("header box checks all shown rows, shows indeterminate for some, clears all", async () => {
    const user = userEvent.setup();
    render(<Harness selectable />);
    const all = screen.getByRole("checkbox", { name: /Select all rows/ }) as HTMLInputElement;
    await user.click(all);
    expect(checkedText()).toBe("alpha,bravo,charlie,delta,echo");
    expect(all.checked).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "Pick Bravo" }));
    expect(checkedText()).toBe("alpha,charlie,delta,echo");
    expect(all.checked).toBe(false);
    expect(all.indeterminate).toBe(true);
    await user.click(all);
    expect(checkedText()).toBe("alpha,bravo,charlie,delta,echo");
    await user.click(all);
    expect(checkedText()).toBe("");
    expect(all.indeterminate).toBe(false);
  });

  it("Shift+click checks the range from the last clicked row, and clears it the same way", async () => {
    const user = userEvent.setup();
    render(<Harness selectable />);
    await user.click(screen.getByRole("checkbox", { name: "Pick Bravo" }));
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("checkbox", { name: "Pick Delta" }));
    await user.keyboard("{/Shift}");
    expect(checkedText()).toBe("bravo,charlie,delta");
    await user.click(screen.getByRole("checkbox", { name: "Pick Delta" }));
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("checkbox", { name: "Pick Bravo" }));
    await user.keyboard("{/Shift}");
    expect(checkedText()).toBe("");
  });

  it("Shift+click starts at the last clicked row, not its old position, after a sort", async () => {
    const user = userEvent.setup();
    render(<Harness selectable />);
    await user.click(screen.getByRole("checkbox", { name: "Pick Alpha" }));
    await user.click(screen.getByRole("button", { name: /Name/ }));
    await user.click(screen.getByRole("button", { name: /Name/ }));
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("checkbox", { name: "Pick Bravo" }));
    await user.keyboard("{/Shift}");
    expect(checkedText()).toBe("alpha,bravo");
  });

  it("checking does not change the row selection", async () => {
    const user = userEvent.setup();
    render(<Harness selectable />);
    await user.click(screen.getByRole("checkbox", { name: "Pick Charlie" }));
    expect(screen.getByTestId("selected").textContent).toBe("");
    await user.click(screen.getByText("Echo"));
    expect(screen.getByTestId("selected").textContent).toBe("echo");
    expect(checkedText()).toBe("charlie");
  });

  it("renders no checkbox column without the props", () => {
    render(<Harness selectable={false} />);
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.getAllByRole("columnheader")).toHaveLength(1);
    expect(document.querySelector("col.ui-col--check")).toBeNull();
    expect(document.querySelectorAll("tbody tr:first-child td")).toHaveLength(1);
  });
});
