// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  computeTotals,
  createBusiness,
  createCustomer,
  createDraft,
  createRecurringSchedule,
  getInvoiceDetail,
  issueInvoice,
  listInvoices,
  listReminders,
  recordManualPayment,
  updateBusiness,
  updateRecurringSchedule,
  voidInvoice,
  type Business,
  type Customer,
  type Repositories,
} from "../src/core";
import { milliToText } from "../src/modules/business/pages/invoice-format";
import { openTestDb, type TestDb } from "./support/test-db";
import { BookReadOnlyContext } from "../src/book-access";
import { InvoicesPage } from "../src/modules/business/pages/InvoicesPage";

const bridge = vi.hoisted(() => ({
  archiveInvoiceDocuments: vi.fn(),
  attachInvoiceFile: vi.fn(),
}));
const dialog = vi.hoisted(() => ({ open: vi.fn() }));
const opener = vi.hoisted(() => ({
  revealItemInDir: vi.fn(async () => {}),
  openUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
}));

vi.mock("../src/modules/business/invoice-files", () => bridge);
vi.mock("@tauri-apps/plugin-dialog", () => dialog);
vi.mock("@tauri-apps/plugin-opener", () => opener);
vi.mock("../src/modules/business/pages/TrackerImportWizard", () => ({
  TrackerImportWizard: () => null,
}));
vi.mock("../src/modules/business/pages/InvoiceXlsxImportWizard", () => ({
  InvoiceXlsxImportWizard: (props: { open: boolean; businessId: number; onClose: () => void }) =>
    props.open ? (
      <div role="dialog" aria-label="Xlsx wizard">
        xlsx wizard for business {props.businessId}
        <button onClick={props.onClose}>Close xlsx wizard</button>
      </div>
    ) : null,
}));

const TODAY = "2026-12-15";

let t: TestDb;
let repos: Repositories;
let biz: Business;
let alpha: Customer;

/** Holds the detail/list reload (schedule lookup or invoice list) until released. */
function makeGate() {
  let release!: () => void;
  const open = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate = {
    armed: false,
    hits: 0,
    release,
    async wait() {
      if (!gate.armed) return;
      gate.hits += 1;
      await open;
    },
  };
  return gate;
}

function gatedRepos(gate: ReturnType<typeof makeGate>): Repositories {
  return {
    ...repos,
    recurringSchedules: {
      ...repos.recurringSchedules,
      getForSource: async (id: number) => {
        await gate.wait();
        return repos.recurringSchedules.getForSource(id);
      },
    },
    invoices: {
      ...repos.invoices,
      listInvoiceRows: async (filter) => {
        await gate.wait();
        return repos.invoices.listInvoiceRows(filter);
      },
    },
  };
}

function renderPage(opts?: {
  focus?: number | null;
  repos?: Repositories;
  strict?: boolean;
  readOnly?: boolean;
}) {
  const inner = (
    <InvoicesPage repos={opts?.repos ?? repos} onOpenPage={vi.fn()} focusInvoiceId={opts?.focus} />
  );
  const page = opts?.readOnly ? (
    <BookReadOnlyContext.Provider value={true}>{inner}</BookReadOnlyContext.Provider>
  ) : (
    inner
  );
  return render(opts?.strict ? <React.StrictMode>{page}</React.StrictMode> : page);
}

async function openDetail(id: number, r?: Repositories) {
  renderPage({ focus: id, repos: r });
  await screen.findByRole("region", { name: "Invoice detail" });
}

function item(description: string, cents: number) {
  return {
    kind: "item" as const,
    description,
    quantity_milli: 1000,
    unit_price_cents: cents,
    taxable: false,
  };
}

async function issued(cents: number, issueDate: string, customerId = alpha.id) {
  const draft = await createDraft(repos, {
    business_id: biz.id,
    customer_id: customerId,
    lines: [item("Work", cents)],
  });
  return issueInvoice(repos, draft.id, { issueDate });
}

async function count(sql: string): Promise<number> {
  const rows = await t.db.select<{ n: number }>(sql);
  return rows[0].n;
}

