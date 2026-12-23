/** Bank-details repository. All SQL for the account bank-details feature lives here. */
import type { Database } from "../db";
import {
  BANK_DETAILS_FIELDS,
  EMPTY_BANK_DETAILS,
  numbersFromStatementKey,
  parseBankDetails,
  type BankDetails,
  type BankDetailsInput,
  type StatementNumbers,
} from "../bank-details";
import { ValidationError } from "../errors";

export interface BankDetailsRepo {
  /** The account's details, or `null` when it has no row. */
  get(accountId: number): Promise<BankDetails | null>;
  /**
   * Upsert only the keys present in `patch` (undefined = absent); re-validates them.
   * When every column ends up NULL the row is deleted and `null` is returned.
   */
  save(accountId: number, patch: Partial<BankDetails>): Promise<BankDetails | null>;
  /** Routing and account numbers found in the account's imported statement keys, newest first. */
  statementNumbers(accountId: number): Promise<StatementNumbers | null>;
}

const COLUMNS = BANK_DETAILS_FIELDS.join(", ");

export function createBankDetailsRepo(db: Database): BankDetailsRepo {
  async function getFrom(handle: Database, accountId: number): Promise<BankDetails | null> {
    const rows = await handle.select<BankDetails>(
      `SELECT ${COLUMNS} FROM account_bank_details WHERE account_id = ?`,
      [accountId],
    );
    return rows[0] ?? null;
  }

  async function saveIn(
    handle: Database,
    accountId: number,
    patch: Partial<BankDetails>,
  ): Promise<BankDetails | null> {
    const accounts = await handle.select<{
      type: string;
      placeholder: number;
      system_role: string | null;
    }>("SELECT type, placeholder, system_role FROM accounts WHERE id = ?", [accountId]);
    const account = accounts[0];
    if (account === undefined) {
      throw new ValidationError("This account no longer exists.");
    }
    if (
      (account.type !== "ASSET" && account.type !== "LIABILITY") ||
      account.system_role !== null ||
      account.placeholder !== 0
    ) {
      throw new ValidationError("Bank details can only be saved on a bank, card or loan account.");
    }

    const existing = await getFrom(handle, accountId);
    const merged: BankDetails = { ...EMPTY_BANK_DETAILS, ...(existing ?? {}) };
    for (const field of BANK_DETAILS_FIELDS) {
      const value = patch[field];
      if (value === undefined) continue;
      // Core never trusts the UI: re-validate and normalise every present value.
      const input = Object.fromEntries(BANK_DETAILS_FIELDS.map((f) => [f, ""])) as BankDetailsInput;
      input[field] = value ?? "";
      const { values, errors } = parseBankDetails(input, [field]);
      const error = errors[field];
      if (error !== undefined) throw new ValidationError(error);
      merged[field] = values[field] ?? null;
    }

    if (BANK_DETAILS_FIELDS.every((f) => merged[f] === null)) {
      if (existing !== null) {
        await handle.execute("DELETE FROM account_bank_details WHERE account_id = ?", [accountId]);
      }
      return null;
    }

    const placeholders = BANK_DETAILS_FIELDS.map(() => "?").join(", ");
    const updates = BANK_DETAILS_FIELDS.map((f) => `${f} = excluded.${f}`).join(", ");
    await handle.execute(
      `INSERT INTO account_bank_details (account_id, ${COLUMNS}) VALUES (?, ${placeholders})
       ON CONFLICT(account_id) DO UPDATE SET ${updates}, updated_at = datetime('now')`,
      [accountId, ...BANK_DETAILS_FIELDS.map((f) => merged[f])],
    );
    return merged;
  }

  return {
    get: (accountId) => getFrom(db, accountId),

    // F3: the read and the write run in ONE transaction (inline when already inside one).
    save: (accountId, patch) => db.transaction((tx) => saveIn(tx, accountId, patch)),

    async statementNumbers(accountId) {
      const rows = await db.select<{ statement_key: string }>(
        `SELECT statement_key FROM statement_accounts WHERE account_id = ?
         ORDER BY updated_at DESC, id DESC`,
        [accountId],
      );
      for (const row of rows) {
        const numbers = numbersFromStatementKey(row.statement_key);
        if (numbers !== null) return numbers;
      }
      return null;
    },
  };
}
