import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EntityInUseError,
  ValidationError,
  buildBillsIndexCsv,
  buildInsuranceIndexCsv,
  canonicalBillName,
  canonicalInsuranceName,
  classifySourceFile,
  extractBillFields,
  extractBillFieldsWithAi,
  insuranceFolder,
} from "../../src/core";
import type { LlmChatRequest, LlmChatResult, LlmProvider } from "../../src/core";
import { openTestDb, type TestDb } from "../support/test-db";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);

describe("migration 0028 and FTS", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("creates the tables and answers an FTS5 query over inserted pages", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    await t.repos.bills.addDocument(bill.id, {
      kind: "statement",
      archived_path: "bills/Northwind Power/2026/03-2026-statement.pdf",
      sha256: SHA_A,
      original_name: "scan1.pdf",
      source: "upload",
      pages: [{ page_no: 1, text: "Electric service for the lighthouse" }],
    });
    const rows = await t.db.select<{ rowid: number }>(
      "SELECT rowid FROM document_pages_fts WHERE document_pages_fts MATCH ?",
      ["lighthouse"],
    );
    expect(rows).toHaveLength(1);
  });

  it("deleting a document deletes its pages and their FTS entries", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    const { document } = await t.repos.bills.addDocument(bill.id, {
      kind: "statement",
      archived_path: "bills/x/2026/03-2026-statement.pdf",
      sha256: SHA_A,
      original_name: "a.pdf",
      source: "upload",
      pages: [{ page_no: 1, text: "lighthouse" }],
    });
    expect(await t.repos.bills.searchPages("lighthouse", 5)).toHaveLength(1);
    expect(await t.repos.bills.removeDocument(document.id)).toBe(true);
    expect(await t.db.select("SELECT id FROM document_pages")).toHaveLength(0);
    expect(await t.repos.bills.searchPages("lighthouse", 5)).toHaveLength(0);
  });

  it("rejects a bad period with ValidationError", async () => {
    const payee = await t.repos.payees.insert({ name: "Northwind Power" });
    await expect(t.repos.bills.upsertBill(payee.id, "2026-13")).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});

describe("classifySourceFile", () => {
  const recognised = (segs: string[]) => classifySourceFile(segs);
  const reason = (segs: string[]) => {
    const r = classifySourceFile(segs);
    return r.status === "unrecognised" ? r.reason : "recognised";
  };

  it("recognises canonical, misspelled, separator and year-first variants", () => {
    const cases: Array<[string[], number, number, string, string]> = [
      [["Northwind Power", "2026", "03-2026-statement.pdf"], 2026, 3, "statement", "pdf"],
      [["Northwind Power", "2026", "03-2026-payment.PDF"], 2026, 3, "payment", "pdf"],
      [["Northwind Power", "2026", "03-2026-statment.pdf"], 2026, 3, "statement", "pdf"],
      [["Northwind Power", "2026", "03_2026_Statement.pdf"], 2026, 3, "statement", "pdf"],
      [["Northwind Power", "2026", "03 2026 payment.jpg"], 2026, 3, "payment", "jpg"],
      [["Northwind Power", "2026", "2026-03-statement.pdf"], 2026, 3, "statement", "pdf"],
      [["Northwind Power", "2026", "2026_11_Payment.png"], 2026, 11, "payment", "png"],
      [["Water Works", "2025", "3-2025-statement.pdf"], 2025, 3, "statement", "pdf"],
    ];
    for (const [segs, year, month, kind, ext] of cases) {
      expect(recognised(segs)).toEqual({
        status: "recognised",
        payeeLabel: segs[0],
        year,
        month,
        kind,
        ext,
      });
    }
  });

  it("returns unrecognised with a reason for each bad input", () => {
    expect(reason(["Northwind Power", "2025", "03-2026-statement.pdf"])).toBe("year_mismatch");
    expect(reason(["Northwind Power", "misc", "03-2026-statement.pdf"])).toBe("year_mismatch");
    expect(reason(["Northwind Power", "2026", "statement.pdf"])).toBe("no_month");
    expect(reason(["Northwind Power", "2026", "03-2026-invoice.pdf"])).toBe("unknown_kind");
    expect(reason(["Northwind Power", "2026", "13-2026-statement.pdf"])).toBe("invalid_month");
    expect(reason(["Northwind Power", "2026", "extra", "03-2026-statement.pdf"])).toBe(
      "extra_nesting",
    );
    expect(reason(["Northwind Power", "2026", "Thumbs.db"])).toBe("junk_file");
    expect(reason(["Northwind Power", "2026", ".DS_Store"])).toBe("junk_file");
    expect(reason(["Northwind Power", "2026", "desktop.ini"])).toBe("junk_file");
    expect(reason(["03-2026-statement.pdf"])).toBe("too_shallow");
    expect(reason(["Northwind Power", "03-2026-statement.pdf"])).toBe("too_shallow");
    expect(reason(["Northwind Power", "2026", "03-2026-statement"])).toBe("no_extension");
    expect(reason([])).toBe("junk_file");
  });
});

