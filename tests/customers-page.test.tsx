// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  archiveBusiness,
  createBusiness,
  createCustomer,
  createDraft,
  issueInvoice,
  setDefaultBusiness,
  updateBusiness,
  listCustomFields,
  listCustomers,
  saveCustomFields,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { CustomersPage } from "../src/modules/business/pages/CustomersPage";
import { BusinessPicker } from "../src/modules/business/pages/BusinessPicker";

let t: TestDb;
let repos: Repositories;
let biz: Business;

function renderPage() {
  return render(<CustomersPage repos={repos} onOpenPage={vi.fn()} />);
}

async function rowFor(name: string): Promise<HTMLElement> {
  const table = await screen.findByRole("table", { name: "Customers" });
  const cell = await within(table).findByText(name);
  return cell.closest("tr") as HTMLElement;
}

async function allCustomers(): Promise<Customer[]> {
  return listCustomers(repos, biz.id, { includeArchived: true });
}

beforeEach(async () => {
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("CustomersPage list", () => {
  it("shows open and overdue balances, inherited and own terms, and the formatted rate", async () => {
    const a = await createCustomer(repos, {
      business_id: biz.id,
      name: "Alpha Co",
      company: "Alpha Holdings",
      external_id: "A-1",
      default_rate_cents: 12550,
    });
    await createCustomer(repos, {
      business_id: biz.id,
      name: "Beta LLC",
      payment_terms_days: 14,
    });
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: a.id,
      lines: [{ kind: "item", description: "Work", quantity_milli: 1000, unit_price_cents: 40000 }],
    });
    await issueInvoice(repos, draft.id, { issueDate: "2020-01-05" });
    const fresh = await createDraft(repos, {
      business_id: biz.id,
      customer_id: a.id,
      lines: [{ kind: "item", description: "New", quantity_milli: 1000, unit_price_cents: 5000 }],
    });
    await issueInvoice(repos, fresh.id);

    renderPage();
    const alpha = await rowFor("Alpha Co");
    const cells = within(alpha).getAllByRole("cell");
    expect(cells[1].textContent).toBe("Alpha Holdings");
    expect(cells[2].textContent).toBe("A-1");
    expect(cells[3].textContent).toBe("$125.50");
    expect(cells[4].textContent).toBe("Business default (30 days)");
    expect(cells[5].textContent).toBe("$450.00");
    expect(cells[6].textContent).toBe("$400.00");

    const beta = await rowFor("Beta LLC");
    const betaCells = within(beta).getAllByRole("cell");
    expect(betaCells[4].textContent).toBe("14 days");
    expect(betaCells[5].textContent).toBe("$0.00");
    expect(betaCells[6].textContent).toBe("$0.00");
  });

  it("hides archived customers until 'Show archived' is toggled, and filters by text", async () => {
    const user = userEvent.setup();
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co", payer_match: "ACME" });
    const old = await createCustomer(repos, { business_id: biz.id, name: "Old Client" });
    await repos.businesses.setCustomerArchived(old.id, true);
    await createCustomer(repos, { business_id: biz.id, name: "Gamma Inc" });

    renderPage();
    await rowFor("Alpha Co");
    expect(screen.queryByText("Old Client (archived)")).toBeNull();

    await user.click(screen.getByLabelText("Show archived"));
    expect(await screen.findByText("Old Client (archived)")).toBeTruthy();

    await user.type(screen.getByLabelText("Filter customers"), "acme");
    await waitFor(() => expect(screen.queryByText("Gamma Inc")).toBeNull());
    expect(screen.getByText("Alpha Co")).toBeTruthy();
  });
});

