// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  lastReminderByInvoice,
  listReminders,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";
import { CustomersPage } from "../src/modules/business/pages/CustomersPage";

const h = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  store: new Map<string, unknown>(),
  bridge: {
    archiveInvoiceDocuments: vi.fn(),
    archiveStatementPdf: vi.fn(),
    attachInvoiceFile: vi.fn(),
    deleteInvoiceFiles: vi.fn(),
  },
  opener: {
    openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
    revealItemInDir: vi.fn<(path: string) => Promise<void>>(async () => {}),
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
vi.mock("../src/settings", () => ({
  loadSettings: async () => ({ bookPath: "/books/fin-app.db" }),
}));
vi.mock("../src/modules/business/invoice-files", () => h.bridge);
vi.mock("@tauri-apps/plugin-opener", () => h.opener);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));
vi.mock("../src/modules/business/pages/InvoiceXlsxImportWizard", () => ({
  InvoiceXlsxImportWizard: () => null,
}));

const TODAY = "2026-12-15";
const CLIENT_ID = "11111111-2222-3333-4444-555555555555";
const PDF = "/books/invoices/Alpha Co/2026/INV-0001-v1.pdf";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;

function connect() {
  h.store.set("outlook", {
    clientId: CLIENT_ID,
    connections: {
      [`/books/fin-app.db::${biz.id}`]: {
        connectionId: "c0123456789abcdef",
        address: "billing@mine.example.com",
        name: null,
      },
    },
  });
}

function sendCalls() {
  return h.invoke.mock.calls.filter(([cmd]) => cmd === "outlook_send");
}

async function issued(cents: number, daysOverdue = 0) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: cents }],
  });
  return issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -(30 + daysOverdue)) });
}

async function openDetail(id: number, r: Repositories = repos) {
  render(<InvoicesPage repos={r} onOpenPage={vi.fn()} focusInvoiceId={id} />);
  await screen.findByRole("region", { name: "Invoice detail" });
}

