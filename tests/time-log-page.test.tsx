// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  createCustomer,
  createTimeEntry,
  deleteDraft,
  getInvoiceDetail,
  listTimeEntries,
  updateDraft,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";
import { TimeLogPage } from "../src/modules/business/pages/TimeLogPage";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;
let onOpenPage: Mock<NonNullable<ComponentProps<typeof TimeLogPage>["onOpenPage"]>>;

function renderPage() {
  return render(<TimeLogPage repos={repos} onOpenPage={onOpenPage} />);
}

async function entry(date: string, hours: number, description: string, rate?: number) {
  return createTimeEntry(repos, {
    business_id: biz.id,
    customer_id: alpha.id,
    work_date: date,
    hours_milli: hours,
    description,
    rate_cents: rate ?? null,
  });
}

async function allEntries() {
  return listTimeEntries(repos, { business_id: biz.id });
}

function dateField(name: string): HTMLElement {
  return screen.getByRole("textbox", { name });
}

beforeEach(async () => {
  onOpenPage = vi.fn();
  t = openTestDb();
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    default_rate_cents: 10000,
  });
});

afterEach(() => {
  cleanup();
  t.close();
});

async function addEntry(user: ReturnType<typeof userEvent.setup>, hours: string) {
  await screen.findAllByRole("option", { name: "Alpha Co" });
  await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
  fireEvent.change(dateField("Work date"), { target: { value: "2026-03-02" } });
  await user.clear(screen.getByLabelText(/^Hours/));
  await user.type(screen.getByLabelText(/^Hours/), hours);
  await user.clear(screen.getByLabelText(/^Description/));
  await user.type(screen.getByLabelText(/^Description/), "Design work");
  await user.click(screen.getByRole("button", { name: "Add entry" }));
}

describe("TimeLogPage hours", () => {
  it("saves 1.5 hours as 1500 thousandths", async () => {
    const user = userEvent.setup();
    renderPage();
    await addEntry(user, "1.5");
    await screen.findByText("Design work");
    const rows = await allEntries();
    expect(rows).toHaveLength(1);
    expect(rows[0].hours_milli).toBe(1500);
    expect(rows[0].rate_cents).toBeNull();
  });

  it.each(["0", "-1", "abc"])("rejects %s hours and saves nothing", async (bad) => {
    const user = userEvent.setup();
    renderPage();
    await addEntry(user, bad);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(await allEntries()).toHaveLength(0);
  });
});

describe("TimeLogPage filters", () => {
  it("date range is inclusive on both ends", async () => {
    const user = userEvent.setup();
    await entry("2026-03-01", 1000, "day before");
    await entry("2026-03-02", 1000, "on from");
    await entry("2026-03-04", 1000, "on to");
    await entry("2026-03-05", 1000, "day after");
    renderPage();
    await screen.findByText("day before");
    fireEvent.change(dateField("From date"), { target: { value: "2026-03-02" } });
    fireEvent.change(dateField("To date"), { target: { value: "2026-03-04" } });
    await screen.findByText("on from");
    await screen.findByText("on to");
    expect(screen.queryByText("day before")).toBeNull();
    expect(screen.queryByText("day after")).toBeNull();
    await user.selectOptions(screen.getByLabelText("Billed state"), "billed");
    await screen.findByText(/No time entries/);
  });
});