describe("CustomersPage add/edit", () => {
  it("adds a customer converting dollars to cents by string parsing, with custom fields", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    expect(
      screen.getByText(/appears in the deposit payee, memo or check number, e\.g\. ACME/),
    ).toBeTruthy();

    await user.type(screen.getByLabelText(/^Name/), "Delta Corp");
    await user.type(screen.getByLabelText(/Default hourly rate/), "$0.29");
    await user.type(screen.getByLabelText(/Payment terms/), "45");
    await user.type(screen.getByLabelText("Billing emails"), "a@x.com,\n b@y.org");
    await user.type(screen.getByLabelText("Payer match text"), "DELTA");
    await user.click(screen.getByRole("button", { name: "Add custom field" }));
    await user.type(screen.getByLabelText("Custom field 1 label"), "PO");
    await user.type(screen.getByLabelText("Custom field 1 value"), "99");
    await user.click(screen.getByRole("button", { name: "Save customer" }));

    await rowFor("Delta Corp");
    const saved = (await allCustomers()).find((c) => c.name === "Delta Corp")!;
    expect(saved.default_rate_cents).toBe(29);
    expect(saved.payment_terms_days).toBe(45);
    expect(saved.billing_emails).toBe("a@x.com, b@y.org");
    expect(saved.payer_match).toBe("DELTA");
    const fields = await listCustomFields(repos, { customer_id: saved.id });
    expect(fields.map((f) => [f.label, f.value])).toEqual([["PO", "99"]]);
  });

  it("rejects an invalid email and an invalid rate inline without creating the customer", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await user.type(screen.getByLabelText(/^Name/), "Bad Input");
    await user.type(screen.getByLabelText("Billing emails"), "ok@x.com, not-an-email");
    await user.type(screen.getByLabelText(/Default hourly rate/), "12.345");
    await user.click(screen.getByRole("button", { name: "Save customer" }));

    expect(await screen.findByText('"not-an-email" is not a valid email address')).toBeTruthy();
    expect(screen.getByText("Enter a dollar amount such as 125.00.")).toBeTruthy();
    expect((await allCustomers()).length).toBe(0);
  });

  it("shows the core duplicate-name ValidationError inline in the dialog", async () => {
    const user = userEvent.setup();
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
    renderPage();
    await rowFor("Alpha Co");
    await user.click(screen.getByRole("button", { name: "Add customer" }));
    await user.type(screen.getByLabelText(/^Name/), "Alpha Co");
    await user.click(screen.getByRole("button", { name: "Save customer" }));

    expect(await screen.findByText(/a customer named "Alpha Co" already exists/)).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Add customer" })).toBeTruthy();
    expect((await allCustomers()).length).toBe(1);
  });

  it("edits a customer: prefilled rate text, blank rate and terms clear to null, custom fields saved", async () => {
    const user = userEvent.setup();
    const c = await createCustomer(repos, {
      business_id: biz.id,
      name: "Alpha Co",
      default_rate_cents: 12005,
      payment_terms_days: 10,
    });
    await saveCustomFields(repos, { customer_id: c.id }, [
      { label: "Ref", value: "1", print_on_invoice: true },
    ]);
    renderPage();
    const row = await rowFor("Alpha Co");
    await user.click(within(row).getByRole("button", { name: "Edit" }));

    const rate = screen.getByLabelText(/Default hourly rate/) as HTMLInputElement;
    expect(rate.value).toBe("120.05");
    await waitFor(() =>
      expect((screen.getByLabelText("Custom field 1 label") as HTMLInputElement).value).toBe("Ref"),
    );
    await user.clear(rate);
    await user.clear(screen.getByLabelText(/Payment terms/));
    await user.clear(screen.getByLabelText("Custom field 1 value"));
    await user.type(screen.getByLabelText("Custom field 1 value"), "2");
    await user.click(screen.getByRole("button", { name: "Save customer" }));

    await waitFor(async () => {
      const saved = (await allCustomers())[0];
      expect(saved.default_rate_cents).toBeNull();
      expect(saved.payment_terms_days).toBeNull();
    });
    const fields = await listCustomFields(repos, { customer_id: c.id });
    expect(fields.map((f) => [f.label, f.value])).toEqual([["Ref", "2"]]);
  });
});

describe("CustomersPage archive", () => {
  it("archives and unarchives through an in-app confirmation dialog", async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, "confirm");
    const c = await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
    renderPage();
    const row = await rowFor("Alpha Co");
    await user.click(within(row).getByRole("button", { name: "Archive" }));

    const dialog = await screen.findByRole("dialog", { name: "Archive customer" });
    // Cancel keeps it active.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect((await repos.businesses.getCustomer(c.id))!.archived).toBe(false);

    await user.click(within(await rowFor("Alpha Co")).getByRole("button", { name: "Archive" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Archive customer" })).getByRole("button", {
        name: "Archive",
      }),
    );
    await waitFor(async () =>
      expect((await repos.businesses.getCustomer(c.id))!.archived).toBe(true),
    );
    await waitFor(() => expect(screen.queryByText("Alpha Co")).toBeNull());

    await user.click(screen.getByLabelText("Show archived"));
    const archivedRow = await rowFor("Alpha Co (archived)");
    await user.click(within(archivedRow).getByRole("button", { name: "Unarchive" }));
    await user.click(
      within(await screen.findByRole("dialog", { name: "Unarchive customer" })).getByRole(
        "button",
        { name: "Unarchive" },
      ),
    );
    await waitFor(async () =>
      expect((await repos.businesses.getCustomer(c.id))!.archived).toBe(false),
    );
    expect(confirmSpy).not.toHaveBeenCalled();
  });
});

