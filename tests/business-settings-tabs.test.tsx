// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  createBusiness,
  getBusiness,
  listBusinessAccounts,
  listBusinesses,
  setBusinessAccounts,
  setDepositAccounts,
  type Repositories,
} from "../src/core";
import { openTestDb, type TestDb } from "./support/test-db";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("../src/modules/business/invoice-files", () => ({ readLogoPng: vi.fn() }));

import { BusinessSettingsSection } from "../src/modules/business/BusinessSettingsSection";
import {
  DepositMatchingModulePage,
  BusinessSettingsModulePage,
} from "../src/modules/business/pages";
import type { ModulePageProps, PageParams } from "../src/modules/types";

/**
 * Business settings tabs: placement, one Save for all tabs, errors in hidden tabs, legal
 * structure and tax treatment, and the business accounts field. Real in-memory database.
 */

let t: TestDb;
let repos: Repositories;

async function addAccount(
  name: string,
  opts: { type?: "ASSET" | "LIABILITY"; subtype?: string | null; archived?: boolean } = {},
): Promise<number> {
  const type = opts.type ?? "ASSET";
  const root = await t.db.select<{ id: number }>("SELECT id FROM accounts WHERE system_role = ?", [
    type === "ASSET" ? "root_asset" : "root_liability",
  ]);
  const r = await t.db.execute(
    "INSERT INTO accounts (name, type, subtype, parent_id, placeholder, archived) VALUES (?, ?, ?, ?, 0, ?)",
    [
      name,
      type,
      opts.subtype === undefined ? "bank" : opts.subtype,
      root[0].id,
      opts.archived ? 1 : 0,
    ],
  );
  return r.lastInsertId;
}

async function ready(user: ReturnType<typeof userEvent.setup>) {
  const save = await screen.findByRole("button", { name: "Save business" });
  await waitFor(() => expect((save as HTMLButtonElement).disabled).toBe(false));
  return user;
}

const tab = (user: ReturnType<typeof userEvent.setup>, name: string | RegExp) =>
  user.click(screen.getByRole("tab", { name }));
const save = (user: ReturnType<typeof userEvent.setup>) =>
  user.click(screen.getByRole("button", { name: "Save business" }));

beforeEach(() => {
  t = openTestDb();
  repos = t.repos;
});

afterEach(() => {
  cleanup();
  t.close();
});

describe("business settings tabs", () => {
  it("lists the seven tabs with the business list above and a single Save below", async () => {
    await createBusiness(repos, { name: "Acme" });
    render(<BusinessSettingsSection repos={repos} />);
    await ready(userEvent.setup());
    const names = screen.getAllByRole("tab").map((el) => el.textContent);
    expect(names).toEqual([
      "Profile",
      "Tax & accounts",
      "Invoices & estimates",
      "Email",
      "Late fees",
      "Custom fields",
      "Categories",
    ]);
    const list = screen.getByRole("list", { name: "Businesses" });
    const tablist = screen.getByRole("tablist");
    expect(list.compareDocumentPosition(tablist) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Save business" })).toHaveLength(1);
    // Tax ID lives in Tax & accounts, not Profile.
    expect(screen.queryByLabelText("Tax ID")).toBeNull();
  });

  it("one Save writes values from three tabs and edits survive switching tabs", async () => {
    const acct = await addAccount("Op checking");
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);

    await user.type(screen.getByRole("textbox", { name: "Email" }), "bill@acme.test");
    await tab(user, "Tax & accounts");
    await user.selectOptions(screen.getByLabelText("Legal structure"), "partnership");
    await user.type(screen.getByLabelText("Tax ID"), "00-0000000");
    await user.click(screen.getByRole("combobox", { name: "Business accounts" }));
    await user.click(screen.getByRole("option", { name: "Op checking" }));
    await tab(user, "Late fees");
    await user.selectOptions(screen.getByLabelText("Late fee rule"), "flat");
    await user.type(screen.getByLabelText("Late fee value"), "12.50");

    // Back on the first tabs the edits are still there.
    await tab(user, "Profile");
    expect((screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement).value).toBe(
      "bill@acme.test",
    );
    await tab(user, "Tax & accounts");
    expect((screen.getByLabelText("Tax ID") as HTMLInputElement).value).toBe("00-0000000");

    await save(user);
    await screen.findByText("Business saved.");
    const saved = (await getBusiness(repos, b.id))!;
    expect(saved.email).toBe("bill@acme.test");
    expect([saved.legal_structure, saved.tax_treatment]).toEqual(["partnership", "form_1065"]);
    expect(saved.tax_id).toBe("00-0000000");
    expect([saved.late_fee_kind, saved.late_fee_value]).toEqual(["flat", 1250]);
    expect(await listBusinessAccounts(repos, b.id)).toEqual([acct]);
  });

  it("a save with an error in a hidden tab opens it, focuses the field and marks the tab in text", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);

    await tab(user, "Late fees");
    const days = screen.getByLabelText("Late fee after (days)");
    await user.clear(days);
    await user.type(days, "999");
    await tab(user, "Email");
    await save(user);

    const selected = screen.getByRole("tab", { selected: true });
    expect(selected.textContent).toBe("Late fees (has errors)");
    expect(document.activeElement).toBe(screen.getByLabelText("Late fee after (days)"));
    expect(screen.queryByText("Business saved.")).toBeNull();
    // Only the tab with the error is marked.
    expect(screen.getByRole("tab", { name: "Profile" })).toBeTruthy();
  });

  it("opens the first of several tabs with errors", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Late fees");
    await user.clear(screen.getByLabelText("Late fee after (days)"));
    await tab(user, "Invoices & estimates");
    await user.clear(screen.getByLabelText("Payment terms (days)"));
    await tab(user, "Profile");
    await save(user);
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Invoices & estimates (has errors)",
    );
    expect(screen.getByRole("tab", { name: "Late fees (has errors)" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Payment terms (days)"));
  });
});

