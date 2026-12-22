import type { Database, SqlValue } from "../db";
import type {
  Bill,
  BillCandidateQuery,
  BillDocument,
  BillChoice,
  BillDocumentCounts,
  BillDocumentTarget,
  BillMonthEntry,
  BillFieldsUpdate,
  BillForMatch,
  BillIgnorePair,
  BillMonthStatus,
  BillPaymentLink,
  BillsIndexRow,
  BillStatus,
  BillTxnCandidate,
  BillWithDetails,
  DocumentOwner,
  DocumentPageHit,
  DocumentPageText,
  DueBill,
  NewBillDocument,
} from "../bill-types";
import { ValidationError } from "../errors";

const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const KINDS = new Set(["statement", "payment", "other"]);
const SOURCES = new Set(["upload", "backfill", "sync"]);

interface BillRow extends Omit<Bill, "fields_reviewed"> {
  fields_reviewed: 0 | 1;
}

const BILL_COLUMNS =
  "id, payee_id, period, amount_due_cents, due_date, statement_date, insurance_policy_id, fields_reviewed, notes, created_at";

function toBill(row: BillRow): Bill {
  return { ...row, fields_reviewed: row.fields_reviewed === 1 };
}

function assertDate(value: string | null | undefined, label: string): void {
  if (value !== null && value !== undefined && !ISO_DATE.test(value)) {
    throw new ValidationError(`${label} must be a date like 2026-03-15.`);
  }
}

function assertCents(value: number | null | undefined, label: string): void {
  if (value !== null && value !== undefined && !Number.isSafeInteger(value)) {
    throw new ValidationError(`${label} must be whole cents.`);
  }
}

/** Insert page text for a document (pages with no text are skipped; the caller counts them). */
export async function insertDocumentPages(
  db: Database,
  owner: DocumentOwner,
  documentId: number,
  pages: readonly DocumentPageText[],
): Promise<void> {
  for (const page of pages) {
    if (!Number.isInteger(page.page_no) || page.page_no < 1) {
      throw new ValidationError("Page numbers start at 1.");
    }
    if (page.text.trim() === "") continue;
    await db.execute(
      "INSERT INTO document_pages (owner, document_id, page_no, text) VALUES (?, ?, ?, ?)",
      [owner, documentId, page.page_no, page.text],
    );
  }
}

/** Remaining-to-pay status of one bill. `today` is passed in so callers control the clock. */
export function billStatus(
  amountDueCents: number | null,
  paidCents: number,
  dueDate: string | null,
  today: string,
  hasDocuments: boolean,
): BillStatus {
  if (amountDueCents === null) {
    if (paidCents > 0) return "paid";
    if (dueDate !== null && dueDate < today) return "overdue";
    return hasDocuments || dueDate !== null ? "due" : "none";
  }
  if (paidCents >= amountDueCents) return "paid";
  if (dueDate !== null && dueDate < today) return "overdue";
  return paidCents > 0 ? "partial" : "due";
}

/** Turn user text into an FTS5 query of quoted terms (all must match); null when no terms. */
export function ftsQuery(text: string): string | null {
  const terms = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  return terms.length === 0 ? null : terms.map((t) => `"${t}"`).join(" ");
}

/**
 * Which bill of a payee's month a document belongs to (pure). `billId: null` = create a new bill.
 * A statement never lands on a bill that already has another statement (no overwriting);
 * a payment or other file goes to the chosen bill, the only bill, the bill whose unpaid amount
 * equals the payment, else the earliest bill.
 */
