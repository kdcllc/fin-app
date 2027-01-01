// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { LedgerAccount, StatementFile } from "../src/core";
import { AccountStatementsPanel } from "../src/pages/statement-library/AccountStatementsPanel";
import { StatementPreviewDialog } from "../src/pages/statement-library/StatementPreviewDialog";
import { StatementEntryCard } from "../src/pages/import-hub/StatementEntryCard";
import { AccountsPage } from "../src/pages/AccountsPage";
import { RegisterPage } from "../src/pages/RegisterPage";
import { openTestDb, type TestDb } from "./support/test-db";

const lib = vi.hoisted(() => ({
  storeStatementFile: vi.fn(),
  guessMonthForFile: vi.fn(),
  revealStatementFile: vi.fn(),
  registerImportedStatement: vi.fn(),
  syncAccountStatements: vi.fn(),
}));
const openMock = vi.hoisted(() => vi.fn());
vi.mock("../src/statement-library", () => lib);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock, save: vi.fn() }));
const deleteFiles = vi.hoisted(() => vi.fn(() => Promise.resolve([])));
vi.mock("../src/import-archive", () => ({ deleteStatementFiles: deleteFiles }));
vi.mock("../src/file-drop", () => ({ useFileDrop: () => false }));
vi.mock("../src/pdf-file", () => ({
  tauriPdfPort: { renderPage: vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3]))) },
}));

let t: TestDb;
let checking: LedgerAccount;
const YEAR = new Date().getFullYear();

async function addFile(
  month: string | null,
  name: string,
  sha: string,
  source: "upload" | "import" = "upload",
): Promise<StatementFile> {
  const { file } = await t.repos.statementLibrary.add({
    accountId: checking.id,
    periodMonth: month,
    archivedPath: `/book/${name}`,
    sha256: sha,
    originalName: name,
    source,
  });
  return file;
}

function renderPanel(onImportStatement?: (id: number) => void) {
  return render(
    <AccountStatementsPanel
      repos={t.repos}
      account={{ id: checking.id, name: checking.name }}
      onClose={() => undefined}
      onImportStatement={onImportStatement}
    />,
  );
}

