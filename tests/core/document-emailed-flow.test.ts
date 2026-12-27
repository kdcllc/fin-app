// @vitest-environment jsdom
/**
 * End-to-end emailed marks: a real send (invoice page, Receivables reminder) marks
 * the attached generated documents emailed so they cannot be deleted; a test send marks nothing;
 * a v1 book keeps the files of an already-sent invoice undeletable after the upgrade.
 * Outlook/Tauri are mocked; databases are in memory; every value is invented.
 */
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  deleteInvoiceDocument,
  DocumentDeleteError,
  documentDeletable,
  getInvoiceDetail,
  issueInvoice,
  type DocumentFileIo,
  type Repositories,
} from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";
import { InvoicesPage } from "../../src/modules/business/pages/InvoicesPage";
import { ReceivablesPage } from "../../src/modules/business/pages/ReceivablesPage";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  bridge: {
    archiveInvoiceDocuments: vi.fn(),
    archiveStatementPdf: vi.fn(),
    attachInvoiceFile: vi.fn(),
    deleteInvoiceFiles: vi.fn(),
  },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/plugin-store", () => ({
  LazyStore: vi.fn(function LazyStoreMock() {
    return {
      get: async (k: string) => h.store.get(k),
      set: async (k: string, v: unknown) => void h.store.set(k, structuredClone(v)),
      save: async () => undefined,
    };
  }),
}));
vi.mock("../../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));
vi.mock("../../src/modules/business/invoice-files", () => h.bridge);
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));
vi.mock("../../src/modules/business/pages/InvoiceXlsxImportWizard", () => ({
  InvoiceXlsxImportWizard: () => null,
}));

const TODAY = "2026-12-15";
const PDF = "/books/invoices/Sample Client/2026/SMP-0001-v1.pdf";

let t: TestDb;
let repos: Repositories;
let bizId: number;
let customerId: number;

function connect() {
  h.store.set("outlook", {
    clientId: "11111111-2222-3333-4444-555555555555",
    connections: {
      [`/books/fin-app.db::${bizId}`]: {
        connectionId: "c0123456789abcdef",
        address: "billing@mine.example.com",
        name: null,
      },
    },
  });
}

const sendCalls = () => h.invoke.mock.calls.filter(([cmd]) => cmd === "outlook_send");

const io: DocumentFileIo = {
  removeFile: async () => "deleted",
  inBookArchive: (p) => p.startsWith("/books/invoices/"),
};

async function overdueInvoice(daysOverdue = 5) {
  const d = await createDraft(repos, {
    business_id: bizId,
    customer_id: customerId,
    lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 12300 }],
  });
  return issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -(30 + daysOverdue)) });
}

async function docs(invoiceId: number) {
  return (await getInvoiceDetail(repos, invoiceId))!.documents;
}

async function deleteCode(invoiceId: number, docId: number): Promise<string> {
  try {
    await deleteInvoiceDocument(repos, invoiceId, docId, io);
  } catch (e) {
    if (e instanceof DocumentDeleteError) return e.code;
    throw e;
  }
  return "none";
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  h.store.clear();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  h.bridge.archiveInvoiceDocuments.mockReset();
  h.bridge.archiveInvoiceDocuments.mockResolvedValue([
    {
      kind: "pdf",
      archivedPath: PDF,
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "b".repeat(64),
    },
  ]);
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  bizId = (await createBusiness(repos, { name: "Sample Co", payment_terms_days: 30 })).id;
  customerId = (
    await createCustomer(repos, {
      business_id: bizId,
      name: "Sample Client",
      billing_emails: "ap@client.example.com",
    })
  ).id;
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("a real invoice send marks the attached file emailed", () => {
  it("Outlook send marks the PDF, which then cannot be deleted; a test send before it marks nothing", async () => {
    connect();
    const inv = await overdueInvoice();
    const user = userEvent.setup();
    render(createElement(InvoicesPage, { repos, onOpenPage: vi.fn(), focusInvoiceId: inv.id }));
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(screen.getByRole("button", { name: "Send" }));
    const dlg = within(await screen.findByRole("dialog"));
    await user.click(dlg.getByTestId("test-send-button"));
    await dlg.findByText(/Test sent to billing@mine.example.com/);
    const afterTest = await docs(inv.id);
    expect(afterTest).toHaveLength(1);
    expect(afterTest[0].emailed_at).toBeNull();
    expect(documentDeletable(afterTest[0])).toBe(true);

    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/sent with Outlook to ap@client.example.com/);
    await waitFor(async () => expect((await docs(inv.id))[0].emailed_at).not.toBeNull());
    const [doc] = await docs(inv.id);
    expect(documentDeletable(doc)).toBe(false);
    expect(await deleteCode(inv.id, doc.id)).toBe("emailed");
    expect(sendCalls()).toHaveLength(2);
  });

  it("a failed send marks nothing, so the file can still be deleted", async () => {
    connect();
    const inv = await overdueInvoice();
    h.invoke.mockRejectedValueOnce({ code: "offline", message: "x" });
    const user = userEvent.setup();
    render(createElement(InvoicesPage, { repos, onOpenPage: vi.fn(), focusInvoiceId: inv.id }));
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(screen.getByRole("button", { name: "Send" }));
    const dlg = within(await screen.findByRole("dialog"));
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await dlg.findByText(/Could not reach Microsoft/);
    const [doc] = await docs(inv.id);
    expect(doc.emailed_at).toBeNull();
    expect(await deleteCode(inv.id, doc.id)).toBe("none");
  });
});

