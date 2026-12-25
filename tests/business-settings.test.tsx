// @vitest-environment jsdom
import React, { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  archiveBusiness,
  createBusiness,
  listBusinesses,
  listCustomFields,
  listDepositAccounts,
  type NewCustomField,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

const openDialogMock = vi.fn<(opts: unknown) => Promise<string | null>>();
const readLogoPngMock = vi.fn<(path: string) => Promise<string>>();

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (opts: unknown) => openDialogMock(opts),
}));
vi.mock("../src/modules/business/invoice-files", () => ({
  readLogoPng: (path: string) => readLogoPngMock(path),
}));

import { BusinessSettingsSection } from "../src/modules/business/BusinessSettingsSection";
import { CustomFieldsEditor } from "../src/modules/business/pages/CustomFieldsEditor";

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_B64 = Buffer.from([...PNG_HEAD, 1, 2, 3, 4]).toString("base64");

let t: TestDb;
let repos: Repositories;
let changed: ReturnType<typeof vi.fn<() => void>>;

async function addAsset(name: string, placeholder = 0): Promise<number> {
  const root = await t.db.select<{ id: number }>(
    "SELECT id FROM accounts WHERE system_role = 'root_asset'",
  );
  const r = await t.db.execute(
    "INSERT INTO accounts (name, type, parent_id, placeholder) VALUES (?, 'ASSET', ?, ?)",
    [name, root[0].id, placeholder],
  );
  return r.lastInsertId;
}

function renderSection() {
  return render(<BusinessSettingsSection repos={repos} onBusinessesChanged={changed} />);
}

/** Wait until an existing business's form has loaded (inputs enabled). */
async function ready() {
  const save = await screen.findByRole("button", { name: "Save business" });
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
}

