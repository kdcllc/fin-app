// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { DataTable, type DataTableColumn } from "../../src/components";

interface Item {
  id: number;
  name: string;
}

const columns: Array<DataTableColumn<Item>> = [
  { id: "name", header: "Name", cell: (r) => r.name, sortValue: (r) => r.name },
];

function names(): string[] {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0].textContent ?? "");
}

describe("DataTable presorted", () => {
  afterEach(() => cleanup());

  const rows: Item[] = [
    { id: 1, name: "Charlie" },
    { id: 2, name: "Alpha" },
    { id: 3, name: "Bravo" },
  ];

  it("sorts rows itself by the active column", () => {
    render(
      <DataTable
        aria-label="Items"
        columns={columns}
        rows={rows}
        getRowId={(r) => String(r.id)}
        sort={{ columnId: "name", direction: "asc" }}
      />,
    );
    expect(names()).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("keeps the given order (no second sort) but still shows the sort state", () => {
    render(
      <DataTable
        aria-label="Items"
        columns={columns}
        rows={rows}
        presorted
        getRowId={(r) => String(r.id)}
        sort={{ columnId: "name", direction: "asc" }}
      />,
    );
    expect(names()).toEqual(["Charlie", "Alpha", "Bravo"]);
    expect(screen.getByRole("columnheader", { name: /Name/ }).getAttribute("aria-sort")).toBe(
      "ascending",
    );
  });
});