export function chooseBillForDocument(
  entries: readonly BillMonthEntry[],
  doc: BillDocumentTarget,
): BillChoice {
  const sorted = [...entries].sort((a, b) => a.bill.id - b.bill.id);
  if (doc.billId !== undefined && doc.billId !== null) {
    const chosen = sorted.find((e) => e.bill.id === doc.billId);
    // A statement is never forced onto a bill that already holds a different statement.
    const clash =
      doc.kind === "statement" &&
      chosen !== undefined &&
      chosen.hasStatement &&
      (doc.statementDate ?? null) !== chosen.bill.statement_date;
    if (chosen !== undefined && !clash) return { billId: chosen.bill.id, reason: "explicit" };
  }
  if (doc.sha256 !== undefined && doc.sha256 !== null) {
    const same = sorted.find((e) => e.sha256s.includes(doc.sha256 as string));
    if (same !== undefined) return { billId: same.bill.id, reason: "same-file" };
  }
  if (sorted.length === 0 || doc.newBill === true) return { billId: null, reason: "new" };
  if (doc.kind === "statement") {
    const date = doc.statementDate ?? null;
    if (date !== null) {
      const sameDate = sorted.find((e) => e.bill.statement_date === date);
      if (sameDate !== undefined) return { billId: sameDate.bill.id, reason: "statement-date" };
    }
    const open = sorted.find((e) => !e.hasStatement);
    if (open !== undefined) return { billId: open.bill.id, reason: "no-statement-yet" };
    return { billId: null, reason: "new" };
  }
  if (sorted.length === 1) return { billId: sorted[0].bill.id, reason: "only-bill" };
  const amount = doc.amountCents ?? null;
  if (amount !== null) {
    const byAmount = sorted.find(
      (e) => e.bill.amount_due_cents !== null && e.bill.amount_due_cents - e.paidCents === amount,
    );
    if (byAmount !== undefined) return { billId: byAmount.bill.id, reason: "amount" };
  }
  const earliest = [...sorted].sort(
    (a, b) =>
      (a.bill.statement_date ?? "9999").localeCompare(b.bill.statement_date ?? "9999") ||
      a.bill.id - b.bill.id,
  )[0];
  return { billId: earliest.bill.id, reason: "earliest" };
}

export interface BillsRepo {
  /**
   * The month's first bill, or a new one when the month has none. Kept for callers that
   * only need "a bill for this month"; document filing uses `listBillsForMonth` +
   * `chooseBillForDocument` + `createBill`.
   */
  upsertBill(payeeId: number, period: string): Promise<Bill>;
  /** Always creates a new bill (a payee can have several bills in one month). */
  createBill(payeeId: number, period: string): Promise<Bill>;
  /** Every bill of the payee's month, oldest first, with what the placement rule needs. */
  listBillsForMonth(payeeId: number, period: string): Promise<BillMonthEntry[]>;
  getBill(id: number): Promise<Bill | null>;
  /**
   * Delete a bill with its document rows, page text and payment links (the transactions stay).
   * False for an unknown bill. Files are the caller's job (`deleteBillWithFiles`).
   */
  deleteBill(id: number): Promise<boolean>;
  /** Set the given fields; always records `reviewed`. Returns null for an unknown bill. */
  updateFields(billId: number, update: BillFieldsUpdate): Promise<Bill | null>;
  /** Add a document (and its pages); an identical file (sha256) on the bill is not added twice. */
  addDocument(
    billId: number,
    doc: NewBillDocument,
  ): Promise<{ document: BillDocument; added: boolean }>;
  /** Remove a document and its page text. */
  removeDocument(documentId: number): Promise<boolean>;
  /**
   * How many bill and insurance documents point at this file (identical files are stored
   * once, so two documents can share one): its file is deleted only when none do.
   */
  documentsAtPath(archivedPath: string): Promise<number>;
  listDocuments(billId: number): Promise<BillDocument[]>;
  /** Bills of one calendar year with their documents and payment links. */
  listForYear(year: number): Promise<BillWithDetails[]>;
  /** Per payee and month: amount due, paid, status and document counts (only months with a bill). */
  getStatusForYear(year: number, today: string): Promise<BillMonthStatus[]>;
  /** Unpaid bills due in [fromDate, toDate]. */
  listDue(fromDate: string, toDate: string): Promise<DueBill[]>;
  /** Unpaid bills whose due date is before `today`. */
  listOverdue(today: string): Promise<DueBill[]>;
  /** Unpaid bills as the matcher wants them (payment-file amount/date included when present). */
  listBillsForMatching(): Promise<BillForMatch[]>;
  /** Outflows (expense splits) in a date window that are not linked to any bill. */
  listCandidateTransactions(query: BillCandidateQuery): Promise<BillTxnCandidate[]>;
  linkPayment(
    billId: number,
    transactionId: number,
    amountCents: number,
    source: "match" | "manual",
  ): Promise<BillPaymentLink>;
  unlinkPayment(billId: number, transactionId: number): Promise<boolean>;
  /**
   * Move payment links and documents from one bill to another bill of the same payee and month
   * (separates two payments that landed on one bill). Run inside `withTransaction`.
   */
  moveItems(
    fromBillId: number,
    toBillId: number,
    items: { transactionIds?: readonly number[]; documentIds?: readonly number[] },
  ): Promise<{ links: number; documents: number }>;
  listLinks(): Promise<BillIgnorePair[]>;
  /** Remember a rejected suggestion. */
  ignoreMatch(billId: number, transactionId: number): Promise<void>;
  listIgnores(): Promise<BillIgnorePair[]>;
  /** Relative paths of every stored bill document. */
  listIndexedPaths(): Promise<string[]>;
  indexRows(): Promise<BillsIndexRow[]>;
  /** Stored page text of one document, in page order. */
  listPages(owner: DocumentOwner, documentId: number): Promise<DocumentPageText[]>;
  /** Full-text search over bill and insurance page text. */
  searchPages(query: string, limit: number): Promise<DocumentPageHit[]>;
  /** Bill and insurance documents stored at this relative path (identical files share one). */
  documentsByPath(
    archivedPath: string,
  ): Promise<Array<{ owner: DocumentOwner; document_id: number; parent_id: number }>>;
}

