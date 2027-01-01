// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const getDataUrlMock = vi.fn<(options?: unknown) => string>(() => "data:image/png;base64,AA==");
const setOptionMock = vi.fn<(option?: unknown, notMerge?: boolean) => void>();

vi.mock("echarts", () => ({
  init: vi.fn(() => ({
    setOption: setOptionMock,
    dispose: vi.fn(),
    resize: vi.fn(),
    getDataURL: getDataUrlMock,
  })),
}));

const exportReportPdfMock = vi.fn<(path: string, spec: ReportPdfSpec) => Promise<void>>(
  async () => undefined,
);
const exportReportCsvMock = vi.fn<(path: string, content: string) => Promise<void>>(
  async () => undefined,
);
const exportReportXlsxMock = vi.fn<(path: string, spec: ReportXlsxSpec) => Promise<void>>(
  async () => undefined,
);
const pickSavePathMock = vi.fn(async () => null as string | null);

import * as core from "../src/core";
import { AccountChangesContext } from "../src/account-changes";
import { ReportsPage } from "../src/pages/ReportsPage";
import type { ReportPdfSpec } from "../src/report-pdf";
import type { ReportXlsxSpec } from "../src/report-xlsx";
import { REPORT_TYPES, resolveQueryWindow } from "../src/pages/reports-page-utils";
import { buildReportFilter } from "../src/pages/reports-page-utils";
import { REPORT_FIXTURE_ALL_TIME, seedReportingFixture } from "./support/report-fixture";
import { openTestDb, type TestDb } from "./support/test-db";
import { PDF_EXPORT_BACKGROUND, chartThemeTokens } from "../src/pages/report-charts";

const AS_OF = new Date(2026, 7, 16);

describe("resolveQueryWindow", () => {
  it("expands YoY only for calendar-year preset", () => {
    expect(
      resolveQueryWindow("year-over-year", "calendar-year", 2026, {
        from: "2026-01-01",
        to: "2026-12-31",
      }),
    ).toEqual({ from: "2025-01-01", to: "2026-12-31" });

    const trailing = core.trailing12Window(AS_OF);
    expect(resolveQueryWindow("year-over-year", "trailing-12", 2026, trailing)).toEqual(trailing);
  });
});

