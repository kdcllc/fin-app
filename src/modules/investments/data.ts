/** Reads and small pure helpers for the Investments module (all data access through src/core). */
import {
  BROKERAGE_CASH_NAME,
  divRoundHalfAway,
  type Commodity,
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

/** True when any open (not archived) brokerage exists. */
export async function hasBrokerage(repos: Repositories): Promise<boolean> {
  if (repos.investmentAccounts === undefined) return false;
  for (const account of await repos.ledger.listAccounts()) {
    if (account.type !== "ASSET" || !account.placeholder || account.archived) continue;
    if ((await repos.investmentAccounts.get(account.id)) !== null) return true;
  }
  return false;
}

/**
 * True when any brokerage exists, open or closed: the Portfolio page stays reachable while only
 * closed brokerages remain, so Reopen is always available.
 */
export async function hasAnyBrokerage(repos: Repositories): Promise<boolean> {
  if (repos.investmentAccounts === undefined) return false;
  for (const account of await repos.ledger.listAccounts()) {
    if (account.type !== "ASSET" || !account.placeholder) continue;
    if ((await repos.investmentAccounts.get(account.id)) !== null) return true;
  }
  return false;
}

/**
 * The install probe: any brokerage or retirement investment account (archived included) or any
 * metal product means the book already uses the module.
 */
export async function hasInvestmentsData(repos: Repositories): Promise<boolean> {
  if (repos.investmentAccounts !== undefined && (await repos.investmentAccounts.list()).length > 0)
    return true;
  return (await repos.metalProducts.list()).length > 0;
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

export interface HoldingChoice {
  account: LedgerAccount;
  brokerageId: number;
  brokerageName: string;
  commodity: Commodity;
}

/** Open holding accounts under open brokerages, in account order. */
export async function listHoldings(repos: Repositories): Promise<HoldingChoice[]> {
  const brokerages = await listBrokerages(repos);
  const names = new Map(brokerages.map((b) => [b.account.id, b.account.name]));
  const out: HoldingChoice[] = [];
  for (const account of await repos.ledger.listAccounts()) {
    if (account.commodity_id == null || account.archived) continue;
    if (account.parent_id === null || !names.has(account.parent_id)) continue;
    const commodity = await repos.commodities.get(account.commodity_id);
    if (commodity === null) continue;
    out.push({
      account,
      brokerageId: account.parent_id,
      brokerageName: names.get(account.parent_id) ?? "",
      commodity,
    });
  }
  return out;
}

/** Greatest common divisor of two non-negative bigints. */
export function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) [x, y] = [y, x % y];
  return x;
}

/**
 * Change in scaled units for a "new for old" split of `held` scaled units (2 for 1 doubles
 * them, 1 for 4 is a reverse split), rounded half away from zero to the unit scale.
 */
export function splitChange(held: number, newUnits: bigint, oldUnits: bigint): number {
  if (newUnits <= 0n || oldUnits <= 0n) throw new Error("Enter a ratio above zero, like 2 for 1.");
  if (newUnits === oldUnits) throw new Error("A split must change the number of shares.");
  if (held <= 0) throw new Error("No shares are held on that date.");
  const after = divRoundHalfAway(BigInt(held) * newUnits, oldUnits);
  return Number(after - BigInt(held));
}

/** The "new for old" ratio of a split, reduced, from the units held and the change. */
export function splitRatio(held: number, change: number): { newUnits: bigint; oldUnits: bigint } {
  const before = BigInt(held);
  const after = before + BigInt(change);
  const d = gcd(after, before);
  return d === 0n ? { newUnits: 1n, oldUnits: 1n } : { newUnits: after / d, oldUnits: before / d };
}
