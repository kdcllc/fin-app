import type { Database } from "../db";
import type { NewPayee, Payee, PayeePatch } from "../entities";
import {
  EntityInUseError,
  ForeignKeyViolationError,
  PayeeMergeError,
  ValidationError,
} from "../errors";
import { statementNameKey } from "../payee-key";
import { buildUpdate } from "./helpers";
import { createLedgerRepo, type LedgerRepo } from "./ledger";
import { aliasInsertIfAbsentStatement } from "./payee-aliases";

interface PayeeRow {
  id: number;
  name: string;
  default_category_id: number | null;
  default_account_id: number | null;
  notes: string | null;
  archived: 0 | 1;
}

const COLUMNS = "id, name, default_category_id, default_account_id, notes, archived";

function toPayee(row: PayeeRow): Payee {
  return { ...row, archived: row.archived === 1 };
}

/** Counts of rows that refer to a payee (see `payeeUsageText`). */
export interface PayeeUsage {
  transactions: number;
  bills: number;
  recurringBills: number;
  insurancePolicies: number;
  /** Receipts do not block a delete: their payee is cleared. */
  receipts: number;
}

export interface PayeesRepo {
  /** Active payees by default; pass `includeArchived` for the full set. */
  list(options?: { includeArchived?: boolean }): Promise<Payee[]>;
  /** Fetch by id — returns archived payees too (history stays reachable). */
  get(id: number): Promise<Payee | null>;
  insert(payee: NewPayee): Promise<Payee>;
  /** Apply a partial patch; returns the updated row, or null if `id` is unknown. */
  update(id: number, patch: PayeePatch): Promise<Payee | null>;
  /** Soft-delete: hides from default lists, keeps payment history intact. */
  archive(id: number): Promise<boolean>;
  /** Make an archived payee active again; false for an unknown payee. */
  unarchive(id: number): Promise<boolean>;
  /** What refers to the payee: the rows that keep it from being deleted, and its receipts. */
  usage(id: number): Promise<PayeeUsage>;
  /** Hard delete only when not referenced by any rows. */
  delete(id: number): Promise<boolean>;
  /**
   * Reassign all payments, bills and insurance policies from source payee to survivor payee, then archive
   * the source payee. The survivor also takes the source's aliases and its own
   * name as an alias (unless another live payee's name has the same key),
   * so a later import does not create the source again.
   */
  merge(survivorId: number, sourceId: number): Promise<{ reassignedPayments: number }>;
}

/**
 * Move the source payee's bills to the survivor. A same-period collision keeps the survivor's
 * fields where set (else takes the source's); documents (unless the same file is already on the
 * survivor's bill), links and ignores move over; the source bill is then deleted.
 */
async function mergeBills(txDb: Database, survivorId: number, sourceId: number): Promise<void> {
  const sourceBills = await txDb.select<{ id: number; period: string }>(
    "SELECT id, period FROM bills WHERE payee_id = ? ORDER BY id",
    [sourceId],
  );
  for (const src of sourceBills) {
    const target = await txDb.select<{ id: number }>(
      "SELECT id FROM bills WHERE payee_id = ? AND period = ?",
      [survivorId, src.period],
    );
    if (target.length === 0) {
      await txDb.execute("UPDATE bills SET payee_id = ? WHERE id = ?", [survivorId, src.id]);
      continue;
    }
    const keep = target[0].id;
    await txDb.execute(
      `UPDATE bills SET
         amount_due_cents = COALESCE(amount_due_cents, (SELECT amount_due_cents FROM bills WHERE id = ?)),
         due_date = COALESCE(due_date, (SELECT due_date FROM bills WHERE id = ?)),
         statement_date = COALESCE(statement_date, (SELECT statement_date FROM bills WHERE id = ?)),
         insurance_policy_id = COALESCE(insurance_policy_id, (SELECT insurance_policy_id FROM bills WHERE id = ?)),
         notes = COALESCE(notes, (SELECT notes FROM bills WHERE id = ?)),
         fields_reviewed = MAX(fields_reviewed, (SELECT fields_reviewed FROM bills WHERE id = ?))
       WHERE id = ?`,
      [src.id, src.id, src.id, src.id, src.id, src.id, keep],
    );
    // Same file already on the surviving bill: drop the duplicate (its pages go with it).
    await txDb.execute(
      `DELETE FROM bill_documents WHERE bill_id = ?
         AND sha256 IN (SELECT sha256 FROM bill_documents WHERE bill_id = ?)`,
      [src.id, keep],
    );
    await txDb.execute("UPDATE bill_documents SET bill_id = ? WHERE bill_id = ?", [keep, src.id]);
    await txDb.execute(`UPDATE OR IGNORE bill_payment_links SET bill_id = ? WHERE bill_id = ?`, [
      keep,
      src.id,
    ]);
    await txDb.execute("UPDATE OR IGNORE bill_match_ignores SET bill_id = ? WHERE bill_id = ?", [
      keep,
      src.id,
    ]);
    await txDb.execute("DELETE FROM bills WHERE id = ?", [src.id]);
  }
}