/** Open a tab of the business editor (the editor starts on Profile; the same tab stays open after a save). */
async function goto(user: ReturnType<typeof userEvent.setup>, name: string | RegExp) {
  await user.click(screen.getByRole("tab", { name }));
}

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
  changed = vi.fn();
  openDialogMock.mockReset();
  readLogoPngMock.mockReset();
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("BusinessSettingsSection", () => {
  it("shows the empty state and creates the first business", async () => {
    const user = userEvent.setup();
    renderSection();
    expect(await screen.findByText("No business yet")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create business" }));

    await user.type(screen.getByLabelText(/Business name/), "Acme Studio");
    await user.click(screen.getByRole("button", { name: "Create business" }));

    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    const list = await listBusinesses(repos);
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe("Acme Studio");
    expect(list[0].is_default).toBe(true);
    expect(await screen.findByText("Business saved.")).toBeTruthy();
  });

  it("validates name, terms, tax rate and pattern inline without saving", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    const name = screen.getByLabelText(/Business name/) as HTMLInputElement;

    await user.clear(name);
    await goto(user, "Invoices & estimates");
    await user.clear(screen.getByLabelText("Payment terms (days)"));
    await user.type(screen.getByLabelText("Payment terms (days)"), "400");
    await user.clear(screen.getByLabelText("Default tax rate (%)"));
    await user.type(screen.getByLabelText("Default tax rate (%)"), "abc");
    await user.clear(screen.getByLabelText("Invoice number pattern"));
    await user.type(screen.getByLabelText("Invoice number pattern"), "INV-");
    expect(screen.getByText("Number pattern must contain exactly one {SEQ} token")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Save business" }));

    // The first tab with an error (Profile) opens; the other errors are in their own tab.
    expect(screen.getByText("Name is required")).toBeTruthy();
    await goto(user, "Invoices & estimates (has errors)");
    expect(screen.getByText("Enter 0 to 365")).toBeTruthy();
    expect(screen.getByText(/Enter a percentage from 0 to 100/)).toBeTruthy();
    expect((await listBusinesses(repos))[0].name).toBe("Acme");
  });

  it("builds the number pattern from an existing invoice number and carries on its counter", async () => {
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Invoices & estimates");

    await user.click(screen.getByText("Match my existing invoice numbers"));
    await user.type(screen.getByLabelText("Most recent invoice number"), "INV-2026-0042");
    const date = screen.getByLabelText("Its date") as HTMLInputElement;
    await user.clear(date);
    await user.type(date, "2026-07-15");
    const match = screen
      .getByText("Match my existing invoice numbers")
      .closest("details") as HTMLElement;
    expect(await within(match).findByText("INV-{YYYY}-{SEQ:4}")).toBeTruthy();
    expect(within(match).getByText("INV-2026-0043")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Use this pattern and continue from 43" }));
    expect((screen.getByLabelText("Invoice number pattern") as HTMLInputElement).value).toBe(
      "INV-{YYYY}-{SEQ:4}",
    );
    expect((screen.getByLabelText("Next invoice number") as HTMLInputElement).value).toBe("43");
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await waitFor(async () => {
      const saved = (await listBusinesses(repos)).find((x) => x.id === b.id);
      expect(saved?.number_pattern).toBe("INV-{YYYY}-{SEQ:4}");
      expect(saved?.next_seq).toBe(43);
    });
  });

  it("saves edits, converting the tax percent to basis points", async () => {
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();

    await user.type(screen.getByRole("textbox", { name: "Email" }), "bill@acme.test");
    await goto(user, "Invoices & estimates");
    const terms = screen.getByLabelText("Payment terms (days)");
    await user.clear(terms);
    await user.type(terms, "45");
    const tax = screen.getByLabelText("Default tax rate (%)");
    await user.clear(tax);
    await user.type(tax, "8.25");
    await user.click(screen.getByRole("button", { name: "Save business" }));

    expect(await screen.findByText("Business saved.")).toBeTruthy();
    const saved = (await listBusinesses(repos))[0];
    expect(saved.id).toBe(b.id);
    expect(saved.email).toBe("bill@acme.test");
    expect(saved.payment_terms_days).toBe(45);
    expect(saved.default_tax_rate_bp).toBe(825);
  });

  it("updates the numbering preview as pattern and next number change", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Invoices & estimates");
    const preview = screen.getByRole("status", { name: "Next number preview" });
    const year = String(new Date().getFullYear());
    expect(preview.textContent).toContain(`Next invoice: ${year}0001`);

    const pattern = screen.getByLabelText("Invoice number pattern");
    await user.clear(pattern);
    await user.type(pattern, "INV-{{SEQ:3}");
    expect(preview.textContent).toContain("Next invoice: INV-001");

    const next = screen.getByLabelText("Next invoice number");
    await user.clear(next);
    await user.type(next, "42");
    expect(preview.textContent).toContain("Next invoice: INV-042");

    await user.click(screen.getByRole("button", { name: "Save business" }));
    await screen.findByText("Business saved.");
    const saved = (await listBusinesses(repos))[0];
    expect(saved.number_pattern).toBe("INV-{SEQ:3}");
    expect(saved.next_seq).toBe(42);
  });

  it("surfaces a lowered next number as an inline error", async () => {
    await createBusiness(repos, { name: "Acme" });
    await repos.businesses.setNextSeq(1, "invoice", 10, new Date().getFullYear());
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Invoices & estimates");
    const next = screen.getByLabelText("Next invoice number");
    await user.clear(next);
    await user.type(next, "3");
    await user.click(screen.getByRole("button", { name: "Save business" }));
    expect(screen.getByText(/can only be raised/)).toBeTruthy();
  });

  it("saves deposit accounts (non-placeholder assets only) and shows the hint", async () => {
    const checking = await addAsset("Checking");
    await addAsset("Folder", 1);
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Tax & accounts");
    const combo = screen.getByRole("combobox", { name: "Deposit accounts" });
    expect(screen.getByText(/payment matching only looks at deposits/i)).toBeTruthy();

    await user.click(combo);
    const options = within(screen.getByRole("listbox", { name: "Deposit accounts options" }));
    expect(options.queryByRole("option", { name: "Folder" })).toBeNull();
    await user.click(options.getByRole("option", { name: "Checking" }));
    await user.click(screen.getByRole("button", { name: "Save business" }));

    await screen.findByText("Business saved.");
    expect(await listDepositAccounts(repos, b.id)).toEqual([checking]);
  });

  it("chooses a logo through the dialog and bridge, then removes it with null", async () => {
    const b = await createBusiness(repos, { name: "Acme" });
    openDialogMock.mockResolvedValue("/tmp/logo.png");
    readLogoPngMock.mockResolvedValue(PNG_B64);
    const user = userEvent.setup();
    renderSection();
    await ready();

    await user.click(screen.getByRole("button", { name: "Choose logo…" }));
    expect(openDialogMock).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: [{ name: "PNG image", extensions: ["png"] }],
      }),
    );
    expect(readLogoPngMock).toHaveBeenCalledWith("/tmp/logo.png");
    expect(await screen.findByAltText("Logo preview")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await screen.findByText("Business saved.");
    expect((await listBusinesses(repos))[0].logo_png_base64).toBe(PNG_B64);

    await user.click(screen.getByRole("button", { name: "Remove logo" }));
    expect(screen.queryByAltText("Logo preview")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await waitFor(async () => expect((await listBusinesses(repos))[0].logo_png_base64).toBeNull());
    expect(b.id).toBe(1);
  });

  it("shows an error for an invalid logo and keeps the previous one", async () => {
    await createBusiness(repos, { name: "Acme" });
    openDialogMock.mockResolvedValue("/tmp/bad.png");
    readLogoPngMock.mockResolvedValue(Buffer.from("GIF89a-not-png").toString("base64"));
    const user = userEvent.setup();
    renderSection();
    await ready();
    await user.click(screen.getByRole("button", { name: "Choose logo…" }));
    expect(await screen.findByText("Logo must be a PNG image")).toBeTruthy();
    expect(screen.queryByAltText("Logo preview")).toBeNull();
  });

  it("shows a readable message when the logo bridge rejects, keeping the previous logo", async () => {
    await createBusiness(repos, { name: "Acme", logo_png_base64: PNG_B64 });
    openDialogMock.mockResolvedValue("/tmp/huge.png");
    readLogoPngMock.mockRejectedValue({ kind: "invalid_logo" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    expect(screen.getByAltText("Logo preview")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Choose logo…" }));
    expect(await screen.findByText("Choose a PNG image of 1 MB or less.")).toBeTruthy();
    expect(screen.queryByText("[object Object]")).toBeNull();
    expect(screen.getByAltText("Logo preview")).toBeTruthy();
    expect((await listBusinesses(repos))[0].logo_png_base64).toBe(PNG_B64);
  });

  it("sets the default and applies the archive rules", async () => {
    await createBusiness(repos, { name: "Alpha" });
    await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    renderSection();
    await ready();

    // Alpha is selected and default: archive is refused with the core message.
    await user.click(screen.getByRole("button", { name: "Archive" }));
    expect(await screen.findByText(/default business cannot be archived/)).toBeTruthy();
    expect(changed).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /^Beta/ }));
    await user.click(screen.getByRole("button", { name: "Make default" }));
    await screen.findByText("Beta is now the default business.");
    expect((await listBusinesses(repos)).find((b) => b.name === "Beta")?.is_default).toBe(true);

    await user.click(screen.getByRole("button", { name: /^Alpha/ }));
    await user.click(screen.getByRole("button", { name: "Archive" }));
    await screen.findByText("Alpha was archived.");
    expect(changed).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Unarchive" })).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Make default" }) as HTMLButtonElement).disabled,
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: "Unarchive" }));
    await screen.findByText("Alpha was restored.");
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("edits business custom fields and persists them in order", async () => {
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Custom fields");

    await user.click(screen.getByRole("button", { name: "Add custom field" }));
    await user.type(screen.getByLabelText("Custom field 1 label"), "VAT");
    await user.type(screen.getByLabelText("Custom field 1 value"), "123");
    await user.click(screen.getByRole("button", { name: "Add custom field" }));
    await user.type(screen.getByLabelText("Custom field 2 label"), "Licence");
    await user.type(screen.getByLabelText("Custom field 2 value"), "L-9");
    await user.click(screen.getByRole("checkbox", { name: "Custom field 2 print on invoice" }));
    await user.click(screen.getByRole("button", { name: "Move custom field 2 up" }));
    await user.click(screen.getByRole("button", { name: "Save business" }));

    await screen.findByText("Business saved.");
    const fields = await listCustomFields(repos, { business_id: b.id });
    expect(fields.map((f) => [f.label, f.value, f.print_on_invoice])).toEqual([
      ["Licence", "L-9", false],
      ["VAT", "123", true],
    ]);
  });

  it("blocks a blank custom field label in the UI before any write", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    renderSection();
    await ready();
    await user.type(screen.getByRole("textbox", { name: "Email" }), "x@acme.test");
    await goto(user, "Custom fields");
    await user.click(screen.getByRole("button", { name: "Add custom field" }));
    await user.click(screen.getByRole("button", { name: "Save business" }));
    expect(await screen.findByText("Every custom field needs a label")).toBeTruthy();
    expect(screen.queryByText("Business saved.")).toBeNull();
    expect((await listBusinesses(repos))[0].email).toBeNull();
  });

  it("switches to the created business and notifies when a later save step fails, so retry does not duplicate", async () => {
    const checking = await addAsset("Checking");
    const user = userEvent.setup();
    renderSection();
    await screen.findByText("No business yet");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await user.type(screen.getByLabelText(/Business name/), "Acme");
    await goto(user, "Tax & accounts");
    await user.click(screen.getByRole("combobox", { name: "Deposit accounts" }));
    await user.click(screen.getByRole("option", { name: "Checking" }));
    await t.db.execute("DELETE FROM accounts WHERE id = ?", [checking]);

    await user.click(screen.getByRole("button", { name: "Create business" }));

    expect(
      await screen.findByText(/The business was created, but saving its details failed/),
    ).toBeTruthy();
    expect(await listBusinesses(repos)).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(1);
    // Now in edit mode for the persisted business: retry saves, never creates again.
    await ready();
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await screen.findByText("Business saved.");
    expect(await listBusinesses(repos)).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("starts a yearly-reset business from 1 when its stored year is in the past", async () => {
    const b = await createBusiness(repos, { name: "Acme", seq_reset_yearly: true });
    const year = new Date().getFullYear();
    await repos.businesses.setNextSeq(b.id, "invoice", 57, year - 1);
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Invoices & estimates");
    const next = screen.getByLabelText("Next invoice number") as HTMLInputElement;
    expect(next.value).toBe("1");
    expect(screen.getByRole("status", { name: "Next number preview" }).textContent).toContain(
      `Next invoice: ${year}0001`,
    );
    // Saving untouched must not raise or fail; raising to 5 is accepted for the new year.
    await user.clear(next);
    await user.type(next, "5");
    await user.click(screen.getByRole("button", { name: "Save business" }));
    await screen.findByText("Business saved.");
    const saved = (await listBusinesses(repos))[0];
    expect(saved.next_seq).toBe(5);
    expect(saved.seq_year).toBe(year);
  });

  it("guards against lowering the stored number when yearly reset is turned off", async () => {
    const b = await createBusiness(repos, { name: "Acme", seq_reset_yearly: true });
    const year = new Date().getFullYear();
    await repos.businesses.setNextSeq(b.id, "invoice", 50, year - 1);
    const user = userEvent.setup();
    renderSection();
    await ready();
    await goto(user, "Invoices & estimates");
    await user.click(screen.getByLabelText("Restart numbering every year"));
    const next = screen.getByLabelText("Next invoice number");
    await user.clear(next);
    await user.type(next, "5");
    await user.click(screen.getByRole("button", { name: "Save business" }));
    expect(screen.getByText(/can only be raised/)).toBeTruthy();
    expect(screen.queryByText("Business saved.")).toBeNull();
    expect((await listBusinesses(repos))[0].next_seq).toBe(50);
  });

  it("defaults a new business to the schema defaults and converts 0.29% to 29 bp", async () => {
    const user = userEvent.setup();
    renderSection();
    await screen.findByText("No business yet");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await goto(user, "Invoices & estimates");
    expect(
      (screen.getByLabelText("Restart numbering every year") as HTMLInputElement).checked,
    ).toBe(true);
    expect((screen.getByLabelText("Thank-you message") as HTMLTextAreaElement).value).toBe(
      "Thank you for your business!",
    );
    expect((screen.getByLabelText("Payment terms (days)") as HTMLInputElement).value).toBe("30");
    await goto(user, "Profile");
    await user.type(screen.getByLabelText(/Business name/), "Acme");
    await goto(user, "Invoices & estimates");
    await user.clear(screen.getByLabelText("Default tax rate (%)"));
    await user.type(screen.getByLabelText("Default tax rate (%)"), "0.29");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await screen.findByText("Business saved.");
    expect((await listBusinesses(repos))[0].default_tax_rate_bp).toBe(29);
  });

  it("lists archived businesses created before render", async () => {
    await createBusiness(repos, { name: "Alpha" });
    await createBusiness(repos, { name: "Beta" });
    await archiveBusiness(repos, 2, true);
    renderSection();
    expect(await screen.findByRole("button", { name: "Beta (archived)" })).toBeTruthy();
  });
});