/** Opens "More actions" and picks the menu item by its (unchanged) accessible name. */
async function menuAction(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 15, 12, 0, 0));
  bridge.archiveInvoiceDocuments.mockReset();
  bridge.attachInvoiceFile.mockReset();
  dialog.open.mockReset();
  opener.openUrl.mockReset();
  opener.openUrl.mockResolvedValue(undefined);
  t = openTestDb({ newBook: true, modules: ["business"] });
  repos = t.repos;
  biz = await createBusiness(repos, { name: "Acme Studio", payment_terms_days: 30 });
  alpha = await createCustomer(repos, {
    business_id: biz.id,
    name: "Alpha Co",
    billing_emails: "pay@alpha.test",
  });
});

afterEach(() => {
  cleanup();
  t.close();
  vi.useRealTimers();
});

describe("milliToText", () => {
  it("renders negative, positive and zero quantities by sign-magnitude arithmetic", () => {
    expect(milliToText(-1500)).toBe("-1.5");
    expect(milliToText(-250)).toBe("-0.25");
    expect(milliToText(-1000)).toBe("-1");
    expect(milliToText(7500)).toBe("7.5");
    expect(milliToText(0)).toBe("0");
    expect(milliToText(125)).toBe("0.125");
  });
});

describe("recurring", () => {
  async function weeklySchedule() {
    const source = await issued(10000, "2026-11-24");
    const schedule = await createRecurringSchedule(repos, {
      source_invoice_id: source.id,
      frequency: "weekly",
      next_run_date: "2026-12-01",
    });
    return { source, schedule };
  }

  it("recurring: page load creates one draft per elapsed period once; remount adds none", async () => {
    await weeklySchedule();
    const first = renderPage({ strict: true });
    expect(await screen.findByText("Generated 3 recurring drafts")).toBeTruthy();
    const table = await screen.findByRole("table", { name: "Invoices" });
    expect(table.querySelectorAll("[data-status='draft']")).toHaveLength(3);
    expect(
      await count("SELECT COUNT(*) AS n FROM invoices WHERE recurring_schedule_id IS NOT NULL"),
    ).toBe(3);
    // never issues or numbers anything
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM invoices WHERE recurring_schedule_id IS NOT NULL AND number IS NOT NULL",
      ),
    ).toBe(0);
    first.unmount();

    renderPage({ strict: true });
    await screen.findByRole("table", { name: "Invoices" });
    await waitFor(() => expect(screen.queryByText(/Generated \d+ recurring drafts/)).toBeNull());
    expect(
      await count("SELECT COUNT(*) AS n FROM invoices WHERE recurring_schedule_id IS NOT NULL"),
    ).toBe(3);
  });

  it("recurring: the generated notice waits for the list reload to commit", async () => {
    await weeklySchedule();
    const gate = makeGate();
    gate.armed = true;
    renderPage({ repos: gatedRepos(gate) });
    await waitFor(() => expect(gate.hits).toBeGreaterThan(0));
    expect(screen.queryByText("Generated 3 recurring drafts")).toBeNull();
    expect(screen.queryByRole("table", { name: "Invoices" })).toBeNull();
    gate.release();
    expect(await screen.findByText("Generated 3 recurring drafts")).toBeTruthy();
    expect(screen.getByRole("table", { name: "Invoices" })).toBeTruthy();
  });

  it("recurring: a thrown generation error is surfaced without blocking the list", async () => {
    await issued(10000, "2026-12-01");
    const broken: Repositories = {
      ...repos,
      recurringSchedules: {
        ...repos.recurringSchedules,
        listActive: async () => {
          throw new Error("schedule store offline");
        },
      },
    };
    renderPage({ repos: broken });
    expect(await screen.findByRole("table", { name: "Invoices" })).toBeTruthy();
    expect(
      (await screen.findByText(/schedule store offline/)).closest("[role='alert'], div"),
    ).toBeTruthy();
    expect(screen.queryByText(/Generated \d+ recurring drafts/)).toBeNull();
  });

  it("recurring: a skipped schedule shows its reason", async () => {
    const { source, schedule } = await weeklySchedule();
    await t.db.execute("PRAGMA foreign_keys = OFF");
    await t.db.execute("DELETE FROM invoice_lines WHERE invoice_id = ?", [source.id]);
    await t.db.execute("DELETE FROM invoices WHERE id = ?", [source.id]);
    renderPage();
    expect(await screen.findByText(new RegExp(`Schedule ${schedule.id} skipped`))).toBeTruthy();
    expect(await screen.findByRole("table", { name: "Invoices" })).toBeTruthy();
  });

  it("recurring: Make recurring creates a schedule that can be paused, resumed and deleted", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-12-01");
    await openDetail(inv.id);
    await menuAction(user, "Make recurring");
    const dlg = await screen.findByRole("dialog", { name: "Make recurring" });
    await user.selectOptions(within(dlg).getByLabelText("Frequency"), "biweekly");
    fireEvent.change(within(dlg).getByRole("textbox", { name: "First run date" }), {
      target: { value: "2026-12-01" },
    });
    await user.click(within(dlg).getByRole("button", { name: "Create schedule" }));
    expect(await within(dlg).findByText(/on or after today/)).toBeTruthy();
    fireEvent.change(within(dlg).getByRole("textbox", { name: "First run date" }), {
      target: { value: "2027-01-05" },
    });
    await user.click(within(dlg).getByRole("button", { name: "Create schedule" }));

    const section = await screen.findByRole("region", { name: "Recurring schedule" });
    expect(section.textContent).toContain("Biweekly");
    // N4: the stored ISO date is shown in the long form
    expect(section.textContent).toContain("Tuesday, January 5, 2027");
    expect(section.textContent).not.toContain("2027-01-05");
    // N19: the schedule buttons sit in their own spaced row
    expect(
      within(section).getByRole("button", { name: "Pause schedule" }).parentElement?.className,
    ).toContain("invoice-detail__schedule-actions");
    const row = (
      await t.db.select<{ frequency: string; active: number }>(
        "SELECT frequency, active FROM recurring_schedules",
      )
    )[0];
    expect(row).toMatchObject({ frequency: "biweekly", active: 1 });

    await user.click(within(section).getByRole("button", { name: "Pause schedule" }));
    await within(section).findByRole("button", { name: "Resume schedule" });
    expect(
      (await t.db.select<{ active: number }>("SELECT active FROM recurring_schedules"))[0].active,
    ).toBe(0);
    await user.click(within(section).getByRole("button", { name: "Resume schedule" }));
    await within(section).findByRole("button", { name: "Pause schedule" });

    await user.click(within(section).getByRole("button", { name: "Delete schedule" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete schedule" });
    await user.click(within(confirm).getByRole("button", { name: "Delete schedule" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Recurring schedule" })).toBeNull(),
    );
    expect(await count("SELECT COUNT(*) AS n FROM recurring_schedules")).toBe(0);
  });

  it("recurring: StrictMode plus a filter change runs the catch-up once per business", async () => {
    await weeklySchedule();
    const user = userEvent.setup();
    let calls = 0;
    const counted: Repositories = {
      ...repos,
      recurringSchedules: {
        ...repos.recurringSchedules,
        listActive: async (businessId?: number) => {
          calls += 1;
          return repos.recurringSchedules.listActive(businessId);
        },
      },
    };
    renderPage({ repos: counted, strict: true });
    await screen.findByRole("table", { name: "Invoices" });
    await user.type(screen.getByLabelText("Search invoices"), "Work");
    await waitFor(() =>
      expect(screen.getByLabelText("Search invoices")).toHaveProperty("value", "Work"),
    );
    await screen.findByRole("table", { name: "Invoices" });
    expect(calls).toBe(1);
  });

  it("recurring: an invoice with a paused schedule offers Resume, not Make recurring", async () => {
    const user = userEvent.setup();
    const { source, schedule } = await weeklySchedule();
    await updateRecurringSchedule(repos, schedule.id, { active: false });
    await openDetail(source.id);
    expect(screen.queryByRole("button", { name: "Make recurring" })).toBeNull();
    await user.click(await screen.findByRole("button", { name: "Resume schedule" }));
    await screen.findByRole("button", { name: "Pause schedule" });
    expect(await count("SELECT COUNT(*) AS n FROM recurring_schedules WHERE active = 1")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM recurring_schedules")).toBe(1);
  });

  it("recurring: voiding the source pauses the schedule, shows why, and resume needs a new source", async () => {
    const user = userEvent.setup();
    const { source, schedule } = await weeklySchedule();
    const replacement = await issued(20000, "2026-12-02");
    await voidInvoice(repos, source.id, "mistake");
    await openDetail(source.id);
    // N19: on the voided invoice's own page the notice says "this invoice"
    expect(await screen.findByText("Paused: this invoice was voided")).toBeTruthy();
    expect(screen.queryByText(/source invoice/)).toBeNull();
    // No drafts were generated for the paused schedule by the page load.
    expect(
      await count("SELECT COUNT(*) AS n FROM invoices WHERE recurring_schedule_id IS NOT NULL"),
    ).toBe(0);

    await user.click(screen.getByRole("button", { name: "Resume schedule" }));
    const dlg = within(await screen.findByRole("dialog", { name: "Resume schedule" }));
    // The default run date follows the schedule's frequency (weekly: today + 7 days).
    expect((dlg.getByRole("textbox", { name: "Next run date" }) as HTMLInputElement).value).toBe(
      "2026-12-22",
    );
    // Without a chosen invoice nothing resumes.
    await user.click(dlg.getByRole("button", { name: "Resume schedule" }));
    expect(await dlg.findByText("Choose the invoice to repeat.")).toBeTruthy();
    await user.selectOptions(
      dlg.getByLabelText("Invoice to repeat"),
      await dlg.findByRole("option", { name: new RegExp(replacement.number as string) }),
    );
    await user.click(dlg.getByRole("button", { name: "Resume schedule" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const [row] = await t.db.select<{
      active: number;
      source_invoice_id: number;
      paused_reason: string | null;
    }>("SELECT active, source_invoice_id, paused_reason FROM recurring_schedules WHERE id = ?", [
      schedule.id,
    ]);
    expect(row).toEqual({ active: 1, source_invoice_id: replacement.id, paused_reason: null });
  });

  it("recurring: Pause, Resume and Delete schedule are disabled with a reason on a read-only book", async () => {
    const { source } = await weeklySchedule();
    renderPage({ focus: source.id, readOnly: true });
    await screen.findByRole("region", { name: "Invoice detail" });
    const section = within(await screen.findByRole("region", { name: "Recurring schedule" }));
    expect(
      (section.getByRole("button", { name: "Pause schedule" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (section.getByRole("button", { name: "Delete schedule" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(section.getByText(/book is read-only/)).toBeTruthy();
  });

  it("recurring: the Make recurring notice waits for the gated reload", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-12-01");
    const gate = makeGate();
    await openDetail(inv.id, gatedRepos(gate));
    await menuAction(user, "Make recurring");
    const dlg = await screen.findByRole("dialog", { name: "Make recurring" });
    fireEvent.change(within(dlg).getByRole("textbox", { name: "First run date" }), {
      target: { value: "2027-01-05" },
    });
    gate.armed = true;
    await user.click(within(dlg).getByRole("button", { name: "Create schedule" }));
    await waitFor(() => expect(gate.hits).toBeGreaterThan(0));
    expect(screen.queryByText(/Recurring schedule created/)).toBeNull();
    gate.release();
    expect(await screen.findByText(/Recurring schedule created/)).toBeTruthy();
  });

  it("recurring: generated invoices show a Recurring badge in the list and detail", async () => {
    await weeklySchedule();
    renderPage();
    const table = await screen.findByRole("table", { name: "Invoices" });
    await waitFor(() => expect(within(table).getAllByText("Recurring")).toHaveLength(3));
    const [generated] = await listInvoices(repos, { business_id: biz.id, statuses: ["draft"] });
    cleanup();
    await openDetail(generated.id);
    expect(screen.getByText("Recurring")).toBeTruthy();
  });
});

describe("send", () => {
  it("send: opens the filled mailto and marks the invoice sent once", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-12-01");
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
    await openDetail(inv.id);
    expect(screen.getByText(/Send opens a review/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(await screen.findByText(/Email opened/)).toBeTruthy();
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    const url = opener.openUrl.mock.calls[0][0];
    expect(url.startsWith("mailto:pay@alpha.test?")).toBe(true);
    expect(decodeURIComponent(url)).toContain(`Invoice ${inv.number} from Acme Studio`);
    const sentAt = (await getInvoiceDetail(repos, inv.id))!.sent_at;
    expect(sentAt).not.toBeNull();

    // already marked sent: Send only opens the email again
    vi.setSystemTime(new Date(2026, 11, 15, 13, 0, 0));
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await waitFor(() => expect(opener.openUrl).toHaveBeenCalledTimes(2));
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBe(sentAt);
  });

  it("send: an openUrl rejection shows an error and leaves the status unchanged", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-12-01");
    opener.openUrl.mockRejectedValueOnce(new Error("no mail handler"));
    await openDetail(inv.id);
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(
      await screen.findByText(
        "Couldn't open your email program. Check that a default email app is set, or copy the email and send it yourself.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/Email opened/)).toBeNull();
    expect((await getInvoiceDetail(repos, inv.id))!.sent_at).toBeNull();
  });

  it("send: the notice waits for the gated reload", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-12-01");
    const gate = makeGate();
    await openDetail(inv.id, gatedRepos(gate));
    gate.armed = true;
    await user.click(screen.getByRole("button", { name: "Send" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await waitFor(() => expect(gate.hits).toBeGreaterThan(0));
    expect(opener.openUrl).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Email opened/)).toBeNull();
    gate.release();
    expect(await screen.findByText(/Email opened/)).toBeTruthy();
  });

  it("send: Send and Remind are hidden for paid and void invoices", async () => {
    const paid = await issued(10000, "2026-10-01");
    await recordManualPayment(repos, paid.id, { amount_cents: 10000, paid_date: "2026-10-05" });
    const voided = await issued(5000, "2026-10-02");
    await voidInvoice(repos, voided.id, "mistake");
    for (const id of [paid.id, voided.id]) {
      await openDetail(id);
      expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Send reminder" })).toBeNull();
      cleanup();
    }
  });
});

describe("remind", () => {
  it("remind: due today is not remindable, due yesterday is", async () => {
    const today = await issued(10000, "2026-11-15"); // due 2026-12-15
    const yesterday = await issued(10000, "2026-11-14"); // due 2026-12-14
    await openDetail(today.id);
    expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send reminder" })).toBeNull();
    expect(screen.getByText(/Send reminder appears here once the invoice is overdue/)).toBeTruthy();
    cleanup();
    await openDetail(yesterday.id);
    expect(screen.getByRole("button", { name: "Send reminder" })).toBeTruthy();
  });

  it("remind: records one reminder after a resolved openUrl and shows the history", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-11-14");
    await openDetail(inv.id);
    await user.click(screen.getByRole("button", { name: "Send reminder" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(await screen.findByText(/Reminder email opened/)).toBeTruthy();
    const url = decodeURIComponent(opener.openUrl.mock.calls[0][0]);
    expect(url).toContain("1 days overdue");
    expect(await listReminders(repos, inv.id)).toHaveLength(1);
    expect(await screen.findByText(`Last reminded ${TODAY}`)).toBeTruthy();
    const history = screen.getByRole("list", { name: "Reminder history" });
    expect(within(history).getAllByRole("listitem")).toHaveLength(1);
  });

  it("remind: records nothing when openUrl rejects", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-11-14");
    opener.openUrl.mockRejectedValueOnce(new Error("blocked"));
    await openDetail(inv.id);
    await user.click(screen.getByRole("button", { name: "Send reminder" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    expect(
      await screen.findByText(
        "Couldn't open your email program. Check that a default email app is set, or copy the email and send it yourself.",
      ),
    ).toBeTruthy();
    expect(await listReminders(repos, inv.id)).toHaveLength(0);
    expect(screen.queryByText(/Last reminded/)).toBeNull();
  });

  it("remind: the notice waits for the gated reload", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-11-14");
    const gate = makeGate();
    await openDetail(inv.id, gatedRepos(gate));
    gate.armed = true;
    await user.click(screen.getByRole("button", { name: "Send reminder" }));
    await user.click(await screen.findByRole("button", { name: "Open in mail program" }));
    await waitFor(() => expect(gate.hits).toBeGreaterThan(0));
    expect(screen.queryByText(/Reminder email opened/)).toBeNull();
    gate.release();
    expect(await screen.findByText(/Reminder email opened/)).toBeTruthy();
  });
});

describe("late fee", () => {
  async function overdue333() {
    const draft = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      lines: [item("Work", 33333)],
    });
    return issueInvoice(repos, draft.id, { issueDate: "2026-11-14" }); // due 2026-12-14
  }

  it("late fee: percent rule rounds half away, creates one issued fee invoice, then disables", async () => {
    const user = userEvent.setup();
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "percent",
      late_fee_value: 150,
      late_fee_after_days: 0,
    });
    const inv = await overdue333();
    await openDetail(inv.id);
    await menuAction(user, "Create late fee invoice");
    const dlg = await screen.findByRole("dialog", { name: "Create late fee invoice" });
    expect(dlg.textContent).toContain("$5.00");
    await user.click(within(dlg).getByRole("button", { name: "Create late fee invoice" }));
    expect(await screen.findByText(/Late fee invoice .* created/)).toBeTruthy();

    const fees = (await listInvoices(repos, { business_id: biz.id })).filter(
      (i) => i.late_fee_for_invoice_id === inv.id,
    );
    expect(fees).toHaveLength(1);
    expect(fees[0]).toMatchObject({ status: "sent", total_cents: 500 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const button = await screen.findByRole("menuitem", { name: "Create late fee invoice" });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    await user.keyboard("{Escape}");
    expect(screen.getByText(/late fee already exists/i)).toBeTruthy();

    // the fee invoice links back to the original
    await user.click(screen.getByRole("link", { name: `Late fee invoice ${fees[0].number}` }));
    expect(await screen.findByRole("link", { name: `Late fee for #${inv.number}` })).toBeTruthy();
  });

  it("late fee: a flat rule uses the flat cents", async () => {
    const user = userEvent.setup();
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 1250,
      late_fee_after_days: 0,
    });
    const inv = await overdue333();
    await openDetail(inv.id);
    await menuAction(user, "Create late fee invoice");
    const dlg = await screen.findByRole("dialog", { name: "Create late fee invoice" });
    expect(dlg.textContent).toContain("$12.50");
    await user.click(within(dlg).getByRole("button", { name: "Create late fee invoice" }));
    await screen.findByText(/Late fee invoice .* created/);
    const fee = (await listInvoices(repos, { business_id: biz.id })).find(
      (i) => i.late_fee_for_invoice_id === inv.id,
    );
    expect(fee?.total_cents).toBe(1250);
  });

  it("late fee: disabled with a reason when no rule applies, hidden when not overdue", async () => {
    const user = userEvent.setup();
    const inv = await overdue333();
    await openDetail(inv.id);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const button = screen.getByRole("menuitem", {
      name: "Create late fee invoice",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/No late fee applies/)).toBeTruthy();
    cleanup();
    const current = await issued(10000, "2026-12-10");
    await openDetail(current.id);
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.queryByRole("menuitem", { name: "Create late fee invoice" })).toBeNull();
  });

  it("late fee: the created notice waits for the gated reload", async () => {
    const user = userEvent.setup();
    await updateBusiness(repos, biz.id, {
      late_fee_kind: "flat",
      late_fee_value: 700,
      late_fee_after_days: 0,
    });
    const inv = await overdue333();
    const gate = makeGate();
    await openDetail(inv.id, gatedRepos(gate));
    await menuAction(user, "Create late fee invoice");
    const dlg = await screen.findByRole("dialog", { name: "Create late fee invoice" });
    gate.armed = true;
    await user.click(within(dlg).getByRole("button", { name: "Create late fee invoice" }));
    await waitFor(() => expect(gate.hits).toBeGreaterThan(0));
    expect(screen.queryByText(/Late fee invoice .* created/)).toBeNull();
    gate.release();
    expect(await screen.findByText(/Late fee invoice .* created/)).toBeTruthy();
  });
});

describe("discount amount", () => {
  it("discount amount: editor and detail show the exact core totals", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "New invoice" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    await user.selectOptions(screen.getByLabelText(/^Customer/), String(alpha.id));
    await user.click(screen.getByRole("button", { name: "Add item line" }));
    await user.type(screen.getByLabelText("Line 1 description"), "Widget");
    await user.clear(screen.getByLabelText("Line 1 quantity"));
    await user.type(screen.getByLabelText("Line 1 quantity"), "2");
    await user.type(screen.getByLabelText("Line 1 unit price"), "100.00");
    await user.selectOptions(screen.getByLabelText("Discount"), "amount");
    await user.type(screen.getByLabelText("Discount ($)"), "25.50");

    const expected = computeTotals(
      [{ quantity_milli: 2000, unit_price_cents: 10000, taxable: true }],
      {
        tax_rate_bp: 0,
        discount_kind: "amount",
        discount_value: 2550,
      },
    );
    expect(expected.total_cents).toBe(17450);
    const money = (n: number) => `$${(n / 100).toFixed(2)}`;
    expect(screen.getByTestId("total-subtotal").textContent).toBe(money(expected.subtotal_cents));
    expect(screen.getByTestId("total-total").textContent).toBe(money(expected.total_cents));

    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByRole("region", { name: "Invoice detail" });
    expect(screen.getByTestId("detail-total").textContent).toBe(money(expected.total_cents));
    expect(screen.getByLabelText("Invoice summary").textContent).toContain("Discount$25.50");

    // reopening the editor shows the stored amount as plain dollars
    await user.click(screen.getByRole("button", { name: "Edit draft" }));
    await screen.findByRole("form", { name: "Invoice editor" });
    expect((screen.getByLabelText("Discount ($)") as HTMLInputElement).value).toBe("25.50");
    expect(screen.getByTestId("total-total").textContent).toBe(money(expected.total_cents));
  });
});

describe("partial", () => {
  it("partial: a mid-loop recording failure keeps earlier documents and reports X of Y", async () => {
    const user = userEvent.setup();
    const inv = await issued(10000, "2026-12-01");
    await openDetail(inv.id);
    const pdf = {
      kind: "pdf",
      archivedPath: "/book/invoices/Alpha Co/inv.pdf",
      sha256: "a".repeat(64),
      version: 1,
      deduplicated: false,
      specSha256: "s".repeat(64),
    };
    // an invalid kind makes the 2nd recordInvoiceDocument throw (CHECK constraint)
    const bad = { ...pdf, kind: "bogus", archivedPath: "/book/invoices/Alpha Co/inv.bogus" };
    bridge.archiveInvoiceDocuments.mockResolvedValueOnce([pdf, bad]);
    await user.click(screen.getByRole("button", { name: "Generate PDF + XLSX" }));
    expect(await screen.findByText(/Archived 1 of 2 documents/)).toBeTruthy();
    expect(screen.queryByText("Archived 2 documents.")).toBeNull();
    expect(screen.queryByText("Archived 1 document.")).toBeNull();
    const docs = (await getInvoiceDetail(repos, inv.id))!.documents;
    expect(docs.map((d) => d.kind)).toEqual(["pdf"]);
    expect(await screen.findByText(/PDF v1/)).toBeTruthy();
  });
});

describe("drafts first", () => {
  it("drafts first: drafts precede issued rows, each group keeps the core order", async () => {
    const i1 = await issued(10000, "2026-12-01");
    const i2 = await issued(20000, "2026-12-02");
    const d1 = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-01-05",
      lines: [item("Draft one", 111)],
    });
    const d2 = await createDraft(repos, {
      business_id: biz.id,
      customer_id: alpha.id,
      issue_date: "2026-01-06",
      lines: [item("Draft two", 222)],
    });
    const core = await listInvoices(repos, { business_id: biz.id, year: 2026 });
    const coreDrafts = core.filter((i) => i.status === "draft").map((i) => i.id);
    const coreIssued = core.filter((i) => i.status !== "draft").map((i) => i.id);
    expect(coreDrafts.sort()).toEqual([d1.id, d2.id].sort());
    expect(coreIssued).toHaveLength(2);
    // the core order is not drafts-first, so the client-side sort is what produces it
    expect(core.slice(0, 2).map((i) => i.id)).not.toEqual(expect.arrayContaining([d1.id, d2.id]));

    renderPage();
    const table = await screen.findByRole("table", { name: "Invoices" });
    await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(5));
    const statuses = within(table)
      .getAllByRole("row")
      .slice(1)
      .map((r) => r.querySelector("[data-status]")?.getAttribute("data-status"));
    expect(statuses.slice(0, 2)).toEqual(["draft", "draft"]);
    expect(statuses.slice(2).every((s) => s !== "draft")).toBe(true);
    const numbers = within(table)
      .getAllByRole("row")
      .slice(3)
      .map((r) => within(r).getAllByRole("cell")[0].textContent);
    const expected = coreIssued.map((id) => (id === i1.id ? i1.number : i2.number));
    expect(numbers).toEqual(expected);
  });
});

describe("xlsx import entry", () => {
  it("opens the import wizard with the business id and reloads when it closes", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("table", { name: "Invoices" });
    await user.click(screen.getByRole("button", { name: /Import past invoices \(xlsx\)/ }));
    const wiz = await screen.findByRole("dialog", { name: "Xlsx wizard" });
    expect(wiz.textContent).toContain(`business ${biz.id}`);
    await issued(12300, "2026-12-03");
    await user.click(screen.getByRole("button", { name: "Close xlsx wizard" }));
    expect((await screen.findAllByText("$123.00")).length).toBeGreaterThan(0);
  });
});