async function review(buttonName: string, viaMenu = false) {
  const user = userEvent.setup();
  if (viaMenu) {
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: buttonName }));
  } else {
    await user.click(screen.getByRole("button", { name: buttonName }));
  }
  const dlg = await screen.findByRole("dialog");
  return { user, dlg: within(dlg) };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  h.store.clear();
  h.invoke.mockReset();
  h.invoke.mockResolvedValue(undefined);
  h.opener.openUrl.mockReset();
  h.opener.openUrl.mockResolvedValue(undefined);
  h.opener.revealItemInDir.mockReset();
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
  h.bridge.archiveStatementPdf.mockReset();
  h.bridge.archiveStatementPdf.mockResolvedValue({
    kind: "pdf",
    archivedPath: "/books/invoices/Alpha Co/2026/statement.pdf",
    sha256: "c".repeat(64),
    version: 1,
    deduplicated: false,
    specSha256: null,
  });
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    billing_emails: "ap@alpha.example.com",
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("review dialog, connected", () => {
  it("shows From, To, Subject, Message and the PDF by name, then sends once and marks sent once", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    expect(dlg.getByText("billing@mine.example.com")).toBeTruthy();
    expect((dlg.getByLabelText("To (one or more)") as HTMLInputElement).value).toBe(
      "ap@alpha.example.com",
    );
    expect((dlg.getByLabelText("Subject") as HTMLInputElement).value).toContain(
      inv.number as string,
    );
    expect(dlg.getByText("INV-0001-v1.pdf")).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/sent with Outlook to ap@alpha.example.com/);
    const calls = sendCalls();
    expect(calls).toHaveLength(1);
    const args = calls[0][1] as {
      clientId: string;
      connectionId: string;
      message: Record<string, unknown>;
    };
    expect(args.clientId).toBe(CLIENT_ID);
    expect(args.connectionId).toBe("c0123456789abcdef");
    expect(args.message).toMatchObject({
      to: ["ap@alpha.example.com"],
      cc: [],
      attachments: [PDF],
    });
    expect(h.opener.openUrl).not.toHaveBeenCalled();
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();
  });

  it("a double click sends one email", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    let release!: () => void;
    h.invoke.mockImplementation(async (cmd) => {
      if (cmd === "outlook_send") await new Promise<void>((r) => (release = r));
    });
    const { user, dlg } = await review("Send");
    const send = dlg.getByRole("button", { name: "Send" });
    await user.dblClick(send);
    await waitFor(() => expect(sendCalls()).toHaveLength(1));
    // Enter in a field submits the form again while the first send is still running.
    fireEvent.submit(screen.getByRole("dialog").querySelector("form") as HTMLFormElement);
    expect(sendCalls()).toHaveLength(1);
    release();
    await screen.findByText(/sent with Outlook/);
    expect(sendCalls()).toHaveLength(1);
  });

  it("closes the dialog before the files are marked emailed, so nothing can be sent twice", async () => {
    connect();
    const inv = await issued(10000);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const real = repos.withTransaction.bind(repos);
    const marking = vi.fn();
    const spy = vi.spyOn(repos, "withTransaction").mockImplementation((fn) =>
      real((tx) =>
        fn({
          ...tx,
          invoices: {
            ...tx.invoices,
            markDocumentsEmailed: async (paths: string[], at: string) => {
              marking();
              await gate;
              return tx.invoices.markDocumentsEmailed(paths, at);
            },
          },
        } as typeof tx),
      ),
    );
    await openDetail(inv.id, repos);
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(marking).toHaveBeenCalled());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sendCalls()).toHaveLength(1);
    release();
    await screen.findByText(/sent with Outlook to ap@alpha.example.com/);
    expect(sendCalls()).toHaveLength(1);
    spy.mockRestore();
  });

  it("a failed send marks nothing, keeps the edited text and allows another try", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    h.invoke.mockRejectedValueOnce({ code: "offline", message: "x" });
    const { user, dlg } = await review("Send");
    const subject = dlg.getByLabelText("Subject");
    await user.clear(subject);
    await user.type(subject, "My own subject");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await dlg.findByText(/Could not reach Microsoft/);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
    expect((dlg.getByLabelText("Subject") as HTMLInputElement).value).toBe("My own subject");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/sent with Outlook/);
    expect(sendCalls()).toHaveLength(2);
    expect((sendCalls()[1][1] as { message: { subject: string } }).message.subject).toBe(
      "My own subject",
    );
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();
  });

  it("send_unknown marks nothing and offers Mark as sent and Close", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    h.invoke.mockRejectedValueOnce({ code: "send_unknown", message: "x" });
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await dlg.findByText(/may have been sent/);
    expect(dlg.getByText(/Sent Items/)).toBeTruthy();
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
    expect(dlg.queryByRole("button", { name: "Send" })).toBeNull();
    await user.click(dlg.getByRole("button", { name: "Mark as sent" }));
    await screen.findByText(/sent with Outlook/);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();
    expect(sendCalls()).toHaveLength(1);
  });

  it("an expired sign-in keeps the text and offers Connect again", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    h.invoke.mockRejectedValueOnce({ code: "sign_in_expired", message: "x" });
    const { user, dlg } = await review("Send");
    await user.type(dlg.getByLabelText("Cc"), "boss@example.com");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await dlg.findByText(/sign-in has expired/);
    expect(dlg.getByRole("button", { name: "Connect again" })).toBeTruthy();
    expect((dlg.getByLabelText("Cc") as HTMLInputElement).value).toBe("boss@example.com");
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
  });

  it("a bad address is named on its field and an empty To cannot be sent", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.type(dlg.getByLabelText("Cc"), "not-an-address");
    expect(await dlg.findByText('"not-an-address" is not a valid email address.')).toBeTruthy();
    expect((dlg.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    await user.clear(dlg.getByLabelText("Cc"));
    await user.clear(dlg.getByLabelText("To (one or more)"));
    expect(dlg.getByText(/Add at least one address in To/)).toBeTruthy();
    expect((dlg.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(sendCalls()).toHaveLength(0);
  });

  it("a recording failure after sending says so and does not offer to send again", async () => {
    connect();
    const inv = await issued(10000, 5);
    const failing: Repositories = {
      ...repos,
      collections: {
        ...repos.collections,
        insertReminder: async () => {
          throw new Error("disk full");
        },
      },
    };
    await openDetail(inv.id, failing);
    const { user, dlg } = await review("Send reminder");
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await dlg.findByText(/sent, but it could not be recorded/);
    expect(dlg.queryByRole("button", { name: "Send" })).toBeNull();
    expect(dlg.queryByRole("button", { name: "Open in mail program" })).toBeNull();
    expect(sendCalls()).toHaveLength(1);
    expect(await listReminders(repos, inv.id)).toHaveLength(0);
  });

  it("making the PDF fails: says so and opens no review", async () => {
    connect();
    const inv = await issued(10000);
    await openDetail(inv.id);
    h.bridge.archiveInvoiceDocuments.mockRejectedValueOnce(new Error("renderer broke"));
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("renderer broke");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sendCalls()).toHaveLength(0);
  });
});