describe("canonical names", () => {
  it("builds bill and insurance names", () => {
    expect(canonicalBillName(3, 2026, "statement", ".PDF")).toBe("03-2026-statement.pdf");
    expect(canonicalBillName(11, 2026, "payment", "png")).toBe("11-2026-payment.png");
    expect(canonicalBillName(1, 2026, "other", "docx")).toBe("01-2026-document.docx");
    expect(canonicalInsuranceName("declarations", "PDF")).toBe("declarations.pdf");
    expect(insuranceFolder("Harbor Mutual", "Home/Auto", "2026-01-01", "2027-01-01")).toEqual([
      "Harbor Mutual",
      "Home_Auto 2026-2027",
    ]);
    expect(insuranceFolder("Harbor Mutual", "Home", "2026-05-01", null)).toEqual([
      "Harbor Mutual",
      "Home 2026-2026",
    ]);
    expect(insuranceFolder("Harbor Mutual", "Home", null, null)).toEqual(["Harbor Mutual", "Home"]);
  });
});

describe("index CSV", () => {
  it("quotes, guards formulas, prints cents and sorts stably", () => {
    const csv = buildBillsIndexCsv([
      {
        payee: "Zeta, Inc",
        period: "2026-02",
        kind: "statement",
        path: "bills/z/2026/02-2026-statement.pdf",
        sha256: SHA_B,
        amount_due_cents: 1230,
        paid_cents: 5,
        due_date: "2026-02-20",
        statement_date: null,
        original_name: 'say "hi"\nnow',
      },
      {
        payee: "Alpha",
        period: "2026-03",
        kind: "payment",
        path: "bills/a/2026/03-2026-payment.pdf",
        sha256: SHA_A,
        amount_due_cents: null,
        paid_cents: 0,
        due_date: null,
        statement_date: null,
        original_name: "=SUM(A1)",
      },
      {
        payee: "Alpha",
        period: "2026-03",
        kind: "payment",
        path: "bills/a/2026/03-2026-payment (1).pdf",
        sha256: SHA_C,
        amount_due_cents: 100000,
        paid_cents: 100000,
        due_date: null,
        statement_date: null,
        original_name: "@x",
      },
    ]);
    const lines = csv.split("\r\n");
    expect(lines[0].startsWith("Payee,Period,Kind,Path")).toBe(true);
    // Alpha rows first; same payee/period/kind sorted by path ("(1)" sorts before ".pdf").
    expect(lines[1]).toContain("payment (1).pdf");
    expect(lines[1]).toContain(",1000.00,1000.00,");
    expect(lines[1].endsWith(",'@x")).toBe(true);
    expect(lines[2].endsWith(",'=SUM(A1)")).toBe(true);
    expect(lines[3].startsWith('"Zeta, Inc",2026-02')).toBe(true);
    expect(lines[3]).toContain(",12.30,0.05,");
    expect(csv).toContain('"say ""hi""\nnow"');
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  it("builds the insurance index", () => {
    const csv = buildInsuranceIndexCsv([
      {
        insurer: "Harbor Mutual",
        policy: "Home",
        policy_number: null,
        term_start: "2026-01-01",
        term_end: "2027-01-01",
        kind: "declarations",
        path: "insurance/h/home/declarations.pdf",
        sha256: SHA_A,
        page_count: 12,
        pages_unread: 2,
      },
    ]);
    expect(csv.split("\r\n")[1]).toBe(
      "Harbor Mutual,Home,,2026-01-01,2027-01-01,declarations,insurance/h/home/declarations.pdf," +
        `${SHA_A},12,2`,
    );
  });
});

describe("extractBillFields", () => {
  it("reads three invented statements", () => {
    const a = extractBillFields(
      [
        "Northwind Power\nStatement Date: 03/01/2026\nTotal Amount Due: $1,234.56\nPayment Due Date: 03/20/2026",
      ],
      "statement",
    );
    expect(a.amountDue?.value).toBe(123456);
    expect(a.dueDate?.value).toBe("2026-03-20");
    expect(a.statementDate?.value).toBe("2026-03-01");
    expect(a.period?.value).toBe("2026-03");

    const b = extractBillFields(
      [
        "Water Works",
        "Billing period: Feb 1, 2026 - Feb 28, 2026\nBalance Due $48.07\nDue on March 15, 2026",
      ],
      "statement",
    );
    expect(b.amountDue?.value).toBe(4807);
    expect(b.dueDate?.value).toBe("2026-03-15");
    expect(b.period?.value).toBe("2026-02");

    const c = extractBillFields(
      ["Invoice date 2026-04-02\nAmount due\n$15\nDue date: 2026-04-25"],
      "statement",
    );
    expect(c.amountDue?.value).toBe(1500);
    expect(c.dueDate?.value).toBe("2026-04-25");
    expect(c.statementDate?.value).toBe("2026-04-02");
    expect(c.amountDue?.snippet).toContain("Amount due");
  });

  it("reads two invented payment confirmations", () => {
    const a = extractBillFields(
      [
        "Payment received\nPayment Amount: $75.10\nPayment Date: 03/18/2026\nConfirmation Number: QX7731A",
      ],
      "payment",
    );
    expect(a.paymentAmount?.value).toBe(7510);
    expect(a.paymentDate?.value).toBe("2026-03-18");
    expect(a.confirmation?.value).toBe("QX7731A");
    const b = extractBillFields(
      ["We received your payment of $120.00 on file. Paid on Mar 3, 2026."],
      "payment",
    );
    expect(b.paymentAmount?.value).toBe(12000);
    expect(b.paymentDate?.value).toBe("2026-03-03");
  });

  it("returns nulls when nothing is stated", () => {
    const r = extractBillFields(["Thank you for being a customer. Page 1 of 2."], "statement");
    expect(r).toEqual({
      amountDue: null,
      dueDate: null,
      statementDate: null,
      period: null,
      paymentAmount: null,
      paymentDate: null,
      confirmation: null,
    });
    expect(extractBillFields([""], "payment").paymentAmount).toBeNull();
  });
});

describe("extractBillFieldsWithAi", () => {
  function client(reply: () => Promise<LlmChatResult>, seen?: LlmChatRequest[]): LlmProvider {
    return {
      async chat(req: LlmChatRequest) {
        seen?.push(req);
        return reply();
      },
      async cancel() {},
    };
  }
  const text = ["Amount Due: $10.00\nDue Date: 03/20/2026"];

  it("uses validated AI values over regex and sends think:false", async () => {
    const seen: LlmChatRequest[] = [];
    const json = JSON.stringify({
      amount_due: "11.50",
      due_date: "2026-03-21",
      statement_date: null,
      period: "2026-03",
      payment_amount: null,
      payment_date: null,
      confirmation: null,
    });
    const r = await extractBillFieldsWithAi(
      client(
        async () => ({ message: { role: "assistant", content: json }, cancelled: false }),
        seen,
      ),
      text,
      "statement",
      { model: "test-model" },
    );
    expect(r.error).toBeNull();
    expect(r.fields.amountDue).toMatchObject({ value: 1150, origin: "ai" });
    expect(r.fields.dueDate?.value).toBe("2026-03-21");
    expect(seen[0].think).toBe(false);
  });

  it("drops invalid AI values and keeps the regex ones", async () => {
    const json = JSON.stringify({ amount_due: "ten", due_date: "2026-02-31", period: "2026-13" });
    const r = await extractBillFieldsWithAi(
      client(async () => ({ message: { role: "assistant", content: json }, cancelled: false })),
      text,
      "statement",
      { model: "m" },
    );
    expect(r.fields.amountDue).toMatchObject({ value: 1000, origin: "regex" });
    expect(r.fields.dueDate).toMatchObject({ value: "2026-03-20", origin: "regex" });
  });

  it("falls back to the regex result on a client error, bad JSON or empty reply", async () => {
    const fails = await extractBillFieldsWithAi(
      client(async () => {
        throw new Error("model offline");
      }),
      text,
      "statement",
      { model: "m" },
    );
    expect(fails.error).toBe("model offline");
    expect(fails.fields.amountDue?.value).toBe(1000);
    const junk = await extractBillFieldsWithAi(
      client(async () => ({
        message: { role: "assistant", content: "not json" },
        cancelled: false,
      })),
      text,
      "statement",
      { model: "m" },
    );
    expect(junk.error).toMatch(/valid JSON/);
    expect(junk.fields.dueDate?.value).toBe("2026-03-20");
    const empty = await extractBillFieldsWithAi(
      client(async () => ({ message: { role: "assistant", content: "" }, cancelled: false })),
      text,
      "statement",
      { model: "m" },
    );
    expect(empty.error).not.toBeNull();
  });
});

describe("bills repository", () => {
  let t: TestDb;
  let payeeId: number;
  let checking: number;
  let utilities: number;
  beforeEach(async () => {
    t = openTestDb();
    payeeId = (await t.repos.payees.insert({ name: "Northwind Power" })).id;
    checking = (await t.repos.accounts.insert({ name: "Checking", kind: "checking" })).id;
    utilities = (await t.repos.categories.insert({ name: "Utilities" })).id;
  });
  afterEach(() => t.close());

  const doc = (kind: "statement" | "payment", sha: string, text: string) => ({
    kind,
    archived_path: `bills/Northwind Power/2026/03-2026-${kind}-${sha.slice(0, 2)}.pdf`,
    sha256: sha,
    original_name: `${kind}.pdf`,
    source: "upload" as const,
    page_count: 2,
    pages_unread: 1,
    pages: [
      { page_no: 1, text },
      { page_no: 2, text: "" },
    ],
  });

  it("round-trips a bill: documents, link, status, search", async () => {
    const bill = await t.repos.bills.upsertBill(payeeId, "2026-03");
    expect((await t.repos.bills.upsertBill(payeeId, "2026-03")).id).toBe(bill.id);
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 12345,
      due_date: "2026-03-20",
      statement_date: "2026-03-01",
      reviewed: false,
    });
    expect((await t.repos.bills.getBill(bill.id))?.fields_reviewed).toBe(false);
    const first = await t.repos.bills.addDocument(
      bill.id,
      doc("statement", SHA_A, "kilowatt usage"),
    );
    expect(first.added).toBe(true);
    const dup = await t.repos.bills.addDocument(bill.id, doc("statement", SHA_A, "kilowatt usage"));
    expect(dup.added).toBe(false);
    await t.repos.bills.addDocument(bill.id, doc("payment", SHA_B, "payment thanks"));

    const unpaid = await t.repos.bills.getStatusForYear(2026, "2026-03-10");
    expect(unpaid).toHaveLength(1);
    expect(unpaid[0]).toMatchObject({
      amountDueCents: 12345,
      paidCents: 0,
      status: "due",
      documentCounts: { statement: 1, payment: 1, other: 0 },
    });
    expect((await t.repos.bills.getStatusForYear(2026, "2026-03-21"))[0].status).toBe("overdue");
    expect((await t.repos.bills.listOverdue("2026-03-21")).map((b) => b.bill_id)).toEqual([
      bill.id,
    ]);
    expect((await t.repos.bills.listDue("2026-03-10", "2026-03-24")).map((b) => b.bill_id)).toEqual(
      [bill.id],
    );

    const payment = await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checking,
      category_id: utilities,
      date: "2026-03-18",
      amount_cents: 12345,
      source: "manual",
    });
    const candidates = await t.repos.bills.listCandidateTransactions({
      from: "2026-03-01",
      to: "2026-03-31",
    });
    expect(candidates).toEqual([
      expect.objectContaining({ transaction_id: payment.id, amount_cents: 12345 }),
    ]);
    await t.repos.bills.linkPayment(bill.id, payment.id, 12345, "match");
    expect(
      await t.repos.bills.listCandidateTransactions({ from: "2026-03-01", to: "2026-03-31" }),
    ).toEqual([]);
    const paid = await t.repos.bills.getStatusForYear(2026, "2026-03-21");
    expect(paid[0]).toMatchObject({ paidCents: 12345, status: "paid" });
    expect(await t.repos.bills.listOverdue("2026-03-21")).toEqual([]);

    const hits = await t.repos.bills.searchPages("kilowatt", 5);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ owner: "bill", page_no: 1, parent_id: bill.id });
    expect(hits[0].snippet).toContain("[kilowatt]");
    // Query text with FTS syntax characters must not throw.
    await expect(t.repos.bills.searchPages('"kilowatt*', 5)).resolves.toHaveLength(1);
    await expect(t.repos.bills.searchPages('"*', 5)).resolves.toEqual([]);

    const index = await t.repos.bills.indexRows();
    expect(index).toHaveLength(2);
    expect(index[0]).toMatchObject({ payee: "Northwind Power", paid_cents: 12345 });
    expect(await t.repos.bills.listIndexedPaths()).toHaveLength(2);
    expect(await t.repos.bills.listPages("bill", first.document.id)).toEqual([
      { page_no: 1, text: "kilowatt usage" },
    ]);
  });

  it("reports partial status, remembers ignores and rejects bad link amounts", async () => {
    const bill = await t.repos.bills.upsertBill(payeeId, "2026-03");
    await t.repos.bills.updateFields(bill.id, {
      amount_due_cents: 10000,
      due_date: "2026-03-20",
      reviewed: true,
    });
    const p = await t.repos.payments.insert({
      payee_id: payeeId,
      account_id: checking,
      category_id: utilities,
      date: "2026-03-05",
      amount_cents: 4000,
      source: "manual",
    });
    await expect(t.repos.bills.linkPayment(bill.id, p.id, 0, "manual")).rejects.toBeInstanceOf(
      ValidationError,
    );
    await t.repos.bills.linkPayment(bill.id, p.id, 4000, "manual");
    expect((await t.repos.bills.getStatusForYear(2026, "2026-03-10"))[0].status).toBe("partial");
    expect(await t.repos.bills.unlinkPayment(bill.id, p.id)).toBe(true);
    await t.repos.bills.ignoreMatch(bill.id, p.id);
    await t.repos.bills.ignoreMatch(bill.id, p.id);
    expect(await t.repos.bills.listIgnores()).toEqual([{ bill_id: bill.id, transaction_id: p.id }]);
  });
});

