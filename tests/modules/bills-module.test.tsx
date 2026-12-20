// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { formatLocalIsoDate, type Repositories } from "../../src/core";
import { billsModule } from "../../src/modules/bills";
import { pagesReadText } from "../../src/modules/bills/document-text";
import { BillsDueCard } from "../../src/modules/bills/BillsDueCard";
import { InsurancePage } from "../../src/modules/bills/InsurancePage";
import { validateModules } from "../../src/modules/registry";
import { PAGES } from "../../src/shell/pages";
import { openTestDb, type TestDb } from "../support/test-db";

const h = vi.hoisted(() => ({
  store: vi.fn(),
  open: vi.fn(),
  reveal: vi.fn(),
  rewrite: vi.fn(),
  remove: vi.fn(),
  unindexed: vi.fn(),
  indexInsurance: vi.fn(),
}));

vi.mock("../../src/bill-library", () => ({
  storeInsuranceDocument: h.store,
  openLibraryFile: h.open,
  revealLibraryFile: h.reveal,
  rewriteIndexes: h.rewrite,
  rewriteInsuranceIndex: h.rewrite,
  removeLibraryDocument: h.remove,
  findUnindexedLibraryFiles: h.unindexed,
  indexLibraryInsuranceFile: h.indexInsurance,
}));

let t: TestDb;
beforeEach(() => {
  t = openTestDb();
  h.store.mockReset();
  h.open.mockReset();
  h.reveal.mockReset();
  h.rewrite.mockReset().mockResolvedValue(undefined);
  // Removes the record as the real one does; the file side is covered by its own tests.
  h.remove.mockReset().mockImplementation(async (repos, _owner, doc: { id: number }) => {
    await repos.insurance.removeDocument(doc.id);
    return { fileDeleted: true };
  });
  h.unindexed.mockReset().mockResolvedValue([]);
  h.indexInsurance.mockReset().mockResolvedValue({ added: true, pagesUnread: 1 });
});
afterEach(() => {
  cleanup();
  t.close();
});

const dayOffset = (days: number): string => {
  const now = new Date();
  return formatLocalIsoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
};

async function seedBill(name: string, due: string, cents: number): Promise<void> {
  const payee = await t.repos.payees.insert({ name });
  const bill = await t.repos.bills.upsertBill(payee.id, due.slice(0, 7));
  await t.repos.bills.updateFields(bill.id, {
    amount_due_cents: cents,
    due_date: due,
    reviewed: true,
  });
}

describe("bills module", () => {
  it("is a valid always-active module with the Insurance page", async () => {
    const corePageIds = PAGES.map((p) => p.id);
    expect(() => validateModules([billsModule], corePageIds, [])).not.toThrow();
    expect(billsModule.id).toBe("bills");
    expect(billsModule.navGroup).toEqual({ label: "Bills & insurance", after: "Books" });
    expect(billsModule.pages.map((p) => [p.id, p.label])).toEqual([["insurance", "Insurance"]]);
    expect(await billsModule.isActive(t.repos)).toBe(true);
    expect(billsModule.settingsSections).toBeUndefined();
    expect(billsModule.registerActions).toBeUndefined();
    expect(billsModule.categorySettings).toBeUndefined();
    expect(billsModule.assistant?.toolPrefix).toBe("bills_prepare_");
  });

  it("words document reading text", () => {
    expect(pagesReadText({ page_count: null, pages_unread: 1 })).toBe("Text not read");
    expect(pagesReadText({ page_count: 5, pages_unread: 2 })).toBe("2 pages not read");
    expect(pagesReadText({ page_count: 3, pages_unread: 0 })).toBe("3 pages read");
  });
});