describe("BusinessPicker", () => {
  function Harness({ initial = null }: { initial?: number | null }) {
    const [value, setValue] = useState<number | null>(initial);
    return (
      <>
        <BusinessPicker repos={repos} value={value} onChange={setValue} />
        <output data-testid="chosen">{value === null ? "none" : String(value)}</output>
      </>
    );
  }

  it("is hidden with one business but still selects it", async () => {
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId("chosen").textContent).toBe(String(biz.id)));
    expect(screen.queryByLabelText("Business")).toBeNull();
  });

  it("lists active businesses only, defaults to the default business and switches", async () => {
    const user = userEvent.setup();
    const other = await createBusiness(repos, { name: "Zed Works" });
    const gone = await createBusiness(repos, { name: "Gone Inc" });
    await archiveBusiness(repos, gone.id, true);
    await setDefaultBusiness(repos, other.id);
    render(<Harness />);

    const select = (await screen.findByLabelText("Business")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Acme Studio", "Zed Works"]);
    await waitFor(() => expect(screen.getByTestId("chosen").textContent).toBe(String(other.id)));
    expect(select.value).toBe(String(other.id));

    await user.selectOptions(select, String(biz.id));
    expect(screen.getByTestId("chosen").textContent).toBe(String(biz.id));
  });
});

