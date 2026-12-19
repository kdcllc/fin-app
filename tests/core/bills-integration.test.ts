import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

import {
  buildBillsIndexCsv,
  createRepositories,
  suggestBillMatches,
  type AgentToolContext,
} from "../../src/core";
import { createBillToolCatalog } from "../../src/core/agent-bill-tools";
import {
  findUnindexedLibraryFiles,
  indexLibraryBillFile,
  indexLibraryInsuranceFile,
  rewriteIndexes,
  scanBackfillSource,
  storeBillDocument,
  storeInsuranceDocument,
} from "../../src/bill-library";
import { createFakeLibrary, type FakeFile, type FakeLibrary } from "../fixtures/bills/fake-library";
import { openTestDb, type TestDb } from "../support/test-db";
import { addAccount, addTxn } from "../support/entities-fixture";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/bills");
interface TreeEntry {
  segments: string[];
  sha256: string;
  pages: string[];
  skippedReason?: "symlink" | "unreadable" | "too_deep" | "system";
}
const tree = JSON.parse(readFileSync(join(FIXTURES, "backfill-tree.json"), "utf8")) as {
  root: string;
  entries: TreeEntry[];
};
const insuranceFixture = JSON.parse(
  readFileSync(join(FIXTURES, "insurance-docs.json"), "utf8"),
) as {
  insurer: string;
  label: string;
  policyNumber: string;
  termStart: string;
  termEnd: string;
  documents: Array<{
    kind: "policy" | "declarations";
    name: string;
    sha256: string;
    pages: string[];
  }>;
};

let t: TestDb;
let lib: FakeLibrary;

beforeEach(() => {
  t = openTestDb();
  lib = createFakeLibrary();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd, args) => lib.handle(cmd, args));
});
afterEach(() => t.close());

function loadBackfillTree(): void {
  for (const e of tree.entries) {
    const absolutePath = `${tree.root}/${e.segments.join("/")}`;
    lib.sources.set(absolutePath, { sha256: e.sha256, pages: e.pages });
    lib.sourceEntries.push({
      relativeSegments: e.segments,
      absolutePath,
      size: 100,
      ...(e.skippedReason === undefined ? {} : { skippedReason: e.skippedReason }),
    });
  }
}

/** Import every recognised entry the way the backfill wizard does (payees looked up by label). */
async function importRecognised(scan: Awaited<ReturnType<typeof scanBackfillSource>>) {
  const payees = new Map<string, number>();
  const results: Array<{ added: boolean }> = [];
  for (const { entry, classification } of scan.recognised) {
    let id = payees.get(classification.payeeLabel);
    if (id === undefined) {
      const existing = (await t.repos.payees.list()).find(
        (p) => p.name === classification.payeeLabel,
      );
      id = existing?.id ?? (await t.repos.payees.insert({ name: classification.payeeLabel })).id;
      payees.set(classification.payeeLabel, id);
    }
    results.push(
      await storeBillDocument(t.repos, {
        payeeId: id,
        period: `${classification.year}-${String(classification.month).padStart(2, "0")}`,
        kind: classification.kind,
        source: "backfill",
        file: { path: entry.absolutePath },
      }),
    );
  }
  return results;
}

