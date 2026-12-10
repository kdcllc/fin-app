// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DataTable, type DataTableColumn, type DataTableSort } from "../../src/components";
import { sortRows } from "../../src/components/sort-rows";

afterEach(cleanup);

interface Row {
  id: string;
  name: string | null;
  cents: number | null;
}

const ROWS: Row[] = [
  { id: "1", name: "banana", cents: 300 },
  { id: "2", name: null, cents: null },
  { id: "3", name: "Apple", cents: 100 },
  { id: "4", name: "cherry", cents: 100 },
  { id: "5", name: "apple2", cents: 200 },
];

const columns: Array<DataTableColumn<Row>> = [
  { id: "name", header: "Name", cell: (r) => r.name ?? "-", sortValue: (r) => r.name },
  {
    id: "amt",
    header: "Amount",
    cell: (r) => String(r.cents),
    align: "end",
    sortValue: (r) => r.cents,
  },
  { id: "plain", header: "Plain", cell: () => "x" },
];

const bodyRows = () => within(screen.getByRole("table")).getAllByRole("row").slice(1);
/** Text of one column (0 = name, 1 = amount) across the body rows. */
const col = (index: number) => bodyRows().map((tr) => tr.children[index].textContent);
const header = (name: string) => screen.getByRole("columnheader", { name: new RegExp(name) });
const sortButton = (name: string) => within(header(name)).getByRole("button");
const ORIGINAL = ["banana", "-", "Apple", "cherry", "apple2"];

describe("DataTable sorting (uncontrolled)", () => {
  it("cycles asc -> desc -> off with aria-sort on the th", async () => {
    const user = userEvent.setup();
    render(<DataTable aria-label="T" columns={columns} rows={ROWS} getRowId={(r) => r.id} />);
    expect(header("Name").getAttribute("aria-sort")).toBe("none");
    expect(col(0)).toEqual(ORIGINAL);

    await user.click(sortButton("Name"));
    expect(header("Name").getAttribute("aria-sort")).toBe("ascending");
    expect(col(0)).toEqual(["Apple", "apple2", "banana", "cherry", "-"]);

    await user.click(sortButton("Name"));
    expect(header("Name").getAttribute("aria-sort")).toBe("descending");
    expect(col(0)).toEqual(["cherry", "banana", "apple2", "Apple", "-"]);

    await user.click(sortButton("Name"));
    expect(header("Name").getAttribute("aria-sort")).toBe("none");
    expect(col(0)).toEqual(ORIGINAL);
  });

  it("sorts one column at a time, numerically, with stable ties and nulls last", async () => {
    const user = userEvent.setup();
    render(<DataTable aria-label="T" columns={columns} rows={ROWS} getRowId={(r) => r.id} />);
    await user.click(sortButton("Name"));
    await user.click(sortButton("Amount"));
    expect(header("Name").getAttribute("aria-sort")).toBe("none");
    expect(header("Amount").getAttribute("aria-sort")).toBe("ascending");
    // 100 (Apple before cherry: original order), 200, 300, null last
    expect(col(0)).toEqual(["Apple", "cherry", "apple2", "banana", "-"]);
    expect(col(1)).toEqual(["100", "100", "200", "300", "null"]);
  });

  it("keeps nulls last in descending order too", async () => {
    const user = userEvent.setup();
    render(<DataTable aria-label="T" columns={columns} rows={ROWS} getRowId={(r) => r.id} />);
    await user.click(sortButton("Amount"));
    await user.click(sortButton("Amount"));
    expect(col(1)).toEqual(["300", "200", "100", "100", "null"]);
    expect(col(0)).toEqual(["banana", "apple2", "Apple", "cherry", "-"]);
  });

  it("leaves non-sortable columns and non-sortable tables unchanged", () => {
    render(
      <DataTable
        aria-label="Plain"
        columns={[{ id: "a", header: "A", cell: (r: Row) => r.id }]}
        rows={ROWS}
        getRowId={(r) => r.id}
      />,
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(header("A").getAttribute("aria-sort")).toBeNull();
    cleanup();
    render(<DataTable aria-label="T" columns={columns} rows={ROWS} getRowId={(r) => r.id} />);
    expect(header("Plain").getAttribute("aria-sort")).toBeNull();
    expect(within(header("Plain")).queryByRole("button")).toBeNull();
  });

  it("moves keyboard row navigation with the sorted order", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <DataTable
        aria-label="T"
        columns={columns}
        rows={ROWS}
        getRowId={(r) => r.id}
        onSelect={onSelect}
      />,
    );
    await user.click(sortButton("Amount"));
    await user.click(screen.getByText("Apple"));
    await user.keyboard("{ArrowDown}");
    expect(onSelect).toHaveBeenLastCalledWith("4", ROWS[3]); // cherry follows Apple (both 100)
  });
});

describe("DataTable sorting (controlled)", () => {
  it("reflects the sort prop and reports changes without sorting internally", async () => {
    const user = userEvent.setup();
    const onSortChange = vi.fn();
    render(
      <DataTable
        aria-label="T"
        columns={columns}
        rows={ROWS}
        getRowId={(r) => r.id}
        sort={{ columnId: "amt", direction: "desc" }}
        onSortChange={onSortChange}
      />,
    );
    expect(header("Amount").getAttribute("aria-sort")).toBe("descending");
    await user.click(sortButton("Amount"));
    expect(onSortChange).toHaveBeenLastCalledWith(null);
    await user.click(sortButton("Name"));
    expect(onSortChange).toHaveBeenLastCalledWith({ columnId: "name", direction: "asc" });
    // controlled: the prop did not change, so neither did the table
    expect(header("Amount").getAttribute("aria-sort")).toBe("descending");
  });

  it("treats sort={null} as controlled and unsorted", async () => {
    const user = userEvent.setup();
    function Harness() {
      const [sort, setSort] = useState<DataTableSort | null>(null);
      return (
        <DataTable
          aria-label="T"
          columns={columns}
          rows={ROWS}
          getRowId={(r) => r.id}
          sort={sort}
          onSortChange={setSort}
        />
      );
    }
    render(<Harness />);
    expect(header("Name").getAttribute("aria-sort")).toBe("none");
    await user.click(sortButton("Name"));
    expect(header("Name").getAttribute("aria-sort")).toBe("ascending");
    await user.click(sortButton("Name"));
    await user.click(sortButton("Name"));
    expect(header("Name").getAttribute("aria-sort")).toBe("none");
  });

  it("ignores a sort for an unknown column", () => {
    render(
      <DataTable
        aria-label="T"
        columns={columns}
        rows={ROWS}
        getRowId={(r) => r.id}
        sort={{ columnId: "nope", direction: "asc" }}
      />,
    );
    expect(col(0)).toEqual(ORIGINAL);
  });
});

describe("sortRows", () => {
  it("sorts numbers before strings in both directions when types are mixed and is stable", () => {
    const rows = [
      { k: "b" as string | number, i: 0 },
      { k: 2 as string | number, i: 1 },
      { k: "b" as string | number, i: 2 },
      { k: 1 as string | number, i: 3 },
    ];
    expect(sortRows(rows, (r) => r.k, "asc").map((r) => r.i)).toEqual([3, 1, 0, 2]);
    // Direction reverses order within each type only; numbers stay first.
    expect(sortRows(rows, (r) => r.k, "desc").map((r) => r.i)).toEqual([1, 3, 0, 2]);
  });
});