describe("tax tab layout", () => {
  it("labels both account fields and hides the form line until a structure is chosen", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    expect(screen.getByText("Business accounts", { selector: "label" })).toBeTruthy();
    expect(screen.getByText("Deposit accounts", { selector: "label" })).toBeTruthy();
    expect(screen.queryByText(/Form filed/)).toBeNull();
    await user.selectOptions(screen.getByLabelText("Legal structure"), "partnership");
    expect(screen.getByText("Form filed: Form 1065")).toBeTruthy();
  });
});

describe("legal structure and tax treatment", () => {
  const cases: [string, string, string[], string][] = [
    [
      "sole_proprietor",
      "Sole proprietor (Schedule C)",
      ["Sole proprietor (Schedule C)"],
      "Form filed: Schedule C (Form 1040)",
    ],
    [
      "single_member_llc",
      "Sole proprietor (Schedule C)",
      ["Sole proprietor (Schedule C)", "S corporation (Form 1120-S)", "C corporation (Form 1120)"],
      "Form filed: Schedule C (Form 1040)",
    ],
    [
      "multi_member_llc",
      "Partnership (Form 1065)",
      ["Partnership (Form 1065)", "S corporation (Form 1120-S)", "C corporation (Form 1120)"],
      "Form filed: Form 1065",
    ],
    [
      "partnership",
      "Partnership (Form 1065)",
      ["Partnership (Form 1065)"],
      "Form filed: Form 1065",
    ],
    [
      "corporation",
      "C corporation (Form 1120)",
      ["C corporation (Form 1120)", "S corporation (Form 1120-S)"],
      "Form filed: Form 1120",
    ],
  ];

  it.each(cases)(
    "%s preselects the default treatment, offers only allowed ones and names the form",
    async (structure, selectedLabel, offered, line) => {
      await createBusiness(repos, { name: "Acme" });
      const user = userEvent.setup();
      render(<BusinessSettingsSection repos={repos} />);
      await ready(user);
      await tab(user, "Tax & accounts");
      expect(screen.getByText(/choose a legal structure to get the tax report/i)).toBeTruthy();
      expect((screen.getByLabelText("Taxed as") as HTMLSelectElement).disabled).toBe(true);

      await user.selectOptions(screen.getByLabelText("Legal structure"), structure);
      const taxed = screen.getByLabelText("Taxed as") as HTMLSelectElement;
      expect(taxed.options[taxed.selectedIndex].textContent).toBe(selectedLabel);
      expect([...taxed.options].map((o) => o.textContent)).toEqual(offered);
      expect(taxed.disabled).toBe(offered.length === 1);
      expect(screen.getByRole("status", { name: "Tax form" }).textContent).toBe(line);
      expect(screen.queryByText(/choose a legal structure to get the tax report/i)).toBeNull();
    },
  );

  it("shows the DBA and LLC guidance and saves a chosen non-default treatment", async () => {
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    expect(screen.getByText(/a DBA is a trade name/i).textContent).toMatch(
      /LLC can elect to be taxed as a corporation.*tax professional/,
    );
    await user.selectOptions(screen.getByLabelText("Legal structure"), "single_member_llc");
    await user.selectOptions(screen.getByLabelText("Taxed as"), "form_1120s");
    await save(user);
    await screen.findByText("Business saved.");
    const saved = (await getBusiness(repos, b.id))!;
    expect([saved.legal_structure, saved.tax_treatment]).toEqual([
      "single_member_llc",
      "form_1120s",
    ]);

    // Back to Not set clears both.
    await ready(user);
    await tab(user, "Tax & accounts");
    await user.selectOptions(screen.getByLabelText("Legal structure"), "");
    await save(user);
    await screen.findAllByText("Business saved.");
    await waitFor(async () => {
      const again = (await getBusiness(repos, b.id))!;
      expect([again.legal_structure, again.tax_treatment]).toEqual([null, null]);
    });
  });
});

