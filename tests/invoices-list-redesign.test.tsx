// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  recordInvoiceDocument,
  recordManualPayment,
  voidInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";
import { InvoicesWithTabs } from "./support/invoice-tabs";

const bridge = vi.hoisted(() => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let beta: Customer;
const callOrder: string[] = [];

// Explicit "today": Thursday 2026-12-10, net-30 terms.
const TODAY = new Date(2026, 11, 10, 12, 0, 0);

function lines(cents: number) {
  return [
    {
      kind: "item" as const,
      description: "Work",
      quantity_milli: 1000,
      unit_price_cents: cents,
      taxable: false,
    },
  ];
}

async function issued(customerId: number, cents: number, issueDate: string) {
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: lines(cents),
  });
  return issueInvoice(repos, d.id, { issueDate });
}

interface Fixture {
  overdue: { id: number; number: string };
  partial: { id: number; number: string };
  sent: { id: number; number: string };
  paid: { id: number; number: string };
  voided: { id: number; number: string };
  draftId: number;
}

async function numberOf(id: number): Promise<string> {
  return (await getInvoiceDetail(repos, id))!.number!;
}

async function seed(): Promise<Fixture> {
  const a = await issued(alpha.id, 10000, "2026-10-01"); // due 10-31: overdue, 100.00 open
  const b = await issued(beta.id, 20000, "2026-12-01"); // partial: 150.00 open
  await recordManualPayment(repos, b.id, { amount_cents: 5000, paid_date: "2026-12-02" });
  const c = await issued(alpha.id, 30000, "2026-12-05"); // sent: 300.00 open
  const d = await issued(beta.id, 7000, "2026-11-01"); // paid
  await recordManualPayment(repos, d.id, { amount_cents: 7000, paid_date: "2026-11-02" });
  const e = await issued(beta.id, 9900, "2026-11-02");
  await voidInvoice(repos, e.id, "mistake");
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    lines: lines(4000),
  });
  return {
    overdue: { id: a.id, number: await numberOf(a.id) },
    partial: { id: b.id, number: await numberOf(b.id) },
    sent: { id: c.id, number: await numberOf(c.id) },
    paid: { id: d.id, number: await numberOf(d.id) },
    voided: { id: e.id, number: await numberOf(e.id) },
    draftId: draft.id,
  };
}

function renderPage(onOpenPage = vi.fn()) {
  render(<InvoicesPage repos={repos} onOpenPage={onOpenPage} />);
  return { onOpenPage };
}

/** The list plus the invoice tabs it opens (see `InvoicesWithTabs`). */
function renderWithTabs(onOpenPage = vi.fn()) {
  render(<InvoicesWithTabs repos={repos} onOpenPage={onOpenPage} />);
  return { onOpenPage };
}

async function loadedTable() {
  const table = await screen.findByRole("table", { name: "Invoices" });
  await waitFor(() => expect(within(table).getAllByRole("row").length).toBeGreaterThan(1));
  return table;
}

function statValue(label: string): string {
  const card = screen
    .getByText(label, { selector: ".ui-stat-card__label" })
    .closest(".ui-stat-card");
  return card!.querySelector(".ui-stat-card__value")!.textContent ?? "";
}

function rowOf(table: HTMLElement, number: string): HTMLElement {
  return within(table).getByText(number).closest("tr") as HTMLElement;
}

