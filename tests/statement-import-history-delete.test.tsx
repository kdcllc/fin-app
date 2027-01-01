// @vitest-environment jsdom
/**
 * Deleting an undone statement import from the import history card: the archived file goes
 * first, then the row; a file another import uses is kept; read-only books cannot delete.
 * Every file name and value below is invented.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { undoStatementImport, type StatementCommitInput } from "../src/core";
import { BookReadOnlyContext } from "../src/book-access";
import { StatementImportHistory } from "../src/pages/statements/StatementImportHistory";
import { openTestDb, type TestDb } from "./support/test-db";

const deleteStatementFiles = vi.fn();
vi.mock("../src/import-archive", () => ({
  deleteStatementFiles: (...a: unknown[]) => deleteStatementFiles(...a),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));

const SHA = "d".repeat(64);
const FILE = "/book/statements/Cedar Acct/2025/cedar-feb.ofx";

let t: TestDb;
let accountId: number;

function input(hash: string): StatementCommitInput {
  return {
    account_id: accountId,
    format: "ofx",
    source_file: `cedar-${hash}.ofx`,
    content_hash: hash,
    period_start: "2025-02-01",
    period_end: "2025-02-28",
    ledger_balance: null,
    statement_key: null,
    csv_profile: null,
    payees_to_create: [],
    created: [],
    linked: [],
    ignored: [],
    skipped_count: 0,
    unparsed_count: 0,
  };
}

async function makeImport(hash: string, archived: boolean, undone: boolean): Promise<number> {
  const { import_id } = await t.repos.statements.commitImport(input(hash));
  if (archived) {
    await t.repos.statements.setArchive(import_id, { archived_path: FILE, archived_sha256: SHA });
  }
  if (undone) await undoStatementImport(t.repos, import_id);
  return import_id;
}

async function rowIds(): Promise<number[]> {
  return (await t.repos.statements.listImports()).map((r) => r.id).sort((a, b) => a - b);
}

function renderCard(readOnly = false) {
  return render(
    <BookReadOnlyContext.Provider value={readOnly}>
      <StatementImportHistory repos={t.repos} />
    </BookReadOnlyContext.Provider>,
  );
}

async function confirmDelete(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(await screen.findByRole("button", { name }));
  expect(await screen.findByText("Delete undone import?")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Delete import" }));
}

beforeEach(async () => {
  t = openTestDb();
  t.applyRemainingMigrations();
  deleteStatementFiles.mockReset();
  const root = await t.repos.ledger.getSystemAccount("root_asset");
  if (root === null) throw new Error("missing root_asset");
  accountId = (
    await t.repos.ledger.insertAccount({
      name: "Cedar Acct",
      type: "ASSET",
      subtype: "bank",
      parent_id: root.id,
    })
  ).id;
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("StatementImportHistory delete", () => {
  it("shows Delete only on undone rows", async () => {
    await makeImport("u1", true, true);
    await makeImport("a1", false, false);
    renderCard();
    await screen.findByText("cedar-u1.ofx");
    expect(screen.getByRole("button", { name: "Delete undone import cedar-u1.ofx" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete undone import cedar-a1.ofx" })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Delete undone import/ })).toHaveLength(1);
  });

  it("deletes the file first, then the row", async () => {
    const id = await makeImport("u1", true, true);
    const order: string[] = [];
    deleteStatementFiles.mockImplementation(async () => {
      order.push(`file:${(await rowIds()).length}`);
      return [{ path: FILE, status: "deleted", message: null }];
    });
    const user = userEvent.setup();
    renderCard();
    await user.click(
      await screen.findByRole("button", { name: "Delete undone import cedar-u1.ofx" }),
    );
    expect(
      screen.getByText(
        "This removes the import from the history and deletes its archived file cedar-feb.ofx from the book's statements folder.",
      ),
    ).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Delete import" }));
    expect(await screen.findByText("Import deleted.")).toBeTruthy();
    expect(deleteStatementFiles).toHaveBeenCalledWith([FILE]);
    // The row still existed when the file command ran.
    expect(order).toEqual(["file:1"]);
    expect(await rowIds()).toEqual([]);
    expect(id).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText("cedar-u1.ofx")).toBeNull());
  });

  it("says there is no archived file and skips the file command", async () => {
    await makeImport("u1", false, true);
    const user = userEvent.setup();
    renderCard();
    await user.click(
      await screen.findByRole("button", { name: "Delete undone import cedar-u1.ofx" }),
    );
    expect(screen.getByText(/This import has no archived file\./)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Delete import" }));
    expect(await screen.findByText("Import deleted.")).toBeTruthy();
    expect(deleteStatementFiles).not.toHaveBeenCalled();
    expect(await rowIds()).toEqual([]);
  });

  it("keeps a file another import uses and deletes only the row", async () => {
    await makeImport("u1", true, true);
    const active = await makeImport("a1", true, false);
    const user = userEvent.setup();
    renderCard();
    await confirmDelete(user, "Delete undone import cedar-u1.ofx");
    expect(
      await screen.findByText(
        "Import deleted. The archived file is kept because another import uses it.",
      ),
    ).toBeTruthy();
    expect(deleteStatementFiles).not.toHaveBeenCalled();
    expect(await rowIds()).toEqual([active]);
  });

  it("keeps the row and shows the message when the file cannot be deleted", async () => {
    const id = await makeImport("u1", true, true);
    deleteStatementFiles.mockResolvedValue([
      { path: FILE, status: "error", message: "cannot delete: permission denied" },
    ]);
    const user = userEvent.setup();
    renderCard();
    await confirmDelete(user, "Delete undone import cedar-u1.ofx");
    expect(await screen.findByText(/cannot delete: permission denied/)).toBeTruthy();
    expect(await rowIds()).toEqual([id]);
    expect(screen.queryByText("Import deleted.")).toBeNull();
  });

  it("completes on retry when the file was deleted but the row delete failed", async () => {
    const id = await makeImport("u1", true, true);
    deleteStatementFiles
      .mockResolvedValueOnce([{ path: FILE, status: "deleted", message: null }])
      .mockResolvedValueOnce([{ path: FILE, status: "missing", message: null }]);
    const spy = vi
      .spyOn(t.repos.statements, "deleteUndoneImport")
      .mockRejectedValueOnce(new Error("database is locked"));
    const user = userEvent.setup();
    renderCard();
    await confirmDelete(user, "Delete undone import cedar-u1.ofx");
    expect(await screen.findByText("database is locked")).toBeTruthy();
    expect(await rowIds()).toEqual([id]);

    await confirmDelete(user, "Delete undone import cedar-u1.ofx");
    expect(await screen.findByText("Import deleted.")).toBeTruthy();
    expect(deleteStatementFiles).toHaveBeenCalledTimes(2);
    expect(await rowIds()).toEqual([]);
    spy.mockRestore();
  });

  it("disables Delete in a read-only book", async () => {
    await makeImport("u1", true, true);
    renderCard(true);
    const button = await screen.findByRole("button", {
      name: "Delete undone import cedar-u1.ofx",
    });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    const row = button.closest("tr") as HTMLElement;
    expect(within(row).getByText("Delete")).toBeTruthy();
  });
});

describe("StatementImportHistory headers", () => {
  it("SL-F20: the count columns are wide enough for their headers at 900 px", async () => {
    await makeImport("w1", false, false);
    renderCard();
    await screen.findByText("cedar-w1.ofx");
    for (const name of ["Created", "Linked", "Skipped", "Not read"]) {
      const th = screen.getByRole("columnheader", { name });
      expect(th.className).toContain("ui-col--sm");
      expect(th.className).not.toContain("ui-col--xs");
    }
  });
});