describe("a reminder from the Receivables page", () => {
  it("marks the freshly generated PDF emailed and a test send marks nothing", async () => {
    connect();
    const inv = await overdueInvoice(7);
    const user = userEvent.setup();
    render(createElement(ReceivablesPage, { repos, onOpenPage: vi.fn() }));
    const remind = await screen.findByRole("button", { name: `Remind ${inv.number}` });
    await waitFor(() => expect((remind as HTMLButtonElement).disabled).toBe(false));
    await user.click(remind);
    const dlg = within(await screen.findByRole("dialog"));
    // The PDF was generated for this review: a row exists, unemailed, deletable.
    const fresh = await docs(inv.id);
    expect(fresh.map((d) => d.archived_path)).toEqual([PDF]);
    expect(fresh[0].emailed_at).toBeNull();

    await user.click(dlg.getByTestId("test-send-button"));
    await dlg.findByText(/Test sent to/);
    expect((await docs(inv.id))[0].emailed_at).toBeNull();
    expect(
      (sendCalls()[0][1] as { message: { subject: string; attachments: string[] } }).message,
    ).toMatchObject({ attachments: [PDF] });

    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/Reminder sent with Outlook/);
    await waitFor(async () => expect((await docs(inv.id))[0].emailed_at).not.toBeNull());
    expect(await deleteCode(inv.id, (await docs(inv.id))[0].id)).toBe("emailed");
    expect(sendCalls()).toHaveLength(2);
  });
});

describe("a v1 book upgraded to v2", () => {
  it("keeps the legacy files of a sent invoice undeletable and lets an unsent invoice's files go", async () => {
    t.close();
    t = openTestDb({ newBook: true, modules: ["business"], moduleVersions: { business: 1 } });
    repos = t.repos;
    const biz = (await t.db.execute("INSERT INTO businesses (name) VALUES ('Legacy Co')"))
      .lastInsertId;
    const cust = (
      await t.db.execute("INSERT INTO customers (business_id, name) VALUES (?, 'Legacy Client')", [
        biz,
      ])
    ).lastInsertId;
    const mk = async (status: string, sentAt: string | null) =>
      (
        await t.db.execute(
          "INSERT INTO invoices (business_id, customer_id, status, sent_at) VALUES (?, ?, ?, ?)",
          [biz, cust, status, sentAt],
        )
      ).lastInsertId;
    const sent = await mk("sent", "2026-02-03T10:00:00Z");
    const draft = await mk("draft", null);
    const addDoc = async (inv: number, kind: string, path: string) =>
      (
        await t.db.execute(
          "INSERT INTO invoice_documents (invoice_id, kind, archived_path, sha256, created_at) VALUES (?, ?, ?, ?, '2026-02-01 09:00:00')",
          [inv, kind, path, `sha-${path}`],
        )
      ).lastInsertId;
    const sentPdf = await addDoc(sent, "pdf", "/books/invoices/Legacy Client/2026/L-1.pdf");
    const sentXlsx = await addDoc(sent, "xlsx", "/books/invoices/Legacy Client/2026/L-1.xlsx");
    const draftPdf = await addDoc(draft, "pdf", "/books/invoices/Legacy Client/2026/L-2.pdf");

    await t.repos.moduleSchema.apply("business");

    expect(await deleteCode(sent, sentPdf)).toBe("emailed");
    expect(await deleteCode(sent, sentXlsx)).toBe("emailed");
    expect((await docs(sent)).every((d) => d.emailed_at !== null)).toBe(true);
    expect(await deleteCode(draft, draftPdf)).toBe("none");
    expect(await docs(draft)).toHaveLength(0);
  });
});