async function openRowMenu(user: ReturnType<typeof userEvent.setup>, number: string) {
  await user.click(screen.getByRole("button", { name: `Actions for ${number}` }));
  return screen.findByRole("menu", { name: `Actions for ${number}` });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(TODAY);
  callOrder.length = 0;
  bridge.deleteInvoiceFiles.mockReset();
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
  beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("summary strip", () => {
  it("shows outstanding, overdue (sum and count) and drafts from the loaded list", async () => {
    await seed();
    renderPage();
    await loadedTable();
    expect(statValue("Outstanding")).toBe("$550.00");
    expect(statValue("Overdue")).toBe("$100.00");
    expect(screen.getByText("1 invoice", { selector: ".ui-stat-card__delta" })).toBeTruthy();
    expect(statValue("Drafts")).toBe("1");
  });

  it("does not change when a status chip hides rows", async () => {
    const user = userEvent.setup();
    await seed();
    renderPage();
    await loadedTable();
    await user.click(screen.getByRole("button", { name: "Sent" }));
    expect(statValue("Outstanding")).toBe("$550.00");
  });
});

describe("filters", () => {
  it("toggles status chips (aria-pressed) with void excluded by default and updates the count", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderPage();
    const table = await loadedTable();
    const group = screen.getByRole("group", { name: "Status filter" });
    expect(within(group).getByRole("button", { name: "Void" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(within(group).getByRole("button", { name: "Paid" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(table).queryByText(f.voided.number)).toBeNull();
    expect(screen.getByText("5 invoices")).toBeTruthy();

    await user.click(within(group).getByRole("button", { name: "Void" }));
    expect(within(group).getByRole("button", { name: "Void" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(within(table).getByText(f.voided.number)).toBeTruthy();
    expect(screen.getByText("6 invoices")).toBeTruthy();

    await user.click(within(group).getByRole("button", { name: "Paid" }));
    expect(within(table).queryByText(f.paid.number)).toBeNull();
    expect(screen.getByText("5 invoices")).toBeTruthy();
  });

  it("searches by customer and by number", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderPage();
    const table = await loadedTable();
    await user.type(screen.getByLabelText("Search invoices"), "Beta");
    await waitFor(() => expect(within(table).queryByText(f.overdue.number)).toBeNull());
    expect(within(table).getByText(f.partial.number)).toBeTruthy();
    expect(screen.getByText("2 invoices")).toBeTruthy();

    await user.clear(screen.getByLabelText("Search invoices"));
    await user.type(screen.getByLabelText("Search invoices"), f.sent.number);
    await waitFor(() => expect(within(table).queryByText(f.partial.number)).toBeNull());
    expect(within(table).getByText(f.sent.number)).toBeTruthy();
    expect(screen.getByText("1 invoice")).toBeTruthy();
  });
});

describe("empty states", () => {
  it("offers 'Create first invoice' when there are no invoices, distinct from 'New invoice'", async () => {
    const user = userEvent.setup();
    renderPage();
    const create = await screen.findByRole("button", { name: "Create first invoice" });
    expect(screen.getAllByRole("button", { name: "New invoice" })).toHaveLength(1);
    await user.click(create);
    expect(await screen.findByRole("form", { name: "Invoice editor" })).toBeTruthy();
  });

  it("explains filters that exclude everything and clears them", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderPage();
    const table = await loadedTable();
    const group = screen.getByRole("group", { name: "Status filter" });
    await user.click(within(group).getByRole("button", { name: "Draft" }));
    for (const name of ["Sent", "Partial", "Paid", "Overdue"]) {
      await user.click(within(group).getByRole("button", { name: name }));
    }
    expect(await screen.findByText("No invoices match these filters")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create first invoice" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(screen.queryByText("No invoices match these filters")).toBeNull();
    expect(within(table).getByText(f.overdue.number)).toBeTruthy();
    expect(within(group).getByRole("button", { name: "Void" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
  });
});

describe("year filter and first run", () => {
  it("shows 'no match' (not 'Create first invoice') when invoices exist but not in the chosen year", async () => {
    const user = userEvent.setup();
    await issued(alpha.id, 10000, "2026-12-01"); // no draft: undated drafts stay visible
    renderPage();
    await loadedTable();
    await user.clear(screen.getByLabelText("Year"));
    await user.type(screen.getByLabelText("Year"), "2019");
    expect(await screen.findByText("No invoices match these filters")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create first invoice" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(await screen.findByText("Alpha Co", { selector: "td" })).toBeTruthy();
  });
});

describe("row actions", () => {
  it("opens the invoice in its own tab from the row click and from the Open menu item", async () => {
    const user = userEvent.setup();
    const f = await seed();
    const { onOpenPage } = renderPage();
    const table = await loadedTable();
    await user.click(within(rowOf(table, f.sent.number)).getByText("Alpha Co"));
    expect(onOpenPage).toHaveBeenCalledWith("invoices", {
      invoiceId: f.sent.id,
      businessId: expect.any(Number),
      openInTab: { key: String(f.sent.id), label: `Invoice ${f.sent.number}` },
    });
    // The list stays as it was; the invoice opens elsewhere.
    expect(screen.queryByRole("region", { name: "Invoice detail" })).toBeNull();
    expect(screen.getByRole("table", { name: "Invoices" })).toBeTruthy();
    await openRowMenu(user, f.paid.number);
    await user.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(onOpenPage).toHaveBeenLastCalledWith(
      "invoices",
      expect.objectContaining({
        invoiceId: f.paid.id,
        openInTab: { key: String(f.paid.id), label: `Invoice ${f.paid.number}` },
      }),
    );
  });

  it("shows the invoice tab and returns to the kept list on Back", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderWithTabs();
    const table = await loadedTable();
    await user.click(within(rowOf(table, f.sent.number)).getByText("Alpha Co"));
    expect(await screen.findByRole("region", { name: "Invoice detail" })).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Invoices" })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Back/ }));
    expect(await screen.findByRole("table", { name: "Invoices" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Invoice detail" })).toBeNull();
  });

  it("fetches delete eligibility only on menu open and shows Delete only for eligible rows", async () => {
    const user = userEvent.setup();
    const f = await seed();
    const mark = t.calls.length; // only calls made by the page count
    renderPage();
    await loadedTable();
    const documentReads = () =>
      t.calls.slice(mark).filter((c) => /FROM invoice_documents WHERE invoice_id = \?/i.test(c.sql))
        .length;
    // The initial list load reads no invoice detail (eligibility is lazy, per row).
    expect(documentReads()).toBe(0);
    const before = documentReads();

    await openRowMenu(user, f.overdue.number);
    await waitFor(() => expect(screen.getByRole("menuitem", { name: "Delete…" })).toBeTruthy());
    expect(documentReads()).toBeGreaterThan(before);
    await user.keyboard("{Escape}");

    await openRowMenu(user, f.partial.number); // has a payment
    expect(screen.getByRole("menuitem", { name: "Open" })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: /Checking/ })).toBeNull());
    expect(screen.queryByRole("menuitem", { name: "Delete…" })).toBeNull();
    await user.keyboard("{Escape}");

    await openRowMenu(user, f.paid.number);
    await waitFor(() => expect(screen.queryByRole("menuitem", { name: /Checking/ })).toBeNull());
    expect(screen.queryByRole("menuitem", { name: "Delete…" })).toBeNull();
  });

  it("deletes after the typed confirmation: DB first, then files, then the reloaded list and notice", async () => {
    const user = userEvent.setup();
    const f = await seed();
    await recordInvoiceDocument(repos, f.overdue.id, {
      kind: "pdf",
      archived_path: "/book/invoices/Alpha/one.pdf",
      sha256: "a".repeat(64),
      version: 1,
      original_name: null,
      spec_sha256: "b".repeat(64),
    });
    bridge.deleteInvoiceFiles.mockImplementation(async (paths: string[]) => {
      callOrder.push(`files:${paths.join(",")}`);
      callOrder.push(
        (await getInvoiceDetail(repos, f.overdue.id)) === null ? "db-gone" : "db-present",
      );
      return paths.map((path) => ({ path, status: "deleted", message: null }));
    });
    renderPage();
    const table = await loadedTable();
    await openRowMenu(user, f.overdue.number);
    await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
    const dlg = await screen.findByRole("dialog", { name: `Delete invoice ${f.overdue.number}?` });
    expect(within(dlg).getByText("one.pdf")).toBeTruthy();
    const confirm = within(dlg).getByRole("button", { name: "Delete invoice" });
    expect(confirm).toHaveProperty("disabled", true);
    await user.type(within(dlg).getByRole("textbox"), f.overdue.number.slice(0, -1));
    expect(confirm).toHaveProperty("disabled", true);
    expect(bridge.deleteInvoiceFiles).not.toHaveBeenCalled();
    await user.type(within(dlg).getByRole("textbox"), f.overdue.number.slice(-1));

    // Record whether the row was still listed the first time the notice was in the document.
    let rowWhenNoticeAppeared: boolean | null = null;
    const observer = new MutationObserver(() => {
      if (
        rowWhenNoticeAppeared === null &&
        screen.queryByText(`Invoice ${f.overdue.number} deleted.`)
      ) {
        rowWhenNoticeAppeared = within(table).queryByText(f.overdue.number) !== null;
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    await user.click(confirm);
    expect(await screen.findByText(`Invoice ${f.overdue.number} deleted.`)).toBeTruthy();
    observer.disconnect();
    // the notice only shows once the reloaded list no longer holds the row
    expect(rowWhenNoticeAppeared).toBe(false);
    expect(within(table).queryByText(f.overdue.number)).toBeNull();
    expect(callOrder).toEqual(["files:/book/invoices/Alpha/one.pdf", "db-gone"]);
    expect(await getInvoiceDetail(repos, f.overdue.id)).toBeNull();
    expect(statValue("Overdue")).toBe("$0.00");
  });

  it("a file error after the delete is a warning listing the files; the row is still gone", async () => {
    const user = userEvent.setup();
    const f = await seed();
    await recordInvoiceDocument(repos, f.sent.id, {
      kind: "pdf",
      archived_path: "/book/invoices/Alpha/stuck.pdf",
      sha256: "c".repeat(64),
      version: 1,
      original_name: null,
      spec_sha256: "d".repeat(64),
    });
    bridge.deleteInvoiceFiles.mockResolvedValue([
      { path: "/book/invoices/Alpha/stuck.pdf", status: "error", message: "permission denied" },
    ]);
    renderPage();
    const table = await loadedTable();
    await openRowMenu(user, f.sent.number);
    await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
    const dlg = await screen.findByRole("dialog");
    await user.type(within(dlg).getByRole("textbox"), f.sent.number);
    await user.click(within(dlg).getByRole("button", { name: "Delete invoice" }));

    const list = await screen.findByRole("list", { name: "Files not removed" });
    expect(list.textContent).toContain("stuck.pdf");
    expect(list.textContent).toContain("permission denied");
    // The notice is shown once the list reload finishes, which can land after the
    // file warning renders, so wait for it.
    expect(await screen.findByText(`Invoice ${f.sent.number} deleted.`)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(within(table).queryByText(f.sent.number)).toBeNull());
    expect(await getInvoiceDetail(repos, f.sent.id)).toBeNull();
  });

  it("deletes an unnumbered draft by typing DELETE and skips the file call", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderPage();
    const table = await loadedTable();
    const draftRow = within(table).getByText("Draft", { selector: "td" }).closest("tr")!;
    await user.click(within(draftRow as HTMLElement).getByRole("button", { name: /^Actions for/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete…" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete invoice?" });
    await user.type(within(dlg).getByRole("textbox"), "DELETE");
    await user.click(within(dlg).getByRole("button", { name: "Delete invoice" }));
    await waitFor(() => expect(screen.getByText(/deleted\.$/)).toBeTruthy());
    expect(bridge.deleteInvoiceFiles).not.toHaveBeenCalled();
    expect(await getInvoiceDetail(repos, f.draftId)).toBeNull();
    expect(statValue("Drafts")).toBe("0");
  });
});

describe("detail wiring", () => {
  it("opens the Customers page from the detail header link", async () => {
    const user = userEvent.setup();
    const f = await seed();
    const { onOpenPage } = renderWithTabs();
    const table = await loadedTable();
    await user.click(within(rowOf(table, f.sent.number)).getByText("Alpha Co"));
    await screen.findByRole("region", { name: "Invoice detail" });
    await user.click(await screen.findByRole("button", { name: "Customers" }));
    expect(onOpenPage).toHaveBeenCalledWith("customers");
  });

  it("shows the success notice in the list after a delete from the detail", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderWithTabs();
    const table = await loadedTable();
    await user.click(within(rowOf(table, f.sent.number)).getByText("Alpha Co"));
    await screen.findByText("Activity");
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete invoice" }));
    const dlg = await screen.findByRole("dialog");
    await user.type(within(dlg).getByRole("textbox"), f.sent.number);
    await user.click(within(dlg).getByRole("button", { name: "Delete invoice" }));
    expect(await screen.findByText(`Invoice ${f.sent.number} deleted.`)).toBeTruthy();
    const list = await screen.findByRole("table", { name: "Invoices" });
    expect(within(list).queryByText(f.sent.number)).toBeNull();
  });
});

describe("eligibility failure", () => {
  it("shows a disabled item instead of silently hiding Delete when the check fails", async () => {
    const user = userEvent.setup();
    const f = await seed();
    renderPage();
    await loadedTable();
    const spy = vi.spyOn(repos.invoices, "getInvoiceRow").mockRejectedValue(new Error("boom"));
    await openRowMenu(user, f.overdue.number);
    const item = await screen.findByRole("menuitem", { name: "Couldn't check delete options" });
    expect(item).toHaveProperty("disabled", true);
    expect(screen.queryByRole("menuitem", { name: "Delete…" })).toBeNull();
    spy.mockRestore();
  });
});
