// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  createEstimate,
  getInvoiceDetail,
  issueInvoice,
  markDocumentsEmailed,
  recordEstimateDocument,
  recordInvoiceDocument,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { BookReadOnlyContext } from "../src/book-access";
import { markAttachmentsEmailed } from "../src/modules/business/pages/use-email-review";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";
import { EstimateDetail } from "../src/modules/business/pages/EstimateDetail";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

const DIR = "/books/invoices/Alpha Co/2026";
const PDF = `${DIR}/DOC-0001-v1.pdf`;
const XLSX = `${DIR}/DOC-0001-v1.xlsx`;
const SENT_PDF = `${DIR}/DOC-0001-v2.pdf`;
const ATTACH = `${DIR}/DOC-0001-scan.pdf`;
const OTHER_PC = "/home/someone/books/invoices/Alpha Co/2026/DOC-0001-v3.pdf";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let readOnlyBook = false;

function deleteCalls() {
  return h.invoke.mock.calls.filter(([cmd]) => cmd === "delete_invoice_files");
}

function doc(kind: "pdf" | "xlsx", path: string, version: number) {
  return {
    kind,
    archived_path: path,
    sha256: "0".repeat(64),
    version,
    spec_sha256: null,
  };
}

function distinctSha(seed: string): string {
  return seed.padEnd(64, seed);
}

async function invoiceWithDocs() {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 10000 }],
  });
  const inv = await issueInvoice(repos, d.id, { issueDate: "2026-12-01" });
  await recordInvoiceDocument(repos, inv.id, {
    ...doc("pdf", PDF, 1),
    sha256: distinctSha("a"),
    original_name: null,
  });
  await recordInvoiceDocument(repos, inv.id, {
    ...doc("xlsx", XLSX, 1),
    sha256: distinctSha("b"),
    original_name: null,
  });
  await recordInvoiceDocument(repos, inv.id, {
    ...doc("pdf", SENT_PDF, 2),
    sha256: distinctSha("c"),
    original_name: null,
  });
  await recordInvoiceDocument(repos, inv.id, {
    kind: "attachment",
    archived_path: ATTACH,
    sha256: distinctSha("d"),
    version: 1,
    original_name: "scan.pdf",
    spec_sha256: null,
  });
  await markDocumentsEmailed(repos, [SENT_PDF], "2026-12-02T10:00:00.000Z");
  return inv;
}

async function openInvoice(id: number) {
  render(
    <BookReadOnlyContext.Provider value={readOnlyBook}>
      <InvoiceDetail
        repos={repos}
        invoiceId={id}
        onBack={vi.fn()}
        onEditDraft={vi.fn()}
        onChanged={vi.fn()}
      />
    </BookReadOnlyContext.Provider>,
  );
  await screen.findByRole("region", { name: "Invoice detail" });
  await screen.findByText("Activity");
}

async function estimateWithDocs() {
  const est = await createEstimate(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    issue_date: "2026-12-01",
    lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 5000 }],
  });
  await recordEstimateDocument(repos, est.id, { ...doc("pdf", PDF, 1), sha256: distinctSha("a") });
  await recordEstimateDocument(repos, est.id, {
    ...doc("xlsx", XLSX, 1),
    sha256: distinctSha("b"),
  });
  await recordEstimateDocument(repos, est.id, {
    ...doc("pdf", SENT_PDF, 2),
    sha256: distinctSha("c"),
  });
  await markDocumentsEmailed(repos, [SENT_PDF], "2026-12-02T10:00:00.000Z");
  return est;
}

async function openEstimate(id: number) {
  render(
    <BookReadOnlyContext.Provider value={readOnlyBook}>
      <EstimateDetail
        repos={repos}
        estimateId={id}
        onBack={vi.fn()}
        onEdit={vi.fn()}
        onDeleted={vi.fn()}
        onChanged={vi.fn()}
        onOpenPage={vi.fn()}
      />
    </BookReadOnlyContext.Provider>,
  );
  await screen.findByRole("list", { name: "Documents" });
}

function rows() {
  return within(screen.getByRole("list", { name: "Documents" })).getAllByRole("listitem");
}
function rowWith(name: string) {
  return rows().find((r) => r.textContent?.includes(name)) as HTMLElement;
}