export function createPayeesRepo(
  db: Database,
  ledger: LedgerRepo = createLedgerRepo(db),
): PayeesRepo {
  async function get(id: number): Promise<Payee | null> {
    const rows = await db.select<PayeeRow>(`SELECT ${COLUMNS} FROM payees WHERE id = ?`, [id]);
    return rows.length > 0 ? toPayee(rows[0]) : null;
  }

  async function getFrom(database: Database, id: number): Promise<Payee | null> {
    const rows = await database.select<PayeeRow>(`SELECT ${COLUMNS} FROM payees WHERE id = ?`, [
      id,
    ]);
    return rows.length > 0 ? toPayee(rows[0]) : null;
  }

  function assertValidNewPayee(payee: NewPayee): void {
    if (payee.name.trim().length === 0) {
      throw new ValidationError("Payee name is required.");
    }
  }

  function assertValidPayeePatch(patch: PayeePatch): void {
    if (patch.name !== undefined && patch.name.trim().length === 0) {
      throw new ValidationError("Payee name is required.");
    }
  }

  /** Unknown id → ForeignKeyViolationError; existing but not an EXPENSE category → ValidationError. */
  async function assertDefaultCategory(id: number | null | undefined): Promise<void> {
    if (id === undefined || id === null) return;
    const account = await ledger.getAccount(id);
    if (account === null) {
      throw new ForeignKeyViolationError(`Default category ${id} does not exist.`);
    }
    if (account.type !== "EXPENSE" || account.system_role !== null || account.placeholder) {
      throw new ValidationError("A payee's default category must be an expense category.");
    }
  }

  /** Unknown id → ForeignKeyViolationError; existing but not a funding account → ValidationError. */
  async function assertDefaultAccount(id: number | null | undefined): Promise<void> {
    if (id === undefined || id === null) return;
    const account = await ledger.getAccount(id);
    if (account === null) {
      throw new ForeignKeyViolationError(`Default account ${id} does not exist.`);
    }
    if (
      (account.type !== "ASSET" && account.type !== "LIABILITY") ||
      account.system_role !== null ||
      account.placeholder
    ) {
      throw new ValidationError("A payee's default account must be a funding account.");
    }
  }

  async function count(sql: string, params: Array<string | number | null>): Promise<number> {
    const rows = await db.select<{ count: number }>(sql, params);
    return rows[0]?.count ?? 0;
  }

  return {
    async list({ includeArchived = false } = {}) {
      const where = includeArchived ? "" : " WHERE archived = 0";
      const rows = await db.select<PayeeRow>(
        `SELECT ${COLUMNS} FROM payees${where} ORDER BY name, id`,
      );
      return rows.map(toPayee);
    },

    get,

    async insert(payee) {
      assertValidNewPayee(payee);
      await assertDefaultCategory(payee.default_category_id);
      await assertDefaultAccount(payee.default_account_id);
      const result = await db.execute(
        "INSERT INTO payees (name, default_category_id, default_account_id, notes) VALUES (?, ?, ?, ?)",
        [
          payee.name,
          payee.default_category_id ?? null,
          payee.default_account_id ?? null,
          payee.notes ?? null,
        ],
      );
      const created = await get(result.lastInsertId);
      if (!created) throw new Error(`payees.insert: row ${result.lastInsertId} missing`);
      return created;
    },

    async update(id, patch) {
      assertValidPayeePatch(patch);
      await assertDefaultCategory(patch.default_category_id);
      await assertDefaultAccount(patch.default_account_id);
      const statement = buildUpdate(
        "payees",
        {
          name: patch.name,
          default_category_id: patch.default_category_id,
          default_account_id: patch.default_account_id,
          notes: patch.notes,
        },
        id,
      );
      if (statement) await db.execute(statement.sql, statement.params);
      return get(id);
    },

    async archive(id) {
      const result = await db.execute("UPDATE payees SET archived = 1 WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },

    async unarchive(id) {
      const result = await db.execute("UPDATE payees SET archived = 0 WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },

    async usage(id) {
      const [transactions, bills, recurringBills, insurancePolicies, receipts] = await Promise.all([
        count("SELECT COUNT(*) AS count FROM transactions WHERE payee_id = ?", [id]),
        count("SELECT COUNT(*) AS count FROM bills WHERE payee_id = ?", [id]),
        count("SELECT COUNT(*) AS count FROM recurring_bills WHERE payee_id = ?", [id]),
        count("SELECT COUNT(*) AS count FROM insurance_policies WHERE payee_id = ?", [id]),
        count("SELECT COUNT(*) AS count FROM receipts WHERE payee_id = ?", [id]),
      ]);
      return { transactions, bills, recurringBills, insurancePolicies, receipts };
    },

    async delete(id) {
      const existing = await get(id);
      if (!existing) return false;

      const paymentRefs = await count(
        "SELECT COUNT(*) AS count FROM transactions WHERE payee_id = ?",
        [id],
      );
      if (paymentRefs > 0) {
        throw new EntityInUseError(
          "Cannot delete this payee because payment history references it. Archive the payee instead.",
        );
      }

      const recurringRefs = await count(
        "SELECT COUNT(*) AS count FROM recurring_bills WHERE payee_id = ?",
        [id],
      );
      if (recurringRefs > 0) {
        throw new EntityInUseError(
          "Cannot delete this payee because recurring bills still reference it.",
        );
      }

      const billRefs = await count("SELECT COUNT(*) AS count FROM bills WHERE payee_id = ?", [id]);
      const policyRefs = await count(
        "SELECT COUNT(*) AS count FROM insurance_policies WHERE payee_id = ?",
        [id],
      );
      if (billRefs + policyRefs > 0) {
        const parts = [
          billRefs > 0 ? `${billRefs} bill${billRefs === 1 ? "" : "s"}` : null,
          policyRefs > 0 ? `${policyRefs} insurance polic${policyRefs === 1 ? "y" : "ies"}` : null,
        ].filter((p): p is string => p !== null);
        throw new EntityInUseError(
          `Cannot delete this payee because it has ${parts.join(" and ")}. Archive the payee instead.`,
        );
      }

      const result = await db.execute("DELETE FROM payees WHERE id = ?", [id]);
      return result.rowsAffected > 0;
    },

    async merge(survivorId, sourceId) {
      if (survivorId === sourceId) {
        throw new PayeeMergeError("Cannot merge a payee into itself.");
      }

      return db.transaction(async (txDb) => {
        const survivor = await getFrom(txDb, survivorId);
        if (!survivor) {
          throw new PayeeMergeError("Cannot merge payees: survivor payee was not found.");
        }
        if (survivor.archived) {
          throw new PayeeMergeError("Cannot merge into an archived payee.");
        }

        const source = await getFrom(txDb, sourceId);
        if (!source) {
          throw new PayeeMergeError("Cannot merge payees: source payee was not found.");
        }
        if (source.archived) {
          throw new PayeeMergeError("Cannot merge an already archived payee.");
        }

        const reassigned = await txDb.execute(
          "UPDATE transactions SET payee_id = ? WHERE payee_id = ?",
          [survivorId, sourceId],
        );

        await txDb.execute("UPDATE recurring_bills SET payee_id = ? WHERE payee_id = ?", [
          survivorId,
          sourceId,
        ]);

        await txDb.execute("UPDATE payee_aliases SET payee_id = ? WHERE payee_id = ?", [
          survivorId,
          sourceId,
        ]);

        await txDb.execute("UPDATE insurance_policies SET payee_id = ? WHERE payee_id = ?", [
          survivorId,
          sourceId,
        ]);
        await mergeBills(txDb, survivorId, sourceId);

        const nameKey = statementNameKey(source.name);
        const others = await txDb.select<{ name: string }>(
          "SELECT name FROM payees WHERE archived = 0 AND id NOT IN (?, ?)",
          [survivorId, sourceId],
        );
        // A key another live payee shares ("Loan 1111", "Loan 3333") does not mean the survivor.
        if (nameKey !== null && !others.some((p) => statementNameKey(p.name) === nameKey)) {
          const remember = aliasInsertIfAbsentStatement(nameKey, survivorId);
          await txDb.execute(remember.sql, remember.params);
        }

        await txDb.execute("UPDATE payees SET archived = 1 WHERE id = ?", [sourceId]);

        return { reassignedPayments: reassigned.rowsAffected };
      });
    },
  };
}