export function createBillsRepo(db: Database): BillsRepo {
  async function getBill(id: number): Promise<Bill | null> {
    const rows = await db.select<BillRow>(`SELECT ${BILL_COLUMNS} FROM bills WHERE id = ?`, [id]);
    return rows.length > 0 ? toBill(rows[0]) : null;
  }

  async function dueBills(
    where: string,
    params: SqlValue[],
    statusDate: string,
  ): Promise<DueBill[]> {
    const rows = await db.select<{
      id: number;
      payee_id: number;
      payee_name: string;
      period: string;
      amount_due_cents: number | null;
      due_date: string;
      paid: number;
      docs: number;
    }>(
      `SELECT b.id, b.payee_id, p.name AS payee_name, b.period, b.amount_due_cents, b.due_date,
              COALESCE((SELECT SUM(l.amount_cents) FROM bill_payment_links l WHERE l.bill_id = b.id), 0) AS paid,
              (SELECT COUNT(*) FROM bill_documents d WHERE d.bill_id = b.id) AS docs
       FROM bills b JOIN payees p ON p.id = b.payee_id
       WHERE b.due_date IS NOT NULL AND ${where}
       ORDER BY b.due_date, p.name, b.id`,
      params,
    );
    return rows
      .map((r) => ({
        bill_id: r.id,
        payee_id: r.payee_id,
        payee_name: r.payee_name,
        period: r.period,
        amount_due_cents: r.amount_due_cents,
        due_date: r.due_date,
        paid_cents: r.paid,
        status: billStatus(r.amount_due_cents, r.paid, r.due_date, statusDate, r.docs > 0),
      }))
      .filter((r) => r.status !== "paid");
  }

  async function listForYear(year: number): Promise<BillWithDetails[]> {
    const like = `${String(year).padStart(4, "0")}-%`;
    const bills = await db.select<BillRow & { payee_name: string }>(
      `SELECT ${BILL_COLUMNS.split(", ")
        .map((c) => `b.${c}`)
        .join(", ")}, p.name AS payee_name
       FROM bills b JOIN payees p ON p.id = b.payee_id
       WHERE b.period LIKE ? ORDER BY p.name, b.period, b.id`,
      [like],
    );
    const docs = await db.select<BillDocument>(
      `SELECT d.* FROM bill_documents d JOIN bills b ON b.id = d.bill_id
       WHERE b.period LIKE ? ORDER BY d.kind, d.id`,
      [like],
    );
    const links = await db.select<BillPaymentLink>(
      `SELECT l.* FROM bill_payment_links l JOIN bills b ON b.id = l.bill_id
       WHERE b.period LIKE ? ORDER BY l.id`,
      [like],
    );
    return bills.map((row) => {
      const myLinks = links.filter((l) => l.bill_id === row.id);
      return {
        ...toBill(row),
        payee_name: row.payee_name,
        documents: docs.filter((d) => d.bill_id === row.id),
        links: myLinks,
        paid_cents: myLinks.reduce((sum, l) => sum + l.amount_cents, 0),
      };
    });
  }

  async function createBill(payeeId: number, period: string): Promise<Bill> {
    if (!PERIOD.test(period)) {
      throw new ValidationError("Bill period must look like 2026-03.");
    }
    const result = await db.execute("INSERT INTO bills (payee_id, period) VALUES (?, ?)", [
      payeeId,
      period,
    ]);
    const bill = await getBill(result.lastInsertId);
    if (bill === null) throw new Error(`bills.createBill: row for ${payeeId}/${period} missing`);
    return bill;
  }

  async function listBillsForMonth(payeeId: number, period: string): Promise<BillMonthEntry[]> {
    const rows = await db.select<BillRow>(
      `SELECT ${BILL_COLUMNS} FROM bills WHERE payee_id = ? AND period = ? ORDER BY id`,
      [payeeId, period],
    );
    const entries: BillMonthEntry[] = [];
    for (const row of rows) {
      const docs = await db.select<{ kind: string; sha256: string }>(
        "SELECT kind, sha256 FROM bill_documents WHERE bill_id = ?",
        [row.id],
      );
      const paid = await db.select<{ paid: number }>(
        "SELECT COALESCE(SUM(amount_cents), 0) AS paid FROM bill_payment_links WHERE bill_id = ?",
        [row.id],
      );
      entries.push({
        bill: toBill(row),
        hasStatement: row.statement_date !== null || docs.some((d) => d.kind === "statement"),
        paidCents: Number(paid[0]?.paid ?? 0),
        sha256s: docs.map((d) => d.sha256),
      });
    }
    return entries;
  }

  return {
    async upsertBill(payeeId, period) {
      const entries = await listBillsForMonth(payeeId, period);
      return entries.length > 0 ? entries[0].bill : createBill(payeeId, period);
    },

    createBill,
    listBillsForMonth,

    getBill,

    async deleteBill(id) {
      const result = await db.execute("DELETE FROM bills WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },

    async updateFields(billId, update) {
      assertCents(update.amount_due_cents, "Amount due");
      assertDate(update.due_date, "Due date");
      assertDate(update.statement_date, "Statement date");
      const sets: string[] = ["fields_reviewed = ?"];
      const params: SqlValue[] = [update.reviewed ? 1 : 0];
      const add = (column: string, value: SqlValue | undefined): void => {
        if (value !== undefined) {
          sets.push(`${column} = ?`);
          params.push(value);
        }
      };
      add("amount_due_cents", update.amount_due_cents);
      add("due_date", update.due_date);
      add("statement_date", update.statement_date);
      add("notes", update.notes);
      await db.execute(`UPDATE bills SET ${sets.join(", ")} WHERE id = ?`, [...params, billId]);
      return getBill(billId);
    },

    async addDocument(billId, doc) {
      if (!KINDS.has(doc.kind))
        throw new ValidationError(`Unknown bill document kind: ${doc.kind}.`);
      if (!SOURCES.has(doc.source)) {
        throw new ValidationError(`Unknown bill document source: ${doc.source}.`);
      }
      assertCents(doc.amount_cents, "Document amount");
      assertDate(doc.doc_date, "Document date");
      return db.transaction(async (tx) => {
        const existing = await tx.select<BillDocument>(
          "SELECT * FROM bill_documents WHERE bill_id = ? AND sha256 = ?",
          [billId, doc.sha256],
        );
        if (existing.length > 0) return { document: existing[0], added: false };
        const result = await tx.execute(
          `INSERT INTO bill_documents
             (bill_id, kind, archived_path, sha256, original_name, source, amount_cents,
              doc_date, page_count, pages_unread)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            billId,
            doc.kind,
            doc.archived_path,
            doc.sha256,
            doc.original_name,
            doc.source,
            doc.amount_cents ?? null,
            doc.doc_date ?? null,
            doc.page_count ?? null,
            doc.pages_unread ?? 0,
          ],
        );
        await insertDocumentPages(tx, "bill", result.lastInsertId, doc.pages ?? []);
        const rows = await tx.select<BillDocument>("SELECT * FROM bill_documents WHERE id = ?", [
          result.lastInsertId,
        ]);
        return { document: rows[0], added: true };
      });
    },

    async removeDocument(documentId) {
      const result = await db.execute("DELETE FROM bill_documents WHERE id = ?", [documentId]);
      return result.rowsAffected > 0;
    },

    async documentsAtPath(archivedPath) {
      const rows = await db.select<{ count: number }>(
        `SELECT (SELECT COUNT(*) FROM bill_documents WHERE archived_path = ?)
              + (SELECT COUNT(*) FROM insurance_documents WHERE archived_path = ?) AS count`,
        [archivedPath, archivedPath],
      );
      return Number(rows[0]?.count ?? 0);
    },

    listDocuments(billId) {
      return db.select<BillDocument>(
        "SELECT * FROM bill_documents WHERE bill_id = ? ORDER BY kind, id",
        [billId],
      );
    },

    listForYear,

    async getStatusForYear(year, today) {
      const details = await listForYear(year);
      return details.map((b) => {
        const counts: BillDocumentCounts = { statement: 0, payment: 0, other: 0 };
        for (const d of b.documents) counts[d.kind] += 1;
        return {
          bill_id: b.id,
          payee_id: b.payee_id,
          period: b.period,
          amountDueCents: b.amount_due_cents,
          statementDate: b.statement_date,
          paidCents: b.paid_cents,
          status: billStatus(
            b.amount_due_cents,
            b.paid_cents,
            b.due_date,
            today,
            b.documents.length > 0,
          ),
          documentCounts: counts,
        };
      });
    },

    listDue(fromDate, toDate) {
      return dueBills("b.due_date >= ? AND b.due_date <= ?", [fromDate, toDate], fromDate);
    },

    async listOverdue(today) {
      const rows = await dueBills("b.due_date < ?", [today], today);
      return rows.filter((r) => r.status === "overdue");
    },

    async listBillsForMatching() {
      const rows = await db.select<{
        id: number;
        payee_id: number;
        payee_name: string;
        amount_due_cents: number | null;
        due_date: string | null;
        statement_date: string | null;
        period: string;
        paid: number;
      }>(
        `SELECT b.id, b.payee_id, p.name AS payee_name, b.amount_due_cents, b.due_date,
                b.statement_date, b.period,
                COALESCE((SELECT SUM(l.amount_cents) FROM bill_payment_links l WHERE l.bill_id = b.id), 0) AS paid
         FROM bills b JOIN payees p ON p.id = b.payee_id
         ORDER BY b.period, b.id`,
      );
      const pay = await db.select<{
        bill_id: number;
        amount_cents: number | null;
        doc_date: string | null;
      }>(
        `SELECT bill_id, amount_cents, doc_date FROM bill_documents
         WHERE kind = 'payment' AND (amount_cents IS NOT NULL OR doc_date IS NOT NULL)
         ORDER BY id DESC`,
      );
      const payByBill = new Map<number, { amount_cents: number | null; doc_date: string | null }>();
      for (const p of pay) if (!payByBill.has(p.bill_id)) payByBill.set(p.bill_id, p);
      return rows
        .filter((r) => r.amount_due_cents === null || r.paid < r.amount_due_cents)
        .map((r) => ({
          bill_id: r.id,
          payee_id: r.payee_id,
          payee_name: r.payee_name,
          amount_due_cents: r.amount_due_cents,
          due_date: r.due_date,
          statement_date: r.statement_date,
          payment_amount_cents: payByBill.get(r.id)?.amount_cents ?? null,
          payment_date: payByBill.get(r.id)?.doc_date ?? null,
          period: r.period,
        }));
    },

    listCandidateTransactions(query) {
      return db.select<BillTxnCandidate>(
        `SELECT t.id AS transaction_id, t.date AS date, t.payee_id AS payee_id,
                p.name AS payee_name, t.memo AS memo, SUM(s.amount_cents) AS amount_cents
         FROM transactions t
         JOIN splits s ON s.transaction_id = t.id AND s.amount_cents > 0
         JOIN accounts a ON a.id = s.account_id AND a.type = 'EXPENSE'
         LEFT JOIN payees p ON p.id = t.payee_id
         WHERE t.date >= ? AND t.date <= ?
           AND t.id NOT IN (SELECT transaction_id FROM bill_payment_links)
         GROUP BY t.id
         ORDER BY t.date, t.id`,
        [query.from, query.to],
      );
    },

    async linkPayment(billId, transactionId, amountCents, source) {
      if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
        throw new ValidationError("A payment link needs a positive amount in whole cents.");
      }
      await db.execute(
        `INSERT OR IGNORE INTO bill_payment_links (bill_id, transaction_id, amount_cents, source)
         VALUES (?, ?, ?, ?)`,
        [billId, transactionId, amountCents, source],
      );
      const rows = await db.select<BillPaymentLink>(
        "SELECT * FROM bill_payment_links WHERE bill_id = ? AND transaction_id = ?",
        [billId, transactionId],
      );
      return rows[0];
    },

    async unlinkPayment(billId, transactionId) {
      const result = await db.execute(
        "DELETE FROM bill_payment_links WHERE bill_id = ? AND transaction_id = ?",
        [billId, transactionId],
      );
      return result.rowsAffected > 0;
    },

    async moveItems(fromBillId, toBillId, items) {
      if (fromBillId === toBillId) return { links: 0, documents: 0 };
      const [from, to] = [await getBill(fromBillId), await getBill(toBillId)];
      if (from === null || to === null) throw new ValidationError("That bill no longer exists.");
      if (from.payee_id !== to.payee_id || from.period !== to.period) {
        throw new ValidationError("Items can move only between bills of the same payee and month.");
      }
      let links = 0;
      for (const transactionId of items.transactionIds ?? []) {
        const clash = await db.select<{ id: number }>(
          "SELECT id FROM bill_payment_links WHERE bill_id = ? AND transaction_id = ?",
          [toBillId, transactionId],
        );
        if (clash.length > 0)
          throw new ValidationError("That payment is already on the other bill.");
        const result = await db.execute(
          "UPDATE bill_payment_links SET bill_id = ? WHERE bill_id = ? AND transaction_id = ?",
          [toBillId, fromBillId, transactionId],
        );
        links += result.rowsAffected;
      }
      let documents = 0;
      for (const documentId of items.documentIds ?? []) {
        const clash = await db.select<{ id: number }>(
          `SELECT t.id FROM bill_documents t JOIN bill_documents f ON f.sha256 = t.sha256
           WHERE t.bill_id = ? AND f.id = ? AND f.bill_id = ?`,
          [toBillId, documentId, fromBillId],
        );
        if (clash.length > 0) throw new ValidationError("That file is already on the other bill.");
        const result = await db.execute(
          "UPDATE bill_documents SET bill_id = ? WHERE id = ? AND bill_id = ?",
          [toBillId, documentId, fromBillId],
        );
        documents += result.rowsAffected;
      }
      return { links, documents };
    },

    listLinks() {
      return db.select<BillIgnorePair>(
        "SELECT bill_id, transaction_id FROM bill_payment_links ORDER BY id",
      );
    },

    async ignoreMatch(billId, transactionId) {
      await db.execute(
        "INSERT OR IGNORE INTO bill_match_ignores (bill_id, transaction_id) VALUES (?, ?)",
        [billId, transactionId],
      );
    },

    listIgnores() {
      return db.select<BillIgnorePair>(
        "SELECT bill_id, transaction_id FROM bill_match_ignores ORDER BY bill_id, transaction_id",
      );
    },

    async listIndexedPaths() {
      const rows = await db.select<{ archived_path: string }>(
        "SELECT archived_path FROM bill_documents ORDER BY archived_path",
      );
      return rows.map((r) => r.archived_path);
    },

    async indexRows() {
      const rows = await db.select<{
        payee: string;
        period: string;
        kind: BillsIndexRow["kind"];
        path: string;
        sha256: string;
        amount_due_cents: number | null;
        paid_cents: number;
        due_date: string | null;
        statement_date: string | null;
        original_name: string;
      }>(
        `SELECT p.name AS payee, b.period AS period, d.kind AS kind, d.archived_path AS path,
                d.sha256 AS sha256, b.amount_due_cents AS amount_due_cents,
                COALESCE((SELECT SUM(l.amount_cents) FROM bill_payment_links l WHERE l.bill_id = b.id), 0) AS paid_cents,
                b.due_date AS due_date, b.statement_date AS statement_date,
                d.original_name AS original_name
         FROM bill_documents d JOIN bills b ON b.id = d.bill_id JOIN payees p ON p.id = b.payee_id
         ORDER BY p.name, b.period, d.kind, d.archived_path`,
      );
      return rows;
    },

    listPages(owner, documentId) {
      return db.select<DocumentPageText>(
        `SELECT page_no, text FROM document_pages
         WHERE owner = ? AND document_id = ? ORDER BY page_no`,
        [owner, documentId],
      );
    },

    documentsByPath(archivedPath) {
      return db.select<{ owner: DocumentOwner; document_id: number; parent_id: number }>(
        `SELECT 'insurance' AS owner, id AS document_id, policy_id AS parent_id
           FROM insurance_documents WHERE archived_path = ?
         UNION ALL
         SELECT 'bill' AS owner, id AS document_id, bill_id AS parent_id
           FROM bill_documents WHERE archived_path = ?
         ORDER BY owner DESC, document_id`,
        [archivedPath, archivedPath],
      );
    },

    async searchPages(query, limit) {
      const match = ftsQuery(query);
      if (match === null) return [];
      const cap = Math.max(1, Math.min(Math.trunc(limit) || 1, 200));
      return db.select<DocumentPageHit>(
        `SELECT dp.owner AS owner, dp.document_id AS document_id,
                COALESCE(bd.bill_id, idoc.policy_id) AS parent_id,
                COALESCE(bd.archived_path, idoc.archived_path) AS archived_path,
                COALESCE(bd.original_name, idoc.original_name) AS original_name,
                dp.page_no AS page_no,
                snippet(document_pages_fts, 0, '[', ']', '...', 14) AS snippet
         FROM document_pages_fts
         JOIN document_pages dp ON dp.id = document_pages_fts.rowid
         LEFT JOIN bill_documents bd ON dp.owner = 'bill' AND bd.id = dp.document_id
         LEFT JOIN insurance_documents idoc ON dp.owner = 'insurance' AND idoc.id = dp.document_id
         WHERE document_pages_fts MATCH ?
         ORDER BY document_pages_fts.rank, dp.id
         LIMIT ?`,
        [match, cap],
      );
    },
  };
}
