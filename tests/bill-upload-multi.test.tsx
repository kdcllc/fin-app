// @vitest-environment jsdom
/**
 * Bill upload: several files at once, each with its own kind and month, and files dropped on
 * the window (Tauri's drag-and-drop event, since the webview never sees file drops). Every
 * value is invented test data.
 */
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openTestDb, type TestDb } from "./support/test-db";

type DropHandler = (event: { payload: { type: string; paths?: string[] } }) => void;

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  storeBillDocument: vi.fn(),
  readDocumentPages: vi.fn(),
  dropHandlers: [] as DropHandler[],
  unlisten: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open, save: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: DropHandler) => {
      mocks.dropHandlers.push(handler);
      return () => {
        mocks.unlisten();
        mocks.dropHandlers.splice(mocks.dropHandlers.indexOf(handler), 1);
      };
    },
  }),
}));
vi.mock("../src/ai-settings", () => ({
  loadAiSettings: async () => ({
    baseUrl: "http://127.0.0.1:11434",
    primaryModel: null,
    numCtx: 8192,
  }),
  resolveStatementsModel: () => null,
}));
vi.mock("../src/bill-library", async (importActual) => {
  const actual = await importActual<typeof import("../src/bill-library")>();
  return {
    ...actual,
    storeBillDocument: mocks.storeBillDocument,
    readDocumentPages: mocks.readDocumentPages,
  };
});

import { BillUploadDialog } from "../src/pages/bills/BillUploadDialog";
import { guessBillKind } from "../src/pages/bills/bill-ui-helpers";

const TEXT: Record<string, string> = {
  "/invented/march-statement.pdf":
    "Statement Date: 2026-03-01\nAmount Due: $123.45\nDue Date: 2026-03-20",
  "/invented/april-statement.pdf":
    "Statement Date: 2026-04-01\nAmount Due: $98.10\nDue Date: 2026-04-20",
  "/invented/march-payment-confirmation.pdf": "Payment Amount: $123.45\nPayment Date: 2026-03-12",
};

let t: TestDb;
let payeeId: number;

beforeEach(async () => {
  t = openTestDb();
  payeeId = (await t.repos.payees.insert({ name: "Northwind Power" })).id;
  mocks.open.mockReset();
  mocks.storeBillDocument.mockReset();
  mocks.readDocumentPages.mockReset();
  mocks.unlisten.mockReset();
  mocks.dropHandlers.length = 0;
  mocks.readDocumentPages.mockImplementation(async (path: string) => ({
    pages: [{ page_no: 1, text: TEXT[path] ?? "" }],
    pageCount: 1,
    pagesUnread: 0,
  }));
  mocks.storeBillDocument.mockImplementation(async (_repos, input: { file: { path: string } }) => ({
    added: true,
    archive: { relativePath: `bills/Northwind Power/2026/${input.file.path.split("/").pop()}` },
  }));
});

afterEach(() => {
  cleanup();
  t.close();
});

function renderDialog(extra: { onSaved?: () => void; onChanged?: () => void } = {}) {
  render(
    <BillUploadDialog
      repos={t.repos}
      initialPayeeId={payeeId}
      initialYear={2026}
      initialMonth={3}
      onClose={() => undefined}
      onSaved={extra.onSaved ?? (() => undefined)}
      onChanged={extra.onChanged}
    />,
  );
}

const fileList = () => screen.getByRole("list", { name: "Files to upload" });

describe("guessBillKind", () => {
  it("guesses payments from the file name and keeps the chosen kind otherwise", () => {
    expect(guessBillKind("march-payment-confirmation.pdf", "statement")).toBe("payment");
    expect(guessBillKind("Paid 2026-03.pdf", "statement")).toBe("payment");
    expect(guessBillKind("march-statement.pdf", "payment")).toBe("statement");
    expect(guessBillKind("scan001.pdf", "other")).toBe("other");
  });
});

