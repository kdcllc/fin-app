// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  addDaysIso,
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  lastReminderByInvoice,
  listInvoices,
  recordManualPayment,
  suggestLateFees,
  updateBusiness,
  updateCustomer,
  voidInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { ReceivablesPage } from "../src/modules/business/pages/ReceivablesPage";
import { CustomersPage } from "../src/modules/business/pages/CustomersPage";

const bridge = vi.hoisted(() => ({
  archiveStatementPdf: vi.fn(),
}));
const opener = vi.hoisted(() => ({
  openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
  revealItemInDir: vi.fn<(path: string) => Promise<void>>(async () => {}),
}));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-opener", () => opener);

const TODAY = "2026-12-11";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let beta: Customer;

async function issued(customerId: number, cents: number, daysOverdue: number) {
  // terms are 30 days: due = issue + 30
  const d = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [
      { kind: "item", description: "Service", quantity_milli: 1000, unit_price_cents: cents },
    ],
  });
  return issueInvoice(repos, d.id, { issueDate: addDaysIso(TODAY, -(30 + daysOverdue)) });
}

function receivables(pageRepos: Repositories = repos) {
  return render(<ReceivablesPage repos={pageRepos} onOpenPage={vi.fn()} />);
}

function customers() {
  return render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
}

async function overdueRow(number: string): Promise<HTMLElement> {
  const table = await screen.findByRole("table", { name: "Overdue invoices" });
  const btn = await within(table).findByRole("button", { name: `Open invoice ${number}` });
  return btn.closest("tr") as HTMLElement;
}