describe("backfill of an invented 20-entry tree", () => {
  it("classifies every entry exactly once: nothing is dropped", async () => {
    loadBackfillTree();
    expect(tree.entries).toHaveLength(20);
    const scan = await scanBackfillSource(tree.root);

    expect(scan.recognised.length + scan.unrecognised.length + scan.skipped.length).toBe(20);
    expect(scan.recognised).toHaveLength(10);
    expect(scan.unrecognised).toHaveLength(6);
    expect(scan.skipped).toHaveLength(4);
    // every input path is accounted for in exactly one bucket
    const seen = [
      ...scan.recognised.map((r) => r.entry.absolutePath),
      ...scan.unrecognised.map((r) => r.entry.absolutePath),
      ...scan.skipped.map((e) => e.absolutePath),
    ].sort();
    expect(seen).toEqual([...lib.sourceEntries.map((e) => e.absolutePath)].sort());
    expect(new Set(seen).size).toBe(20);
  });

  it("recognises misspelled, differently cased and year-first names and tells why others are not", async () => {
    loadBackfillTree();
    const scan = await scanBackfillSource(tree.root);
    const byName = (n: string) =>
      scan.recognised.find((r) => r.entry.relativeSegments.at(-1) === n)?.classification;
    expect(byName("03-2026-statment.pdf")).toMatchObject({
      kind: "statement",
      month: 3,
      year: 2026,
    });
    expect(byName("04-2026-Statement.PDF")).toMatchObject({
      kind: "statement",
      month: 4,
      ext: "pdf",
    });
    expect(byName("2026-04-statement.pdf")).toMatchObject({ month: 4, year: 2026 });
    expect(byName("05_2026_payment.pdf")).toMatchObject({ kind: "payment", month: 5 });
    const reasons = scan.unrecognised.map((u) => u.classification.reason).sort();
    expect(reasons).toEqual([
      "extra_nesting",
      "invalid_month",
      "no_month",
      "too_shallow",
      "unknown_kind",
      "year_mismatch",
    ]);
    expect(scan.skipped.map((s) => s.skippedReason).sort()).toEqual([
      "symlink",
      "system",
      "system",
      "unreadable",
    ]);
  });

  it("imports recognised files as bills and documents, and a second run adds nothing", async () => {
    loadBackfillTree();
    const scan = await scanBackfillSource(tree.root);
    const first = await importRecognised(scan);
    expect(first.every((r) => r.added)).toBe(true);

    const bills = (await t.repos.bills.listForYear(2026)).concat(
      await t.repos.bills.listForYear(2025),
    );
    expect(bills).toHaveLength(9);
    const docs = bills.flatMap((b) => b.documents);
    expect(docs).toHaveLength(10);
    expect(docs.every((d) => d.source === "backfill")).toBe(true);
    const march = bills.find((b) => b.payee_name === "Northwind Power" && b.period === "2026-03");
    expect(march?.documents.map((d) => d.archived_path)).toEqual([
      "bills/Northwind Power/2026/03-2026-statement.pdf",
    ]);
    // the multi-page statement was read page by page
    const feb = bills.find((b) => b.payee_name === "Northwind Power" && b.period === "2026-02");
    const febStatement = feb?.documents.find((d) => d.kind === "statement");
    expect(febStatement?.page_count).toBe(2);
    expect(await t.repos.bills.listPages("bill", febStatement?.id ?? -1)).toHaveLength(2);

    const second = await importRecognised(scan);
    expect(second.every((r) => !r.added)).toBe(true);
    const after = (await t.repos.bills.listForYear(2026)).concat(
      await t.repos.bills.listForYear(2025),
    );
    expect(after.flatMap((b) => b.documents)).toHaveLength(10);
    expect((await t.repos.bills.listIndexedPaths()).length).toBe(10);
  });

  it("indexRows and the written index.csv list every imported document exactly once", async () => {
    loadBackfillTree();
    const scan = await scanBackfillSource(tree.root);
    await importRecognised(scan);

    const rows = await t.repos.bills.indexRows();
    expect(rows).toHaveLength(10);
    const csv = buildBillsIndexCsv(rows);
    const lines = csv.split("\r\n").filter((l) => l !== "");
    expect(lines).toHaveLength(11);
    const pathColumn = lines.slice(1).map((l) => l.split(",")[3]);
    expect(new Set(pathColumn).size).toBe(10);
    expect([...pathColumn].sort()).toEqual([...(await t.repos.bills.listIndexedPaths())].sort());

    // the file the app wrote after the last import is the same index
    await rewriteIndexes(t.repos);
    const written = lib.indexWrites.filter((w) => w.area === "bills").at(-1);
    expect(written?.csvText).toBe(csv);
  });

  it("a scanned page with no readable text is counted as unread, not dropped", async () => {
    loadBackfillTree();
    const scan = await scanBackfillSource(tree.root);
    await importRecognised(scan);
    const may = (await t.repos.bills.listForYear(2026)).find(
      (b) => b.payee_name === "Northwind Power" && b.period === "2026-05",
    );
    const doc = may?.documents[0];
    expect(doc?.page_count).toBe(2);
    expect(doc?.pages_unread).toBe(1);
    expect(await t.repos.bills.listPages("bill", doc?.id ?? -1)).toHaveLength(1);
  });
});