describe("Bills due card", () => {
  it("lists an overdue and a due-soon bill with text labels and opens the Bills page", async () => {
    await seedBill("Northwind Power", dayOffset(-3), 12345);
    await seedBill("Contoso Water", dayOffset(5), 5000);
    await seedBill("Far Away Gas", dayOffset(40), 7000);
    const onOpenPage = vi.fn();
    render(<BillsDueCard repos={t.repos} onOpenPage={onOpenPage} />);
    const list = await screen.findByRole("list", { name: "Bills due" });
    const rows = within(list).getAllByRole("button");
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("Northwind Power");
    expect(rows[0].textContent).toContain("Overdue");
    expect(rows[0].textContent).toContain("$123.45");
    expect(rows[0].textContent).toContain(dayOffset(-3));
    expect(rows[1].textContent).toContain("Contoso Water");
    expect(rows[1].textContent).not.toContain("Overdue");
    expect(screen.queryByText(/Far Away Gas/)).toBeNull();
    await userEvent.setup().click(rows[1]);
    expect(onOpenPage).toHaveBeenCalledWith("bills");
  });

  it("shows an empty state when there are no bills", async () => {
    render(<BillsDueCard repos={t.repos} />);
    expect(await screen.findByText(/No bills are overdue or due/)).toBeTruthy();
  });

  it("renders nothing, without throwing, when the repositories have no bills tables", () => {
    const partial = {} as unknown as Repositories;
    const { container } = render(<BillsDueCard repos={partial} />);
    expect(container.textContent).toBe("");
    const none = render(<BillsDueCard repos={undefined} />);
    expect(none.container.textContent).toBe("");
  });
});