describe("TimeLogPage billing", () => {
  it("bill dialog creates a draft with rate-or-default hourly lines and locks the entries", async () => {
    const user = userEvent.setup();
    await entry("2026-03-02", 1500, "one");
    await entry("2026-03-03", 2000, "two", 12500);
    await entry("2026-03-04", 500, "three");
    renderPage();
    await screen.findByText("one");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    expect(await screen.findByText("Created draft with 3 lines")).toBeTruthy();
    const rows = await allEntries();
    const invoiceId = rows[0].invoice_id as number;
    expect(rows.every((r) => r.invoice_id === invoiceId)).toBe(true);
    const detail = await getInvoiceDetail(repos, invoiceId);
    expect(detail?.lines.map((l) => [l.kind, l.quantity_milli, l.unit_price_cents])).toEqual([
      ["hourly", 1500, 10000],
      ["hourly", 2000, 12500],
      ["hourly", 500, 10000],
    ]);
    expect((await screen.findAllByText(`Billed on draft #${invoiceId}`)).length).toBe(3);
    expect(
      (screen.getByRole("button", { name: "Edit entry 1" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Delete entry 1" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Open invoice" }));
    expect(onOpenPage).toHaveBeenCalledWith("invoices", { invoiceId });
  });

  it("through date excludes later entries and nothing-to-bill disables Confirm", async () => {
    const user = userEvent.setup();
    await entry("2026-03-02", 1000, "early");
    await entry("2026-03-10", 1000, "late");
    renderPage();
    await screen.findByText("early");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    fireEvent.change(within(dlg).getByRole("textbox", { name: "Through date" }), {
      target: { value: "2026-03-05" },
    });
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    await screen.findByText("Created draft with 1 lines");
    const rows = await allEntries();
    expect(rows.find((r) => r.description === "early")?.invoice_id).not.toBeNull();
    expect(rows.find((r) => r.description === "late")?.invoice_id).toBeNull();

    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg2 = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg2).getByLabelText("Bill customer"), String(alpha.id));
    fireEvent.change(within(dlg2).getByRole("textbox", { name: "Through date" }), {
      target: { value: "2026-03-05" },
    });
    await within(dlg2).findByText(/Nothing unbilled/);
    expect(
      (within(dlg2).getByRole("button", { name: "Confirm billing" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("appends to an existing draft chosen from the target select", async () => {
    const user = userEvent.setup();
    await entry("2026-03-02", 1000, "first");
    renderPage();
    await screen.findByText("first");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    let dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    await screen.findByText("Created draft with 1 lines");
    await entry("2026-03-03", 1000, "second");
    // reload via a filter change
    await user.selectOptions(screen.getByLabelText("Billed state"), "unbilled");
    await screen.findByText("second");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    const target = await within(dlg).findByLabelText("Add to");
    await within(target).findByRole("option", { name: /Draft/ });
    const draftOption = within(target).getAllByRole("option")[1] as HTMLOptionElement;
    await user.selectOptions(target, draftOption.value);
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    await screen.findByText("Added 1 lines to draft");
  });

  it("frees entries when the draft is deleted but keeps them billed after line edits", async () => {
    const user = userEvent.setup();
    await entry("2026-03-02", 1000, "work");
    renderPage();
    await screen.findByText("work");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    await screen.findByText("Created draft with 1 lines");
    const invoiceId = (await allEntries())[0].invoice_id as number;

    await updateDraft(repos, invoiceId, {
      lines: [
        {
          kind: "item",
          description: "edited",
          quantity_milli: 1000,
          unit_price_cents: 500,
          taxable: true,
        },
      ],
    });
    expect((await allEntries())[0].invoice_id).toBe(invoiceId);

    await deleteDraft(repos, invoiceId);
    await user.selectOptions(screen.getByLabelText("Billed state"), "unbilled");
    expect(await screen.findByText("Unbilled", { selector: "td *, td" })).toBeTruthy();
    expect((await allEntries())[0].invoice_id).toBeNull();
  });

  it("shows the success notice only once the reloaded data is committed", async () => {
    const user = userEvent.setup();
    await entry("2026-03-02", 1000, "work");
    // After Confirm, reads of time entries wait on a gate so the reload cannot commit yet.
    let gate: Promise<void> | null = null;
    let release: () => void = () => undefined;
    const gatedRepos: Repositories = {
      ...repos,
      timeLog: {
        ...repos.timeLog,
        list: async (filter) => {
          if (gate !== null) await gate;
          return repos.timeLog.list(filter);
        },
      },
    };
    render(<TimeLogPage repos={gatedRepos} onOpenPage={onOpenPage} />);
    await screen.findByText("work");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(alpha.id));
    await screen.findByText("1 unbilled entries will be billed.");
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    // billing has committed in the db, but the reload is still gated
    await waitFor(async () => expect((await allEntries())[0].invoice_id).not.toBeNull());
    expect(screen.queryByText("Created draft with 1 lines")).toBeNull();
    release();
    expect(await screen.findByText("Created draft with 1 lines")).toBeTruthy();
    // notice and billed state are visible together
    expect(screen.getAllByText(/^Billed on/).length).toBe(1);
  });

  it("surfaces a core error in the dialog when no rate exists", async () => {
    const user = userEvent.setup();
    const beta = await createCustomer(repos, { business_id: biz.id, name: "Beta LLC" });
    await createTimeEntry(repos, {
      business_id: biz.id,
      customer_id: beta.id,
      work_date: "2026-03-02",
      hours_milli: 1000,
      description: "unrated",
    });
    renderPage();
    await screen.findByText("unrated");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = await screen.findByRole("dialog", { name: "Bill unbilled time" });
    await user.selectOptions(within(dlg).getByLabelText("Bill customer"), String(beta.id));
    await user.click(within(dlg).getByRole("button", { name: "Confirm billing" }));
    expect(await within(dlg).findByText(/no rate for time entries/)).toBeTruthy();
    expect((await allEntries())[0].invoice_id).toBeNull();
  });
});

describe("TimeLogPage table", () => {
  it("shows amounts, rate or default, totals; edits and deletes unbilled entries", async () => {
    const user = userEvent.setup();
    await entry("2026-03-02", 1500, "default rate");
    await entry("2026-03-03", 500, "own rate", 20000);
    renderPage();
    await screen.findByText("default rate");
    expect(screen.getByText("default")).toBeTruthy();
    expect(screen.getByText("$150.00")).toBeTruthy();
    expect(screen.getByText("$100.00")).toBeTruthy();
    expect(screen.getByText("$250.00")).toBeTruthy(); // totals
    expect(screen.getByText(/^Unbilled:/).textContent).toContain("2 hours");

    await user.click(screen.getByRole("button", { name: "Edit entry 1" }));
    await user.clear(screen.getByLabelText(/^Hours/));
    await user.type(screen.getByLabelText(/^Hours/), "0.125");
    await user.click(screen.getByRole("button", { name: "Save entry" }));
    await screen.findByText("0.125");
    expect((await allEntries()).find((r) => r.id === 1)?.hours_milli).toBe(125);

    await user.click(screen.getByRole("button", { name: "Delete entry 2" }));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText("own rate")).toBeNull());
    expect(await allEntries()).toHaveLength(1);
  });
});

describe("BIE-9 switching customers in the bill dialog", () => {
  it("never shows the previous customer's count; shows a loading state until the new one lands", async () => {
    const beta = await createCustomer(repos, {
      business_id: biz.id,
      name: "Beta Co",
      default_rate_cents: 9000,
    });
    await entry("2026-03-02", 1000, "alpha one");
    await entry("2026-03-03", 1000, "alpha two");
    await createTimeEntry(repos, {
      business_id: biz.id,
      customer_id: beta.id,
      work_date: "2026-03-04",
      hours_milli: 1000,
      description: "beta one",
      rate_cents: null,
    });
    const real = repos.timeLog.list.bind(repos.timeLog);
    let release: (() => void) | null = null;
    let holdBeta = false;
    vi.spyOn(repos.timeLog, "list").mockImplementation(async (filter) => {
      const rows = await real(filter);
      if (holdBeta && filter.customer_id === beta.id) {
        await new Promise<void>((resolve) => (release = resolve));
      }
      return rows;
    });
    const user = userEvent.setup();
    renderPage();
    await screen.findByText("alpha one");
    await user.click(screen.getByRole("button", { name: "Bill unbilled time" }));
    const dlg = within(await screen.findByRole("dialog", { name: "Bill unbilled time" }));
    await user.selectOptions(dlg.getByLabelText("Bill customer"), String(alpha.id));
    await dlg.findByText("2 unbilled entries will be billed.");

    holdBeta = true;
    await user.selectOptions(dlg.getByLabelText("Bill customer"), String(beta.id));
    expect(dlg.queryByText(/unbilled entries will be billed/)).toBeNull();
    expect(dlg.getByText("Counting unbilled entries…")).toBeTruthy();
    expect(
      (dlg.getByRole("button", { name: "Confirm billing" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    await waitFor(() => expect(release).not.toBeNull());
    (release as unknown as () => void)();
    await dlg.findByText("1 unbilled entries will be billed.");
    expect(dlg.queryByText("Counting unbilled entries…")).toBeNull();
  });

  it("keeps one live status region mounted from the dialog opening, before any count (N5)", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Bill unbilled time" }));
    const dlg = within(await screen.findByRole("dialog", { name: "Bill unbilled time" }));
    const region = dlg.getByRole("status");
    expect(region.textContent).toBe("");
    const customer = dlg.getByLabelText("Bill customer") as HTMLSelectElement;
    await user.selectOptions(customer, customer.options[1].value);
    await waitFor(() => expect(region.textContent).not.toBe(""));
    expect(dlg.getAllByRole("status")).toHaveLength(1);
    expect(dlg.getByRole("status")).toBe(region);
  });
});
