/** Tax-line repository. All tax-line SQL lives here. */
import type { Database } from "../db";
import type { AccountTaxLineMapping, TaxLine, TaxLineKind } from "../chat-types";
import { ValidationError } from "../errors";

export interface TaxLinesRepo {
  /** `includeArchived` defaults to false. */
  list(options?: { includeArchived?: boolean }): Promise<TaxLine[]>;
  listMappings(): Promise<AccountTaxLineMapping[]>;
  getAccountTaxLine(accountId: number): Promise<number | null>;
  setAccountTaxLine(accountId: number, taxLineId: number | null): Promise<void>;
}

interface TaxLineRow {
  id: number;
  code: string;
  form: string;
  line: string | null;
  label: string;
  txf_code: string | null;
  kind: TaxLineKind;
  sort_order: number;
  archived: number;
}

/** Effective tax line per account: own mapping, else the nearest mapped ancestor. */
export function resolveEffectiveTaxLines(
  accounts: { id: number; parentId: number | null }[],
  mappings: AccountTaxLineMapping[],
): Map<number, number | null> {
  const mapped = new Map<number, number>();
  for (const m of mappings) mapped.set(m.accountId, m.taxLineId);
  const parentOf = new Map<number, number | null>();
  for (const a of accounts) parentOf.set(a.id, a.parentId);

  const result = new Map<number, number | null>();
  for (const account of accounts) {
    let found: number | null = null;
    const visited = new Set<number>();
    let current: number | null = account.id;
    while (current !== null && !visited.has(current)) {
      visited.add(current);
      const own = mapped.get(current);
      if (own !== undefined) {
        found = own;
        break;
      }
      current = parentOf.get(current) ?? null;
    }
    result.set(account.id, found);
  }
  return result;
}

function toTaxLine(row: TaxLineRow): TaxLine {
  return {
    id: row.id,
    code: row.code,
    form: row.form,
    line: row.line,
    label: row.label,
    txfCode: row.txf_code,
    kind: row.kind,
    sortOrder: row.sort_order,
    archived: row.archived === 1,
  };
}

export function createTaxLinesRepo(db: Database): TaxLinesRepo {
  return {
    async list(options) {
      const where = options?.includeArchived ? "" : "WHERE archived = 0";
      const rows = await db.select<TaxLineRow>(
        `SELECT id, code, form, line, label, txf_code, kind, sort_order, archived
         FROM tax_lines ${where} ORDER BY sort_order, id`,
      );
      return rows.map(toTaxLine);
    },

    async listMappings() {
      const rows = await db.select<{ account_id: number; tax_line_id: number }>(
        "SELECT account_id, tax_line_id FROM account_tax_lines ORDER BY account_id",
      );
      return rows.map((r) => ({ accountId: r.account_id, taxLineId: r.tax_line_id }));
    },

    async getAccountTaxLine(accountId) {
      const rows = await db.select<{ tax_line_id: number }>(
        "SELECT tax_line_id FROM account_tax_lines WHERE account_id = ?",
        [accountId],
      );
      return rows.length > 0 ? rows[0].tax_line_id : null;
    },

    async setAccountTaxLine(accountId, taxLineId) {
      await db.transaction(async (tx) => {
        const accounts = await tx.select<{ id: number }>("SELECT id FROM accounts WHERE id = ?", [
          accountId,
        ]);
        if (accounts.length === 0) throw new ValidationError(`Unknown account id ${accountId}`);
        if (taxLineId === null) {
          await tx.execute("DELETE FROM account_tax_lines WHERE account_id = ?", [accountId]);
          return;
        }
        const lines = await tx.select<{ id: number }>("SELECT id FROM tax_lines WHERE id = ?", [
          taxLineId,
        ]);
        if (lines.length === 0) throw new ValidationError(`Unknown tax line id ${taxLineId}`);
        await tx.execute(
          `INSERT INTO account_tax_lines (account_id, tax_line_id) VALUES (?, ?)
           ON CONFLICT(account_id) DO UPDATE SET tax_line_id = excluded.tax_line_id`,
          [accountId, taxLineId],
        );
      });
    },
  };
}
