/** Reads for the export core: accounts, and the transactions with their splits in a date range. */
import type { Database } from "../db";
import type { ExportAccount, ExportAccountKind, ExportRequest } from "../export/types";

/** An account as the export reads it, with its full path. */
export interface ExportAccountRow extends ExportAccount {
  /** True for a holding account (shares or metals). */
  holding: boolean;
  placeholder: boolean;
  /** Parent account id; null only for the five roots. */
  parentId: number | null;
}

export interface ExportTransactionRow {
  id: number;
  date: string;
  payee: string;
  memo: string | null;
  checkNumber: string | null;
}

export interface ExportSplitRow {
  transactionId: number;
  accountId: number;
  /** Signed integer cents, debit-positive. */
  amountCents: number;
  memo: string | null;
}

export interface ExportRepo {
  /** Every account (archived and placeholder ones too) with its full ":" path. */
  listAccounts(): Promise<ExportAccountRow[]>;
  /**
   * The transactions dated within the request (inclusive) that have a split on a chosen account,
   * with ALL their splits. Two bulk queries; ordered by date then id (splits by id).
   */
  listTransactions(
    request: ExportRequest,
  ): Promise<{ transactions: ExportTransactionRow[]; splits: ExportSplitRow[] }>;
}

interface RawAccount {
  id: number;
  name: string;
  type: ExportAccount["type"];
  subtype: string | null;
  parent_id: number | null;
  placeholder: number;
  system_role: string | null;
  archived: number;
  commodity_id: number | null;
}

function accountKind(type: ExportAccount["type"], subtype: string | null): ExportAccountKind {
  switch (type) {
    case "ASSET":
      if (subtype === "bank" || subtype === "savings") return "bank";
      if (subtype === "cash") return "cash";
      return "other_asset";
    case "LIABILITY":
      return subtype === "credit_card" ? "credit_card" : "other_liability";
    case "INCOME":
      return "income";
    case "EXPENSE":
      return "expense";
    default:
      return "equity";
  }
}

export function createExportRepo(db: Database): ExportRepo {
  return {
    async listAccounts() {
      const raw = await db.select<RawAccount>(
        `SELECT id, name, type, subtype, parent_id, placeholder, system_role, archived, commodity_id
           FROM accounts ORDER BY id`,
      );
      const byId = new Map(raw.map((a) => [a.id, a]));
      const pathOf = (a: RawAccount): string => {
        const names: string[] = [];
        const seen = new Set<number>();
        let cur: RawAccount | undefined = a;
        while (cur !== undefined && !seen.has(cur.id)) {
          seen.add(cur.id);
          // The five root accounts are not part of a path.
          if (cur.parent_id !== null) names.unshift(cur.name);
          cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
        }
        return names.length > 0 ? names.join(":") : a.name;
      };
      return raw.map((a) => ({
        id: a.id,
        name: pathOf(a),
        type: a.type,
        kind: accountKind(a.type, a.subtype),
        archived: a.archived === 1,
        holding: a.commodity_id !== null,
        placeholder: a.placeholder === 1,
        parentId: a.parent_id,
      }));
    },

    async listTransactions(request) {
      const params: (string | number)[] = [request.from, request.to];
      let filter = "";
      if (request.accountIds !== "all") {
        if (request.accountIds.length === 0) return { transactions: [], splits: [] };
        const marks = request.accountIds.map(() => "?").join(",");
        filter = ` AND EXISTS (SELECT 1 FROM splits f WHERE f.transaction_id = t.id AND f.account_id IN (${marks}))`;
        params.push(...request.accountIds);
      }
      const where = `t.date >= ? AND t.date <= ?${filter}`;
      const txs = await db.select<{
        id: number;
        date: string;
        payee: string | null;
        memo: string | null;
        check_number: string | null;
      }>(
        `SELECT t.id, t.date, p.name AS payee, t.memo, t.check_number
           FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id
          WHERE ${where} ORDER BY t.date, t.id`,
        params,
      );
      const splits = await db.select<{
        transaction_id: number;
        account_id: number;
        amount_cents: number;
        memo: string | null;
      }>(
        `SELECT s.transaction_id, s.account_id, s.amount_cents, s.memo
           FROM splits s JOIN transactions t ON t.id = s.transaction_id
          WHERE ${where} ORDER BY s.transaction_id, s.id`,
        params,
      );
      return {
        transactions: txs.map((t) => ({
          id: t.id,
          date: t.date,
          payee: t.payee ?? "",
          memo: t.memo,
          checkNumber: t.check_number,
        })),
        splits: splits.map((s) => ({
          transactionId: s.transaction_id,
          accountId: s.account_id,
          amountCents: s.amount_cents,
          memo: s.memo,
        })),
      };
    },
  };
}