beforeEach(async () => {
  readOnlyBook = false;
  h.invoke.mockReset();
  h.invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "delete_invoice_files") {
      return (args!.paths as string[]).map((path) => ({ path, status: "deleted", message: null }));
    }
    return undefined;
  });
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
});

afterEach(() => {
  cleanup();
  t.close();
});

describe.each([
  ["invoice", async () => (await invoiceWithDocs()).id, openInvoice],
  ["estimate", async () => (await estimateWithDocs()).id, openEstimate],
] as const)("%s detail documents", (kind, make, open) => {
  it("offers Delete only on unsent PDF/Excel rows and labels emailed ones", async () => {
    await open(await make());
    expect(within(rowWith("DOC-0001-v1.pdf")).getByTestId("document-delete")).toBeTruthy();
    expect(within(rowWith("DOC-0001-v1.xlsx")).getByTestId("document-delete")).toBeTruthy();
    const sent = rowWith("DOC-0001-v2.pdf");
    expect(within(sent).queryByTestId("document-delete")).toBeNull();
    expect(within(sent).getByTestId("document-emailed").textContent).toBe("Emailed");
    if (kind === "invoice") {
      const att = rowWith("DOC-0001-scan.pdf");
      expect(within(att).queryByTestId("document-delete")).toBeNull();
      expect(within(att).queryByTestId("document-emailed")).toBeNull();
    }
    expect(screen.getAllByTestId("document-delete")).toHaveLength(2);
  });

  it("confirming deletes the row, calls delete_invoice_files with the path and the other rows stay", async () => {
    const id = await make();
    await open(id);
    const user = userEvent.setup();
    await user.click(within(rowWith("DOC-0001-v1.pdf")).getByTestId("document-delete"));
    const dlg = within(await screen.findByRole("dialog"));
    expect(dlg.getByText("DOC-0001-v1.pdf")).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText(/DOC-0001-v1\.pdf/)).toBeNull());
    expect(deleteCalls()).toEqual([["delete_invoice_files", { paths: [PDF] }]]);
    expect(screen.getByText(/DOC-0001-v1\.xlsx/)).toBeTruthy();
    expect(screen.getByText(/DOC-0001-v2\.pdf/)).toBeTruthy();
    const left =
      kind === "invoice"
        ? (await getInvoiceDetail(repos, id))!.documents
        : await repos.estimates.listDocuments(id);
    expect(left.map((d) => d.archived_path)).not.toContain(PDF);
    expect(left.map((d) => d.archived_path)).toContain(XLSX);
  });

  it("a reported failure keeps the row and shows an alert", async () => {
    const id = await make();
    await open(id);
    h.invoke.mockImplementation(async (cmd, args) =>
      cmd === "delete_invoice_files"
        ? (args!.paths as string[]).map((path) => ({
            path,
            status: "error",
            message: "Access is denied.",
          }))
        : undefined,
    );
    const user = userEvent.setup();
    await user.click(within(rowWith("DOC-0001-v1.xlsx")).getByTestId("document-delete"));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Access is denied.");
    expect(rowWith("DOC-0001-v1.xlsx")).toBeTruthy();
    const docs =
      kind === "invoice"
        ? (await getInvoiceDetail(repos, id))!.documents
        : await repos.estimates.listDocuments(id);
    expect(docs.map((d) => d.archived_path)).toContain(XLSX);
  });

  it("Cancel closes the dialog and deletes nothing", async () => {
    const id = await make();
    await open(id);
    const user = userEvent.setup();
    await user.click(within(rowWith("DOC-0001-v1.pdf")).getByTestId("document-delete"));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(deleteCalls()).toHaveLength(0);
    expect(rows()).toHaveLength(kind === "invoice" ? 4 : 3);
  });
});