describe("business accounts", () => {
  it("offers only open money accounts that no other business uses, and says so", async () => {
    const mine = await addAccount("Op checking");
    const theirs = await addAccount("Other checking");
    await addAccount("Old savings", { subtype: "savings", archived: true });
    await addAccount("Prepaid thing", { subtype: null });
    const visa = await addAccount("Visa card", {
      type: "LIABILITY",
      subtype: "credit_card",
    });
    await createBusiness(repos, { name: "Acme" });
    const other = await createBusiness(repos, { name: "Beta" });
    await setBusinessAccounts(repos, other.id, [theirs]);
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    expect(screen.getByText(/another business are not offered/i)).toBeTruthy();
    expect(screen.getByText(/counts as this business's expenses/i)).toBeTruthy();

    await user.click(screen.getByRole("combobox", { name: "Business accounts" }));
    const options = within(screen.getByRole("listbox", { name: "Business accounts options" }));
    const names = options.getAllByRole("option").map((o) => o.textContent);
    expect(names).toEqual(["Op checking", "Visa card"]);
    await user.click(options.getByRole("option", { name: "Visa card" }));
    await user.click(options.getByRole("option", { name: "Op checking" }));
    await save(user);
    await screen.findByText("Business saved.");
    expect((await listBusinessAccounts(repos, 1)).sort()).toEqual([mine, visa].sort());

    // Reload: chips show the saved accounts.
    await ready(user);
    await tab(user, "Tax & accounts");
    expect(screen.getByRole("button", { name: "Remove Op checking" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Visa card" })).toBeTruthy();
  });

  it("keeps a chosen account that was closed later and shows its name with (closed)", async () => {
    const closed = await addAccount("Retired checking");
    const b = await createBusiness(repos, { name: "Acme" });
    await setBusinessAccounts(repos, b.id, [closed]);
    await t.db.execute("UPDATE accounts SET archived = 1 WHERE id = ?", [closed]);
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    expect(screen.getByRole("button", { name: "Remove Retired checking (closed)" })).toBeTruthy();
    expect(screen.queryByText(String(closed))).toBeNull();

    await tab(user, "Profile");
    await user.type(screen.getByRole("textbox", { name: "Email" }), "x@acme.test");
    await save(user);
    await screen.findByText("Business saved.");
    expect(await listBusinessAccounts(repos, b.id)).toEqual([closed]);
  });

  it("shows a conflict from core next to the accounts field and opens that tab", async () => {
    const shared = await addAccount("Shared checking");
    const b = await createBusiness(repos, { name: "Acme" });
    await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    await user.click(screen.getByRole("combobox", { name: "Business accounts" }));
    await user.click(screen.getByRole("option", { name: "Shared checking" }));
    // Another business takes it after the form loaded.
    await repos.businessFinance.setBusinessAccounts(2, [shared]);
    await tab(user, "Profile");
    await save(user);

    const alert = await screen.findByText(/already used by the business "Beta"/);
    expect(alert).toBeTruthy();
    expect(screen.getByRole("tab", { selected: true }).textContent).toBe(
      "Tax & accounts (has errors)",
    );
    expect(document.activeElement).toBe(
      screen.getByRole("combobox", { name: "Business accounts" }),
    );
    expect(await listBusinessAccounts(repos, b.id)).toEqual([]);
  });
});

describe("creating a business", () => {
  it("works with legal structure Not set and no accounts", async () => {
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await screen.findByText("No business yet");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await user.type(screen.getByLabelText(/Business name/), "Fresh Co");
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await screen.findByText("Business saved.");
    const [created] = await listBusinesses(repos);
    expect(created.name).toBe("Fresh Co");
    expect([created.legal_structure, created.tax_treatment]).toEqual([null, null]);
    expect(await listBusinessAccounts(repos, created.id)).toEqual([]);
  });
});

const selectedTab = () => screen.getByRole("tab", { selected: true }).textContent;
const pick = async (user: ReturnType<typeof userEvent.setup>, field: string, option: string) => {
  await user.click(screen.getByRole("combobox", { name: field }));
  await user.click(
    within(screen.getByRole("listbox", { name: `${field} options` })).getByRole("option", {
      name: option,
    }),
  );
};

describe("tab, errors and conflicts after saving", () => {
  it("keeps the same tab open after a save, and Add business starts on Profile", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Late fees");
    await save(user);
    await screen.findByText("Business saved.");
    await ready(user);
    expect(selectedTab()).toBe("Late fees");
    await user.click(screen.getByRole("button", { name: "Add business" }));
    expect(selectedTab()).toBe("Profile");
  });

  it("shows the per-customer numbering guard on the pattern field and opens that tab", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Invoices & estimates");
    await user.click(screen.getByLabelText("Separate sequence per customer"));
    await tab(user, "Profile");
    await save(user);
    await ready(user);
    expect(screen.queryByText("Business saved.")).toBeNull();
    expect(selectedTab()).toBe("Invoices & estimates (has errors)");
    expect(document.activeElement).toBe(screen.getByLabelText("Invoice number pattern"));
    expect(screen.getByText(/needs \{CUST\} in the number pattern/)).toBeTruthy();
  });

  it("focuses the blank custom field label input, not the message", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Custom fields");
    await user.click(screen.getByRole("button", { name: "Add custom field" }));
    await tab(user, "Profile");
    await save(user);
    expect(document.activeElement).toBe(screen.getByLabelText("Custom field 1 label"));
  });

  it("a conflict for a new business creates nothing, keeps every field and names the account", async () => {
    const shared = await addAccount("Shared checking");
    await addAccount("Deposit bank");
    const beta = await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.click(screen.getByRole("button", { name: "Add business" }));
    await user.type(screen.getByLabelText(/Business name/), "Fresh Co");
    await tab(user, "Tax & accounts");
    await pick(user, "Business accounts", "Shared checking");
    await pick(user, "Deposit accounts", "Deposit bank");
    await repos.businessFinance.setBusinessAccounts(beta.id, [shared]);
    await tab(user, "Profile");
    await user.click(screen.getByRole("button", { name: "Create business" }));

    await screen.findByText(/Shared checking is already used by the business "Beta"/);
    expect(selectedTab()).toBe("Tax & accounts (has errors)");
    expect((await listBusinesses(repos)).map((b) => b.name)).toEqual(["Beta"]);
    expect(screen.getByRole("button", { name: "Remove Deposit bank" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Remove Shared checking" }));
    await user.click(screen.getByRole("button", { name: "Create business" }));
    await screen.findByText("Business saved.");
    expect((await listBusinesses(repos)).map((b) => b.name).sort()).toEqual(["Beta", "Fresh Co"]);
  });

  it("a conflict on edit writes nothing, and a second save after removing it writes everything once", async () => {
    const shared = await addAccount("Shared checking");
    const acme = await createBusiness(repos, { name: "Acme" });
    const beta = await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "new@acme.test");
    await tab(user, "Invoices & estimates");
    const next = screen.getByLabelText("Next invoice number");
    await user.clear(next);
    await user.type(next, "40");
    await tab(user, "Tax & accounts");
    await pick(user, "Business accounts", "Shared checking");
    await repos.businessFinance.setBusinessAccounts(beta.id, [shared]);
    await save(user);
    await screen.findByText(/already used by the business "Beta"/);
    expect((await getBusiness(repos, acme.id))!.email).toBeNull();

    await user.click(screen.getByRole("button", { name: "Remove Shared checking" }));
    await save(user);
    await screen.findByText("Business saved.");
    const saved = (await getBusiness(repos, acme.id))!;
    expect([saved.email, saved.next_seq]).toEqual(["new@acme.test", 40]);
  });

  it("shows a closed deposit account by name with (closed)", async () => {
    const closed = await addAccount("Retired checking");
    const b = await createBusiness(repos, { name: "Acme" });
    await setDepositAccounts(repos, b.id, [closed]);
    await t.db.execute("UPDATE accounts SET archived = 1 WHERE id = ?", [closed]);
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    expect(screen.getByRole("button", { name: "Remove Retired checking (closed)" })).toBeTruthy();
  });
});

describe("changing the legal structure keeps an allowed treatment", () => {
  it("keeps S corporation from a single-member LLC to a corporation, resets when not allowed", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    const taxed = () => screen.getByLabelText("Taxed as") as HTMLSelectElement;
    const shown = () => taxed().options[taxed().selectedIndex].textContent;
    await user.selectOptions(screen.getByLabelText("Legal structure"), "single_member_llc");
    await user.selectOptions(taxed(), "form_1120s");
    await user.selectOptions(screen.getByLabelText("Legal structure"), "corporation");
    expect(shown()).toBe("S corporation (Form 1120-S)");
    await user.selectOptions(screen.getByLabelText("Legal structure"), "partnership");
    expect(shown()).toBe("Partnership (Form 1065)");
    await user.selectOptions(screen.getByLabelText("Legal structure"), "");
    expect(shown()).toBe("Not set");
  });
});

describe("unsaved edits ask before they are lost", () => {
  async function dirtyAcmeWithBeta() {
    await createBusiness(repos, { name: "Acme" });
    await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "keep@acme.test");
    return user;
  }
  const actions: [string, string, () => HTMLElement][] = [
    ["switching business", "Beta", () => screen.getByRole("button", { name: /^Beta/ })],
    ["Add business", "Beta", () => screen.getByRole("button", { name: "Add business" })],
    ["Archive", "Beta", () => screen.getByRole("button", { name: "Archive" })],
  ];

  it.each(actions)("%s: Keep editing keeps the form, Discard continues", async (_n, _x, target) => {
    const user = await dirtyAcmeWithBeta();
    await user.click(target());
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect((screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement).value).toBe(
      "keep@acme.test",
    );
    expect((await listBusinesses(repos)).every((b) => !b.archived)).toBe(true);

    await user.click(target());
    await user.click(
      within(await screen.findByRole("dialog", { name: "Discard changes?" })).getByRole("button", {
        name: "Discard",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect((await getBusiness(repos, 1))!.email).toBeNull();
  });

  it("Make default asks too", async () => {
    await createBusiness(repos, { name: "Acme" });
    await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.click(screen.getByRole("button", { name: /^Beta/ }));
    await ready(user);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "b@beta.test");
    await user.click(screen.getByRole("button", { name: "Make default" }));
    const dialog = await screen.findByRole("dialog", { name: "Discard changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Keep editing" }));
    expect((await listBusinesses(repos)).find((b) => b.name === "Beta")!.is_default).toBe(false);
    await user.click(screen.getByRole("button", { name: "Make default" }));
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard" }),
    );
    await screen.findByText("Beta is now the default business.");
  });

  it("asks nothing when nothing changed, or right after a save", async () => {
    await createBusiness(repos, { name: "Acme" });
    await createBusiness(repos, { name: "Beta" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.click(screen.getByRole("button", { name: /^Beta/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await ready(user);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "b@beta.test");
    await save(user);
    await screen.findByText("Business saved.");
    await ready(user);
    await user.click(screen.getByRole("button", { name: /^Acme/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: /^Acme/ }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("discard confirmation edge cases", () => {
  it("Add business on a dirty new form: Discard empties it", async () => {
    await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.click(screen.getByRole("button", { name: "Add business" }));
    await user.type(screen.getByLabelText(/Business name/), "Typo");
    await user.click(screen.getByRole("button", { name: "Add business" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect((screen.getByLabelText(/Business name/) as HTMLInputElement).value).toBe("");
  });

  it("removing and re-adding a business account is not an edit", async () => {
    const first = await addAccount("Op checking");
    const second = await addAccount("Second checking");
    const biz = await createBusiness(repos, { name: "Acme" });
    await createBusiness(repos, { name: "Beta" });
    await setBusinessAccounts(repos, biz.id, [first, second]);
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await tab(user, "Tax & accounts");
    await user.click(screen.getByRole("button", { name: "Remove Op checking" }));
    await pick(user, "Business accounts", "Op checking");
    await user.click(screen.getByRole("button", { name: /^Beta/ }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("business settings focus", () => {
  const selectedTab = () =>
    screen.getAllByRole("tab").find((el) => el.getAttribute("aria-selected") === "true")
      ?.textContent;
  const pressed = () =>
    screen
      .getAllByRole("button", { pressed: true })
      .map((el) => el.textContent)
      .join("|");

  it("opens the named business on the named tab; unknown values open as before", async () => {
    await createBusiness(repos, { name: "First Shop" });
    const second = await createBusiness(repos, { name: "Second Shop" });
    render(<BusinessSettingsSection repos={repos} focus={{ businessId: second.id, tab: "tax" }} />);
    await ready(userEvent.setup());
    expect(pressed()).toBe("Second Shop");
    expect(selectedTab()).toBe("Tax & accounts");
    cleanup();
    render(<BusinessSettingsSection repos={repos} focus={{ businessId: 9999, tab: "tax" }} />);
    await ready(userEvent.setup());
    expect(selectedTab()).toBe("Profile");
    cleanup();
    render(
      <BusinessSettingsSection repos={repos} focus={{ businessId: second.id, tab: "nope" }} />,
    );
    await ready(userEvent.setup());
    expect(selectedTab()).toBe("Profile");
  });

  it("a later focus waits for the discard question when the form has unsaved edits", async () => {
    await createBusiness(repos, { name: "First Shop" });
    const second = await createBusiness(repos, { name: "Second Shop" });
    const user = userEvent.setup();
    const view = render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "x@shop.test");
    view.rerender(
      <BusinessSettingsSection repos={repos} focus={{ businessId: second.id, tab: "tax" }} />,
    );
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(selectedTab()).toBe("Tax & accounts"));
    expect(pressed()).toBe("Second Shop");
  });

  it("Deposits & Matching opens Business settings for the chosen business, on Tax & accounts", async () => {
    const first = await createBusiness(repos, { name: "First Shop" });
    const second = await createBusiness(repos, { name: "Second Shop" });
    await setDepositAccounts(repos, first.id, []);
    await setDepositAccounts(repos, second.id, []);
    function Shell() {
      const [page, setPage] = useState<{ id: string; params: PageParams | null }>({
        id: "deposit-matching",
        params: null,
      });
      const props: ModulePageProps = {
        repos,
        onOpenPage: (id, params) => setPage({ id, params: params ?? null }),
        params: page.params,
        onModuleChanged: () => {},
      };
      return page.id === "deposit-matching" ? (
        <DepositMatchingModulePage {...props} />
      ) : (
        <BusinessSettingsModulePage {...props} />
      );
    }
    const user = userEvent.setup();
    render(<Shell />);
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Business" }),
      "Second Shop",
    );
    await user.click(await screen.findByRole("button", { name: "Open Business settings" }));
    await ready(user);
    expect(pressed()).toBe("Second Shop");
    expect(selectedTab()).toBe("Tax & accounts");
  });
});

describe("Categories tab inside the editor", () => {
  async function expense(name: string) {
    const root = await t.db.select<{ id: number }>(
      "SELECT id FROM accounts WHERE system_role = 'root_expense'",
    );
    return (
      await repos.ledger.insertAccount({
        name,
        type: "EXPENSE",
        subtype: null,
        parent_id: root[0].id,
      })
    ).id;
  }

  it("saves at once, keeps unsaved edits, and Enter in the search does not save the business", async () => {
    const groceries = await expense("Groceries");
    const b = await createBusiness(repos, { name: "Acme" });
    const user = userEvent.setup();
    render(<BusinessSettingsSection repos={repos} />);
    await ready(user);
    await user.type(screen.getByRole("textbox", { name: "Email" }), "bill@acme.test");
    await tab(user, "Categories");
    await user.type(screen.getByRole("searchbox", { name: "Search categories" }), "gro{Enter}");
    expect((await getBusiness(repos, b.id))?.email).toBeNull();
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Business setting for Groceries" }),
      "Always Acme",
    );
    await waitFor(async () =>
      expect(
        (await repos.businessFinance.listCategoryRules()).find((r) => r.account_id === groceries)
          ?.business_id,
      ).toBe(b.id),
    );
    // The business itself was not saved, and the typed email is still in the form.
    expect((await getBusiness(repos, b.id))?.email).toBeNull();
    await tab(user, "Profile");
    expect((screen.getByRole("textbox", { name: "Email" }) as HTMLInputElement).value).toBe(
      "bill@acme.test",
    );
  });

  it("is not offered while a new business is being created", async () => {
    render(<BusinessSettingsSection repos={repos} />);
    await user_addBusiness();
    expect(screen.queryByRole("tab", { name: "Categories" })).toBeNull();
  });
});

async function user_addBusiness() {
  const user = userEvent.setup();
  const add = (await screen.findAllByRole("button", { name: /Add business|Create business/ }))[0];
  await user.click(add);
  await screen.findByRole("tablist");
}