describe("matching a ledger to bills", () => {
  async function seed() {
    const power = await t.repos.payees.insert({ name: "Northwind Power" });
    const water = await t.repos.payees.insert({ name: "Lakeside Water" });
    const powerBill = await t.repos.bills.upsertBill(power.id, "2026-03");
    await t.repos.bills.updateFields(powerBill.id, {
      amount_due_cents: 12345,
      due_date: "2026-03-20",
      reviewed: true,
    });
    const waterBill = await t.repos.bills.upsertBill(water.id, "2026-03");
    await t.repos.bills.updateFields(waterBill.id, {
      amount_due_cents: 5000,
      due_date: "2026-03-25",
      reviewed: true,
    });
    const checking = await addAccount(t, "Checking", "ASSET");
    const utilities = await addAccount(t, "Utilities", "EXPENSE");
    const powerTxn = await addTxn(t, "2026-03-18", utilities, checking, 12345, power.id);
    const waterTxn = await addTxn(t, "2026-03-24", utilities, checking, 5200, water.id);
    await addTxn(t, "2026-03-05", utilities, checking, 777, null);
    return { powerBill, waterBill, powerTxn, waterTxn };
  }

  /** Read everything the matcher needs through the repositories (a "reload"). */
  async function suggest() {
    const repos = createRepositories(t.db);
    const bills = await repos.bills.listBillsForMatching();
    const txns = await repos.bills.listCandidateTransactions({
      from: "2026-01-01",
      to: "2026-12-31",
    });
    return suggestBillMatches(
      bills,
      txns,
      await repos.bills.listIgnores(),
      await repos.bills.listLinks(),
    );
  }

  it("accepting the high suggestion links the payment and the bill becomes paid", async () => {
    const { powerBill, waterBill, powerTxn, waterTxn } = await seed();
    const results = await suggest();
    const power = results.find((r) => r.bill_id === powerBill.id)?.suggestions;
    expect(power).toEqual([
      expect.objectContaining({
        transaction_id: powerTxn,
        confidence: "high",
        amount_cents: 12345,
      }),
    ]);
    const water = results.find((r) => r.bill_id === waterBill.id)?.suggestions;
    expect(water).toEqual([
      expect.objectContaining({ transaction_id: waterTxn, confidence: "low", amount_cents: 5200 }),
    ]);

    const before = await t.repos.bills.getStatusForYear(2026, "2026-03-10");
    expect(before.map((s) => s.status)).toEqual(["due", "due"]);
    await t.repos.bills.linkPayment(powerBill.id, powerTxn, 12345, "match");

    const after = await t.repos.bills.getStatusForYear(2026, "2026-03-10");
    const row = after.find((s) => s.bill_id === powerBill.id);
    expect(row).toMatchObject({ status: "paid", paidCents: 12345, amountDueCents: 12345 });
    expect(after.find((s) => s.bill_id === waterBill.id)?.status).toBe("due");
    // a paid bill is no longer matched, and its transaction is not offered to another bill
    const again = await suggest();
    expect(again.map((r) => r.bill_id)).toEqual([waterBill.id]);
    expect(again[0].suggestions.map((s) => s.transaction_id)).toEqual([waterTxn]);
  });

  it("a rejected low suggestion is remembered and not suggested again after a reload", async () => {
    const { waterBill, waterTxn } = await seed();
    const first = await suggest();
    expect(first.find((r) => r.bill_id === waterBill.id)?.suggestions[0]?.transaction_id).toBe(
      waterTxn,
    );

    await t.repos.bills.ignoreMatch(waterBill.id, waterTxn);

    const reloaded = await suggest();
    expect(reloaded.find((r) => r.bill_id === waterBill.id)?.suggestions).toEqual([]);
    expect(await createRepositories(t.db).bills.listLinks()).toEqual([]);
  });

  it("deleting the paid transaction removes the link and the bill is due or overdue again", async () => {
    const { powerBill, powerTxn } = await seed();
    await t.repos.bills.linkPayment(powerBill.id, powerTxn, 12345, "match");
    expect(await t.repos.bills.listLinks()).toHaveLength(1);

    expect(await t.repos.ledger.deleteTransaction(powerTxn)).toBe(true);

    expect(await t.repos.bills.listLinks()).toEqual([]);
    const early = (await t.repos.bills.getStatusForYear(2026, "2026-03-10")).find(
      (s) => s.bill_id === powerBill.id,
    );
    expect(early).toMatchObject({ status: "due", paidCents: 0 });
    const late = (await t.repos.bills.getStatusForYear(2026, "2026-04-30")).find(
      (s) => s.bill_id === powerBill.id,
    );
    expect(late?.status).toBe("overdue");
    expect((await t.repos.bills.listOverdue("2026-04-30")).map((b) => b.bill_id)).toContain(
      powerBill.id,
    );
  });
});

