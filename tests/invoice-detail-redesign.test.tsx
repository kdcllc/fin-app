// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCreditNote,
  createCustomer,
  createDraft,
  getInvoiceDetail,
  issueInvoice,
  markSent,
  nextNumberPreview,
  recordInvoiceDocument,
  recordManualPayment,
  updateBusiness,
  voidInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { InvoiceDetail } from "../src/modules/business/pages/InvoiceDetail";
import { DeleteInvoiceDialog } from "../src/modules/business/pages/DeleteInvoiceDialog";
import { OverflowMenu } from "../src/components";
import { InvoiceEditor } from "../src/modules/business/pages/InvoiceEditor";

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

const callOrder: string[] = [];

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

async function draft(customerId = alpha.id) {
  return createDraft(repos, { business_id: biz.id, customer_id: customerId, lines: lines(10000) });
}

async function issued(issueDate = "2026-12-01") {
  const d = await draft();
  return issueInvoice(repos, d.id, { issueDate });
}

function show(id: number, props: Partial<React.ComponentProps<typeof InvoiceDetail>> = {}) {
  const onBack = vi.fn();
  const onChanged = vi.fn();
  render(
    <InvoiceDetail
      repos={repos}
      invoiceId={id}
      onBack={onBack}
      onEditDraft={vi.fn()}
      onChanged={onChanged}
      {...props}
    />,
  );
  return { onBack, onChanged };
}

