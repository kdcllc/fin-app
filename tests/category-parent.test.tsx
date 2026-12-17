// @vitest-environment jsdom
/** Putting a category inside another one from Manage Entities. Invented data. */
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createCategory,
  listCategoryPurposes,
  moveOrRenameCategory,
  setBusinessTaxLine,
} from "../src/core";
import { EntityManagementPage } from "../src/pages/EntityManagementPage";
import { addAccount, addBusiness, setRule } from "./support/entities-fixture";
import { openTestDb, type TestDb } from "./support/test-db";

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
});
afterEach(() => {
  cleanup();
  t.close();
});

async function seed() {
  const alpha = await addBusiness(t, "Alpha Works");
  const office = await addAccount(t, "Office Things", "EXPENSE");
  const paper = await addAccount(t, "Paper", "EXPENSE", office);
  const loose = await addAccount(t, "Loose Ends", "EXPENSE");
  await setRule(t, office, alpha);
  return { alpha, office, paper, loose };
}

const rowNamed = async (name: string) =>
  (await listCategoryPurposes(t.repos)).find((r) => r.name === name);

async function openCategories(user: UserEvent) {
  render(<EntityManagementPage repos={t.repos} />);
  await user.click(await screen.findByRole("tab", { name: "Categories" }));
}

async function edit(user: UserEvent, name: string) {
  await openCategories(user);
  await user.click(await screen.findByRole("option", { name }));
  await user.click(screen.getByRole("button", { name: `Edit ${name}` }));
  const dialog = await screen.findByRole("dialog", { name: "Edit category" });
  const purpose = await within(dialog).findByLabelText<HTMLSelectElement>("Purpose");
  const parent = within(dialog).getByLabelText<HTMLSelectElement>("Parent category");
  const save = async () => {
    await user.click(within(dialog).getByRole("button", { name: "Save category" }));
    await screen.findByText("Category updated.");
  };
  return { dialog, purpose, parent, save };
}

describe("the parent in the category form", () => {
  it("moves a category without a purpose into a business one, and says so first", async () => {
    const user = userEvent.setup();
    const { alpha, office } = await seed();
    const form = await edit(user, "Loose Ends");
    await user.selectOptions(form.parent, "Office Things");
    expect(
      within(form.dialog).getByText(/inside “Office Things” its purpose is Alpha Works/),
    ).toBeTruthy();
    await form.save();
    expect(await rowNamed("Loose Ends")).toMatchObject({
      parent_id: office,
      inherited: true,
      purpose: { kind: "business", business_id: alpha },
    });
  });

  it("shows the present parent, moves to the top level, and keeps a purpose of its own", async () => {
    const user = userEvent.setup();
    const { office, paper } = await seed();
    await setRule(t, paper, null);
    const form = await edit(user, "Paper");
    expect(form.parent.value).toBe(String(office));
    await user.selectOptions(form.parent, "None (top level)");
    await form.save();
    expect(await rowNamed("Paper")).toMatchObject({
      parent_id: null,
      inherited: false,
      purpose: { kind: "personal" },
    });
  });

  it("changes parent and purpose in one save", async () => {
    const user = userEvent.setup();
    const { office } = await seed();
    const form = await edit(user, "Loose Ends");
    await user.selectOptions(form.parent, "Office Things");
    await user.selectOptions(form.purpose, "Personal");
    await form.save();
    expect(await rowNamed("Loose Ends")).toMatchObject({
      parent_id: office,
      purpose: { kind: "personal" },
    });
  });

  it("never offers the category itself or its subcategories", async () => {
    const user = userEvent.setup();
    await seed();
    const form = await edit(user, "Office Things");
    const labels = [...form.parent.options].map((o) => o.textContent);
    expect(labels).toEqual(["None (top level)", "Loose Ends"]);
  });

  it("creates a subcategory that starts with its parent's purpose", async () => {
    const user = userEvent.setup();
    const { alpha, office } = await seed();
    await openCategories(user);
    await screen.findByRole("option", { name: "Loose Ends" });
    await user.click(screen.getByRole("button", { name: "New category" }));
    const dialog = await screen.findByRole("dialog", { name: "New category" });
    const purpose = await within(dialog).findByLabelText<HTMLSelectElement>("Purpose");
    await user.type(within(dialog).getByLabelText("Name"), "Staples");
    await user.selectOptions(within(dialog).getByLabelText("Parent category"), "Office Things");
    expect(purpose.value).toBe(`business:${alpha}`);
    await user.click(within(dialog).getByRole("button", { name: "Create category" }));
    await screen.findByText("Category created.");
    expect(await rowNamed("Staples")).toMatchObject({
      parent_id: office,
      purpose: { kind: "business", business_id: alpha },
    });
  });

  it("works without a business", async () => {
    const user = userEvent.setup();
    const home = await addAccount(t, "Home", "EXPENSE");
    await openCategories(user);
    await user.click(screen.getByRole("button", { name: "New category" }));
    const dialog = await screen.findByRole("dialog", { name: "New category" });
    await user.type(within(dialog).getByLabelText("Name"), "Garden");
    await user.selectOptions(within(dialog).getByLabelText("Parent category"), "Home");
    await user.click(within(dialog).getByRole("button", { name: "Create category" }));
    await screen.findByText("Category created.");
    expect((await t.repos.categories.list()).find((c) => c.name === "Garden")?.parent_id).toBe(
      home,
    );
  });
});