describe("insurance documents, search and the chat tools", () => {
  function ctx(): AgentToolContext {
    return { repos: t.repos, today: "2026-03-15", sqlTool: null };
  }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const found = createBillToolCatalog().find((x) => x.spec.name === name);
    if (found === undefined) throw new Error(`no tool ${name}`);
    const result = await found.run(args, ctx());
    if (!result.ok) throw new Error(`${name} failed: ${result.error.message}`);
    return result.data as Record<string, Array<Record<string, unknown>>>;
  }

  async function seedPolicy() {
    const policy = await t.repos.insurance.createPolicy({
      insurer: insuranceFixture.insurer,
      label: insuranceFixture.label,
      policy_number: insuranceFixture.policyNumber,
      term_start: insuranceFixture.termStart,
      term_end: insuranceFixture.termEnd,
    });
    const stored = [];
    for (const d of insuranceFixture.documents) {
      lib.sources.set(`/inbox/${d.name}`, { sha256: d.sha256, pages: d.pages });
      stored.push(
        await storeInsuranceDocument(t.repos, {
          policyId: policy.id,
          kind: d.kind,
          source: "upload",
          file: { path: `/inbox/${d.name}` },
        }),
      );
    }
    return { policy, stored };
  }

  it("stores two documents with page text and documents_search returns the right file and page", async () => {
    const { policy, stored } = await seedPolicy();
    expect(stored.map((s) => s.archive.relativePath)).toEqual([
      "insurance/Example Mutual Insurance/Home 2026-2026/policy.pdf",
      "insurance/Example Mutual Insurance/Home 2026-2026/declarations.pdf",
    ]);
    expect(await t.repos.insurance.listDocuments(policy.id)).toHaveLength(2);

    const wind = await tool("documents_search", { query: "windstorm" });
    expect(wind.hits).toHaveLength(1);
    expect(wind.hits[0]).toMatchObject({
      area: "insurance",
      file: "insurance/Example Mutual Insurance/Home 2026-2026/declarations.pdf",
      page: 2,
      policy: "Example Mutual Insurance Home",
    });
    const flood = await tool("documents_search", { query: "flood", area: "insurance" });
    expect(flood.hits.map((h) => [h.file, h.page])).toEqual([
      ["insurance/Example Mutual Insurance/Home 2026-2026/policy.pdf", 2],
    ]);
    expect((await tool("documents_search", { query: "windstorm", area: "bills" })).hits).toEqual(
      [],
    );
    expect((await tool("documents_search", { query: "volcano" })).hits).toEqual([]);

    const indexWrite = lib.indexWrites.filter((w) => w.area === "insurance").at(-1);
    expect(indexWrite?.csvText).toContain("declarations.pdf");
    expect(indexWrite?.csvText).toContain("policy.pdf");
  });

  it("insurance_policies_list shows the masked policy number and both documents", async () => {
    await seedPolicy();
    const { policies } = await tool("insurance_policies_list");
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({ insurer: "Example Mutual Insurance", label: "Home" });
    expect(policies[0].policy_number).toBe("************5678");
    expect(JSON.stringify(policies)).not.toContain("EX-0000-12345678");
    const docs = policies[0].documents as Array<{ kind: string; pages: number }>;
    expect(docs.map((d) => [d.kind, d.pages]).sort()).toEqual([
      ["declarations", 2],
      ["policy", 2],
    ]);
  });

  it("a premium bill linked to the policy shows in bills_list and keeps its link", async () => {
    const { policy } = await seedPolicy();
    const payee = await t.repos.payees.insert({ name: "Example Mutual Insurance" });
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 41250,
      due_date: "2026-03-31",
      reviewed: true,
    });
    expect(await t.repos.insurance.linkBill(bill.id, policy.id)).toBe(true);

    expect((await t.repos.bills.getBill(bill.id))?.insurance_policy_id).toBe(policy.id);
    const listed = await tool("bills_list", { year: 2026, payee: "Example Mutual" });
    expect(listed.bills).toHaveLength(1);
    expect(listed.bills[0]).toMatchObject({
      payee: "Example Mutual Insurance",
      period: "2026-03",
      due_date: "2026-03-31",
      status: "due",
    });
    expect(JSON.stringify(listed.bills[0].amount_due)).toContain("412.50");
  });
});