async function opened(id: number, props: Partial<React.ComponentProps<typeof InvoiceDetail>> = {}) {
  const handlers = show(id, props);
  await screen.findByRole("region", { name: "Invoice detail" });
  await screen.findByText("Activity");
  return handlers;
}

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  return screen.findByRole("menu");
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 10, 12, 0, 0));
  callOrder.length = 0;
  bridge.deleteInvoiceFiles.mockReset();
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme", payment_terms_days: 30 });
  alpha = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("hero amount and primary action per state", () => {
  it("draft: hero 'Total', primary Issue, no Mark sent", async () => {
    const d = await draft();
    await opened(d.id);
    expect(screen.getByText("Total", { selector: ".invoice-detail__hero-label" })).toBeTruthy();
    expect(screen.getByTestId("detail-hero").textContent).toBe("$100.00");
    expect(screen.getByRole("button", { name: "Issue" }).className).toContain("primary");
    expect(screen.queryByRole("button", { name: "Mark sent" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Record payment" })).toBeNull();
  });

  it("issued and unsent: hero 'Amount due', primary Mark sent, Record payment secondary", async () => {
    const inv = await issued();
    await opened(inv.id);
    expect(
      screen.getByText("Amount due", { selector: ".invoice-detail__hero-label" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Mark sent" }).className).toContain("primary");
    expect(screen.getByRole("button", { name: "Record payment" }).className).not.toContain(
      "primary",
    );
    expect(screen.queryByRole("button", { name: "Issue" })).toBeNull();
  });

  it("sent and open: primary Record payment", async () => {
    const inv = await issued();
    await markSent(repos, inv.id);
    await opened(inv.id);
    expect(screen.getAllByRole("button", { name: "Record payment" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Record payment" }).className).toContain("primary");
    expect(screen.queryByRole("button", { name: "Mark sent" })).toBeNull();
  });

  it("paid: hero 'Paid' and no primary action", async () => {
    const inv = await issued();
    await recordManualPayment(repos, inv.id, { amount_cents: 10000, paid_date: "2026-12-05" });
    await opened(inv.id);
    expect(screen.getByText("Paid", { selector: ".invoice-detail__hero-label" })).toBeTruthy();
    for (const name of ["Issue", "Mark sent", "Record payment"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });
});

describe("OverflowMenu keyboard behaviour", () => {
  function renderMenu() {
    const onA = vi.fn();
    render(
      <OverflowMenu
        label="More actions"
        items={[
          { label: "One", onSelect: onA },
          { label: "Two", onSelect: vi.fn(), disabled: true },
          { label: "Three", onSelect: vi.fn() },
          { label: "Gone", onSelect: vi.fn(), tone: "danger", separatorBefore: true },
        ]}
      />,
    );
    return onA;
  }

  it("opens with the first item focused; arrows skip disabled; Home/End jump", async () => {
    const user = userEvent.setup();
    renderMenu();
    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    await user.click(trigger);
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["One", "Two", "Three", "Gone"]);
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[2]);
    await user.keyboard("{End}");
    expect(document.activeElement).toBe(items[3]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[0]);
    await user.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(items[3]);
    await user.keyboard("{Home}");
    expect(document.activeElement).toBe(items[0]);
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("Escape closes the menu and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    renderMenu();
    const trigger = screen.getByRole("button", { name: "More actions" });
    await user.click(trigger);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("selecting an item runs it and closes the menu", async () => {
    const user = userEvent.setup();
    const onA = renderMenu();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "One" }));
    expect(onA).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

describe("DeleteInvoiceDialog", () => {
  function renderDialog(props: Partial<React.ComponentProps<typeof DeleteInvoiceDialog>> = {}) {
    const onConfirm = vi.fn();
    render(
      <DeleteInvoiceDialog
        open
        invoiceNumber="INV-7"
        fileNames={["a.pdf", "b.xlsx"]}
        busy={false}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
        {...props}
      />,
    );
    return onConfirm;
  }

  it("lists files in a <ul> and enables the danger button only on an exact typed match", async () => {
    const user = userEvent.setup();
    const onConfirm = renderDialog();
    expect(screen.getByRole("dialog", { name: "Delete invoice INV-7?" })).toBeTruthy();
    const list = screen.getByRole("list", { name: "Files to be removed" });
    expect(list.tagName).toBe("UL");
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((li) => li.textContent),
    ).toEqual(["a.pdf", "b.xlsx"]);
    const danger = screen.getByRole("button", { name: "Delete invoice" }) as HTMLButtonElement;
    expect(danger.disabled).toBe(true);
    await user.type(screen.getByRole("textbox"), "INV-");
    expect(danger.disabled).toBe(true);
    await user.type(screen.getByRole("textbox"), "7");
    expect(danger.disabled).toBe(false);
    await user.click(danger);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("an unnumbered draft requires typing DELETE", async () => {
    const user = userEvent.setup();
    renderDialog({ invoiceNumber: null, fileNames: [] });
    expect(screen.queryByRole("list")).toBeNull();
    const danger = screen.getByRole("button", { name: "Delete invoice" }) as HTMLButtonElement;
    await user.type(screen.getByRole("textbox"), "delete");
    expect(danger.disabled).toBe(true);
    await user.clear(screen.getByRole("textbox"));
    await user.type(screen.getByRole("textbox"), "DELETE");
    expect(danger.disabled).toBe(false);
  });

  it("busy disables the danger button even with a typed match", async () => {
    const user = userEvent.setup();
    renderDialog({ busy: true });
    await user.type(screen.getByRole("textbox"), "INV-7");
    expect(
      (screen.getByRole("button", { name: "Delete invoice" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe("delete invoice from the detail", () => {
  it("is hidden when the invoice has payments and visible without", async () => {
    const user = userEvent.setup();
    const paidInv = await issued();
    await recordManualPayment(repos, paidInv.id, { amount_cents: 2500, paid_date: "2026-12-05" });
    await opened(paidInv.id);
    await openMenu(user);
    expect(screen.queryByRole("menuitem", { name: "Delete invoice" })).toBeNull();
    cleanup();

    const free = await issued();
    await opened(free.id);
    await openMenu(user);
    const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
    expect(items.slice(-3)).toEqual(["Write off", "Void", "Delete invoice"]);
  });

  it("does not delete until the invoice number is typed", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    const number = (await getInvoiceDetail(repos, inv.id))!.number!;
    const { onBack } = await opened(inv.id);
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Delete invoice" }));
    const dlg = await screen.findByRole("dialog", { name: `Delete invoice ${number}?` });
    const danger = within(dlg).getByRole("button", { name: "Delete invoice" }) as HTMLButtonElement;
    expect(danger.disabled).toBe(true);
    await user.click(danger);
    expect(await getInvoiceDetail(repos, inv.id)).not.toBeNull();
    expect(onBack).not.toHaveBeenCalled();
    await user.type(within(dlg).getByRole("textbox"), number);
    expect(danger.disabled).toBe(false);
  });

  it("deletes the row first, then the files, then calls onChanged and onBack", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    const number = (await getInvoiceDetail(repos, inv.id))!.number!;
    await recordInvoiceDocument(repos, inv.id, {
      kind: "pdf",
      archived_path: "/book/invoices/Alpha/one.pdf",
      sha256: "a".repeat(64),
      version: 1,
      original_name: null,
      spec_sha256: "b".repeat(64),
    });
    bridge.deleteInvoiceFiles.mockImplementation(async (paths: string[]) => {
      callOrder.push(`files:${paths.join(",")}`);
      // the DB row is already gone when the files are removed
      callOrder.push((await getInvoiceDetail(repos, inv.id)) === null ? "db-gone" : "db-present");
      return paths.map((path) => ({ path, status: "deleted", message: null }));
    });
    const { onBack, onChanged } = await opened(inv.id, {
      onDeleted: (m) => callOrder.push(`deleted:${m}`),
    });
    onChanged.mockImplementation(() => callOrder.push("changed"));
    onBack.mockImplementation(() => callOrder.push("back"));
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Delete invoice" }));
    const dlg = await screen.findByRole("dialog");
    expect(within(dlg).getByText("one.pdf")).toBeTruthy();
    await user.type(within(dlg).getByRole("textbox"), number);
    await user.click(within(dlg).getByRole("button", { name: "Delete invoice" }));
    await waitFor(() => expect(onBack).toHaveBeenCalled());
    expect(callOrder).toEqual([
      "files:/book/invoices/Alpha/one.pdf",
      "db-gone",
      "changed",
      "back",
      `deleted:Invoice ${number} deleted.`,
    ]);
    expect(await getInvoiceDetail(repos, inv.id)).toBeNull();
  });

  it("skips the file call for a draft without documents", async () => {
    const user = userEvent.setup();
    const d = await draft();
    const { onBack } = await opened(d.id);
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Delete invoice" }));
    const dlg = await screen.findByRole("dialog", { name: "Delete invoice?" });
    await user.type(within(dlg).getByRole("textbox"), "DELETE");
    await user.click(within(dlg).getByRole("button", { name: "Delete invoice" }));
    await waitFor(() => expect(onBack).toHaveBeenCalled());
    expect(bridge.deleteInvoiceFiles).not.toHaveBeenCalled();
  });

  it("a file error is a warning listing the files, not a failure", async () => {
    const user = userEvent.setup();
    const inv = await issued();
    const number = (await getInvoiceDetail(repos, inv.id))!.number!;
    await recordInvoiceDocument(repos, inv.id, {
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
    const { onChanged } = await opened(inv.id);
    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Delete invoice" }));
    const dlg = await screen.findByRole("dialog");
    await user.type(within(dlg).getByRole("textbox"), number);
    await user.click(within(dlg).getByRole("button", { name: "Delete invoice" }));
    const list = await screen.findByRole("list", { name: "Files not removed" });
    expect(list.textContent).toContain("stuck.pdf");
    expect(list.textContent).toContain("permission denied");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onChanged).toHaveBeenCalled();
    expect(await getInvoiceDetail(repos, inv.id)).toBeNull();
  });
});

describe("issue dialog number preview", () => {
  async function customerScope() {
    await updateBusiness(repos, biz.id, {
      number_pattern: "{CUST}-{YYYY}-{SEQ:3}",
      seq_scope: "customer",
    });
  }

  it("uses the customer code for the placeholder and label", async () => {
    const user = userEvent.setup();
    await customerScope();
    const coded = await createCustomer(repos, {
      business_id: biz.id,
      name: "Coded",
      external_id: "COD",
    });
    const d = await draft(coded.id);
    await opened(d.id);
    await user.click(screen.getByRole("button", { name: "Issue" }));
    const dlg = await screen.findByRole("dialog", { name: "Issue invoice" });
    const business = (await repos.businesses.getBusiness(biz.id))!;
    const customer = (await repos.businesses.getCustomer(coded.id))!;
    const date = (within(dlg).getByRole("textbox", { name: "Issue date" }) as HTMLInputElement)
      .value;
    const preview = nextNumberPreview(business, date, "invoice", customer);
    expect(preview.startsWith("COD-")).toBe(true);
    const input = within(dlg).getByLabelText(
      `Invoice number (leave blank to use ${preview})`,
    ) as HTMLInputElement;
    expect(input.placeholder).toBe(preview);
    expect(within(dlg).queryByText(/has no code/)).toBeNull();
  });

  it("hints that the customer has no code when {CUST} would be empty", async () => {
    const user = userEvent.setup();
    await customerScope();
    const d = await draft();
    await opened(d.id);
    await user.click(screen.getByRole("button", { name: "Issue" }));
    const dlg = await screen.findByRole("dialog", { name: "Issue invoice" });
    expect(
      within(dlg).getByText("This customer has no code, so {CUST} will be empty."),
    ).toBeTruthy();
  });

  it("shows no hint under business scope", async () => {
    const user = userEvent.setup();
    const d = await draft();
    await opened(d.id);
    await user.click(screen.getByRole("button", { name: "Issue" }));
    const dlg = await screen.findByRole("dialog", { name: "Issue invoice" });
    expect(within(dlg).queryByText(/has no code/)).toBeNull();
  });
});

describe("void invoices", () => {
  it("shows hero 'Total' and no delete block for a void invoice with a reason in Activity", async () => {
    const inv = await issued();
    await voidInvoice(repos, inv.id, "mistake");
    await opened(inv.id);
    expect(screen.getByText("Total", { selector: ".invoice-detail__hero-label" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Activity" }).textContent).toContain("mistake");
  });
});

describe("credits row", () => {
  it("a credit note shows Credits $0.00 and its invoice shows the credited amount", async () => {
    const inv = await issued();
    const note = await createCreditNote(repos, inv.id, {
      amount_cents: 2500,
      description: "Goodwill",
    });
    await opened(note.id);
    const noteTotals = screen.getByLabelText("Invoice summary");
    expect(within(noteTotals).getByText("Credits").nextElementSibling?.textContent).toBe("$0.00");
    cleanup();
    await opened(inv.id);
    const totals = screen.getByLabelText("Invoice summary");
    expect(within(totals).getByText("Credits").nextElementSibling?.textContent).toBe("$25.00");
  });
});

describe("InvoiceEditor inline validation", () => {
  function describedBy(el: HTMLElement): string {
    const id = el.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    return document.getElementById(id as string)?.textContent ?? "";
  }

  it("flags a bad quantity and a bad price with aria-invalid and a described message", async () => {
    const user = userEvent.setup();
    render(
      <InvoiceEditor
        repos={repos}
        businessId={biz.id}
        invoiceId={null}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Add hourly line" }));
    const hours = screen.getByLabelText("Line 1 hours");
    const price = screen.getByLabelText("Line 1 unit price");
    expect(hours.getAttribute("aria-invalid")).toBeNull();
    expect(hours.getAttribute("aria-describedby")).toBeNull();
    await user.clear(hours);
    await user.type(hours, "abc");
    await user.type(price, "abc");
    expect(hours.getAttribute("aria-invalid")).toBe("true");
    expect(price.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(hours)).toBe("Line 1: enter a quantity such as 2.5.");
    expect(describedBy(price)).toBe("Line 1: enter a price such as 125.00.");
    await user.clear(hours);
    await user.type(hours, "2");
    await user.clear(price);
    await user.type(price, "10");
    expect(hours.getAttribute("aria-invalid")).toBeNull();
    expect(price.getAttribute("aria-describedby")).toBeNull();
  });
});
