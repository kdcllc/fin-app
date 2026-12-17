// @vitest-environment jsdom
/** Changing a category's purpose must not lose its tax line without a replacement or a warning. */
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  carryTaxLine,
  listCategoryPurposes,
  setBusinessTaxLine,
  updateBusiness,
} from "../src/core";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { addAccount, addBusiness, addTxn, setRule, YEAR } from "./support/entities-fixture";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

async function mapTo(accountId: number, code: string) {
  const line = (await t.repos.taxLines.list()).find((l) => l.code === code);
  await t.repos.taxLines.setAccountTaxLine(accountId, line?.id ?? null);
}

async function storedCode(accountId: number) {
  const mapping = (await t.repos.taxLines.listMappings()).find((m) => m.accountId === accountId);
  const lines = await t.repos.taxLines.list({ includeArchived: true });
  return lines.find((l) => l.id === mapping?.taxLineId)?.code ?? null;
}

const rowOf = async (id: number) =>
  (await listCategoryPurposes(t.repos)).find((r) => r.account_id === id);

async function seed() {
  const partnership = await addBusiness(t, "Alpha Works");
  await updateBusiness(t.repos, partnership, {
    legal_structure: "partnership",
    tax_treatment: "form_1065",
  });
  const noForm = await addBusiness(t, "Beta Works", false);
  const bank = await addAccount(t, "Main Checking", "ASSET");
  const fixes = await addAccount(t, "Shop Fixes", "EXPENSE");
  await mapTo(fixes, "SCH_C_REPAIRS");
  await addTxn(t, `${YEAR}-02-01`, fixes, bank, 1250);
  return { partnership, noForm, fixes };
}