beforeEach(async () => {
  bridge.archiveStatementPdf.mockReset();
  opener.openUrl.mockReset();
  opener.openUrl.mockResolvedValue(undefined);
  opener.revealItemInDir.mockReset();
  opener.revealItemInDir.mockResolvedValue(undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 11, 12, 0, 0));
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    billing_emails: "ap@alpha.test",
  });
  beta = await createCustomer(repos, {
    business_id: biz.id,
    name: "Beta LLC",
    billing_emails: "ap@beta.test",
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("remind (Receivables)", () => {
  it("remind: shows Never, then the pinned date after a resolved openUrl", async () => {
    const inv = await issued(alpha.id, 10000, 5);
    const user = userEvent.setup();
    receivables();
    const row = await overdueRow(inv.number as string);
    expect(within(row).getByText("Never")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: `Remind ${inv.number}` }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await screen.findByText(`Reminder email opened for ${inv.number}.`);
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    expect(decodeURIComponent(opener.openUrl.mock.calls[0][0])).toContain("5 days");
    const after = await overdueRow(inv.number as string);
    expect(within(after).getByText(TODAY)).toBeTruthy();
    const map = await lastReminderByInvoice(repos, [inv.id]);
    expect(map.get(inv.id)?.reminded_at).toBe(TODAY);
  });

  it("remind: a rejecting openUrl leaves Never, records nothing and shows an error", async () => {
    const inv = await issued(alpha.id, 10000, 5);
    opener.openUrl.mockRejectedValueOnce(new Error("no mail client"));
    const user = userEvent.setup();
    receivables();
    const row = await overdueRow(inv.number as string);
    await user.click(within(row).getByRole("button", { name: `Remind ${inv.number}` }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await screen.findByText(
      "Couldn't open your email program. Check that a default email app is set, or copy the email and send it yourself.",
    );
    expect(within(await overdueRow(inv.number as string)).getByText("Never")).toBeTruthy();
    expect((await lastReminderByInvoice(repos, [inv.id])).size).toBe(0);
    expect(screen.queryByText(/Reminder email opened/)).toBeNull();
  });

  it("remind: the notice only appears after the held reload commits", async () => {
    const inv = await issued(alpha.id, 10000, 5);
    const user = userEvent.setup();
    receivables();
    const row = await overdueRow(inv.number as string);
    // hold every reload after the initial load
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const original = repos.collections.latestReminders.bind(repos.collections);
    let reloadStarted = false;
    repos.collections.latestReminders = async (ids: number[]) => {
      reloadStarted = true;
      await gate;
      return original(ids);
    };
    await user.click(within(row).getByRole("button", { name: `Remind ${inv.number}` }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await waitFor(() => expect(reloadStarted).toBe(true));
    expect(screen.queryByText(/Reminder email opened/)).toBeNull();
    release();
    await screen.findByText(`Reminder email opened for ${inv.number}.`);
  });

  it("remind: failing reload clears the pending notice", async () => {
    const inv = await issued(alpha.id, 10000, 5);
    const user = userEvent.setup();
    receivables();
    const row = await overdueRow(inv.number as string);
    repos.collections.latestReminders = async () => {
      throw new Error("reload failed");
    };
    await user.click(within(row).getByRole("button", { name: `Remind ${inv.number}` }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await screen.findByText("reload failed");
    expect(screen.queryByText(/Reminder email opened/)).toBeNull();
  });

  it("remind: paid and void invoices have no Remind button", async () => {
    const open = await issued(alpha.id, 10000, 5);
    const paid = await issued(alpha.id, 20000, 6);
    const voided = await issued(alpha.id, 30000, 7);
    await recordManualPayment(repos, paid.id, { amount_cents: 20000, paid_date: TODAY });
    await voidInvoice(repos, voided.id, "mistake");
    receivables();
    const table = await screen.findByRole("table", { name: "Overdue invoices" });
    await within(table).findByRole("button", { name: `Remind ${open.number}` });
    expect(within(table).getAllByRole("button", { name: /^Remind / })).toHaveLength(1);
    expect(within(table).queryByText(paid.number as string)).toBeNull();
    expect(within(table).queryByText(voided.number as string)).toBeNull();
  });
});

describe("remind all (Customers)", () => {
  it("remind all: one mailto with this customer's invoices, N reminders recorded", async () => {
    const a1 = await issued(alpha.id, 10000, 5);
    const a2 = await issued(alpha.id, 20000, 15);
    const b1 = await issued(beta.id, 30000, 9);
    const user = userEvent.setup();
    customers();
    const btn = await screen.findByRole("button", { name: "Remind all overdue for Alpha Co" });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await user.click(btn);
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await screen.findByText("Reminder email opened for 2 overdue invoices.");
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    const url = decodeURIComponent(opener.openUrl.mock.calls[0][0]);
    expect(url.startsWith("mailto:")).toBe(true);
    expect(url).toContain(a1.number as string);
    expect(url).toContain(a2.number as string);
    expect(url).not.toContain(b1.number as string);
    const map = await lastReminderByInvoice(repos, [a1.id, a2.id, b1.id]);
    expect([...map.keys()].sort()).toEqual([a1.id, a2.id].sort());
  });

  it("remind all: disabled with a title when nothing is overdue or there is no email", async () => {
    await issued(alpha.id, 10000, -5); // not yet due
    await issued(beta.id, 10000, 5);
    await updateCustomer(repos, beta.id, { billing_emails: null });
    customers();
    const a = await screen.findByRole("button", { name: "Remind all overdue for Alpha Co" });
    const b = await screen.findByRole("button", { name: "Remind all overdue for Beta LLC" });
    await waitFor(() => expect((b as HTMLButtonElement).title).toBe("No billing email on file"));
    expect((a as HTMLButtonElement).disabled).toBe(true);
    expect((a as HTMLButtonElement).title).toBe("No overdue invoices");
    expect((b as HTMLButtonElement).disabled).toBe(true);
  });

  it("remind all: a rejecting openUrl records nothing", async () => {
    const a1 = await issued(alpha.id, 10000, 5);
    opener.openUrl.mockRejectedValueOnce(new Error("no mail client"));
    const user = userEvent.setup();
    customers();
    const btn = await screen.findByRole("button", { name: "Remind all overdue for Alpha Co" });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
    await user.click(btn);
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await screen.findByText(
      "Couldn't open your email program. Check that a default email app is set, or copy the email and send it yourself.",
    );
    expect((await lastReminderByInvoice(repos, [a1.id])).size).toBe(0);
  });
});

describe("late fee suggestions", () => {
  beforeEach(async () => {
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 2500,
      late_fee_after_days: 10,
    });
  });

  it("late fee: boundary day included, one day earlier excluded, creating removes the row", async () => {
    const onTime = await issued(alpha.id, 10000, 10); // == after_days
    const early = await issued(beta.id, 10000, 9); // one day earlier
    const user = userEvent.setup();
    receivables();
    const table = await screen.findByRole("table", { name: "Suggested late fees" });
    expect(within(table).getByText(onTime.number as string)).toBeTruthy();
    expect(within(table).queryByText(early.number as string)).toBeNull();
    expect(within(table).getByText("$25.00")).toBeTruthy();
    await user.click(
      within(table).getByRole("button", { name: `Create fee invoice for ${onTime.number}` }),
    );
    await screen.findByText(/Created late-fee invoice /);
    await waitFor(() =>
      expect(screen.queryByRole("table", { name: "Suggested late fees" })).toBeNull(),
    );
    expect(await suggestLateFees(repos, biz.id, TODAY)).toEqual([]);
    const all = await listInvoices(repos, { business_id: biz.id });
    expect(all.some((i) => i.total_cents === 2500)).toBe(true);
  });

  it("late fee: the section is hidden when there are no suggestions", async () => {
    await issued(alpha.id, 10000, 3);
    receivables();
    await screen.findByRole("table", { name: "Overdue invoices" });
    expect(screen.queryByText("Suggested late fees")).toBeNull();
  });

  it("late fee: surfaces the core error text", async () => {
    const inv = await issued(alpha.id, 10000, 12);
    const user = userEvent.setup();
    receivables();
    const table = await screen.findByRole("table", { name: "Suggested late fees" });
    await updateBusiness(repos, biz.id, { late_fee_kind: "none" });
    await user.click(
      within(table).getByRole("button", { name: `Create fee invoice for ${inv.number}` }),
    );
    await screen.findByText("no late-fee rule applies to this customer");
  });
});

describe("statement", () => {
  const archived = (deduplicated: boolean) => ({
    kind: "pdf",
    archivedPath: "/archive/statement.pdf",
    sha256: "x",
    version: 1,
    deduplicated,
    specSha256: "s",
  });

  it("statement: archives a spec whose total equals open balances, then reveals", async () => {
    await issued(alpha.id, 10000, 5);
    await issued(alpha.id, 20050, 40);
    bridge.archiveStatementPdf.mockResolvedValue(archived(false));
    const user = userEvent.setup();
    receivables();
    await user.click(await screen.findByRole("button", { name: "Statement for Alpha Co" }));
    await screen.findByText("Statement archived: /archive/statement.pdf");
    const input = bridge.archiveStatementPdf.mock.calls[0][0];
    expect(input.spec.totalDueCents).toBe(30050);
    expect(input.customerLabel).toBe("Alpha Co");
    expect(input.year).toBe(2026);
    await user.click(screen.getByRole("button", { name: "Reveal in folder" }));
    expect(opener.revealItemInDir).toHaveBeenCalledWith("/archive/statement.pdf");
  });

  it("statement: a deduplicated result says already archived (Customers page)", async () => {
    await issued(alpha.id, 10000, 5);
    bridge.archiveStatementPdf.mockResolvedValue(archived(true));
    const user = userEvent.setup();
    customers();
    await user.click(await screen.findByRole("button", { name: "Statement for Alpha Co" }));
    await screen.findByText("Statement already archived.");
  });

  it("statement: a deduplicated result says already archived (Receivables page)", async () => {
    await issued(alpha.id, 10000, 5);
    bridge.archiveStatementPdf.mockResolvedValue(archived(true));
    const user = userEvent.setup();
    receivables();
    await user.click(await screen.findByRole("button", { name: "Statement for Alpha Co" }));
    await screen.findByText("Statement already archived.");
    expect(screen.queryByText(/Statement archived:/)).toBeNull();
  });

  it("statement: the Customers notice only appears after the held reload commits", async () => {
    await issued(alpha.id, 10000, 5);
    bridge.archiveStatementPdf.mockResolvedValue(archived(false));
    const user = userEvent.setup();
    customers();
    const btn = await screen.findByRole("button", { name: "Statement for Alpha Co" });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let reloadStarted = false;
    const original = repos.businesses.listCustomers.bind(repos.businesses);
    repos.businesses.listCustomers = async (...args) => {
      reloadStarted = true;
      await gate;
      return original(...args);
    };
    await user.click(btn);
    await waitFor(() => expect(reloadStarted).toBe(true));
    expect(bridge.archiveStatementPdf).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Statement archived/)).toBeNull();
    release();
    await screen.findByText("Statement archived: /archive/statement.pdf");
  });

  it("statement: a failure shows an error and no success text", async () => {
    await issued(alpha.id, 10000, 5);
    bridge.archiveStatementPdf.mockRejectedValue(new Error("render failed"));
    const user = userEvent.setup();
    customers();
    await user.click(await screen.findByRole("button", { name: "Statement for Alpha Co" }));
    await screen.findByText("render failed");
    expect(screen.queryByText(/Statement archived|already archived/)).toBeNull();
  });
});