describe("tax lines that come from the parent", () => {
  it("warns before a move changes the line a category takes from its parent", async () => {
    const user = userEvent.setup();
    const { alpha, office, loose } = await seed();
    await setRule(t, loose, alpha);
    await setBusinessTaxLine(t.repos, alpha, office, "schedule_c.office");
    const form = await edit(user, "Loose Ends");
    await user.selectOptions(form.parent, "Office Things");
    expect(
      within(form.dialog).getByText(
        /Without a tax line of its own it uses its parent’s: line 18 · Office expense \(now none\)/,
      ),
    ).toBeTruthy();
    expect(
      within(form.dialog).getByRole("option", { name: /None \(uses its parent’s: line 18/ }),
    ).toBeTruthy();
    await form.save();
    expect((await rowNamed("Loose Ends"))?.tax_line?.line_key).toBe("schedule_c.office");
  });

  it("says which line a new subcategory takes", async () => {
    const user = userEvent.setup();
    const { alpha, office } = await seed();
    await setBusinessTaxLine(t.repos, alpha, office, "schedule_c.office");
    await openCategories(user);
    await screen.findByRole("option", { name: "Loose Ends" });
    await user.click(screen.getByRole("button", { name: "New category" }));
    const dialog = await screen.findByRole("dialog", { name: "New category" });
    await within(dialog).findByLabelText("Purpose");
    await user.selectOptions(within(dialog).getByLabelText("Parent category"), "Office Things");
    expect(
      within(dialog).getByText(/uses its parent’s: line 18 · Office expense\. Choose a line/),
    ).toBeTruthy();
  });

  it("says nothing when a category keeps a purpose of its own that differs from the parent's", async () => {
    const user = userEvent.setup();
    const { alpha, office, loose } = await seed();
    await setRule(t, loose, null);
    await setBusinessTaxLine(t.repos, alpha, office, "schedule_c.office");
    const form = await edit(user, "Loose Ends");
    await user.selectOptions(form.parent, "Office Things");
    expect(within(form.dialog).queryByText(/Without a tax line of its own/)).toBeNull();
    await form.save();
    expect(await rowNamed("Loose Ends")).toMatchObject({
      purpose: { kind: "personal" },
      tax_line: null,
    });
  });

  it("says nothing when a category with its own line moves", async () => {
    const user = userEvent.setup();
    const { alpha, office, loose } = await seed();
    await setRule(t, loose, alpha);
    await setBusinessTaxLine(t.repos, alpha, loose, "schedule_c.supplies");
    await setBusinessTaxLine(t.repos, alpha, office, "schedule_c.office");
    const form = await edit(user, "Loose Ends");
    await user.selectOptions(form.parent, "Office Things");
    expect(within(form.dialog).queryByText(/Without a tax line of its own/)).toBeNull();
  });
});

describe("rules in core", () => {
  it("refuses a loop, a closed parent and a name already used there, and writes nothing", async () => {
    const { office, paper, loose } = await seed();
    const before = await t.repos.categories.list({ includeArchived: true });
    const move = (id: number, name: string, parent_id: number) =>
      moveOrRenameCategory(t.repos, id, { name, parent_id });
    await expect(move(office, "Office Things", paper)).rejects.toThrow(/inside itself/);
    await expect(move(office, "Office Things", office)).rejects.toThrow(/inside itself/);
    await expect(move(loose, "paper", office)).rejects.toThrow(/already exists/);
    expect(await t.repos.categories.list({ includeArchived: true })).toEqual(before);
    await t.repos.categories.archive(loose);
    await expect(move(paper, "Paper", loose)).rejects.toThrow(/is closed/);
    await expect(
      createCategory(t.repos, {
        name: "Paper",
        parent_id: office,
        purpose: { kind: "personal" },
        taxLine: null,
      }),
    ).rejects.toThrow(/already exists/);
  });
});
