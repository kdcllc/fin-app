// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount } from "../src/core";
import { AccountsPage } from "../src/pages/AccountsPage";
import { openTestDb, type TestDb } from "./support/test-db";

const libMocks = vi.hoisted(() => ({
  archiveImportFile: vi.fn(),
  listStatementArchiveFiles: vi.fn(),
  deleteStatementFiles: vi.fn(),
  extractText: vi.fn(),
  ocrStatus: vi.fn(),
}));
const openMock = vi.hoisted(() => vi.fn());
// Only the outside world is mocked: the real store, guess and sync code in src/statement-library runs.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock, save: vi.fn() }));
vi.mock("../src/import-archive", () => ({
  archiveImportFile: libMocks.archiveImportFile,
  listStatementArchiveFiles: libMocks.listStatementArchiveFiles,
  deleteStatementFiles: libMocks.deleteStatementFiles,
}));
vi.mock("../src/file-drop", () => ({ useFileDrop: () => false }));
vi.mock("../src/pdf-file", () => ({
  tauriPdfPort: {
    renderPage: vi.fn(() => Promise.resolve(new Uint8Array([1]))),
    extractText: libMocks.extractText,
    ocrStatus: libMocks.ocrStatus,
  },
}));

let t: TestDb;
let checking: LedgerAccount;
// A fixed clock keeps the grid's years stable whatever day the suite runs.
const Y = 2025;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${Y + 1}-03-15T12:00:00Z`));
  window.localStorage.clear();
  Object.values(libMocks).forEach((f) => f.mockReset());
  openMock.mockReset();
  libMocks.listStatementArchiveFiles.mockResolvedValue({ files: [], skipped: [] });
  libMocks.deleteStatementFiles.mockResolvedValue([]);
  libMocks.ocrStatus.mockResolvedValue({ installed: false });
  // The text of a.pdf and b.pdf names a month; c.csv has none (its name decides).
  libMocks.extractText.mockImplementation((path: string) => {
    const text = path.endsWith("a.pdf")
      ? `Statement Period January 1, ${Y} - January 31, ${Y}`
      : path.endsWith("b.pdf")
        ? `Statement Period February 1, ${Y} - February 28, ${Y}`
        : "";
    return Promise.resolve({
      page_count: 1,
      has_text_layer: true,
      sha256: "s",
      pages: [
        {
          index: 0,
          width: 100,
          height: 100,
          runs: text === "" ? [] : [{ text, x: 0, y: 0, width: 1, height: 1, font_size: 10 }],
        },
      ],
    });
  });
  libMocks.archiveImportFile.mockImplementation((a: { sourcePath: string }) =>
    Promise.resolve({
      archivedPath: `/book${a.sourcePath}`,
      sha256: a.sourcePath.padEnd(64, "x").slice(-64),
      deduplicated: false,
    }),
  );
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  checking = await t.repos.ledger.insertAccount({
    name: "Example Checking",
    type: "ASSET",
    subtype: "bank",
    parent_id: root.id,
  });
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  t.close();
});

describe("Accounts -> Statements -> upload three -> review -> store -> grid", () => {
  it("shows three stored months with the gap between them after correcting one guess", async () => {
    const user = userEvent.setup();
    // c.csv has no text; its file name names April.
    openMock.mockResolvedValue([
      "/in/example-bank-a.pdf",
      "/in/example-bank-b.pdf",
      `/in/example-bank-${Y}-04.csv`,
    ]);

    render(<AccountsPage repos={t.repos} onOpenRegister={() => undefined} />);
    await user.click(await screen.findByText("Example Checking"));
    await user.click(screen.getByRole("button", { name: "Statements" }));
    await screen.findByRole("dialog", { name: "Statements: Example Checking" });
    await user.click(await screen.findByRole("button", { name: "Upload statements" }));

    // Review shows the guesses and where they came from.
    const a = (await screen.findByLabelText("Month of example-bank-a.pdf")) as HTMLInputElement;
    const b = screen.getByLabelText("Month of example-bank-b.pdf") as HTMLInputElement;
    const c = screen.getByLabelText(`Month of example-bank-${Y}-04.csv`) as HTMLInputElement;
    expect([a.value, b.value, c.value]).toEqual([`${Y}-01`, `${Y}-02`, `${Y}-04`]);
    expect(screen.getAllByText("from statement text")).toHaveLength(2);
    expect(screen.getByText("from file name")).toBeTruthy();

    // Correct the second month: February -> March.
    await user.clear(b);
    await user.type(b, `${Y}-03`);

    await user.click(screen.getByRole("button", { name: "Store 3 statements" }));
    await waitFor(() => expect(libMocks.archiveImportFile).toHaveBeenCalledTimes(3));

    const stored = (await screen.findAllByRole("button", { name: /: stored statement$/ })).map(
      (el) => el.getAttribute("aria-label"),
    );
    expect(stored).toEqual(
      expect.arrayContaining([
        `January ${Y}: stored statement`,
        `March ${Y}: stored statement`,
        `April ${Y}: stored statement`,
      ]),
    );
    expect(stored.filter((s) => s?.includes(String(Y)))).toHaveLength(3);
    // The gap between January and March is named.
    const grid = screen.getByRole("group", { name: `Statements ${Y}` });
    expect(within(grid).getByRole("button", { name: `February ${Y}: no statement` })).toBeTruthy();
    // Persisted months match what the grid shows.
    const rows = await t.repos.statementLibrary.listByAccount(checking.id);
    expect(rows.map((r) => r.periodMonth).sort()).toEqual([`${Y}-01`, `${Y}-03`, `${Y}-04`]);
  });
});
