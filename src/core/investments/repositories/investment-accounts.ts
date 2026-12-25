/** Investment-account details (`investment_accounts`, migration 0034): one row per account. */
import type { Database } from "../../db";
import { ValidationError } from "../../errors";
import {
  COST_BASIS_METHODS,
  INVESTMENT_ACCOUNT_KINDS,
  RETIREMENT_TYPES,
  INVESTMENT_TAX_TREATMENTS,
  type InvestmentAccount,
  type InvestmentAccountInput,
} from "../investment-types";

export interface InvestmentAccountsRepo {
  /** The account's investment details, or `null` when it has none. */
  get(accountId: number): Promise<InvestmentAccount | null>;
  /**
   * Insert or replace the account's details. A retirement account needs a
   * `retirement_type`; any other kind must not have one.
   */
  set(accountId: number, input: InvestmentAccountInput): Promise<InvestmentAccount>;
  /** Every investment account's details, ordered by account id. */
  list(): Promise<InvestmentAccount[]>;
  /** Delete the details row only (the ledger account stays); false when there was none. */
  delete(accountId: number): Promise<boolean>;
}

const COLUMNS = "account_id, kind, retirement_type, tax_treatment, institution, cost_basis_method";

export function createInvestmentAccountsRepo(db: Database): InvestmentAccountsRepo {
  async function get(accountId: number): Promise<InvestmentAccount | null> {
    const rows = await db.select<InvestmentAccount>(
      `SELECT ${COLUMNS} FROM investment_accounts WHERE account_id = ?`,
      [accountId],
    );
    return rows[0] ?? null;
  }

  return {
    get,

    list() {
      return db.select<InvestmentAccount>(
        `SELECT ${COLUMNS} FROM investment_accounts ORDER BY account_id`,
      );
    },

    async delete(accountId) {
      const existing = await get(accountId);
      if (existing === null) return false;
      await db.execute("DELETE FROM investment_accounts WHERE account_id = ?", [accountId]);
      return true;
    },

    async set(accountId, input) {
      if (!INVESTMENT_ACCOUNT_KINDS.includes(input.kind)) {
        throw new ValidationError(`Unknown investment account kind: ${String(input.kind)}`);
      }
      const retirementType = input.retirement_type ?? null;
      if (input.kind === "retirement") {
        if (retirementType === null) {
          throw new ValidationError("A retirement account needs a retirement type.");
        }
        if (!RETIREMENT_TYPES.includes(retirementType)) {
          throw new ValidationError(`Unknown retirement type: ${String(retirementType)}`);
        }
      } else if (retirementType !== null) {
        throw new ValidationError("Only a retirement account can have a retirement type.");
      }
      const taxTreatment = input.tax_treatment ?? "taxable";
      if (!INVESTMENT_TAX_TREATMENTS.includes(taxTreatment)) {
        throw new ValidationError(`Unknown tax treatment: ${String(taxTreatment)}`);
      }
      const method = input.cost_basis_method ?? "fifo";
      if (!COST_BASIS_METHODS.includes(method)) {
        throw new ValidationError(`Unknown cost basis method: ${String(method)}`);
      }
      const institution =
        input.institution === undefined || input.institution === null
          ? null
          : input.institution.trim() || null;

      const accounts = await db.select<{ id: number }>("SELECT id FROM accounts WHERE id = ?", [
        accountId,
      ]);
      if (accounts.length === 0) throw new ValidationError("This account no longer exists.");

      await db.execute(
        `INSERT INTO investment_accounts
           (account_id, kind, retirement_type, tax_treatment, institution, cost_basis_method)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET
           kind = excluded.kind,
           retirement_type = excluded.retirement_type,
           tax_treatment = excluded.tax_treatment,
           institution = excluded.institution,
           cost_basis_method = excluded.cost_basis_method`,
        [accountId, input.kind, retirementType, taxTreatment, institution, method],
      );
      const row = await get(accountId);
      if (row === null) throw new ValidationError("This account no longer exists.");
      return row;
    },
  };
}
