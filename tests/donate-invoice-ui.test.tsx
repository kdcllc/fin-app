// @vitest-environment jsdom
/**
 * Donate on the invoice detail: menu visibility, the Donate dialog (full, partial, business
 * giver, over-balance), the "donation" credit-note label and the Out-of-pocket costs dialog.
 * Every name, date and amount here is invented.
 */
import React from "react";
import { displayDate } from "../src/modules/business/display-date";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  listDonationExpenses,
  recordManualPayment,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";

vi.mock("../src/modules/business/invoice-files", () => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
  deleteInvoiceFiles: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn(async () => {}),
}));

let t: TestDb;
let repos: Repositories;
let biz: Business;
let studio: Business;
let shelter: Customer;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 4, 20, 12, 0, 0));
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Ember Joinery", payment_terms_days: 30 });
  studio = await createBusiness(repos, { name: "Willow Print Shop" });
  shelter = await createCustomer(repos, { business_id: biz.id, name: "Meadow Food Pantry" });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

async function draft() {
  return createDraft(repos, {
    business_id: biz.id,
    customer_id: shelter.id,
    lines: [
      {
        kind: "hourly",
        description: "Shelf build",
        quantity_milli: 6000,
        unit_price_cents: 4500,
      },
    ],
  });
}

async function issued() {
  const d = await draft();
  return issueInvoice(repos, d.id, { issueDate: "2026-05-02" });
}

async function opened(id: number) {
  render(<InvoiceDetail repos={repos} invoiceId={id} onBack={vi.fn()} onEditDraft={vi.fn()} />);
  await screen.findByRole("region", { name: "Invoice detail" });
  await screen.findByText("Activity");
}

async function menuLabels(user: ReturnType<typeof userEvent.setup>): Promise<string[]> {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  const menu = await screen.findByRole("menu");
  return within(menu)
    .getAllByRole("menuitem")
    .map((i) => i.textContent ?? "");
}

async function openDonate(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name: "Donate" }));
  return screen.findByRole("dialog", { name: "Donate invoice" });
}

const balance = () => screen.getByTestId("detail-balance").textContent;

describe("Donate action", () => {
  it("appears only on an issued invoice with a balance", async () => {
    const user = userEvent.setup();
    const d = await draft();
    await opened(d.id);
    expect(await menuLabels(user)).not.toContain("Donate");
    cleanup();

    const inv = await issued();
    await opened(inv.id);
    const labels = await menuLabels(user);
    expect(labels).toContain("Donate");
    expect(labels.indexOf("Donate")).toBeLessThan(labels.indexOf("Write off"));
    cleanup();

    await recordManualPayment(repos, inv.id, { amount_cents: 27000, paid_date: "2026-05-10" });
    await opened(inv.id);
    expect(await menuLabels(user)).not.toContain("Donate");
  });

  it("donates the full balance personally and lists a donation credit note", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    await opened(inv.id);
    const dialog = await openDonate(user);
    expect((within(dialog).getByLabelText(/Donation amount/) as HTMLInputElement).value).toBe(
      "270.00",
    );
    expect((within(dialog).getByLabelText("Note") as HTMLInputElement).value).toBe(
      "Donated services",
    );
    expect(dialog.textContent).toContain("Publication 526");
    expect(dialog.textContent).toMatch(/donated time isn.t a tax deduction/);
    await user.click(within(dialog).getByRole("button", { name: "Donate" }));

    await waitFor(() => expect(balance()).toBe("$0.00"));
    const notes = screen.getByRole("list", { name: "Credit notes" });
    expect(notes.textContent).toContain("(donation)");
    expect(notes.textContent).toContain("given personally");
    expect(notes.textContent).not.toContain("(credit)");
    expect(await screen.findByText(/Donation recorded with credit note/)).toBeTruthy();
  });

  it("donates part of the balance from a chosen business", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    await opened(inv.id);
    const dialog = await openDonate(user);
    const amount = within(dialog).getByLabelText(/Donation amount/);
    await user.clear(amount);
    await user.type(amount, "100.00");
    await user.selectOptions(within(dialog).getByLabelText("Given by"), "business");
    const picker = within(dialog).getByLabelText("Giving business") as HTMLSelectElement;
    await waitFor(() => expect(picker.options.length).toBe(2));
    expect(picker.value).toBe(String(biz.id));
    await user.selectOptions(picker, String(studio.id));
    await user.click(within(dialog).getByRole("button", { name: "Donate" }));

    await waitFor(() => expect(balance()).toBe("$170.00"));
    const notes = await screen.findByRole("list", { name: "Credit notes" });
    await waitFor(() => expect(notes.textContent).toContain("given by Willow Print Shop"));
    expect(notes.textContent).toContain("$100.00");
  });

  it("rejects an amount over the balance, and zero", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    await opened(inv.id);
    const dialog = await openDonate(user);
    const amount = within(dialog).getByLabelText(/Donation amount/);
    await user.clear(amount);
    await user.type(amount, "270.01");
    await user.click(within(dialog).getByRole("button", { name: "Donate" }));
    expect(
      within(dialog).getByText("The donation cannot exceed the invoice balance."),
    ).toBeTruthy();
    await user.clear(amount);
    await user.type(amount, "0");
    await user.click(within(dialog).getByRole("button", { name: "Donate" }));
    expect(within(dialog).getByText("Enter a donation amount such as 50.00.")).toBeTruthy();
    expect(balance()).toBe("$270.00");
    expect(screen.queryByRole("list", { name: "Credit notes" })).toBeNull();
  });
});