describe("CustomersPage B14", () => {
  it("pageError clears after a later successful save", async () => {
    const user = userEvent.setup();
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co" });
    const failing = {
      ...repos,
      businesses: {
        ...repos.businesses,
        setCustomerArchived: () => Promise.reject(new Error("archive blew up")),
      },
    } as unknown as Repositories;
    render(<CustomersPage repos={failing} onOpenPage={vi.fn()} />);
    const row = await rowFor("Alpha Co");
    await user.click(within(row).getByRole("button", { name: "Archive" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Archive" }),
    );
    await screen.findByText(/archive blew up/);
    // a later successful editor save (not a `run` action) must clear the stale error
    await user.click(within(await rowFor("Alpha Co")).getByRole("button", { name: "Edit" }));
    await user.click(await screen.findByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer saved.");
    expect(screen.queryByText(/archive blew up/)).toBeNull();
  });

  it("terms label shows the configured business default (45 days)", async () => {
    await updateBusiness(repos, biz.id, { payment_terms_days: 45 });
    await createCustomer(repos, { business_id: biz.id, name: "Gamma" });
    renderPage();
    const row = await rowFor("Gamma");
    await waitFor(() => expect(row.textContent).toContain("Business default (45 days)"));
    await userEvent.click(within(row).getByRole("button", { name: "Edit" }));
    expect(await screen.findByText(/business default \(45 days\)/)).toBeTruthy();
  });
});

describe("CustomersPage customer code and sequence (task 08)", () => {
  it("labels the id as Customer code in the form and the column header, with the {CUST} hint", async () => {
    const user = userEvent.setup();
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co", external_id: "ALPHA" });
    renderPage();
    const table = await screen.findByRole("table", { name: "Customers" });
    expect(within(table).getByRole("columnheader", { name: /Customer code/ })).toBeTruthy();
    expect(within(table).queryByRole("columnheader", { name: /Customer ID/ })).toBeNull();
    await user.click(within(await rowFor("Alpha Co")).getByRole("button", { name: "Edit" }));
    expect(await screen.findByLabelText("Customer code")).toBeTruthy();
    expect(screen.queryByLabelText("Customer ID")).toBeNull();
    expect(screen.getByText(/Used for \{CUST\} in invoice numbers/)).toBeTruthy();
    expect(screen.getByLabelText(/Default hourly rate/)).toBeTruthy();
  });

  it("hides Next invoice sequence in business scope", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await screen.findByLabelText("Customer code");
    expect(screen.queryByLabelText("Next invoice sequence")).toBeNull();
  });

  it("shows and saves Next invoice sequence in customer scope", async () => {
    const user = userEvent.setup();
    await updateBusiness(repos, biz.id, {
      number_pattern: "{CUST}-{SEQ:3}",
      seq_scope: "customer",
    });
    await createCustomer(repos, { business_id: biz.id, name: "Alpha Co", external_id: "ALPHA" });
    renderPage();
    await user.click(within(await rowFor("Alpha Co")).getByRole("button", { name: "Edit" }));
    const seq = await screen.findByLabelText("Next invoice sequence");
    await user.clear(seq);
    await user.type(seq, "42");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer saved.");
    expect((await allCustomers())[0].next_seq).toBe(42);
  });

  it("shows the core customer-code validation message inline on the code field", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await user.type(await screen.findByLabelText(/^Name/), "Zed");
    await user.type(screen.getByLabelText("Customer code"), "bad code!");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    const message = await screen.findByText(/customer code may use letters, digits/);
    expect(screen.getByLabelText("Customer code").getAttribute("aria-describedby") ?? "").toContain(
      message.id,
    );
    expect(await allCustomers()).toHaveLength(0);
  });
});

describe("CustomersPage late fee override (BIE-1)", () => {
  async function openAdd(user: ReturnType<typeof userEvent.setup>, name: string) {
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Add customer" }));
    await user.type(await screen.findByLabelText(/^Name/), name);
  }

  it("shows the business default as a read-only hint while the toggle is off", async () => {
    biz = await updateBusiness(repos, biz.id, {
      late_fee_kind: "percent",
      late_fee_value: 150,
      late_fee_after_days: 30,
    });
    const user = userEvent.setup();
    await openAdd(user, "Hint Co");
    expect(
      screen.getByText(
        "The business late fee applies: 1.5% of the balance, added 30 days after the due date.",
      ),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Late fee value")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer added.");
    const saved = (await allCustomers())[0];
    expect(saved.late_fee_override).toBe(false);
    expect(saved.late_fee_kind).toBeNull();
  });

  it("saves a percent override in basis points and reloads it into the form", async () => {
    const user = userEvent.setup();
    await openAdd(user, "Pct Co");
    await user.click(screen.getByLabelText("Use this customer's own late fee"));
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "percent");
    await user.type(screen.getByLabelText("Late fee value"), "2.25");
    const days = screen.getByLabelText("Late fee after (days)");
    await user.clear(days);
    await user.type(days, "15");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer added.");
    const saved = (await allCustomers())[0];
    expect(saved).toMatchObject({
      late_fee_override: true,
      late_fee_kind: "percent",
      late_fee_value: 225,
      late_fee_after_days: 15,
    });

    const row = await rowFor("Pct Co");
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    expect((screen.getByLabelText("Late fee value") as HTMLInputElement).value).toBe("2.25");
    expect((screen.getByLabelText("Late fee after (days)") as HTMLInputElement).value).toBe("15");
  });

  it("saves a flat override in integer cents, and turning the toggle off clears it", async () => {
    const user = userEvent.setup();
    await openAdd(user, "Flat Co");
    await user.click(screen.getByLabelText("Use this customer's own late fee"));
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "flat");
    await user.type(screen.getByLabelText("Late fee value"), "25.50");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer added.");
    expect((await allCustomers())[0]).toMatchObject({
      late_fee_override: true,
      late_fee_kind: "flat",
      late_fee_value: 2550,
    });

    const row = await rowFor("Flat Co");
    await user.click(within(row).getByRole("button", { name: "Edit" }));
    expect((screen.getByLabelText("Late fee value") as HTMLInputElement).value).toBe("25.50");
    await user.click(screen.getByLabelText("Use this customer's own late fee"));
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await waitFor(async () => {
      expect((await allCustomers())[0]).toMatchObject({
        late_fee_override: false,
        late_fee_kind: null,
        late_fee_value: null,
      });
    });
  });

  it("hides Late fee after (days) while the rule is No late fee, and still saves it (N18)", async () => {
    const user = userEvent.setup();
    await openAdd(user, "None Co");
    await user.click(screen.getByLabelText("Use this customer's own late fee"));
    // a fresh override starts on No late fee: no days field, no value field
    expect((screen.getByLabelText("Late fee rule") as HTMLSelectElement).value).toBe("none");
    expect(screen.queryByLabelText("Late fee after (days)")).toBeNull();
    expect(screen.queryByLabelText("Late fee value")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "flat");
    expect(screen.getByLabelText("Late fee after (days)")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "none");
    expect(screen.queryByLabelText("Late fee after (days)")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    await screen.findByText("Customer added.");
    expect((await allCustomers())[0]).toMatchObject({
      late_fee_override: true,
      late_fee_kind: "none",
      late_fee_value: 0,
    });
  });

  it("rejects invalid values inline without saving", async () => {
    const user = userEvent.setup();
    await openAdd(user, "Bad Co");
    await user.click(screen.getByLabelText("Use this customer's own late fee"));
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "percent");
    await user.type(screen.getByLabelText("Late fee value"), "150");
    const days = screen.getByLabelText("Late fee after (days)");
    await user.clear(days);
    await user.type(days, "-3");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    expect(await screen.findByText(/Enter a percentage from 0 to 100/)).toBeTruthy();
    // Focus moves to the first invalid field.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByLabelText("Late fee value")),
    );
    expect(screen.getByText("Enter whole days from 0 to 365.")).toBeTruthy();
    expect(await allCustomers()).toHaveLength(0);

    await user.selectOptions(screen.getByLabelText("Late fee rule"), "flat");
    await user.clear(screen.getByLabelText("Late fee value"));
    await user.type(screen.getByLabelText("Late fee value"), "abc");
    await user.click(screen.getByRole("button", { name: "Save customer" }));
    expect(await screen.findByText(/Enter a dollar amount of 0 or more/)).toBeTruthy();
    expect(await allCustomers()).toHaveLength(0);
  });
});