describe("ReportsPage", () => {
  let fixtureDb: TestDb | null = null;
  let runReportQuerySpy: MockInstance<typeof core.runReportQuery>;

  beforeEach(() => {
    fixtureDb = openTestDb();
    runReportQuerySpy = vi.spyOn(core, "runReportQuery");
    exportReportPdfMock.mockClear();
    exportReportCsvMock.mockClear();
    exportReportXlsxMock.mockClear();
    pickSavePathMock.mockClear();
    getDataUrlMock.mockClear();
    setOptionMock.mockClear();
  });

  afterEach(() => {
    runReportQuerySpy.mockRestore();
    fixtureDb?.close();
    fixtureDb = null;
    cleanup();
  });

  async function seedFixtureBook(options?: { withArchivedEntities?: boolean }) {
    if (!fixtureDb) throw new Error("fixture db not available");
    return seedReportingFixture(fixtureDb, options);
  }

  async function waitForSeededFilters() {
    const accountSelect = screen.getByLabelText("Account filter");
    const categorySelect = screen.getByLabelText("Category filter");
    await within(accountSelect).findByRole("option", { name: "Checking" }, { timeout: 10_000 });
    await within(categorySelect).findByRole("option", { name: "Utilities" }, { timeout: 10_000 });
    return { accountSelect, categorySelect };
  }

  it("first paint uses the current calendar year window", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");

    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);

    await screen.findByRole("heading", { level: 1, name: "Reports" });
    await screen.findByLabelText("Calendar year");

    expect(screen.getByLabelText("Calendar year")).toHaveProperty("value", "2026");
    await screen.findByText("No payments match the current filters for this period.");

    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        dimension: "category",
        grain: "all",
        filter: expect.objectContaining({ from: "2026-01-01", to: "2026-12-31" }),
      }),
    );
  });

  it("renders table cents from query results for each report type", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);

    await screen.findByRole("heading", { level: 1, name: "Reports" });
    await screen.findByText("$108.00");

    const reportTypeSpecs = {
      "category-breakdown": { dimension: "category", grain: "all" },
      "payee-ranking": { dimension: "payee", grain: "all" },
      "spend-trend": { dimension: "total", grain: "month" },
      "year-over-year": { dimension: "total", grain: "year" },
      "account-usage": { dimension: "account", grain: "all" },
    } as const;

    for (const report of REPORT_TYPES) {
      await user.selectOptions(screen.getByLabelText("Report type"), report.id);
      await screen.findByRole("table");

      expect(runReportQuerySpy).toHaveBeenCalledWith(
        fixtureDb.repos,
        expect.objectContaining(reportTypeSpecs[report.id]),
      );

      const result = runReportQuerySpy.mock.results.at(-1);
      if (!result) throw new Error("missing runReportQuery result");
      const rows = await result.value;
      if (!rows) throw new Error("runReportQuery returned nothing");

      const table = screen.getByRole("table");
      for (const row of rows) {
        const label =
          report.grain === "month" || report.grain === "year" ? row.periodKey : row.groupLabel;
        if (label.length === 0) continue;
        const tableRow = within(table).getByText(label).closest("tr");
        if (!tableRow) throw new Error(`missing table row for ${label}`);
        const dollars = row.total_cents < 0 ? "-$" : "$";
        const abs = Math.abs(row.total_cents);
        const formatted = `${dollars}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
        expect(within(tableRow).getByText(formatted)).toBeTruthy();
      }
    }
  });

  describe("stale responses", () => {
    function deferred() {
      let resolve!: (rows: core.ReportRow[]) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<core.ReportRow[]>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }
    const row = (label: string, cents: number): core.ReportRow => ({
      groupKey: 1,
      groupLabel: label,
      periodKey: "all",
      total_cents: cents,
      count: 1,
    });

    async function startTwoRequests() {
      if (!fixtureDb) throw new Error("fixture db not available");
      const first = deferred();
      const second = deferred();
      runReportQuerySpy.mockReset();
      runReportQuerySpy
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => second.promise);
      const user = userEvent.setup();
      render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
      await waitFor(() => expect(runReportQuerySpy).toHaveBeenCalledTimes(1));
      await user.selectOptions(screen.getByLabelText("Report type"), "payee-ranking");
      await waitFor(() => expect(runReportQuerySpy).toHaveBeenCalledTimes(2));
      return { first, second };
    }

    it("shows the newer request's data when the older one resolves last", async () => {
      const { first, second } = await startTwoRequests();
      second.resolve([row("Newer payee", 22200)]);
      await screen.findByText("Newer payee");
      first.resolve([row("Older group", 11100)]);
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText("Older group")).toBeNull();
      expect(screen.getByText("Newer payee")).toBeTruthy();
    });

    it("does not show an error from a stale request", async () => {
      const { first, second } = await startTwoRequests();
      second.resolve([row("Newer payee", 22200)]);
      await screen.findByText("Newer payee");
      first.reject(new Error("stale boom"));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText(/stale boom/)).toBeNull();
      expect(screen.getByText("Newer payee")).toBeTruthy();
    });
  });

  it("applies all four window presets for non-YoY reports", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByRole("heading", { level: 1, name: "Reports" });

    runReportQuerySpy.mockClear();

    await user.selectOptions(screen.getByLabelText("Window preset"), "trailing-12");
    await screen.findByRole("table");
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining(core.trailing12Window(AS_OF)),
      }),
    );

    runReportQuerySpy.mockClear();
    await user.selectOptions(screen.getByLabelText("Window preset"), "all-time");
    await screen.findByRole("table");
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining(REPORT_FIXTURE_ALL_TIME),
      }),
    );

    runReportQuerySpy.mockClear();
    await user.selectOptions(screen.getByLabelText("Window preset"), "custom");
    fireEvent.change(screen.getByLabelText("Custom from date"), {
      target: { value: "2026-01-01" },
    });
    fireEvent.change(screen.getByLabelText("Custom to date"), {
      target: { value: "2026-01-31" },
    });
    await screen.findByRole("table");
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining({ from: "2026-01-01", to: "2026-01-31" }),
      }),
    );

    runReportQuerySpy.mockClear();
    await user.selectOptions(screen.getByLabelText("Window preset"), "calendar-year");
    await screen.findByRole("table");
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining({ from: "2026-01-01", to: "2026-12-31" }),
      }),
    );
  });

  it("expands YoY for calendar year 2026 but not for trailing 12", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByRole("heading", { level: 1, name: "Reports" });

    await user.selectOptions(screen.getByLabelText("Report type"), "year-over-year");
    await screen.findByRole("table");

    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        dimension: "total",
        grain: "year",
        filter: expect.objectContaining({ from: "2025-01-01", to: "2026-12-31" }),
      }),
    );

    runReportQuerySpy.mockClear();
    await user.selectOptions(screen.getByLabelText("Window preset"), "trailing-12");
    await screen.findByRole("table");

    const trailing = core.trailing12Window(AS_OF);
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining(trailing),
      }),
    );
    expect(runReportQuerySpy).not.toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining({ from: "2025-01-01", to: "2026-12-31" }),
      }),
    );
  });

  it("includes archived entities and applies account/category filters", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const ids = await seedFixtureBook({ withArchivedEntities: true });

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByRole("heading", { level: 1, name: "Reports" });
    const { accountSelect, categorySelect } = await waitForSeededFilters();

    // Closed accounts and categories stay out of the filters until the switch is on.
    expect(within(accountSelect).queryByRole("option", { name: /Old Savings/ })).toBeNull();
    expect(within(categorySelect).queryByRole("option", { name: /Legacy/ })).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Show closed accounts" }));

    expect(
      within(accountSelect).getByRole("option", { name: /^Old Savings \(closed\)$/ }),
    ).toBeTruthy();
    expect(
      within(categorySelect).getByRole("option", { name: /^Legacy \(closed\)$/ }),
    ).toBeTruthy();
    expect(within(categorySelect).getByRole("option", { name: "Uncategorized" })).toBeTruthy();

    runReportQuerySpy.mockClear();
    await user.selectOptions(accountSelect, String(ids.checkingId));
    await screen.findByRole("table");
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining({ accountId: ids.checkingId }),
      }),
    );

    runReportQuerySpy.mockClear();
    await user.selectOptions(categorySelect, "__uncategorized__");
    await screen.findByRole("table");
    expect(runReportQuerySpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({
        filter: expect.objectContaining({ categoryId: null }),
      }),
    );
  }, 15_000);

  // Fails if an account closed from a register tab stays listed on the already open page.
  it("drops an account closed in another tab from the account filter", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const { repos } = fixtureDb;
    const ids = await seedFixtureBook({ withArchivedEntities: true });
    const page = (version: number) => (
      <AccountChangesContext.Provider value={{ version, notify: () => {} }}>
        <ReportsPage repos={repos} asOfDate={AS_OF} initialYear={2026} />
      </AccountChangesContext.Provider>
    );
    const view = render(page(0));
    const { accountSelect } = await waitForSeededFilters();
    const listed = () =>
      Array.from((accountSelect as HTMLSelectElement).options).some(
        (option) => option.value === String(ids.checkingId),
      );
    expect(listed()).toBe(true);
    await repos.accounts.archive(ids.checkingId);
    view.rerender(page(1));
    await waitFor(() => expect(listed()).toBe(false));
  });

  it("keeps a selected closed account and category listed while the switch is off", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook({ withArchivedEntities: true });

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    const { accountSelect, categorySelect } = await waitForSeededFilters();
    const toggle = screen.getByRole("checkbox", { name: "Show closed accounts" });
    await user.click(toggle);
    await user.selectOptions(
      accountSelect,
      within(accountSelect).getByRole("option", { name: /Old Savings/ }),
    );
    await user.selectOptions(
      categorySelect,
      within(categorySelect).getByRole("option", { name: /Legacy/ }),
    );
    await user.click(toggle);

    expect(
      within(accountSelect).getByRole("option", { name: /^Old Savings \(closed\)$/ }),
    ).toBeTruthy();
    expect(
      within(categorySelect).getByRole("option", { name: /^Legacy \(closed\)$/ }),
    ).toBeTruthy();
    expect((accountSelect as HTMLSelectElement).selectedOptions[0].textContent).toMatch(
      /Old Savings/,
    );
  }, 15_000);

  it("shows empty state and validation errors", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByText("No payments match the current filters for this period.");

    await user.selectOptions(screen.getByLabelText("Window preset"), "custom");
    fireEvent.change(screen.getByLabelText("Custom from date"), {
      target: { value: "2026-12-31" },
    });
    fireEvent.change(screen.getByLabelText("Custom to date"), {
      target: { value: "2026-01-01" },
    });

    await screen.findByText("Start date must be on or before end date.");
  });

  it("flags malformed custom dates on the field and keeps the last valid value", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");

    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByText("No payments match the current filters for this period.");

    await user.selectOptions(screen.getByLabelText("Window preset"), "custom");
    const from = screen.getByLabelText("Custom from date") as HTMLInputElement;
    expect(from.type).toBe("text");
    fireEvent.change(from, { target: { value: "2026-13-01" } });
    expect(from.getAttribute("aria-invalid")).toBe("true");
    fireEvent.blur(from);
    expect(from.value).toBe("2026-01-01");
  });

  it("shows inline from>to validation and disables run and export", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    renderWithExportMocks();
    await screen.findByText("$108.00");
    const user = userEvent.setup();

    await user.selectOptions(screen.getByLabelText("Window preset"), "custom");
    // Let the run for the new preset finish first, so no older result can land after the edits.
    await waitFor(() => expect(screen.queryAllByText("Loading report…")).toHaveLength(0));
    fireEvent.change(screen.getByLabelText("Custom from date"), {
      target: { value: "2026-12-31" },
    });
    fireEvent.change(screen.getByLabelText("Custom to date"), {
      target: { value: "2026-01-01" },
    });

    const message = await screen.findByText("Start date must be on or before end date.");
    expect(message.className).toContain("ui-field__error");
    const from = screen.getByLabelText("Custom from date");
    expect(from.getAttribute("aria-invalid")).toBe("true");
    expect(from.getAttribute("aria-describedby")).toBe(message.id);
    await waitFor(() => expect(screen.queryByRole("table")).toBeNull());
    expect(runReportQuerySpy).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        filter: expect.objectContaining({ from: "2026-12-31", to: "2026-01-01" }),
      }),
    );
    expect(screen.queryByText("No payments match the current filters for this period.")).toBeNull();
    expect((screen.getByRole("button", { name: "Export PDF" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId("export-report-table-csv") as HTMLButtonElement).disabled).toBe(
      true,
    );

    fireEvent.change(screen.getByLabelText("Custom from date"), {
      target: { value: "2026-01-01" },
    });
    fireEvent.change(screen.getByLabelText("Custom to date"), {
      target: { value: "2026-12-31" },
    });
    await screen.findByText("$108.00");
    expect(screen.queryByText("Start date must be on or before end date.")).toBeNull();
  });

  function uniqueExportPath(extension: string): string {
    return path.join(
      os.tmpdir(),
      `fin-app-report-export-${Date.now()}-${process.pid}.${extension}`,
    );
  }

  function renderWithExportMocks() {
    return render(
      <ReportsPage
        repos={fixtureDb!.repos}
        asOfDate={AS_OF}
        initialYear={2026}
        pickSavePath={pickSavePathMock}
        exportReportPdfFn={exportReportPdfMock}
        exportReportCsvFn={exportReportCsvMock}
        exportReportXlsxFn={exportReportXlsxMock}
      />,
    );
  }

  it("renders all six tabular export controls", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    renderWithExportMocks();
    await screen.findByText("$108.00");

    expect(screen.getByTestId("export-report-table-xlsx")).toBeTruthy();
    expect(screen.getByTestId("export-report-table-csv")).toBeTruthy();
    expect(screen.getByTestId("export-payments-xlsx")).toBeTruthy();
    expect(screen.getByTestId("export-payments-csv")).toBeTruthy();
    expect(screen.getByTestId("export-year-sheet-xlsx")).toBeTruthy();
    expect(screen.getByTestId("export-year-sheet-csv")).toBeTruthy();
    expect(
      screen.getByLabelText("Year sheet (full year, ignores account/category filters) as Excel"),
    ).toBeTruthy();
  });

  it("page structure: one h1, filter card, stat cards, chart and results table", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    renderWithExportMocks();
    await screen.findByText("$108.00");

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: "Filters" })).toBeTruthy();
    expect(screen.getByRole("toolbar", { name: "Export" })).toBeTruthy();
    expect(
      screen.getByRole("img", { name: /^Where the money goes chart: \d+ groups, total \$/ }),
    ).toBeTruthy();
    expect(screen.getByRole("table", { name: "Where the money goes results" })).toBeTruthy();
    // Calendar 2026 category totals: Groceries 108.00 + Uncategorized 12.00, 3 payments.
    expect(screen.getByText("Total spend").nextElementSibling?.textContent).toBe("$120.00");
    expect(screen.getByText("Payments").nextElementSibling?.textContent).toBe("3");
    expect(screen.getByText("Groups").nextElementSibling?.textContent).toBe("2");
  });

  it("shows a loading status, then an alert for query errors, then recovers", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    runReportQuerySpy.mockRejectedValueOnce(new Error("query exploded"));
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    expect(screen.getByRole("status").textContent).toContain("Loading report");
    expect((await screen.findByRole("alert")).textContent).toBe("query exploded");
    expect(screen.queryByText("No payments match the current filters for this period.")).toBeNull();
  });

  it("offers Reset filters from the empty state and restores the default window", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    const user = userEvent.setup();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByText("$108.00");

    await user.selectOptions(screen.getByLabelText("Window preset"), "custom");
    fireEvent.change(screen.getByLabelText("Custom from date"), {
      target: { value: "1999-01-01" },
    });
    fireEvent.change(screen.getByLabelText("Custom to date"), {
      target: { value: "1999-12-31" },
    });
    await screen.findByText("No payments match the current filters for this period.");

    await user.click(screen.getByRole("button", { name: "Reset filters" }));
    await screen.findByText("$108.00");
    expect(screen.getByLabelText("Window preset")).toHaveProperty("value", "calendar-year");
    expect(screen.getByLabelText("Calendar year")).toHaveProperty("value", "2026");
  });

  it("export controls are disabled while there are no rows", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    renderWithExportMocks();
    await screen.findByText("No payments match the current filters for this period.");
    expect((screen.getByRole("button", { name: "Export PDF" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByTestId("export-report-table-csv") as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it("Export toolbar is reachable by keyboard (roving arrow keys)", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    const user = userEvent.setup();
    renderWithExportMocks();
    await screen.findByText("$108.00");

    screen.getByRole("button", { name: "Export PDF" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(screen.getByTestId("export-report-table-xlsx"));
  });

  it("PDF export keeps the light background regardless of the theme", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    document.documentElement.setAttribute("data-theme", "dark");
    try {
      pickSavePathMock.mockResolvedValueOnce(uniqueExportPath("pdf"));
      const user = userEvent.setup();
      renderWithExportMocks();
      await screen.findByText("$108.00");
      await user.click(screen.getByRole("button", { name: "Export PDF" }));
      expect(getDataUrlMock).toHaveBeenCalledWith(
        expect.objectContaining({ backgroundColor: PDF_EXPORT_BACKGROUND }),
      );
    } finally {
      document.documentElement.removeAttribute("data-theme");
    }
  });

  it("chart theme follows the data-theme override and flips when it changes", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    document.documentElement.setAttribute("data-theme", "dark");
    try {
      render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
      await screen.findByText("$108.00");
      const lastBackground = () =>
        (setOptionMock.mock.calls.at(-1)?.[0] as { backgroundColor: string }).backgroundColor;
      await vi.waitFor(() => expect(lastBackground()).toBe(chartThemeTokens("dark").background));

      document.documentElement.setAttribute("data-theme", "light");
      await vi.waitFor(() => expect(lastBackground()).toBe(chartThemeTokens("light").background));
      expect(lastBackground()).not.toBe(chartThemeTokens("dark").background);
    } finally {
      document.documentElement.removeAttribute("data-theme");
    }
  });

  it("disables chart animation when the user prefers reduced motion", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    const originalMatchMedia = window.matchMedia;
    const matchMediaStub = vi.fn((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }));
    window.matchMedia = matchMediaStub as unknown as typeof window.matchMedia;
    try {
      render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
      await screen.findByText("$108.00");
      const lastOption = () =>
        setOptionMock.mock.calls.at(-1)?.[0] as { animation?: boolean } | undefined;
      await vi.waitFor(() => expect(lastOption()).toBeDefined());
      expect(lastOption()?.animation).toBe(false);
      expect(matchMediaStub).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("keeps chart animation on when reduced motion is not requested", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    render(<ReportsPage repos={fixtureDb.repos} asOfDate={AS_OF} initialYear={2026} />);
    await screen.findByText("$108.00");
    await vi.waitFor(() => expect(setOptionMock).toHaveBeenCalled());
    const option = setOptionMock.mock.calls.at(-1)?.[0] as { animation?: boolean };
    expect(option.animation).toBe(true);
  });

  it("exports PDF with integer cents from the current query result", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("pdf");
    pickSavePathMock.mockResolvedValueOnce(exportPath);

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await user.click(screen.getByRole("button", { name: "Export PDF" }));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-report-category-2026.pdf");
    expect(exportReportPdfMock).toHaveBeenCalledTimes(1);

    const [pathArg, specArg] = exportReportPdfMock.mock.calls[0] ?? [];
    expect(pathArg).toBe(exportPath);
    expect(specArg.title).toBe("Where the money goes");
    expect(specArg.periodLabel).toBe("Calendar year 2026");
    expect(specArg.tableRows.length).toBeGreaterThan(0);
    for (const row of specArg.tableRows) {
      expect(Number.isInteger(row.totalCents)).toBe(true);
      expect(Number.isInteger(row.count)).toBe(true);
    }

    const result = runReportQuerySpy.mock.results.at(-1);
    if (!result) throw new Error("missing runReportQuery result");
    const queryRows = await result.value;
    if (!queryRows) throw new Error("runReportQuery returned nothing");
    expect(specArg.tableRows.map((row) => row.totalCents)).toEqual(
      queryRows.map((row: core.ReportRow) => row.total_cents),
    );
  });

  it("exports report table xlsx with current filters and query rows", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("xlsx");
    pickSavePathMock.mockResolvedValueOnce(exportPath);

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await user.click(screen.getByTestId("export-report-table-xlsx"));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-report-category-2026.xlsx");
    expect(exportReportXlsxMock).toHaveBeenCalledTimes(1);

    const [pathArg, specArg] = exportReportXlsxMock.mock.calls[0] ?? [];
    expect(pathArg).toBe(exportPath);
    expect(specArg.headers).toEqual(["Group", "Total", "Count"]);
    expect(specArg.rows.length).toBeGreaterThan(0);

    const result = runReportQuerySpy.mock.results.at(-1);
    if (!result) throw new Error("missing runReportQuery result");
    const queryRows = await result.value;
    if (!queryRows) throw new Error("runReportQuery returned nothing");
    expect(
      specArg.rows.map((row) => {
        const cell = row.cells[1];
        return cell?.kind === "cents" ? cell.amountCents : undefined;
      }),
    ).toEqual(queryRows.map((row: core.ReportRow) => row.total_cents));
  });

  it("exports report table csv using formatReportCsv content", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("csv");
    pickSavePathMock.mockResolvedValueOnce(exportPath);

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await user.click(screen.getByTestId("export-report-table-csv"));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-report-category-2026.csv");
    expect(exportReportCsvMock).toHaveBeenCalledTimes(1);

    const [pathArg, contentArg] = exportReportCsvMock.mock.calls[0] ?? [];
    expect(pathArg).toBe(exportPath);
    expect(contentArg.startsWith("\uFEFF")).toBe(true);
    expect(contentArg).toContain("108.00");
  });

  it("exports raw payments csv from listPaymentsForReport with current filters", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("csv");
    pickSavePathMock.mockResolvedValueOnce(exportPath);
    const listPaymentsSpy = vi.spyOn(core, "listPaymentsForReport");

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await user.click(screen.getByTestId("export-payments-csv"));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-payments-2026.csv");
    expect(listPaymentsSpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({ from: "2026-01-01", to: "2026-12-31" }),
    );
    expect(exportReportCsvMock).toHaveBeenCalledTimes(1);

    const [pathArg, contentArg] = exportReportCsvMock.mock.calls[0] ?? [];
    expect(pathArg).toBe(exportPath);
    expect(contentArg.startsWith("\uFEFF")).toBe(true);
    expect(contentArg).toContain("75.00");
    expect(contentArg).toContain("12.00");

    listPaymentsSpy.mockRestore();
  });

  it("exports raw payments xlsx from listPaymentsForReport with current filters", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("xlsx");
    pickSavePathMock.mockResolvedValueOnce(exportPath);
    const listPaymentsSpy = vi.spyOn(core, "listPaymentsForReport");

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await waitForSeededFilters();
    await user.selectOptions(screen.getByLabelText("Category filter"), "__uncategorized__");
    await screen.findByRole("table");

    await user.click(screen.getByTestId("export-payments-xlsx"));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-payments-2026.xlsx");
    expect(listPaymentsSpy).toHaveBeenCalledWith(
      fixtureDb.repos,
      expect.objectContaining({ categoryId: null }),
    );
    expect(exportReportXlsxMock).toHaveBeenCalledTimes(1);

    const dump = await listPaymentsSpy.mock.results.at(-1)?.value;
    const [, specArg] = exportReportXlsxMock.mock.calls[0] ?? [];
    expect(specArg.rows).toHaveLength(dump.length);
    for (const row of dump) {
      expect(row.category_id).toBeNull();
    }

    listPaymentsSpy.mockRestore();
  });

  it("exports year sheet csv without passing account or category filters", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const ids = await seedFixtureBook();

    const exportPath = uniqueExportPath("csv");
    pickSavePathMock.mockResolvedValueOnce(exportPath);
    const gridSpy = vi.spyOn(core, "getBillPayGridForYear");

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await waitForSeededFilters();
    await user.selectOptions(screen.getByLabelText("Account filter"), String(ids.checkingId));
    await user.selectOptions(screen.getByLabelText("Category filter"), "__uncategorized__");
    await screen.findByRole("table");

    await user.click(screen.getByTestId("export-year-sheet-csv"));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-year-2026.csv");
    expect(gridSpy).toHaveBeenCalledWith(fixtureDb.repos, 2026);
    expect(gridSpy.mock.calls.every((call) => call.length === 2)).toBe(true);
    expect(exportReportCsvMock).toHaveBeenCalledTimes(1);

    const [, contentArg] = exportReportCsvMock.mock.calls[0] ?? [];
    expect(contentArg.startsWith("\uFEFF")).toBe(true);

    gridSpy.mockRestore();
  });

  it("exports year sheet xlsx without passing account or category filters", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    const ids = await seedFixtureBook();

    const exportPath = uniqueExportPath("xlsx");
    pickSavePathMock.mockResolvedValueOnce(exportPath);
    const gridSpy = vi.spyOn(core, "getBillPayGridForYear");

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await waitForSeededFilters();
    await user.selectOptions(screen.getByLabelText("Account filter"), String(ids.checkingId));
    await user.selectOptions(screen.getByLabelText("Category filter"), "__uncategorized__");
    await screen.findByRole("table");

    await user.click(screen.getByTestId("export-year-sheet-xlsx"));

    expect(pickSavePathMock).toHaveBeenCalledWith("fin-year-2026.xlsx");
    expect(gridSpy).toHaveBeenCalledWith(fixtureDb.repos, 2026);
    expect(gridSpy.mock.calls.every((call) => call.length === 2)).toBe(true);
    expect(exportReportXlsxMock).toHaveBeenCalledTimes(1);

    const [pathArg] = exportReportXlsxMock.mock.calls[0] ?? [];
    expect(pathArg).toBe(exportPath);

    gridSpy.mockRestore();
  });

  it("does not export when the save dialog is cancelled", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("pdf");
    pickSavePathMock.mockResolvedValueOnce(null);

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await user.click(screen.getByRole("button", { name: "Export PDF" }));

    expect(exportReportPdfMock).not.toHaveBeenCalled();
    expect(exportReportXlsxMock).not.toHaveBeenCalled();
    expect(exportReportCsvMock).not.toHaveBeenCalled();
    expect(fs.existsSync(exportPath)).toBe(false);
  });

  it.each([
    ["build_failed", "Could not build export file: bad sheet"],
    ["invalid_chart_image", "Could not embed chart image: bad png"],
  ])("shows a user-facing message for a %s export failure", async (kind, expected) => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    pickSavePathMock.mockResolvedValueOnce(uniqueExportPath("xlsx"));
    exportReportXlsxMock.mockRejectedValueOnce({
      kind,
      message: expected.split(": ")[1],
    });

    const user = userEvent.setup();
    renderWithExportMocks();
    await screen.findByText("$108.00");
    await user.click(screen.getByTestId("export-report-table-xlsx"));

    expect((await screen.findByRole("alert")).textContent).toBe(expected);
  });

  it("shows the Exporting\u2026 busy label and disables exports while an export runs", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();
    pickSavePathMock.mockResolvedValueOnce(uniqueExportPath("pdf"));
    let finish: () => void = () => undefined;
    exportReportPdfMock.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finish = () => resolve(undefined);
        }),
    );

    const user = userEvent.setup();
    renderWithExportMocks();
    await screen.findByText("$108.00");
    await user.click(screen.getByRole("button", { name: "Export PDF" }));

    const pdfButton = await screen.findByRole("button", { name: "Export PDF" });
    await vi.waitFor(() => expect(pdfButton.textContent).toContain("Exporting\u2026"));
    expect((pdfButton as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("export-payments-csv") as HTMLButtonElement).disabled).toBe(true);

    finish();
    await vi.waitFor(() => expect(pdfButton.textContent).toContain("Export PDF"));
    expect((pdfButton as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a user-facing message when tabular export I/O fails", async () => {
    if (!fixtureDb) throw new Error("fixture db not available");
    await seedFixtureBook();

    const exportPath = uniqueExportPath("csv");
    pickSavePathMock.mockResolvedValueOnce(exportPath);
    exportReportCsvMock.mockRejectedValueOnce({
      kind: "write_failed",
      path: exportPath,
      message: "permission denied",
    });

    const user = userEvent.setup();
    renderWithExportMocks();

    await screen.findByText("$108.00");
    await user.click(screen.getByTestId("export-report-table-csv"));

    await screen.findByText(`Could not write file to ${exportPath}: permission denied`);
  });
});

describe("buildReportFilter account-view scope", () => {
  const window = { from: "2026-01-01", to: "2026-12-31" };

  it("is identical to the legacy shape without a scope or with an unscoped scope", () => {
    const legacy = { ...window, accountId: 7, categoryId: null };
    expect(buildReportFilter(window, "7", "uncategorized")).toEqual(legacy);
    expect(
      buildReportFilter(window, "7", "uncategorized", {
        includeUncategorized: false,
        scoped: false,
      }),
    ).toEqual(legacy);
    expect(buildReportFilter(window, "", "all")).toEqual(window);
  });

  it("copies the scope fields when scoped and keeps the existing filters", () => {
    expect(
      buildReportFilter(window, "7", 3, {
        accountIds: [1, 2],
        categoryIds: [3, 4],
        includeUncategorized: true,
        scoped: true,
      }),
    ).toEqual({
      ...window,
      accountId: 7,
      categoryId: 3,
      accountIds: [1, 2],
      categoryIds: [3, 4],
      includeUncategorized: true,
    });
    const accountsOnly = buildReportFilter(window, "", "all", {
      accountIds: [],
      includeUncategorized: false,
      scoped: true,
    });
    expect(accountsOnly.accountIds).toEqual([]);
    expect(accountsOnly.categoryIds).toBeUndefined();
    expect(accountsOnly.includeUncategorized).toBe(false);
  });
});

describe("ReportsPage account view selector", () => {
  const NOTICE =
    "This view has no bank, card, loan or expense accounts, so reports are not limited by it.";
  let fixtureDb: TestDb | null = null;
  let runReportQuerySpy: MockInstance<typeof core.runReportQuery>;

  beforeEach(() => {
    fixtureDb = openTestDb();
    runReportQuerySpy = vi.spyOn(core, "runReportQuery");
  });

  afterEach(() => {
    runReportQuerySpy.mockRestore();
    fixtureDb?.close();
    fixtureDb = null;
    cleanup();
  });

  /** Two bank accounts, one card; Utilities/Groceries/Dining, Home > Rent, and Uncategorized. */
  async function seedViewBook() {
    const { repos } = fixtureDb!;
    const checking = await repos.accounts.insert({ name: "Checking", kind: "checking" });
    const savings = await repos.accounts.insert({ name: "Savings", kind: "savings" });
    const visa = await repos.accounts.insert({ name: "Visa", kind: "credit" });
    const payee = await repos.payees.insert({ name: "Acme" });
    const utilities = await repos.categories.insert({ name: "Utilities" });
    const groceries = await repos.categories.insert({ name: "Groceries" });
    const dining = await repos.categories.insert({ name: "Dining" });
    const home = await repos.categories.insert({ name: "Home" });
    const rent = await repos.categories.insert({ name: "Rent", parent_id: home.id });

    // The ids the report query groups by must be ledger account ids.
    const ledger = await repos.ledger.listAccounts();
    const byId = new Map(ledger.map((a) => [a.id, a]));
    for (const [id, name, type] of [
      [checking.id, "Checking", "ASSET"],
      [savings.id, "Savings", "ASSET"],
      [visa.id, "Visa", "LIABILITY"],
      [utilities.id, "Utilities", "EXPENSE"],
      [rent.id, "Rent", "EXPENSE"],
    ] as const) {
      expect(byId.get(id)).toMatchObject({ name, type });
    }
    expect(byId.get(rent.id)?.parent_id).toBe(home.id);

    const pay = (
      account_id: number,
      category_id: number | null,
      amount_cents: number,
      day: string,
    ) =>
      repos.payments.insert({
        payee_id: payee.id,
        account_id,
        category_id,
        date: `2026-03-${day}`,
        amount_cents,
        source: "manual",
      });
    await pay(checking.id, utilities.id, 1000, "01");
    await pay(savings.id, groceries.id, 2000, "02");
    await pay(visa.id, dining.id, 4000, "03");
    await pay(checking.id, null, 8000, "04");
    await pay(savings.id, rent.id, 16000, "05");
    return { checking, savings, visa, home, rent };
  }

  function renderPage() {
    return render(<ReportsPage repos={fixtureDb!.repos} asOfDate={AS_OF} initialYear={2026} />);
  }

  /** Category totals (label -> cents) from the most recent report query. */
  async function latestTotals(): Promise<Record<string, number>> {
    const result = runReportQuerySpy.mock.results.at(-1);
    const rows = (await result?.value) as core.ReportRow[];
    return Object.fromEntries(rows.map((row) => [row.groupLabel, row.total_cents]));
  }

  const ALL_TOTALS = {
    Utilities: 1000,
    Groceries: 2000,
    Dining: 4000,
    Uncategorized: 8000,
    Rent: 16000,
  };

  async function expectTotals(expected: Record<string, number>) {
    await vi.waitFor(async () => expect(await latestTotals()).toEqual(expected), {
      timeout: 10_000,
    });
  }

  async function waitForViewSelect() {
    const select = screen.getByLabelText("Account view");
    await within(select).findByRole("option", { name: "Bank & cash" });
    return select;
  }

  it("offers six presets, defaults to All accounts, omits an empty Saved views group", async () => {
    await seedViewBook();
    renderPage();
    const select = (await waitForViewSelect()) as HTMLSelectElement;

    expect(select.value).toBe("preset:all");
    const groups = Array.from(select.querySelectorAll("optgroup"));
    expect(groups.map((g) => g.label)).toEqual(["Presets"]);
    expect(Array.from(groups[0].querySelectorAll("option")).map((o) => o.textContent)).toEqual([
      "All accounts",
      "Bank & cash",
      "Credit cards",
      "Loans",
      "Income",
      "Expenses",
    ]);
    await expectTotals(ALL_TOTALS);
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("Bank & cash limits the report to bank-funded payments; All accounts restores it", async () => {
    await seedViewBook();
    const user = userEvent.setup();
    renderPage();
    const select = await waitForViewSelect();
    await expectTotals(ALL_TOTALS);

    await user.selectOptions(select, "preset:bank-cash");
    await expectTotals({ Utilities: 1000, Groceries: 2000, Uncategorized: 8000, Rent: 16000 });
    expect(screen.queryByRole("status")).toBeNull();

    await user.selectOptions(select, "preset:all");
    await expectTotals(ALL_TOTALS);
  }, 20_000);

  it("a saved view over one expense parent shows only that parent's categories", async () => {
    const { home } = await seedViewBook();
    await fixtureDb!.repos.accountViews.create({
      name: "Home spending",
      criteria: { ...core.EMPTY_ACCOUNT_VIEW_CRITERIA, types: ["EXPENSE"], accountIds: [home.id] },
      sort: core.DEFAULT_ACCOUNT_VIEW_SORT,
    });
    const user = userEvent.setup();
    renderPage();
    const select = (await waitForViewSelect()) as HTMLSelectElement;
    await within(select).findByRole("option", { name: "Home spending" });
    expect(Array.from(select.querySelectorAll("optgroup")).map((g) => g.label)).toEqual([
      "Presets",
      "Saved views",
    ]);

    await user.selectOptions(select, within(select).getByRole("option", { name: "Home spending" }));
    await expectTotals({ Rent: 16000 });
  }, 20_000);

  it("ANDs the Account filter with the selected view", async () => {
    const { checking, visa } = await seedViewBook();
    const user = userEvent.setup();
    renderPage();
    const select = await waitForViewSelect();
    await within(screen.getByLabelText("Account filter")).findByRole("option", {
      name: "Checking",
    });

    await user.selectOptions(select, "preset:bank-cash");
    await user.selectOptions(screen.getByLabelText("Account filter"), String(checking.id));
    await expectTotals({ Utilities: 1000, Uncategorized: 8000 });

    // A card is outside Bank & cash, so the intersection is empty.
    await user.selectOptions(screen.getByLabelText("Account filter"), String(visa.id));
    await screen.findByText("No payments match the current filters for this period.");
  }, 20_000);

  it("shows the not-limited notice for the Income preset and leaves reports unscoped", async () => {
    await seedViewBook();
    const user = userEvent.setup();
    renderPage();
    const select = await waitForViewSelect();
    await expectTotals(ALL_TOTALS);

    await user.selectOptions(select, "preset:income");
    expect((await screen.findByRole("status")).textContent).toBe(NOTICE);
    await expectTotals(ALL_TOTALS);

    await user.selectOptions(select, "preset:bank-cash");
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  }, 20_000);

  it("passes the scoped filter to the payments export", async () => {
    await seedViewBook();
    const exportPath = path.join(
      os.tmpdir(),
      `fin-app-view-export-${Date.now()}-${process.pid}.csv`,
    );
    pickSavePathMock.mockResolvedValue(exportPath);
    const listPaymentsSpy = vi.spyOn(core, "listPaymentsForReport");
    const user = userEvent.setup();
    render(
      <ReportsPage
        repos={fixtureDb!.repos}
        asOfDate={AS_OF}
        initialYear={2026}
        pickSavePath={pickSavePathMock}
        exportReportPdfFn={exportReportPdfMock}
        exportReportCsvFn={exportReportCsvMock}
        exportReportXlsxFn={exportReportXlsxMock}
      />,
    );
    const select = await waitForViewSelect();
    await user.selectOptions(select, "preset:bank-cash");
    await expectTotals({ Utilities: 1000, Groceries: 2000, Uncategorized: 8000, Rent: 16000 });

    await user.click(screen.getByTestId("export-payments-csv"));
    expect(listPaymentsSpy).toHaveBeenLastCalledWith(
      fixtureDb!.repos,
      expect.objectContaining({ accountIds: expect.any(Array), includeUncategorized: false }),
    );
    listPaymentsSpy.mockRestore();
    pickSavePathMock.mockReset();
    pickSavePathMock.mockResolvedValue(null);
  }, 20_000);

  it("shows a load error for the view list and still renders reports unscoped", async () => {
    await seedViewBook();
    const listSpy = vi
      .spyOn(fixtureDb!.repos.accountViews, "list")
      .mockRejectedValue(new Error("views unavailable"));
    renderPage();

    await screen.findByText("views unavailable");
    await expectTotals(ALL_TOTALS);
    await screen.findByRole("table");
    expect(screen.getByText("views unavailable")).toBeTruthy();
    listSpy.mockRestore();
  }, 20_000);

  it("shows a scope-load error and falls back to unscoped reports", async () => {
    await seedViewBook();
    const user = userEvent.setup();
    renderPage();
    const select = await waitForViewSelect();
    await user.selectOptions(select, "preset:bank-cash");
    await expectTotals({ Utilities: 1000, Groceries: 2000, Uncategorized: 8000, Rent: 16000 });

    const listSpy = vi
      .spyOn(fixtureDb!.repos.ledger, "listAccounts")
      .mockRejectedValue(new Error("ledger unavailable"));
    await user.selectOptions(select, "preset:credit-cards");

    await screen.findByText("ledger unavailable");
    await expectTotals(ALL_TOTALS);
    await screen.findByRole("table");
    listSpy.mockRestore();
  }, 20_000);
});