describe("insurance repository", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("creates policies, stores documents with pages, links a bill", async () => {
    const payee = await t.repos.payees.insert({ name: "Harbor Mutual" });
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Harbor Mutual",
      label: "Home",
      payee_id: payee.id,
      term_start: "2026-01-01",
      term_end: "2027-01-01",
    });
    const added = await t.repos.insurance.addDocument(policy.id, {
      kind: "declarations",
      archived_path: "insurance/Harbor Mutual/Home 2026-2027/declarations.pdf",
      sha256: SHA_A,
      original_name: "d.pdf",
      source: "upload",
      page_count: 3,
      pages_unread: 1,
      pages: [{ page_no: 2, text: "Deductible for windstorm is listed here" }],
    });
    expect(
      (await t.repos.insurance.addDocument(policy.id, { ...added.document, source: "upload" }))
        .added,
    ).toBe(false);
    const hits = await t.repos.bills.searchPages("windstorm", 3);
    expect(hits[0]).toMatchObject({ owner: "insurance", page_no: 2, parent_id: policy.id });
    expect(await t.repos.insurance.indexRows()).toEqual([
      expect.objectContaining({ insurer: "Harbor Mutual", policy: "Home", pages_unread: 1 }),
    ]);
    const bill = await t.repos.bills.upsertBill(payee.id, "2026-03");
    expect(await t.repos.insurance.linkBill(bill.id, policy.id)).toBe(true);
    expect((await t.repos.bills.getBill(bill.id))?.insurance_policy_id).toBe(policy.id);
    await expect(
      t.repos.insurance.createPolicy({ insurer: " ", label: "x" }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(await t.repos.insurance.removeDocument(added.document.id)).toBe(true);
    expect(await t.repos.bills.searchPages("windstorm", 3)).toEqual([]);
  });

  it("a deleted payee leaves the policy with a null payee", async () => {
    const payee = await t.repos.payees.insert({ name: "Harbor Mutual" });
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Harbor Mutual",
      label: "Home",
      payee_id: payee.id,
    });
    // The repository guard refuses; the schema rule is ON DELETE SET NULL.
    await t.db.execute("DELETE FROM payees WHERE id = ?", [payee.id]);
    expect((await t.repos.insurance.getPolicy(policy.id))?.payee_id).toBeNull();
  });
});