async function openForm(user: UserEvent) {
  render(<EntityManagementPage repos={t.repos} />);
  await user.click(await screen.findByRole("tab", { name: "Categories" }));
  await user.click(await screen.findByRole("option", { name: "Shop Fixes" }));
  await user.click(screen.getByRole("button", { name: "Edit Shop Fixes" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit category" });
  return {
    dialog,
    purpose: await within(dialog).findByLabelText<HTMLSelectElement>("Purpose"),
    line: () => within(dialog).queryByLabelText<HTMLSelectElement>("Tax line"),
    save: async () => {
      await user.click(within(dialog).getByRole("button", { name: "Save category" }));
      await screen.findByText("Category updated.");
    },
  };
}

describe("changing the purpose in the category form", () => {
  it("carries a Schedule C line to the same line of the business's own form", async () => {
    const user = userEvent.setup();
    const { partnership, fixes } = await seed();
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Alpha Works");
    expect(form.line()?.value).toBe("form_1065.repairs");
    expect(within(form.dialog).queryByText(/removes its tax line/)).toBeNull();
    await form.save();
    const row = await rowOf(fixes);
    expect(row?.purpose).toEqual({ kind: "business", business_id: partnership });
    expect(row?.tax_line?.line_key).toBe("form_1065.repairs");
  });

  it("gives the line back when the first purpose is chosen again", async () => {
    const user = userEvent.setup();
    const { partnership, fixes } = await seed();
    await setRule(t, fixes, partnership);
    const form = await openForm(user);
    const before = form.line()?.value;
    expect(before).toBe("form_1065.repairs");
    await user.selectOptions(form.purpose, "Personal");
    expect(form.line()?.value).toBe("");
    expect(within(form.dialog).getByText(/removes its tax line/)).toBeTruthy();
    await user.selectOptions(form.purpose, "Alpha Works");
    expect(form.line()?.value).toBe(before);
  });

  it("keeps the stored line when the business has no tax form yet", async () => {
    const user = userEvent.setup();
    const { noForm, fixes } = await seed();
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Beta Works");
    expect(within(form.dialog).getByText(/has no tax form set/)).toBeTruthy();
    expect(within(form.dialog).queryByText(/removes its tax line/)).toBeNull();
    await form.save();
    expect((await rowOf(fixes))?.purpose).toEqual({ kind: "business", business_id: noForm });
    expect(await storedCode(fixes)).toBe("SCH_C_REPAIRS");
  });

  it("carries a line kept under a business without a form to the next business", async () => {
    const user = userEvent.setup();
    const { noForm, fixes } = await seed();
    await setRule(t, fixes, noForm);
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Alpha Works");
    expect(form.line()?.value).toBe("form_1065.repairs");
  });

  it("warns before a line kept under a business without a form is removed", async () => {
    const user = userEvent.setup();
    const { noForm, fixes } = await seed();
    await setRule(t, fixes, noForm);
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Personal");
    expect(within(form.dialog).getByText(/removes its tax line \(line 21 · /)).toBeTruthy();
  });

  it("prefers the line already stored for the chosen business over the carried one", async () => {
    const user = userEvent.setup();
    const { partnership, fixes } = await seed();
    await setBusinessTaxLine(t.repos, partnership, fixes, "form_1065.salaries");
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Alpha Works");
    expect(form.line()?.value).toBe("form_1065.salaries");
    await form.save();
    expect((await rowOf(fixes))?.tax_line?.line_key).toBe("form_1065.salaries");
  });

  it("gives back a personal line that was hidden under a business", async () => {
    const user = userEvent.setup();
    const { partnership, fixes } = await seed();
    await mapTo(fixes, "SCH_A_MEDICAL");
    await setRule(t, fixes, partnership);
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Personal");
    expect(form.line()?.value).toBe("SCH_A_MEDICAL");
  });

  it("says where meals go on a form without that line, and keeps knowing they are meals", async () => {
    const user = userEvent.setup();
    const { fixes } = await seed();
    await mapTo(fixes, "SCH_C_MEALS");
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Alpha Works");
    expect(form.line()?.value).toBe("form_1065.other_deductions");
    expect(
      within(form.dialog).getByText(
        /Form 1065 has no separate line for “.*meals.*” \(Schedule C line 24b\), so it goes on line 21, Other deductions\./i,
      ),
    ).toBeTruthy();
    await form.save();
    expect((await rowOf(fixes))?.tax_line?.line_key).toBe("form_1065.other_deductions");
    expect(await storedCode(fixes)).toBe("SCH_C_MEALS");
  });

  it("names a stored line that goes although another line is shown", async () => {
    const user = userEvent.setup();
    const { partnership, fixes } = await seed();
    await mapTo(fixes, "SCH_A_MEDICAL");
    await setRule(t, fixes, partnership);
    await setBusinessTaxLine(t.repos, partnership, fixes, "form_1065.repairs");
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Personal");
    expect(form.line()?.value).toBe("SCH_A_MEDICAL");
    expect(
      within(form.dialog).getByText(/Saving also removes its tax line \(line 11 · Repairs/),
    ).toBeTruthy();
  });

  it("still removes the line when None is chosen", async () => {
    const user = userEvent.setup();
    const { fixes } = await seed();
    const form = await openForm(user);
    await user.selectOptions(form.purpose, "Alpha Works");
    await user.selectOptions(form.line() as HTMLSelectElement, "");
    expect(within(form.dialog).getByText(/removes its tax line/)).toBeTruthy();
    await form.save();
    expect(await storedCode(fixes)).toBeNull();
    expect((await rowOf(fixes))?.tax_line).toBeNull();
  });
});

describe("carryTaxLine", () => {
  it.each([
    ["a code with its own line", { line_key: null, code: "SCH_C_REPAIRS" }, "form_1065.repairs"],
    [
      "a code without its own line goes to other deductions",
      { line_key: null, code: "SCH_C_OFFICE" },
      "form_1065.other_deductions",
    ],
    ["the same form", { line_key: "form_1065.rent", code: null }, "form_1065.rent"],
    ["another form", { line_key: "schedule_c.repairs", code: null }, "form_1065.repairs"],
    ["a personal line", { line_key: null, code: "NOT_A_BUSINESS_LINE" }, null],
    ["an unknown line", { line_key: "form_1065.nothing", code: null }, null],
  ])("%s", (_name, line, expected) => {
    expect(carryTaxLine(line, "form_1065", 2026)).toBe(expected);
  });

  it("returns nothing for a catch-all line whose meaning is unknown on another form", () => {
    const line = { line_key: "form_1065.other_deductions", code: null };
    expect(carryTaxLine(line, "schedule_c", 2026)).toBeNull();
  });
});