describe("review dialog, not connected", () => {
  it("opens the mail program with the edited text and attaches by hand", async () => {
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    expect(dlg.getByText(/attach it by hand/)).toBeTruthy();
    expect(dlg.queryByRole("button", { name: "Send" })).toBeNull();
    const subject = dlg.getByLabelText("Subject");
    await user.clear(subject);
    await user.type(subject, "Edited");
    await user.click(dlg.getByRole("button", { name: "Open in mail program" }));
    await screen.findByText(/Email opened/);
    expect(h.opener.openUrl).toHaveBeenCalledTimes(1);
    expect(h.opener.openUrl.mock.calls[0][0]).toContain("subject=Edited");
    expect(sendCalls()).toHaveLength(0);
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).not.toBeNull();
  });

  it("Show file makes the PDF and reveals it", async () => {
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("button", { name: "Show file" }));
    await waitFor(() => expect(h.opener.revealItemInDir).toHaveBeenCalledWith(PDF));
  });
});

describe("mail-program mode marks the files shown (TSD-1)", () => {
  it("Show file then Open in mail program marks the generated PDF emailed", async () => {
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("button", { name: "Show file" }));
    await waitFor(() => expect(h.opener.revealItemInDir).toHaveBeenCalledWith(PDF));
    await user.click(dlg.getByRole("button", { name: "Open in mail program" }));
    await screen.findByText(/Email opened/);
    const docs = (await getInvoiceDetail(repos, inv.id))!.documents.filter(
      (d) => d.archived_path === PDF,
    );
    expect(docs.length).toBeGreaterThan(0);
    expect(docs.every((d) => d.emailed_at !== null)).toBe(true);
    expect(screen.queryByText(/could not be marked/)).toBeNull();
  });

  it("without Show file nothing was prepared, so no file is marked", async () => {
    const inv = await issued(10000);
    await openDetail(inv.id);
    const { user, dlg } = await review("Send");
    await user.click(dlg.getByRole("button", { name: "Open in mail program" }));
    await screen.findByText(/Email opened/);
    const docs = (await getInvoiceDetail(repos, inv.id))!.documents;
    expect(docs.every((d) => d.emailed_at === null)).toBe(true);
  });
});

describe("review dialog on Customers", () => {
  it("emails the statement with its PDF and marks nothing", async () => {
    connect();
    await issued(10000, 5);
    const user = userEvent.setup();
    render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Email statement to Alpha Co" }));
    const dlg = within(await screen.findByRole("dialog"));
    expect(dlg.getByText("statement.pdf")).toBeTruthy();
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/Statement sent with Outlook/);
    const message = (sendCalls()[0][1] as { message: { attachments: string[]; body: string } })
      .message;
    expect(message.attachments).toEqual(["/books/invoices/Alpha Co/2026/statement.pdf"]);
    expect(message.body).toContain("open balance");
  });

  it("remind all attaches the overdue invoices and records one reminder each once", async () => {
    connect();
    const a = await issued(10000, 5);
    const b = await issued(20000, 9);
    const user = userEvent.setup();
    render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
    const btn = await screen.findByRole("button", { name: "Remind all overdue for Alpha Co" });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await user.click(btn);
    const dlg = within(await screen.findByRole("dialog"));
    await user.click(dlg.getByRole("button", { name: "Send" }));
    await screen.findByText(/for 2 overdue invoices/);
    expect(sendCalls()).toHaveLength(1);
    expect(h.bridge.archiveInvoiceDocuments).toHaveBeenCalledTimes(2);
    const map = await lastReminderByInvoice(repos, [a.id, b.id]);
    expect([...map.keys()].sort()).toEqual([a.id, b.id].sort());
    expect(await listReminders(repos, a.id)).toHaveLength(1);
    // TSD-7: this page passes its repositories, so the attached files are marked without a warning
    const docs = (await getInvoiceDetail(repos, a.id))!.documents;
    expect(docs.length).toBeGreaterThan(0);
    expect(docs.every((d) => d.emailed_at !== null)).toBe(true);
    expect(screen.queryByText(/could not be marked/)).toBeNull();
  });
});