describe("BillUploadDialog with several files", () => {
  it("adds several chosen files, reads each, and saves each with its own kind and month", async () => {
    mocks.open.mockResolvedValue([
      "/invented/march-statement.pdf",
      "/invented/april-statement.pdf",
      "/invented/march-payment-confirmation.pdf",
    ]);
    const onSaved = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onSaved });
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await waitFor(() => expect(within(fileList()).getAllByRole("listitem")).toHaveLength(3));
    await waitFor(() => expect(mocks.readDocumentPages).toHaveBeenCalledTimes(3));

    // Kinds: guessed from the name, and changeable per file.
    const kindOf = (name: string) =>
      screen.getByRole("combobox", { name: `Kind of ${name}` }) as HTMLSelectElement;
    expect(kindOf("march-payment-confirmation.pdf").value).toBe("payment");
    expect(kindOf("march-statement.pdf").value).toBe("statement");

    // The second statement is for April: select it and change its month.
    await user.click(screen.getByRole("button", { name: "Review april-statement.pdf" }));
    expect(screen.getByText("Reviewing: april-statement.pdf")).toBeTruthy();
    await waitFor(() =>
      expect((screen.getByLabelText("Amount due") as HTMLInputElement).value).toBe("98.10"),
    );
    await user.selectOptions(screen.getByLabelText("Month"), "April");
    expect(screen.getByText(/It will be stored as 04-2026-statement\.pdf/)).toBeTruthy();

    // The payment file's own fields.
    await user.click(screen.getByRole("button", { name: "Review march-payment-confirmation.pdf" }));
    await waitFor(() =>
      expect((screen.getByLabelText("Payment amount") as HTMLInputElement).value).toBe("123.45"),
    );

    await user.click(screen.getByRole("button", { name: "Save 3 bill files" }));
    await waitFor(() => expect(mocks.storeBillDocument).toHaveBeenCalledTimes(3));
    const calls = mocks.storeBillDocument.mock.calls.map((c) => c[1]);
    expect(calls.map((c) => [c.file.path, c.kind, c.period])).toEqual([
      ["/invented/march-statement.pdf", "statement", "2026-03"],
      ["/invented/april-statement.pdf", "statement", "2026-04"],
      ["/invented/march-payment-confirmation.pdf", "payment", "2026-03"],
    ]);
    expect(calls[0].fields).toMatchObject({ amount_due_cents: 12_345, due_date: "2026-03-20" });
    expect(calls[1].fields).toMatchObject({ amount_due_cents: 9_810, due_date: "2026-04-20" });
    expect(calls[2].documentFields).toEqual({ amountCents: 12_345, docDate: "2026-03-12" });
    expect(onSaved).toHaveBeenCalledWith("Saved 3 bill files.", undefined);
  });

  it("changes a file's kind from its row and removes a file", async () => {
    mocks.open.mockResolvedValue(["/invented/march-statement.pdf", "/invented/scan.pdf"]);
    const user = userEvent.setup();
    renderDialog();
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await waitFor(() => expect(within(fileList()).getAllByRole("listitem")).toHaveLength(2));
    await user.selectOptions(screen.getByRole("combobox", { name: "Kind of scan.pdf" }), "other");
    await user.click(screen.getByRole("button", { name: "Remove march-statement.pdf" }));
    expect(within(fileList()).getAllByRole("listitem")).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Save bill file" }));
    await waitFor(() => expect(mocks.storeBillDocument).toHaveBeenCalledTimes(1));
    expect(mocks.storeBillDocument.mock.calls[0][1]).toMatchObject({
      kind: "other",
      file: { path: "/invented/scan.pdf" },
    });
  });

  it("adds files dropped on the window, once each, and stops listening when closed", async () => {
    const user = userEvent.setup();
    renderDialog();
    await waitFor(() => expect(mocks.dropHandlers).toHaveLength(1));
    const zone = screen.getByTestId("bill-drop-zone");
    act(() => mocks.dropHandlers[0]({ payload: { type: "enter", paths: [] } }));
    expect(zone.className).toContain("bills-upload__drop--over");
    expect(zone.textContent).toContain("Drop the files to add them");
    await act(async () =>
      mocks.dropHandlers[0]({
        payload: {
          type: "drop",
          paths: ["/invented/march-statement.pdf", "/invented/march-statement.pdf"],
        },
      }),
    );
    expect(zone.className).not.toContain("bills-upload__drop--over");
    await waitFor(() => expect(within(fileList()).getAllByRole("listitem")).toHaveLength(1));
    // Dropped again: already in the list.
    await act(async () =>
      mocks.dropHandlers[0]({
        payload: { type: "drop", paths: ["/invented/march-statement.pdf"] },
      }),
    );
    expect(within(fileList()).getAllByRole("listitem")).toHaveLength(1);
    // Dropped files are read like chosen ones.
    await waitFor(() =>
      expect((screen.getByLabelText("Amount due") as HTMLInputElement).value).toBe("123.45"),
    );
    await user.click(screen.getByRole("button", { name: "Save bill file" }));
    await waitFor(() => expect(mocks.storeBillDocument).toHaveBeenCalledTimes(1));

    cleanup();
    expect(mocks.unlisten).toHaveBeenCalled();
  });

  it("keeps the files that failed, with their error, and refreshes for the saved ones", async () => {
    mocks.open.mockResolvedValue([
      "/invented/march-statement.pdf",
      "/invented/april-statement.pdf",
    ]);
    mocks.storeBillDocument.mockImplementation(
      async (_repos, input: { file: { path: string } }) => {
        if (input.file.path.includes("april")) throw new Error("disk full");
        return { added: true, archive: { relativePath: "bills/x/2026/03-2026-statement.pdf" } };
      },
    );
    const onSaved = vi.fn();
    const onChanged = vi.fn();
    const user = userEvent.setup();
    renderDialog({ onSaved, onChanged });
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await waitFor(() => expect(mocks.readDocumentPages).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "Save 2 bill files" }));
    expect(
      await screen.findByText(/1 saved; 1 could not be saved \(april-statement\.pdf\): disk full/),
    ).toBeTruthy();
    expect(within(fileList()).getAllByRole("listitem")).toHaveLength(1);
    expect(within(fileList()).getByText("april-statement.pdf")).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("says which file needs a fix before saving anything", async () => {
    mocks.open.mockResolvedValue([
      "/invented/march-statement.pdf",
      "/invented/april-statement.pdf",
    ]);
    const user = userEvent.setup();
    renderDialog();
    await user.click(await screen.findByRole("button", { name: "Choose files" }));
    await waitFor(() => expect(mocks.readDocumentPages).toHaveBeenCalledTimes(2));
    await user.click(screen.getByRole("button", { name: "Review april-statement.pdf" }));
    const amount = screen.getByLabelText("Amount due");
    await user.clear(amount);
    await user.type(amount, "lots");
    await user.click(screen.getByRole("button", { name: "Review march-statement.pdf" }));
    await user.click(screen.getByRole("button", { name: "Save 2 bill files" }));
    expect(
      await screen.findByText(/april-statement\.pdf: Enter the amount due as currency/),
    ).toBeTruthy();
    expect(screen.getByText("Reviewing: april-statement.pdf")).toBeTruthy();
    expect(mocks.storeBillDocument).not.toHaveBeenCalled();
  });
});
