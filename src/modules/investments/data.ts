/** Reads and small pure helpers for the Investments module (all data access through src/core). */
import {
  BROKERAGE_CASH_NAME,
  divRoundHalfAway,
  type InvestmentAccount,
  type LedgerAccount,
  type Repositories,
  type Transaction,
} from "../../core";

export interface Brokerage {
  account: LedgerAccount;
  details: InvestmentAccount;
}

/** Placeholder ASSET accounts that have an `investment_accounts` row, in account order. */
export async function listBrokerages(repos: Repositories): Promise<Brokerage[]> {
  if (repos.investmentAccounts === undefined) return [];
  const out: Brokerage[] = [];
  for (const account of await repos.ledger.listAccounts()) {
    if (account.type !== "ASSET" || !account.placeholder || account.archived) continue;
    const details = await repos.investmentAccounts.get(account.id);
    if (details !== null) out.push({ account, details });
  }
  return out;
}

/** True when any open (not archived) brokerage exists (the module's `isActive`). */
export async function hasBrokerage(repos: Repositories): Promise<boolean> {
  if (repos.investmentAccounts === undefined) return false;
  for (const account of await repos.ledger.listAccounts()) {
    if (account.type !== "ASSET" || !account.placeholder || account.archived) continue;
    if ((await repos.investmentAccounts.get(account.id)) !== null) return true;
  }
  return false;
}

/** An investment transaction is one with any split carrying a quantity. */
export function isInvestmentTransaction(tx: Pick<Transaction, "splits">): boolean {
  return tx.splits.some((s) => s.quantity !== undefined && s.quantity !== null);
}

export interface BuyParts {
  holdingAccountId: number;
  cashAccountId: number;
  quantity: number;
  /** Total cost in cents, fee included. */
  totalCents: number;
}

/**
 * The parts of a Buy: exactly two splits, units into a holding account and the same
 * amount out of that brokerage's Cash account. Null for any other kind.
 */
export function buyParts(tx: Transaction, accounts: readonly LedgerAccount[]): BuyParts | null {
  if (tx.splits.length !== 2) return null;
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const holdingSplit = tx.splits.find((s) => (s.quantity ?? 0) > 0);
  const cashSplit = tx.splits.find((s) => s !== holdingSplit);
  if (holdingSplit === undefined || cashSplit === undefined) return null;
  const holding = byId.get(holdingSplit.account_id);
  const cash = byId.get(cashSplit.account_id);
  if (holding === undefined || cash === undefined) return null;
  if (holding.commodity_id === undefined || holding.commodity_id === null) return null;
  if (cash.name !== BROKERAGE_CASH_NAME || cash.parent_id !== holding.parent_id) return null;
  if (holdingSplit.amount_cents <= 0 || cashSplit.amount_cents !== -holdingSplit.amount_cents) {
    return null;
  }
  return {
    holdingAccountId: holding.id,
    cashAccountId: cash.id,
    quantity: holdingSplit.quantity ?? 0,
    totalCents: holdingSplit.amount_cents,
  };
}

/** Price per whole unit (scaled by `priceScale`) of `amountCents` for `quantity` scaled units. */
export function unitPrice(
  amountCents: number,
  quantity: number,
  quantityScale: number,
  priceScale: number,
): number | null {
  if (quantity === 0) return null;
  const n = BigInt(amountCents) * BigInt(quantityScale) * BigInt(priceScale);
  return Number(divRoundHalfAway(n, BigInt(quantity) * 100n));
}

/** Gain as a percent of basis with two decimals, or null without basis. */
export function gainPercent(gainCents: number, basisCents: number): string | null {
  if (basisCents === 0) return null;
  const hundredths = divRoundHalfAway(BigInt(gainCents) * 10000n, BigInt(basisCents));
  const negative = hundredths < 0n;
  const abs = negative ? -hundredths : hundredths;
  return `${negative ? "-" : ""}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}%`;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const KIND_LABELS: Readonly<Record<string, string>> = {
  brokerage: "Brokerage",
  retirement: "Retirement",
  metals_vault: "Metals vault",
  hsa: "HSA",
  taxable: "Taxable",
  tax_deferred: "Tax-deferred",
  tax_free: "Tax-free",
  stock: "Stock",
  etf: "ETF",
  mutual_fund: "Mutual fund",
  bond: "Bond",
  cash_equivalent: "Cash equivalent",
  metal: "Metal",
  other: "Other",
};