describe("Out-of-pocket costs", () => {
  async function account(name: string, type: "ASSET" | "EXPENSE", root: string) {
    const parent = (
      await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [root])
    )[0].id;
    return (
      await repos.ledger.insertAccount({
        name,
        type,
        subtype: type === "ASSET" ? "bank" : null,
        parent_id: parent,
      })
    ).id;
  }

  it("links and unlinks a transaction found by its memo", async () => {
    const user = userEvent.setup();
    const bank = await account("Birch Checking", "ASSET", "root_asset");
    const supplies = await account("Supplies", "EXPENSE", "root_expense");
    const txnId = (
      await repos.ledger.insertTransaction({
        date: "2026-05-03",
        payee_id: null,
        memo: "Pine boards for pantry shelves",
        splits: [
          { account_id: supplies, amount_cents: 6420 },
          { account_id: bank, amount_cents: -6420 },
        ],
      })
    ).id;
    const inv = await issued();
    await opened(inv.id);
    const dialog = await openDonate(user);
    await user.click(within(dialog).getByRole("button", { name: "Donate" }));
    const costs = await screen.findByRole("button", { name: /^Out-of-pocket costs for / });
    await user.click(costs);

    const box = await screen.findByRole("dialog", { name: /^Out-of-pocket costs for / });
    expect(await within(box).findByText("No costs linked")).toBeTruthy();
    await user.type(within(box).getByLabelText("Find"), "pine boards");
    await user.click(within(box).getByRole("button", { name: "Search" }));
    await user.click(await within(box).findByRole("button", { name: `Link transaction ${txnId}` }));

    const linked = await within(box).findByRole("list", { name: "Linked costs" });
    expect(linked.textContent).toContain(displayDate("2026-05-03"));
    expect(linked.textContent).toContain("$64.20");
    const noteId = (
      await t.db.select<{ id: number }>("SELECT credit_note_id AS id FROM invoice_donations")
    )[0].id;
    expect((await listDonationExpenses(repos, noteId)).map((x) => x.transaction_id)).toEqual([
      txnId,
    ]);

    await user.click(within(box).getByRole("button", { name: `Unlink transaction ${txnId}` }));
    expect(await within(box).findByText("No costs linked")).toBeTruthy();
    expect(await listDonationExpenses(repos, noteId)).toEqual([]);
  });

  it("asks for search words and shows a core error in the dialog", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    await opened(inv.id);
    const dialog = await openDonate(user);
    await user.click(within(dialog).getByRole("button", { name: "Donate" }));
    await user.click(await screen.findByRole("button", { name: /^Out-of-pocket costs for / }));
    const box = await screen.findByRole("dialog", { name: /^Out-of-pocket costs for / });
    await within(box).findByText("No costs linked");
    await user.click(within(box).getByRole("button", { name: "Search" }));
    expect(within(box).getByText("Enter words to find, or a date range.")).toBeTruthy();
    await user.type(within(box).getByLabelText("From date"), "2026-05-09");
    await user.type(within(box).getByLabelText("To date"), "2026-05-01");
    await user.click(within(box).getByRole("button", { name: "Search" }));
    expect(await within(box).findByText("from must not be after to")).toBeTruthy();
  });
});