describe("BusinessSettingsSection extras", () => {
  async function open1(): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    await createBusiness(repos, { name: "Acme" });
    renderSection();
    await ready();
    return user;
  }
  const openTabFor = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
    const tabName = label.startsWith("Estimate")
      ? "Invoices & estimates"
      : label.includes("email")
        ? "Email"
        : "Late fees";
    const current = screen.getByRole("tab", { selected: true }).textContent ?? "";
    if (!current.startsWith(tabName)) await goto(user, new RegExp(`^${tabName}`));
  };
  async function setText(user: ReturnType<typeof userEvent.setup>, label: string, text: string) {
    await openTabFor(user, label);
    const el = screen.getByLabelText(label);
    await user.clear(el);
    if (text !== "") await user.type(el, text);
  }
  const save = (user: ReturnType<typeof userEvent.setup>) =>
    user.click(screen.getByRole("button", { name: "Save business" }));
  const stored = async () => (await listBusinesses(repos))[0];

  it("estimate valid days saves 45 and 0, and rejects 366, -3 and abc", async () => {
    const user = await open1();
    await setText(user, "Estimate valid for (days)", "45");
    await save(user);
    await screen.findByText("Business saved.");
    expect((await stored()).estimate_valid_days).toBe(45);

    await ready();
    await setText(user, "Estimate valid for (days)", "0");
    await save(user);
    await waitFor(async () => expect((await stored()).estimate_valid_days).toBe(0));
    await screen.findByText("Business saved.");

    for (const bad of ["366", "-3", "abc"]) {
      await ready();
      await setText(user, "Estimate valid for (days)", bad);
      await save(user);
      expect((await screen.findAllByText("Enter 0 to 365")).length).toBeGreaterThan(0);
      expect((await stored()).estimate_valid_days).toBe(0);
    }
  });

  it("estimate pattern previews the pinned year and rejects an invalid pattern", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2031, 4, 10, 12, 0, 0));
    try {
      const user = userEvent.setup({ advanceTimers: () => {} });
      await createBusiness(repos, { name: "Acme" });
      renderSection();
      await ready();
      await goto(user, "Invoices & estimates");
      expect(await screen.findByText(/Next estimate number: Q-20310001/)).toBeTruthy();
      await setText(user, "Estimate number pattern", "EST-");
      expect(screen.getByText("Number pattern must contain exactly one {SEQ} token")).toBeTruthy();
      await save(user);
      expect((await stored()).estimate_number_pattern).toBe("Q-{YYYY}{SEQ:4}");
    } finally {
      vi.useRealTimers();
    }
  });

  const editTemplate = async (user: ReturnType<typeof userEvent.setup>, kind: string) => {
    await openTabFor(user, `${kind} email`);
    await user.click(screen.getByRole("button", { name: `Edit ${kind.toLowerCase()} email` }));
    return screen.findByRole("dialog", { name: new RegExp(`${kind} email`, "i") });
  };
  const doneTemplate = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Done" }));

  it("email template blank saves NULL, previews the core default, resets, warns on unknown", async () => {
    const user = await open1();
    await goto(user, "Email");
    const list = screen.getByRole("table", { name: "Email templates" });
    expect(within(list).getByText(/Invoice \{number\} from \{business\}/)).toBeTruthy();
    expect(within(list).getAllByText("Default")).toHaveLength(3);
    const invoice = await editTemplate(user, "Invoice");
    expect(within(invoice).getByRole("button", { name: "{days_overdue}" })).toBeTruthy();
    await doneTemplate(user);
    await save(user);
    await waitFor(async () => {
      const row = await t.db.select<{ s: string | null; b: string | null; v: string | null }>(
        "SELECT invoice_email_subject AS s, invoice_email_body AS b FROM businesses",
      );
      expect(row[0].s).toBeNull();
      expect(row[0].b).toBeNull();
    });

    await ready();
    const reminder = await editTemplate(user, "Reminder");
    const subject = within(reminder).getByLabelText("Reminder email subject");
    await user.clear(subject);
    await user.type(subject, "Hi {{foo} re {{number}");
    expect(within(reminder).getByText(/Unknown placeholder: \{foo\}/)).toBeTruthy();
    await doneTemplate(user);
    expect(
      within(screen.getByRole("row", { name: "Reminder email" })).getByText("Customized"),
    ).toBeTruthy();
    await save(user);
    await waitFor(async () =>
      expect((await stored()).reminder_email_subject).toBe("Hi {foo} re {number}"),
    );

    await ready();
    const again = await editTemplate(user, "Reminder");
    await user.click(
      within(again).getByRole("button", { name: "Reset reminder email to default" }),
    );
    expect((within(again).getByLabelText("Reminder email subject") as HTMLInputElement).value).toBe(
      "",
    );
    await doneTemplate(user);
    await save(user);
    await waitFor(async () => expect((await stored()).reminder_email_subject).toBeNull());
  });

  it("opens a template on double-click and previews it filled with sample values", async () => {
    const user = await open1();
    await goto(user, "Email");
    await user.dblClick(screen.getByRole("row", { name: "Invoice email" }));
    const dialog = await screen.findByRole("dialog", { name: "Invoice email" });
    const preview = within(dialog).getByRole("region", { name: "Invoice email preview" });
    expect(within(preview).getByText("Invoice INV-0042 from Acme")).toBeTruthy();
    expect(preview.textContent).toContain("Hello Contoso Ltd,");

    // Placeholder buttons insert into the body, and the preview follows.
    await user.click(within(dialog).getByRole("button", { name: "{balance}" }));
    const body = within(dialog).getByLabelText("Invoice email body") as HTMLTextAreaElement;
    expect(body.value).toContain("{balance}");
    expect(preview.textContent).toContain("$450.00");

    await doneTemplate(user);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // Enter on a focused row opens it too.
    screen.getByRole("row", { name: "Estimate email" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "Estimate email" })).toBeTruthy();
  });

  it("late fee converts percent to bp, flat to cents, none to 0, and rejects bad input", async () => {
    const user = await open1();
    await goto(user, "Late fees");
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "percent");
    await setText(user, "Late fee value", "1.5");
    await save(user);
    let b = await stored();
    await waitFor(async () => {
      b = await stored();
      expect([b.late_fee_kind, b.late_fee_value]).toEqual(["percent", 150]);
    });

    await ready();
    await goto(user, "Late fees");
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "flat");
    await setText(user, "Late fee value", "25.00");
    await save(user);
    await waitFor(async () => {
      b = await stored();
      expect([b.late_fee_kind, b.late_fee_value]).toEqual(["flat", 2500]);
    });

    await ready();
    await goto(user, "Late fees");
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "percent");
    for (const bad of ["101", "1.234"]) {
      await setText(user, "Late fee value", bad);
      await save(user);
      expect(
        (await screen.findAllByText(/Enter a percentage from 0 to 100/)).length,
      ).toBeGreaterThan(0);
      expect((await stored()).late_fee_value).toBe(2500);
    }
    await setText(user, "Late fee value", "2");
    await setText(user, "Late fee after (days)", "-1");
    await save(user);
    expect((await screen.findAllByText("Enter 0 to 365")).length).toBeGreaterThan(0);
    expect((await stored()).late_fee_value).toBe(2500);

    await setText(user, "Late fee after (days)", "10");
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "none");
    expect(screen.queryByLabelText("Late fee value")).toBeNull();
    await save(user);
    await waitFor(async () => {
      b = await stored();
      expect([b.late_fee_kind, b.late_fee_value, b.late_fee_after_days]).toEqual(["none", 0, 10]);
    });
  });

  it("saving disables Save and the deposit combobox, and the notice follows the reload", async () => {
    const user = await open1();
    await goto(user, "Tax & accounts");
    await addAsset("Checking");
    const original = repos.businesses.updateBusiness.bind(repos.businesses);
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    repos.businesses.updateBusiness = async (id, f) => {
      await gate;
      return original(id, f);
    };
    const originalList = repos.businesses.listBusinesses.bind(repos.businesses);
    let releaseList: () => void = () => {};
    const listGate = new Promise<void>((r) => (releaseList = r));
    let listGated = false;
    let listCalled = false;
    repos.businesses.listBusinesses = async (...args) => {
      if (listGated) {
        listCalled = true;
        await listGate;
      }
      return originalList(...args);
    };
    await save(user);
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: /Save business/ }) as HTMLButtonElement).disabled,
      ).toBe(true),
    );
    expect(
      (screen.getByRole("combobox", { name: "Deposit accounts" }) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(screen.queryByText("Business saved.")).toBeNull();
    listGated = true;
    release();
    await waitFor(() => expect(listCalled).toBe(true));
    // The update has committed; the reload is still gated, so no success notice yet.
    expect(screen.queryByText("Business saved.")).toBeNull();
    releaseList();
    expect(await screen.findByText("Business saved.")).toBeTruthy();
  });
});

describe("CustomFieldsEditor", () => {
  function Harness({ initial }: { initial: NewCustomField[] }) {
    const [fields, setFields] = useState(initial);
    return (
      <>
        <CustomFieldsEditor owner={{ customer_id: 1 }} fields={fields} onChange={setFields} />
        <output aria-label="state">{JSON.stringify(fields)}</output>
      </>
    );
  }

  it("adds, edits, reorders and removes rows", async () => {
    const user = userEvent.setup();
    render(<Harness initial={[{ label: "A", value: "1", print_on_invoice: true }]} />);
    await user.click(screen.getByRole("button", { name: "Add custom field" }));
    await user.type(screen.getByLabelText("Custom field 2 label"), "B");
    await user.click(screen.getByRole("button", { name: "Move custom field 2 up" }));
    const state = () => JSON.parse(screen.getByLabelText("state").textContent ?? "[]");
    expect(state().map((f: NewCustomField) => f.label)).toEqual(["B", "A"]);
    expect(
      (screen.getByRole("button", { name: "Move custom field 1 up" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await user.click(screen.getByRole("button", { name: "Remove custom field 1" }));
    expect(state().map((f: NewCustomField) => f.label)).toEqual(["A"]);
  });
});