describe("Insurance page", () => {
  const noop = (): void => {};
  const pageProps = (): Parameters<typeof InsurancePage>[0] => ({
    repos: t.repos,
    onOpenPage: noop,
    params: null,
    onModuleChanged: noop,
  });

  it("creates a policy, uploads two files with one failing, and searches the text", async () => {
    h.store.mockImplementation(
      async (
        repos: Repositories,
        input: { policyId: number; kind: "policy" | "other"; file: { name: string } },
      ) => {
        if (input.file.name === "broken.pdf") throw new Error("The file could not be copied.");
        const { document, added } = await repos.insurance.addDocument(input.policyId, {
          kind: input.kind,
          archived_path: `insurance/Fabrikam Mutual/Home/${input.file.name}`,
          sha256: "d".repeat(64),
          original_name: input.file.name,
          source: "upload",
          page_count: 4,
          pages_unread: 1,
          pages: [{ page_no: 3, text: "Hail damage to the roof is covered after the deductible." }],
        });
        return { document, added, pagesUnread: 1 };
      },
    );
    const user = userEvent.setup();
    render(<InsurancePage {...pageProps()} />);

    await user.click(await screen.findByRole("button", { name: "New policy" }));
    await user.type(screen.getByLabelText(/Insurer/), "Fabrikam Mutual");
    await user.type(screen.getByLabelText(/Policy label/), "Home");
    await user.type(screen.getByLabelText("Policy number"), "HP-998877");
    await user.click(screen.getByRole("button", { name: "Create policy" }));
    await screen.findByRole("heading", { name: "Fabrikam Mutual: Home" });

    const input = screen.getByLabelText("Files") as HTMLInputElement;
    await user.upload(input, [
      new File(["%PDF-1"], "broken.pdf", { type: "application/pdf" }),
      new File(["%PDF-2"], "declarations.pdf", { type: "application/pdf" }),
    ]);
    await user.click(screen.getByRole("button", { name: "Upload 2 files" }));

    expect(await screen.findByText("broken.pdf: The file could not be copied.")).toBeTruthy();
    const upload = screen.getByRole("region", { name: "Upload package" });
    await waitFor(() => expect(within(upload).getByText("1 page not read")).toBeTruthy());
    const docs = await screen.findByRole("region", { name: "Policy documents" });
    await waitFor(() => expect(within(docs).getByText("declarations.pdf")).toBeTruthy());
    expect(within(docs).getByText("1 page not read")).toBeTruthy();
    expect(h.store).toHaveBeenCalledTimes(2);
    expect(h.store.mock.calls[1][1].file.name).toBe("declarations.pdf");

    await user.type(screen.getByLabelText("Search this policy"), "hail roof");
    await user.click(screen.getByRole("button", { name: "Search" }));
    const hits = await screen.findByRole("list", { name: "Search results" });
    expect(hits.textContent).toContain("page 3");
    expect(hits.textContent).toContain("damage to the");
  });

  it("shows 'Text not read' for a document whose text could not be extracted", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Fabrikam Mutual",
      label: "Auto",
    });
    await t.repos.insurance.addDocument(policy.id, {
      kind: "policy",
      archived_path: "insurance/x/auto.pdf",
      sha256: "e".repeat(64),
      original_name: "auto.pdf",
      source: "upload",
      page_count: null,
      pages_unread: 1,
    });
    const user = userEvent.setup();
    render(<InsurancePage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Open Auto" }));
    const docs = await screen.findByRole("region", { name: "Policy documents" });
    await waitFor(() => expect(within(docs).getByText("Text not read")).toBeTruthy());
  });

  it("counts only the pages that were read in the policy summary", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Fabrikam Mutual",
      label: "Auto",
    });
    await t.repos.insurance.addDocument(policy.id, {
      kind: "policy",
      archived_path: "insurance/x/auto.pdf",
      sha256: "f".repeat(64),
      original_name: "auto.pdf",
      source: "upload",
      page_count: 4,
      pages_unread: 1,
    });
    render(<InsurancePage {...pageProps()} />);
    expect(await screen.findByText("3 pages read, 1 page not read")).toBeTruthy();
  });

  it("removes a document after confirmation, keeps the file and rewrites the index", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Fabrikam Mutual",
      label: "Auto",
    });
    await t.repos.insurance.addDocument(policy.id, {
      kind: "policy",
      archived_path: "insurance/x/auto.pdf",
      sha256: "e".repeat(64),
      original_name: "auto.pdf",
      source: "upload",
      page_count: 2,
    });
    const user = userEvent.setup();
    render(<InsurancePage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Open Auto" }));
    await user.click(await screen.findByRole("button", { name: "Delete auto.pdf" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete document" });
    expect(dialog.textContent).toMatch(/is deleted from the insurance folder too/);
    await user.click(within(dialog).getByRole("button", { name: "Delete document" }));
    await waitFor(async () => expect(await t.repos.insurance.listDocuments(policy.id)).toEqual([]));
    expect(h.remove).toHaveBeenCalledWith(
      expect.anything(),
      "insurance",
      expect.objectContaining({ archived_path: "insurance/x/auto.pdf" }),
    );
  });

  it("links and unlinks a premium bill", async () => {
    const payee = await t.repos.payees.insert({ name: "Fabrikam Premiums" });
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Fabrikam Mutual",
      label: "Home",
      payee_id: payee.id,
    });
    const year = Number(dayOffset(0).slice(0, 4));
    const bill = await t.repos.bills.upsertBill(payee.id, `${year}-02`);
    const user = userEvent.setup();
    render(<InsurancePage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Open Home" }));
    await user.click(await screen.findByRole("button", { name: `Link ${year}-02` }));
    await waitFor(async () =>
      expect((await t.repos.bills.getBill(bill.id))?.insurance_policy_id).toBe(policy.id),
    );
    await user.click(await screen.findByRole("button", { name: `Unlink ${year}-02` }));
    await waitFor(async () =>
      expect((await t.repos.bills.getBill(bill.id))?.insurance_policy_id).toBeNull(),
    );
  });

  it("offers unindexed insurance files for import into the policy", async () => {
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Fabrikam Mutual",
      label: "Home",
    });
    h.unindexed.mockResolvedValue([
      {
        area: "insurance",
        relativePath: "insurance/loose/extra.pdf",
        sha256: "f".repeat(64),
        absolutePath: "/invented/book/insurance/loose/extra.pdf",
        classification: null,
      },
      {
        area: "bills",
        relativePath: "bills/x/other.pdf",
        sha256: "9".repeat(64),
        absolutePath: "/invented/book/bills/x/other.pdf",
        classification: null,
      },
    ]);
    const user = userEvent.setup();
    render(<InsurancePage {...pageProps()} />);
    await user.click(await screen.findByRole("button", { name: "Open Home" }));
    expect(screen.queryByText("bills/x/other.pdf")).toBeNull();
    await user.click(
      await screen.findByRole("button", { name: "Import insurance/loose/extra.pdf" }),
    );
    await waitFor(() => expect(h.indexInsurance).toHaveBeenCalledTimes(1));
    const [, entry, target] = h.indexInsurance.mock.calls[0];
    expect(entry).toMatchObject({
      relativePath: "insurance/loose/extra.pdf",
      absolutePath: "/invented/book/insurance/loose/extra.pdf",
    });
    expect(target).toEqual({ policyId: policy.id, kind: "other" });
  });
});
