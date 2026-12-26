// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  saveCustomFields,
  updateBusiness,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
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
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/test-book.db" }),
}));
vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(async () => [
    {
      kind: "pdf",
      archivedPath: "/books/invoices/Cedar Co/2026/INV-0001-v1.pdf",
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "b".repeat(64),
    },
  ]),
  archiveStatementPdf: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));
vi.mock("../src/modules/business/pages/InvoiceXlsxImportWizard", () => ({
  InvoiceXlsxImportWizard: () => null,
}));

const TODAY = "2026-12-15";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let cedar: Customer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  h.store.clear();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Orchard Works", payment_terms_days: 30 });
  await updateBusiness(repos, biz.id, {
    invoice_email_subject: "Invoice {number} for PO {po_number}",
    invoice_email_body: "Hello {customer}, please quote PO {po_number} and site {site}.",
  });
  cedar = await createCustomer(repos, {
    business_id: biz.id,
    name: "Cedar Co",
    billing_emails: "ap@cedar.test",
  });
  await saveCustomFields(repos, { business_id: biz.id }, [{ label: "Site", value: "Dock 9" }]);
  await saveCustomFields(repos, { customer_id: cedar.id }, [
    { label: "PO Number", value: "PO-48213" },
  ]);
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("invoice email review with custom placeholders", () => {
  it("fills the customer's PO Number and the business Site into subject and body", async () => {
    const d = await createDraft(repos, {
      business_id: biz.id,
      customer_id: cedar.id,
      lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 10000 }],
    });
    const inv = await issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -5) });
    render(<InvoicesPage repos={repos} onOpenPage={vi.fn()} focusInvoiceId={inv.id} />);
    await screen.findByRole("region", { name: "Invoice detail" });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Send" }));
    const dlg = within(await screen.findByRole("dialog"));
    const subject = (await dlg.findByLabelText("Subject")) as HTMLInputElement;
    expect(subject.value).toBe(`Invoice ${inv.number} for PO PO-48213`);
    const body = dlg.getByLabelText("Message") as HTMLTextAreaElement;
    expect(body.value).toBe("Hello Cedar Co, please quote PO PO-48213 and site Dock 9.");
    expect(body.value).not.toContain("{");
    expect(subject.value).not.toContain("{");
  });
});