describe("new files in the library", () => {
  it("finds unindexed files, indexes bill and insurance files in place, then finds none", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Example Mutual Insurance",
      label: "Home",
    });
    const billFile: FakeFile = { sha256: "c".repeat(64), pages: ["March statement text", ""] };
    const insFile: FakeFile = { sha256: "d".repeat(64), pages: ["Endorsement for sump pump"] };
    lib.addLibraryFile("bills/Northwind Power/2026/03-2026-statement.pdf", billFile);
    lib.addLibraryFile("insurance/Example Mutual Insurance/Home/endorsement.pdf", insFile);

    const found = await findUnindexedLibraryFiles(t.repos);
    expect(found.map((f) => f.relativePath).sort()).toEqual([
      "bills/Northwind Power/2026/03-2026-statement.pdf",
      "insurance/Example Mutual Insurance/Home/endorsement.pdf",
    ]);
    const bill = found.find((f) => f.area === "bills");
    const ins = found.find((f) => f.area === "insurance");
    expect(bill?.classification).toMatchObject({
      status: "recognised",
      month: 3,
      kind: "statement",
    });
    expect(ins?.classification).toBeNull();

    const r1 = await indexLibraryBillFile(t.repos, bill!, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
    });
    expect(r1).toMatchObject({ added: true, pagesUnread: 1 });
    const r2 = await indexLibraryInsuranceFile(t.repos, ins!, {
      policyId: policy.id,
      kind: "endorsement",
    });
    expect(r2).toMatchObject({ added: true, pagesUnread: 0 });

    expect(await findUnindexedLibraryFiles(t.repos)).toEqual([]);
    const hit = await t.repos.bills.searchPages("sump", 5);
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ owner: "insurance", page_no: 1 });
    // indexing the same file again records nothing new
    const again = await indexLibraryBillFile(t.repos, bill!, {
      payeeId: payee.id,
      period: "2026-03",
      kind: "statement",
    });
    expect(again.added).toBe(false);
  });
});