describe("payees with bills and policies", () => {
  let t: TestDb;
  beforeEach(() => {
    t = openTestDb();
  });
  afterEach(() => t.close());

  it("delete refuses a payee with bills or policies with a typed error naming the count", async () => {
    const withBills = await t.repos.payees.insert({ name: "Northwind Power" });
    await t.repos.bills.upsertBill(withBills.id, "2026-03");
    await t.repos.bills.upsertBill(withBills.id, "2026-04");
    await expect(t.repos.payees.delete(withBills.id)).rejects.toThrow(/2 bills/);
    await expect(t.repos.payees.delete(withBills.id)).rejects.toBeInstanceOf(EntityInUseError);
    const withPolicy = await t.repos.payees.insert({ name: "Harbor Mutual" });
    await t.repos.insurance.createPolicy({
      insurer: "Harbor",
      label: "Home",
      payee_id: withPolicy.id,
    });
    await expect(t.repos.payees.delete(withPolicy.id)).rejects.toThrow(/1 insurance policy/);
    const clean = await t.repos.payees.insert({ name: "Unused Co" });
    expect(await t.repos.payees.delete(clean.id)).toBe(true);
  });

  it("merge moves bills and policies and resolves a same-period collision", async () => {
    const survivor = await t.repos.payees.insert({ name: "Northwind Power" });
    const source = await t.repos.payees.insert({ name: "Northwind Elec" });
    const checking = (await t.repos.accounts.insert({ name: "Checking", kind: "checking" })).id;
    const cat = (await t.repos.categories.insert({ name: "Utilities" })).id;
    const mkPayment = (date: string, cents: number) =>
      t.repos.payments.insert({
        payee_id: source.id,
        account_id: checking,
        category_id: cat,
        date,
        amount_cents: cents,
        source: "manual",
      });

    // March collides; April only exists on the source.
    const keep = await t.repos.bills.upsertBill(survivor.id, "2026-03");
    await t.repos.bills.updateFields(keep.id, { amount_due_cents: 5000, reviewed: true });
    const dupe = await t.repos.bills.upsertBill(source.id, "2026-03");
    await t.repos.bills.updateFields(dupe.id, {
      amount_due_cents: 9999,
      due_date: "2026-03-20",
      reviewed: false,
    });
    const shared = {
      kind: "statement" as const,
      source: "upload" as const,
      original_name: "s.pdf",
    };
    await t.repos.bills.addDocument(keep.id, {
      ...shared,
      archived_path: "bills/Northwind Power/2026/03-2026-statement.pdf",
      sha256: SHA_A,
    });
    await t.repos.bills.addDocument(dupe.id, {
      ...shared,
      archived_path: "bills/Northwind Elec/2026/03-2026-statement.pdf",
      sha256: SHA_A,
      pages: [{ page_no: 1, text: "duplicate page" }],
    });
    await t.repos.bills.addDocument(dupe.id, {
      ...shared,
      kind: "payment",
      archived_path: "bills/Northwind Elec/2026/03-2026-payment.pdf",
      sha256: SHA_B,
    });
    const p1 = await mkPayment("2026-03-18", 5000);
    await t.repos.bills.linkPayment(dupe.id, p1.id, 5000, "manual");
    const p2 = await mkPayment("2026-03-19", 100);
    await t.repos.bills.ignoreMatch(dupe.id, p2.id);
    const april = await t.repos.bills.upsertBill(source.id, "2026-04");
    const policy = await t.repos.insurance.createPolicy({
      insurer: "Harbor",
      label: "Home",
      payee_id: source.id,
    });

    await t.repos.payees.merge(survivor.id, source.id);

    const bills = await t.repos.bills.listForYear(2026);
    expect(bills.map((b) => [b.payee_id, b.period])).toEqual([
      [survivor.id, "2026-03"],
      [survivor.id, "2026-04"],
    ]);
    const march = bills[0];
    expect(march.id).toBe(keep.id);
    expect(march.amount_due_cents).toBe(5000); // survivor's value wins
    expect(march.due_date).toBe("2026-03-20"); // taken from the source where unset
    expect(march.fields_reviewed).toBe(true);
    expect(march.documents.map((d) => d.sha256).sort()).toEqual([SHA_A, SHA_B]);
    expect(march.links.map((l) => l.transaction_id)).toEqual([p1.id]);
    expect(await t.repos.bills.listIgnores()).toEqual([
      { bill_id: keep.id, transaction_id: p2.id },
    ]);
    expect(bills[1].id).toBe(april.id);
    expect((await t.repos.insurance.getPolicy(policy.id))?.payee_id).toBe(survivor.id);
    expect(await t.db.select("SELECT id FROM bills WHERE id = ?", [dupe.id])).toHaveLength(0);
    // The dropped duplicate's page text is gone with it.
    expect(await t.repos.bills.searchPages("duplicate", 5)).toEqual([]);
  });
});