beforeEach(async () => {
  window.localStorage.clear();
  Object.values(lib).forEach((f) => f.mockReset());
  openMock.mockReset();
  lib.syncAccountStatements.mockResolvedValue({
    fromImports: 0,
    fromFolder: 0,
    monthsFilled: 0,
    failed: 0,
    skipped: [],
  });
  lib.revealStatementFile.mockResolvedValue(undefined);
  t = openTestDb();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  if (root === null) throw new Error("missing root_asset");
  checking = await t.repos.ledger.insertAccount({
    name: "Checking Z",
    type: "ASSET",
    subtype: "bank",
    parent_id: root.id,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("month grid", () => {
  it("names stored, gap and future cells and shows the source badge", async () => {
    await addFile(`${YEAR - 1}-01`, "jan.pdf", "a1", "import");
    await addFile(`${YEAR + 1}-01`, "next.pdf", "a2");
    renderPanel();
    expect(
      await screen.findByRole("button", { name: `January ${YEAR - 1}: stored statement` }),
    ).toBeTruthy();
    expect(screen.getByText("Imported")).toBeTruthy();
    expect(
      screen.getByRole("button", { name: `January ${YEAR + 1}: stored statement` }),
    ).toBeTruthy();
    expect(screen.getByText("Uploaded")).toBeTruthy();
    expect(screen.getByRole("img", { name: `February ${YEAR + 1}: future month` })).toBeTruthy();
    // Newest year first.
    const groups = screen.getAllByRole("group", { name: /^Statements \d{4}$/ });
    expect(groups[0].getAttribute("aria-label")).toBe(`Statements ${YEAR + 1}`);
    // A past month with nothing stored is a gap (January of the previous year is stored: use Feb).
    expect(screen.getByRole("button", { name: `February ${YEAR - 1}: no statement` })).toBeTruthy();
  });

  it("hides Import statement without the prop and calls it with the account", async () => {
    const view = renderPanel();
    await screen.findByText(`${YEAR}`);
    expect(screen.queryByRole("button", { name: "Import statement" })).toBeNull();
    view.unmount();
    const onImport = vi.fn();
    renderPanel(onImport);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Import statement" }));
    expect(onImport).toHaveBeenCalledWith(checking.id);
  });

  it("lists undated files under Month not set and sets their month", async () => {
    await addFile(null, "loose.pdf", "b1");
    const user = userEvent.setup();
    renderPanel();
    const section = await screen.findByRole("region", { name: "Month not set" });
    const input = within(section).getByLabelText("Month of loose.pdf");
    await user.type(input, `${YEAR}-02`);
    await waitFor(async () => {
      const files = await t.repos.statementLibrary.listByAccount(checking.id);
      expect(files[0].periodMonth).toBe(`${YEAR}-02`);
    });
  });
});

describe("auto sync", () => {
  it("syncs once on mount, reloads, and notes what was added", async () => {
    lib.syncAccountStatements.mockResolvedValue({
      fromImports: 1,
      fromFolder: 1,
      monthsFilled: 1,
      failed: 0,
      skipped: [],
    });
    const spy = vi.spyOn(t.repos.statementLibrary, "listByAccount");
    renderPanel();
    expect(
      await screen.findByText(
        "Added 1 statement from the import history. Added 1 statement found in the account folder. Set the month for 1 statement.",
      ),
    ).toBeTruthy();
    expect(lib.syncAccountStatements).toHaveBeenCalledTimes(1);
    expect(lib.syncAccountStatements).toHaveBeenCalledWith({
      repos: t.repos,
      accountId: checking.id,
      accountLabel: checking.name,
    });
    await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("shows no note when nothing was found", async () => {
    renderPanel();
    await screen.findByText(`${YEAR}`);
    await waitFor(() => expect(lib.syncAccountStatements).toHaveBeenCalled());
    expect(screen.queryByText(/found in the account folder/)).toBeNull();
  });

  it("warns on a sync failure and the grid stays usable", async () => {
    lib.syncAccountStatements.mockRejectedValue(new Error("no book"));
    await addFile(`${YEAR}-01`, "jan.pdf", "s1");
    renderPanel();
    expect(await screen.findByText(/Could not check the statement folder:/)).toBeTruthy();
    expect(
      await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
    ).toBeTruthy();
  });

  it("reports files that could not be added", async () => {
    lib.syncAccountStatements.mockResolvedValue({
      fromImports: 0,
      fromFolder: 0,
      monthsFilled: 0,
      failed: 2,
      skipped: [],
    });
    renderPanel();
    expect(await screen.findByText("2 files could not be added.")).toBeTruthy();
  });

  it("ignores a stale result after the account changes", async () => {
    let resolveFirst: (v: unknown) => void = () => undefined;
    lib.syncAccountStatements.mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)));
    const view = renderPanel();
    await waitFor(() => expect(lib.syncAccountStatements).toHaveBeenCalledTimes(1));
    view.rerender(
      <AccountStatementsPanel
        repos={t.repos}
        account={{ id: checking.id + 1000, name: "Other Z" }}
        onClose={() => undefined}
      />,
    );
    await waitFor(() => expect(lib.syncAccountStatements).toHaveBeenCalledTimes(2));
    resolveFirst({ fromImports: 5, fromFolder: 0, monthsFilled: 0, failed: 0, skipped: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/found in the account folder/)).toBeNull();
  });
});

describe("bulk upload", () => {
  it("shows guesses with their basis, blocks without a month, and stores every row", async () => {
    const user = userEvent.setup();
    lib.guessMonthForFile.mockImplementation((p: string) =>
      Promise.resolve(
        p.endsWith("a.pdf")
          ? { month: "2025-03", basis: "text" }
          : p.endsWith("b.csv")
            ? { month: "2025-04", basis: "filename" }
            : { month: null, basis: "none" },
      ),
    );
    openMock.mockResolvedValue(["/x/a.pdf", "/x/b.csv", "/x/c.txt", "/x/d.exe"]);
    lib.storeStatementFile.mockImplementation((a: { sourcePath: string }) =>
      a.sourcePath.endsWith("b.csv")
        ? Promise.resolve({ file: { id: 1 }, deduplicated: true })
        : a.sourcePath.endsWith("c.txt")
          ? Promise.reject(new Error("boom"))
          : Promise.resolve({ file: { id: 2 }, deduplicated: false }),
    );
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Upload statements" }));
    expect(await screen.findByText("d.exe: not a statement file, skipped")).toBeTruthy();
    expect(screen.getByText("from statement text")).toBeTruthy();
    expect(screen.getByText("from file name")).toBeTruthy();
    expect(screen.getByText("not found")).toBeTruthy();
    const store = screen.getByRole("button", { name: "Store 3 statements" });
    expect((store as HTMLButtonElement).disabled).toBe(true);
    expect(lib.storeStatementFile).not.toHaveBeenCalled();

    await user.type(screen.getByLabelText("Ending balance of a.pdf"), "1,234.50");
    await user.click(screen.getByLabelText("Store without month"));
    await user.click(screen.getByRole("button", { name: "Store 3 statements" }));
    await waitFor(() => expect(lib.storeStatementFile).toHaveBeenCalledTimes(3));
    expect(await screen.findByText("already stored")).toBeTruthy();
    // The failing row does not stop the others and says why.
    expect(screen.getByText("Something went wrong. Try again.")).toBeTruthy();
    const first = lib.storeStatementFile.mock.calls[0][0];
    expect(first.month).toBe("2025-03");
    expect(first.endingBalanceCents).toBe(123450);
    const third = lib.storeStatementFile.mock.calls.find((c) => c[0].sourcePath.endsWith("c.txt"));
    expect(third?.[0].month).toBeNull();
  });

  it("presets the month chosen from a gap cell", async () => {
    const user = userEvent.setup();
    lib.guessMonthForFile.mockResolvedValue({ month: null, basis: "none" });
    openMock.mockResolvedValue(["/x/a.pdf"]);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: `January ${YEAR}: no statement` }));
    const input = (await screen.findByLabelText("Month of a.pdf")) as HTMLInputElement;
    expect(input.value).toBe(`${YEAR}-01`);
    expect(screen.getByText("set by you")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Store 1 statement" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("replaces the store button with Done once everything is stored", async () => {
    const user = userEvent.setup();
    lib.guessMonthForFile.mockResolvedValue({ month: "2025-03", basis: "text" });
    openMock.mockResolvedValue(["/x/a.pdf"]);
    lib.storeStatementFile.mockResolvedValue({ file: { id: 2 }, deduplicated: false });
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Upload statements" }));
    await user.click(await screen.findByRole("button", { name: "Store 1 statement" }));
    await screen.findByText("Stored");
    expect(screen.queryByRole("button", { name: /^Store \d/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("region", { name: "Review statements to store" })).toBeNull();
  });
});

describe("replace and remove", () => {
  it("removes only the library row and says the file stays", async () => {
    const f = await addFile(`${YEAR}-01`, "jan.pdf", "c1");
    const user = userEvent.setup();
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
    );
    await user.click(screen.getByRole("button", { name: "Remove from library" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove from library" });
    expect(within(dialog).getByText(/file stays in the folder/)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Remove from library" }));
    await waitFor(async () => expect(await t.repos.statementLibrary.get(f.id)).toBeNull());
    expect(deleteFiles).not.toHaveBeenCalled();
  });

  it("replaces a month's file and removes the old row only when the id differs", async () => {
    const old = await addFile(`${YEAR}-01`, "jan.pdf", "d1");
    const user = userEvent.setup();
    openMock.mockResolvedValue("/x/new.pdf");
    const added = await addFile(null, "new-row.pdf", "d2");
    lib.storeStatementFile.mockResolvedValue({ file: added, deduplicated: false });
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
    );
    await user.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(async () => expect(await t.repos.statementLibrary.get(old.id)).toBeNull());
    expect(lib.storeStatementFile.mock.calls[0][0].month).toBe(`${YEAR}-01`);
  });

  it("keeps the row when replacing with the same file", async () => {
    const old = await addFile(`${YEAR}-01`, "jan.pdf", "e1");
    const user = userEvent.setup();
    openMock.mockResolvedValue("/x/jan.pdf");
    lib.storeStatementFile.mockResolvedValue({ file: old, deduplicated: true });
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
    );
    await user.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(lib.storeStatementFile).toHaveBeenCalled());
    expect(await t.repos.statementLibrary.get(old.id)).not.toBeNull();
  });

  it("sets the ending balance in integer cents", async () => {
    const f = await addFile(`${YEAR}-01`, "jan.pdf", "f1");
    const user = userEvent.setup();
    renderPanel();
    await user.click(
      await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
    );
    await user.click(screen.getByRole("button", { name: "Set ending balance" }));
    await user.type(screen.getByLabelText("Ending balance"), "10.05");
    await user.click(screen.getByRole("button", { name: "Save balance" }));
    await waitFor(async () =>
      expect((await t.repos.statementLibrary.get(f.id))?.endingBalanceCents).toBe(1005),
    );
  });
});

describe("panel behaviour fixes", () => {
  it("SL-F13: the clicked gap cell's month wins over a file-name guess, not over the text", async () => {
    const user = userEvent.setup();
    lib.guessMonthForFile.mockImplementation((p: string) =>
      Promise.resolve(
        p.endsWith("a.pdf")
          ? { month: "2025-07", basis: "filename" }
          : { month: "2025-08", basis: "text" },
      ),
    );
    openMock.mockResolvedValue(["/x/a.pdf", "/x/b.pdf"]);
    renderPanel();
    await user.click(await screen.findByRole("button", { name: `January ${YEAR}: no statement` }));
    expect(((await screen.findByLabelText("Month of a.pdf")) as HTMLInputElement).value).toBe(
      `${YEAR}-01`,
    );
    expect((screen.getByLabelText("Month of b.pdf") as HTMLInputElement).value).toBe("2025-08");
  });

  it("SL-F14: Replace is busy before the picker opens, so nothing else can start", async () => {
    await addFile(`${YEAR}-01`, "jan.pdf", "g1");
    const user = userEvent.setup();
    let pick: (v: string | null) => void = () => undefined;
    openMock.mockImplementation(() => new Promise((r) => (pick = r)));
    renderPanel(vi.fn());
    await user.click(
      await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
    );
    await user.click(screen.getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    for (const name of [
      "Replace",
      "Upload statements",
      "Import statement",
      "Remove from library",
    ]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
    pick(null); // cancelled: busy ends
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Import statement" }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("SL-F12: the selected month's file actions are scrolled into view", async () => {
    await addFile(`${YEAR}-01`, "jan.pdf", "g2");
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      const user = userEvent.setup();
      renderPanel();
      await user.click(
        await screen.findByRole("button", { name: `January ${YEAR}: stored statement` }),
      );
      await waitFor(() => expect(scroll).toHaveBeenCalled());
      expect(scroll.mock.contexts[0]).toBe(
        screen.getByRole("region", { name: `January ${YEAR} statements` }),
      );
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("S11: the note names the import history when that is where the rows came from", async () => {
    lib.syncAccountStatements.mockResolvedValue({
      fromImports: 2,
      fromFolder: 0,
      monthsFilled: 0,
      failed: 0,
      skipped: [],
    });
    renderPanel();
    expect(await screen.findByText("Added 2 statements from the import history.")).toBeTruthy();
    expect(screen.queryByText(/account folder/)).toBeNull();
  });

  it("shows what the folder scan skipped instead of dropping it", async () => {
    lib.syncAccountStatements.mockResolvedValue({
      fromImports: 0,
      fromFolder: 0,
      monthsFilled: 0,
      failed: 0,
      skipped: ["folder A: unreadable", "odd name", "folder B: unreadable", "folder C: unreadable"],
    });
    renderPanel();
    expect(
      await screen.findByText(
        "Not checked: folder A: unreadable; odd name; folder B: unreadable; and 1 more.",
      ),
    ).toBeTruthy();
  });

  it("S9: once everything is stored there is one close action, Done", async () => {
    const user = userEvent.setup();
    lib.guessMonthForFile.mockResolvedValue({ month: "2025-03", basis: "text" });
    openMock.mockResolvedValue(["/x/a.pdf"]);
    lib.storeStatementFile.mockResolvedValue({ file: { id: 2 }, deduplicated: false });
    renderPanel();
    await user.click(await screen.findByRole("button", { name: "Upload statements" }));
    expect(screen.getByRole("button", { name: "Close review" })).toBeTruthy();
    await user.click(await screen.findByRole("button", { name: "Store 1 statement" }));
    await screen.findByText("Stored");
    expect(screen.queryByRole("button", { name: "Close review" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Done" })).toHaveLength(1);
  });

  it("SL-F15: an account with no statements says so", async () => {
    const view = renderPanel();
    expect(await screen.findByText(/No statements yet/)).toBeTruthy();
    view.unmount();
    await addFile(`${YEAR}-01`, "jan.pdf", "g3");
    renderPanel();
    await screen.findByRole("button", { name: `January ${YEAR}: stored statement` });
    expect(screen.queryByText(/No statements yet/)).toBeNull();
  });
});

describe("preview dialog", () => {
  it("renders the page, pages through and reveals the file", async () => {
    const renderPage = vi.fn(() => Promise.resolve(new Uint8Array([1])));
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
    const user = userEvent.setup();
    render(
      <StatementPreviewDialog
        path="/book/a.pdf"
        page={2}
        onClose={() => undefined}
        port={{ renderPage }}
      />,
    );
    expect(await screen.findByAltText("Page 2 of the statement")).toBeTruthy();
    expect(renderPage).toHaveBeenCalledWith("/book/a.pdf", 1, expect.any(Number));
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(await screen.findByAltText("Page 3 of the statement")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Show in folder" }));
    expect(lib.revealStatementFile).toHaveBeenCalledWith("/book/a.pdf");
  });
});

describe("entry points", () => {
  it("opens from the Accounts page for the selected account", async () => {
    const user = userEvent.setup();
    render(<AccountsPage repos={t.repos} onOpenRegister={() => undefined} />);
    await user.click(await screen.findByText("Checking Z"));
    await user.click(screen.getByRole("button", { name: "Statements" }));
    expect(await screen.findByRole("dialog", { name: "Statements: Checking Z" })).toBeTruthy();
    expect(screen.getByRole("button", { name: `January ${YEAR}: no statement` })).toBeTruthy();
  });

  it("opens from the Register toolbar", async () => {
    const user = userEvent.setup();
    render(<RegisterPage repos={t.repos} initialAccountId={checking.id} />);
    const toolbar = await screen.findByRole("toolbar", { name: "Register actions" });
    await user.click(within(toolbar).getByRole("button", { name: "Statements" }));
    expect(await screen.findByRole("dialog", { name: "Statements: Checking Z" })).toBeTruthy();
  });
});

describe("hub card", () => {
  it("lists TXT among the statement file types", async () => {
    render(
      <StatementEntryCard
        repos={t.repos}
        accountId={null}
        onAccountChange={() => undefined}
        onImportTransactions={() => undefined}
        onStoreOnly={() => undefined}
        disabledReason={null}
      />,
    );
    expect(await screen.findByText(/PDF, OFX, QFX, CSV or TXT\./)).toBeTruthy();
  });
});