describe("a file saved from another computer", () => {
  it("keeps the row and says to open the book there", async () => {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 10000 }],
    });
    const inv = await issueInvoice(repos, d.id, { issueDate: "2026-12-01" });
    await recordInvoiceDocument(repos, inv.id, {
      ...doc("pdf", OTHER_PC, 3),
      sha256: distinctSha("e"),
      original_name: null,
    });
    h.invoke.mockImplementation(async (cmd, args) =>
      cmd === "delete_invoice_files"
        ? (args!.paths as string[]).map((path) => ({ path, status: "missing", message: null }))
        : undefined,
    );
    await openInvoice(inv.id);
    const user = userEvent.setup();
    await user.click(screen.getByTestId("document-delete"));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "This file was saved from another computer. Open the book there to delete it.",
    );
    expect(screen.getByText(/DOC-0001-v3\.pdf/)).toBeTruthy();
  });
});

describe("TSD-8 read-only book", () => {
  it.each([
    ["invoice", async () => (await invoiceWithDocs()).id, openInvoice],
    ["estimate", async () => (await estimateWithDocs()).id, openEstimate],
  ] as const)(
    "%s: Delete is disabled with a reason and no file is removed",
    async (_k, make, open) => {
      const id = await make();
      readOnlyBook = true;
      await open(id);
      const buttons = screen.getAllByTestId("document-delete") as HTMLButtonElement[];
      expect(buttons.length).toBeGreaterThan(0);
      for (const b of buttons) {
        // Focusable (aria-disabled) so keyboard and screen-reader users reach the reason.
        expect(b.getAttribute("aria-disabled")).toBe("true");
        expect(b.getAttribute("title")).toMatch(/read-only/);
        const reason = document.getElementById(b.getAttribute("aria-describedby") ?? "");
        expect(reason?.textContent).toMatch(/read-only/);
      }
      const user = userEvent.setup();
      await user.click(buttons[0]);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(deleteCalls()).toHaveLength(0);
    },
  );
});

describe("TSD-11 shared file", () => {
  it("removes the row, keeps the file and says why", async () => {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 10000 }],
    });
    const inv = await issueInvoice(repos, d.id, { issueDate: "2026-12-01" });
    const same = distinctSha("f");
    await recordInvoiceDocument(repos, inv.id, {
      ...doc("pdf", PDF, 1),
      sha256: same,
      original_name: null,
    });
    await recordInvoiceDocument(repos, inv.id, {
      ...doc("pdf", `${DIR}/DOC-0001-copy.pdf`, 2),
      sha256: same,
      original_name: null,
    });
    await openInvoice(inv.id);
    const user = userEvent.setup();
    await user.click(within(rowWith("DOC-0001-v1.pdf")).getByTestId("document-delete"));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }),
    );
    expect(await screen.findByText(/kept because another record uses it/)).toBeTruthy();
    expect(deleteCalls()).toHaveLength(0);
    expect((await getInvoiceDetail(repos, inv.id))!.documents.map((x) => x.archived_path)).toEqual([
      `${DIR}/DOC-0001-copy.pdf`,
    ]);
  });
});

describe("TSD-9 marking-failure warning", () => {
  it("names the estimate page for estimates and the invoice page for invoices", async () => {
    const paths = ["/books/invoices/Alpha Co/2026/DOC-0001-v1.pdf"];
    expect(await markAttachmentsEmailed(null, paths, "estimate")).toMatch(
      /from the estimate page\./,
    );
    expect(await markAttachmentsEmailed(null, paths, "invoice")).toMatch(/from the invoice page\./);
    expect(await markAttachmentsEmailed(null, [], "estimate")).toBeNull();
  });
});

describe("BIE-12 invalid logo text", () => {
  const LOGO_TEXT = /business logo is not a valid PNG image/;
  function failWithInvalidLogo() {
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "archive_invoice_documents" || cmd === "archive_estimate_documents") {
        throw { kind: "invalid_logo" };
      }
      return undefined;
    });
  }

  it("invoice generation shows one clear message for invalid_logo", async () => {
    const inv = await invoiceWithDocs();
    await openInvoice(inv.id);
    failWithInvalidLogo();
    await userEvent.setup().click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(LOGO_TEXT);
  });

  it("estimate generation shows the same message", async () => {
    const est = await estimateWithDocs();
    await openEstimate(est.id);
    failWithInvalidLogo();
    await userEvent.setup().click(screen.getByRole("button", { name: "Generate documents" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(LOGO_TEXT);
  });
});
