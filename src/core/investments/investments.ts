/**
 * Investment operations (goal investments, phase 1, task 03).
 *
 * Every operation is one balanced ledger transaction posted through `postTransaction`,
 * inside one `repos.withTransaction` together with its lot writes. Money is integer
 * cents; quantities are integers scaled by the commodity's `quantity_scale`; prices are
 * integers scaled by its `price_scale`. All quantity x price and pro-rata arithmetic runs
 * in BigInt.
 *
 * Lots are derived data: `rebuildLots` replays a holding account's splits in date then
 * transaction-id order and rewrites its lots and lot assignments, re-posting the cost and
 * realized-gain splits of sales, returns of capital and transfers when they change.
 * Classification of a holding split during the replay:
 *  - another split of the transaction moves the same commodity the opposite way on
 *    another account -> transfer in kind (in when quantity > 0, out when < 0);
 *  - every split of the transaction has amount 0 -> stock split (quantity = change);
 *  - quantity > 0 -> opens a lot at cost = the split amount (must be > 0);
 *  - quantity < 0 -> a sale;
 *  - quantity 0 -> return of capital.
 * Specific-lot choices are not stored separately: before an edit they are inferred from
 * the stored assignments (a sale whose lots differ from what the default method would
 * pick) and restored afterwards; a choice that no longer fits falls back to FIFO.
 */
import type { LedgerAccount, NewSplit, NewTransaction, Split, Transaction } from "../entities";
import { EntityInUseError, ForeignKeyViolationError, ValidationError } from "../errors";
import type { Repositories } from "../index";
import type {
  Commodity,
  CostBasisMethod,
  HoldingTerm,
  InvestmentAccount,
  InvestmentAccountKind,
  InvestmentTaxTreatment,
  Price,
  RetirementType,
} from "./investment-types";
import {
  ReconciledTransactionError,
  deleteHoldingTransaction,
  postTransaction,
  updateHoldingTransaction,
  type StaleGuardOptions,
} from "../ledger";
import { loadMetalContext, metalProductValue, type MetalContext } from "./metal-valuation";
import { reopenAccount } from "../account-closing";
import { divRoundHalfAway, valueCents } from "../money-math";

// ---------------------------------------------------------------------------
// Account names
// ---------------------------------------------------------------------------

/** Account paths under the income root used by investment operations. */
export const INVESTMENT_INCOME_PATHS = {
  dividends: ["Investments", "Dividends"],
  interest: ["Investments", "Interest"],
  shortTermGains: ["Investments", "Capital Gains", "Short-term"],
  longTermGains: ["Investments", "Capital Gains", "Long-term"],
  retirementGains: ["Investments", "Retirement Gains"],
} as const;

/** Account path under the expense root for investment fees. */
export const INVESTMENT_FEES_PATH = ["Investment Fees"] as const;

/** Name of the cash child every brokerage account gets. */
export const BROKERAGE_CASH_NAME = "Cash";

type IncomeKey = keyof typeof INVESTMENT_INCOME_PATHS;

async function rootAccount(
  repos: Repositories,
  role: "root_asset" | "root_income" | "root_expense",
): Promise<LedgerAccount> {
  const root = await repos.ledger.getSystemAccount(role);
  if (root === null) throw new ValidationError(`The book has no ${role} account.`);
  return root;
}

function childNamed(
  accounts: readonly LedgerAccount[],
  parentId: number,
  name: string,
): LedgerAccount | undefined {
  return accounts.find((a) => a.parent_id === parentId && a.name === name && !a.archived);
}

/**
 * Find an account by exact names under a root (non-archived children only); with
 * `create`, missing ones are created as non-placeholder accounts of the root's type.
 */
async function accountByPath(
  repos: Repositories,
  role: "root_income" | "root_expense",
  path: readonly string[],
  create: boolean,
): Promise<LedgerAccount | null> {
  const root = await rootAccount(repos, role);
  const accounts = await repos.ledger.listAccounts();
  let parent = root;
  for (const name of path) {
    const found = childNamed(accounts, parent.id, name);
    if (found !== undefined) {
      parent = found;
      continue;
    }
    if (!create) return null;
    const created = await repos.ledger.insertAccount({
      name,
      type: root.type,
      parent_id: parent.id,
    });
    accounts.push(created);
    parent = created;
  }
  return parent;
}

async function incomeAccountId(repos: Repositories, key: IncomeKey): Promise<number> {
  const account = await accountByPath(repos, "root_income", INVESTMENT_INCOME_PATHS[key], true);
  if (account === null) throw new ValidationError("The income account could not be created.");
  return account.id;
}

/** Ids of the realized-gain accounts that exist (gain splits are found by these). */
async function gainAccountIds(repos: Repositories): Promise<Set<number>> {
  const ids = new Set<number>();
  for (const key of ["shortTermGains", "longTermGains", "retirementGains"] as const) {
    const account = await accountByPath(repos, "root_income", INVESTMENT_INCOME_PATHS[key], false);
    if (account !== null) ids.add(account.id);
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Brokerages and holdings
// ---------------------------------------------------------------------------

export interface BrokerageAccountInput {
  name: string;
  kind: InvestmentAccountKind;
  /** Required for `retirement`; must be absent otherwise. */
  retirementType?: RetirementType | null;
  /** Default: `tax_free` for Roth and HSA types and HSA accounts, `tax_deferred` for other retirement types, else `taxable`. */
  taxTreatment?: InvestmentTaxTreatment;
  institution?: string | null;
  /** Default `fifo`. */
  costBasisMethod?: CostBasisMethod;
}

export interface BrokerageAccount {
  /** The placeholder ASSET account under the asset root. */
  account: LedgerAccount;
  /** Its non-placeholder `Cash` child. */
  cash: LedgerAccount;
  details: InvestmentAccount;
}

/** The tax treatment a new account of `kind` (and retirement type) gets by default. */
export function defaultInvestmentTaxTreatment(
  kind: InvestmentAccountKind,
  retirementType: RetirementType | null | undefined,
): InvestmentTaxTreatment {
  if (kind === "hsa") return "tax_free";
  if (kind !== "retirement") return "taxable";
  const type = retirementType ?? null;
  if (type === "roth_401k" || type === "roth_ira" || type === "hsa") return "tax_free";
  return "tax_deferred";
}

/**
 * Create a brokerage (or retirement, vault, HSA) account: an ASSET placeholder under the
 * asset root, a non-placeholder `Cash` child and its `investment_accounts` row, in one
 * transaction.
 */
export async function createBrokerageAccount(
  repos: Repositories,
  input: BrokerageAccountInput,
): Promise<BrokerageAccount> {
  if (input.name.trim() === "") throw new ValidationError("An investment account needs a name.");
  return repos.withTransaction(async (tx) => {
    const root = await rootAccount(tx, "root_asset");
    const account = await tx.ledger.insertAccount({
      name: input.name.trim(),
      type: "ASSET",
      parent_id: root.id,
      placeholder: true,
    });
    const cash = await tx.ledger.insertAccount({
      name: BROKERAGE_CASH_NAME,
      type: "ASSET",
      parent_id: account.id,
    });
    const details = await tx.investmentAccounts.set(account.id, {
      kind: input.kind,
      retirement_type: input.retirementType ?? null,
      tax_treatment:
        input.taxTreatment ?? defaultInvestmentTaxTreatment(input.kind, input.retirementType),
      institution: input.institution ?? null,
      cost_basis_method: input.costBasisMethod ?? "fifo",
    });
    return { account, cash, details };
  });
}

async function requireCommodity(repos: Repositories, commodityId: number): Promise<Commodity> {
  const commodity = await repos.commodities.get(commodityId);
  if (commodity === null) throw new ValidationError("This commodity no longer exists.");
  return commodity;
}

async function requireAccount(repos: Repositories, id: number): Promise<LedgerAccount> {
  const account = await repos.ledger.getAccount(id);
  if (account === null) throw new ForeignKeyViolationError(`Account ${id} does not exist.`);
  return account;
}

/**
 * The holding account for a commodity in a brokerage: an ASSET child with
 * `commodity_id` set. Reuses the existing one (archived or not) when present.
 */
export async function addHolding(
  repos: Repositories,
  brokerageId: number,
  commodityId: number,
): Promise<LedgerAccount> {
  return repos.withTransaction(async (tx) => {
    const brokerage = await requireAccount(tx, brokerageId);
    if ((await tx.investmentAccounts.get(brokerageId)) === null) {
      throw new ValidationError(`Account "${brokerage.name}" is not an investment account.`);
    }
    const commodity = await requireCommodity(tx, commodityId);
    const existing = (await tx.ledger.listAccounts()).find(
      (a) => a.parent_id === brokerageId && a.commodity_id === commodityId,
    );
    if (existing !== undefined) return existing;
    return tx.ledger.insertAccount({
      name: commodity.symbol ?? commodity.name,
      type: "ASSET",
      parent_id: brokerageId,
      commodity_id: commodityId,
    });
  });
}

interface BrokerageContext {
  brokerage: LedgerAccount;
  details: InvestmentAccount;
  cash: LedgerAccount;
  /** Tax-deferred or tax-free: income and gains post to Retirement Gains. */
  sheltered: boolean;
}

/** Resolve a brokerage from its own id or from one of its holding accounts. */
async function brokerageContext(repos: Repositories, accountId: number): Promise<BrokerageContext> {
  let brokerage = await requireAccount(repos, accountId);
  if (brokerage.commodity_id !== undefined && brokerage.commodity_id !== null) {
    if (brokerage.parent_id === null) {
      throw new ValidationError("A holding account must sit under an investment account.");
    }
    brokerage = await requireAccount(repos, brokerage.parent_id);
  }
  const details = await repos.investmentAccounts.get(brokerage.id);
  if (details === null) {
    throw new ValidationError(`Account "${brokerage.name}" is not an investment account.`);
  }
  const cash = (await repos.ledger.listAccounts()).find(
    (a) =>
      a.parent_id === brokerage.id &&
      a.name === BROKERAGE_CASH_NAME &&
      !a.archived &&
      !a.placeholder &&
      (a.commodity_id === undefined || a.commodity_id === null),
  );
  if (cash === undefined) {
    throw new ValidationError(`Investment account "${brokerage.name}" has no Cash account.`);
  }
  return { brokerage, details, cash, sheltered: details.tax_treatment !== "taxable" };
}

interface HoldingContext extends BrokerageContext {
  holding: LedgerAccount;
  commodity: Commodity;
}

async function holdingContext(repos: Repositories, holdingId: number): Promise<HoldingContext> {
  const holding = await requireAccount(repos, holdingId);
  if (holding.commodity_id === undefined || holding.commodity_id === null) {
    throw new ValidationError(`Account "${holding.name}" is not a holding account.`);
  }
  const commodity = await requireCommodity(repos, holding.commodity_id);
  return { ...(await brokerageContext(repos, holdingId)), holding, commodity };
}

// ---------------------------------------------------------------------------
// Pure arithmetic
// ---------------------------------------------------------------------------

/**
 * Split `total` across `weights` (all > 0) in proportion, by largest remainder: the
 * parts sum exactly to `total`; ties give the extra unit to the earlier weight.
 */
function allocate(total: bigint, weights: readonly bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (sum <= 0n) throw new ValidationError("Nothing to allocate against.");
  const negative = total < 0n;
  const abs = negative ? -total : total;
  const base = weights.map((w) => (abs * w) / sum);
  const rems = weights.map((w, i) => ({ i, r: (abs * w) % sum }));
  let left = abs - base.reduce((a, b) => a + b, 0n);
  rems.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i } of rems) {
    if (left === 0n) break;
    base[i] += 1n;
    left -= 1n;
  }
  return negative ? base.map((v) => -v) : base;
}

function toSafeNumber(value: bigint, label: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new ValidationError(`${label} is out of range.`);
  return n;
}

function oneYearAfter(isoDate: string): string {
  const year = Number(isoDate.slice(0, 4)) + 1;
  const month = isoDate.slice(5, 7);
  let day = isoDate.slice(8, 10);
  if (month === "02" && day === "29") day = "28";
  return `${String(year).padStart(4, "0")}-${month}-${day}`;
}

/**
 * Holding term of units opened on `openDate` and closed on `closeDate`: long only when
 * the close is after the one-year anniversary of the open (a Feb 29 open date's
 * anniversary is Feb 28).
 */
export function holdingTerm(openDate: string, closeDate: string): HoldingTerm {
  return closeDate > oneYearAfter(openDate) ? "long" : "short";
}

// ---------------------------------------------------------------------------
// Replay engine (reads only)
// ---------------------------------------------------------------------------

/** A specific-lot choice: units taken from the lot(s) opened by a transaction. */
export interface LotChoice {
  openTransactionId: number;
  quantity: number;
}

/** Specific-lot choices by holding account id, then by closing transaction id. */
export type LotChoices = Map<number, Map<number, LotChoice[]>>;

interface EngineLot {
  seq: number;
  openTransactionId: number;
  openDate: string;
  /** Total units, closed ones included. */
  quantity: bigint;
  /** Total cost, closed ones included. */
  cost: bigint;
  closedQuantity: bigint;
  closedCost: bigint;
}

interface EngineAssignment {
  lot: EngineLot;
  transactionId: number;
  quantity: bigint;
  cost: bigint;
  proceeds: bigint;
  term: HoldingTerm;
}

type Outcome =
  | { kind: "sale"; cost: bigint; shortGain: bigint; longGain: bigint }
  | { kind: "roc"; used: bigint; excess: bigint }
  | { kind: "transfer_out"; cost: bigint; destinationId: number };

interface ReplayContext {
  account: LedgerAccount;
  commodity: Commodity;
  method: CostBasisMethod;
  sheltered: boolean;
  gainIds: Set<number>;
  accounts: Map<number, LedgerAccount>;
  events: Transaction[];
}

interface ReplayResult {
  lots: EngineLot[];
  assignments: EngineAssignment[];
  outcomes: Map<number, Outcome>;
  /** Choices found in infer mode: stored picks that differ from the default method. */
  inferred: Map<number, LotChoice[]>;
}

interface ReplayOptions {
  choices?: Map<number, LotChoice[]>;
  /** Infer mode: the picks currently stored, by closing transaction id. */
  stored?: Map<number, LotChoice[]>;
  /** Only events on or before this date. */
  until?: string;
}

interface LotPick {
  lot: EngineLot;
  quantity: bigint;
}

const unitsOpen = (lot: EngineLot): bigint => lot.quantity - lot.closedQuantity;
const remainingCost = (lot: EngineLot): bigint => lot.cost - lot.closedCost;

function holdingSplitOf(txn: Transaction, accountId: number): Split | undefined {
  return txn.splits.find((s) => s.account_id === accountId);
}

/** The split moving the same commodity the opposite way on another account, if any. */
function counterpartOf(
  txn: Transaction,
  holdingSplit: Split,
  ctx: { account: LedgerAccount; accounts: Map<number, LedgerAccount> },
): Split | undefined {
  const q = holdingSplit.quantity ?? 0;
  return txn.splits.find((s) => {
    if (s === holdingSplit || s.account_id === ctx.account.id) return false;
    const other = ctx.accounts.get(s.account_id);
    if (other?.commodity_id !== ctx.account.commodity_id) return false;
    const sq = s.quantity ?? 0;
    return (q > 0 && sq < 0) || (q < 0 && sq > 0);
  });
}

async function replayContext(repos: Repositories, accountId: number): Promise<ReplayContext> {
  const account = await requireAccount(repos, accountId);
  if (account.commodity_id === undefined || account.commodity_id === null) {
    throw new ValidationError(`Account "${account.name}" is not a holding account.`);
  }
  const commodity = await requireCommodity(repos, account.commodity_id);
  const details =
    account.parent_id === null ? null : await repos.investmentAccounts.get(account.parent_id);
  const accounts = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a]));
  const rows = await repos.ledger.listSplitsForAccount(accountId);
  const events: Transaction[] = [];
  const seen = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.transaction_id)) continue;
    seen.add(row.transaction_id);
    const txn = await repos.ledger.getTransaction(row.transaction_id);
    if (txn !== null) events.push(txn);
  }
  return {
    account,
    commodity,
    method: details?.cost_basis_method ?? "fifo",
    sheltered: details !== null && details.tax_treatment !== "taxable",
    gainIds: await gainAccountIds(repos),
    accounts,
    events,
  };
}

function aggregatePicks(picks: readonly LotPick[]): Map<number, bigint> {
  const out = new Map<number, bigint>();
  for (const p of picks) {
    out.set(p.lot.openTransactionId, (out.get(p.lot.openTransactionId) ?? 0n) + p.quantity);
  }
  return out;
}

function samePicks(choice: readonly LotChoice[], picks: readonly LotPick[]): boolean {
  const a = aggregatePicks(picks);
  const b = new Map<number, bigint>();
  for (const c of choice) {
    b.set(c.openTransactionId, (b.get(c.openTransactionId) ?? 0n) + BigInt(c.quantity));
  }
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

async function replay(
  repos: Repositories,
  ctx: ReplayContext,
  options: ReplayOptions = {},
): Promise<ReplayResult> {
  const lots: EngineLot[] = [];
  const assignments: EngineAssignment[] = [];
  const outcomes = new Map<number, Outcome>();
  const inferred = new Map<number, LotChoice[]>();
  let seq = 0;

  const openLots = (): EngineLot[] =>
    lots
      .filter((l) => unitsOpen(l) > 0n)
      .sort((a, b) =>
        a.openDate === b.openDate ? a.seq - b.seq : a.openDate < b.openDate ? -1 : 1,
      );

  const addLot = (openTransactionId: number, openDate: string, quantity: bigint, cost: bigint) => {
    lots.push({
      seq: seq++,
      openTransactionId,
      openDate,
      quantity,
      cost,
      closedQuantity: 0n,
      closedCost: 0n,
    });
  };

  const fifoPicks = (quantity: bigint, date: string): LotPick[] => {
    const picks: LotPick[] = [];
    let left = quantity;
    for (const lot of openLots()) {
      if (left === 0n) break;
      const take = unitsOpen(lot) < left ? unitsOpen(lot) : left;
      picks.push({ lot, quantity: take });
      left -= take;
    }
    if (left > 0n) {
      throw new ValidationError(
        `On ${date} "${ctx.account.name}" would close more units than it holds.`,
      );
    }
    return picks;
  };

  /** Picks for a specific choice, or null when it no longer fits. */
  const choicePicks = (quantity: bigint, choice: readonly LotChoice[]): LotPick[] | null => {
    const available = new Map<EngineLot, bigint>();
    for (const lot of openLots()) available.set(lot, unitsOpen(lot));
    const picks: LotPick[] = [];
    let total = 0n;
    for (const c of choice) {
      let want = BigInt(c.quantity);
      total += want;
      for (const [lot, units] of available) {
        if (want === 0n) break;
        if (lot.openTransactionId !== c.openTransactionId || units === 0n) continue;
        const take = units < want ? units : want;
        picks.push({ lot, quantity: take });
        available.set(lot, units - take);
        want -= take;
      }
      if (want > 0n) return null;
    }
    return total === quantity ? picks : null;
  };

  /** Choose lots for a close of `quantity` units; returns the picks and whether specific. */
  const choose = (txn: Transaction, quantity: bigint): { picks: LotPick[]; specific: boolean } => {
    const chosen = options.choices?.get(txn.id);
    if (chosen !== undefined) {
      const picks = choicePicks(quantity, chosen);
      if (picks !== null) return { picks, specific: true };
    }
    const picks = fifoPicks(quantity, txn.date);
    const stored = options.stored?.get(txn.id);
    if (stored !== undefined && !samePicks(stored, picks)) {
      const alt = choicePicks(quantity, stored);
      if (alt !== null) {
        inferred.set(txn.id, stored);
        return { picks: alt, specific: true };
      }
    }
    return { picks, specific: false };
  };

  /** Per-pick cost: pro rata of each lot's remaining cost, or the average pool. */
  const costs = (picks: readonly LotPick[], quantity: bigint, average: boolean): bigint[] => {
    if (!average) {
      return picks.map((p) =>
        p.quantity === unitsOpen(p.lot)
          ? remainingCost(p.lot)
          : divRoundHalfAway(remainingCost(p.lot) * p.quantity, unitsOpen(p.lot)),
      );
    }
    let poolQuantity = 0n;
    let poolCost = 0n;
    for (const lot of lots) {
      poolQuantity += unitsOpen(lot);
      poolCost += remainingCost(lot);
    }
    const total =
      quantity === poolQuantity ? poolCost : divRoundHalfAway(poolCost * quantity, poolQuantity);
    let used = 0n;
    return picks.map((p, i) => {
      if (i === picks.length - 1) return total - used;
      const part = divRoundHalfAway(total * p.quantity, quantity);
      used += part;
      return part;
    });
  };

  const close = (
    txn: Transaction,
    picks: readonly LotPick[],
    pickCosts: bigint[],
    proceeds: bigint[],
  ) => {
    picks.forEach((p, i) => {
      assignments.push({
        lot: p.lot,
        transactionId: txn.id,
        quantity: p.quantity,
        cost: pickCosts[i],
        proceeds: proceeds[i],
        term: holdingTerm(p.lot.openDate, txn.date),
      });
      p.lot.closedQuantity += p.quantity;
      p.lot.closedCost += pickCosts[i];
    });
  };

  /**
   * Average cost: after a sale, spread the pool's remaining cost over the still-open lots
   * pro rata by open units, so no open lot is left with negative remaining cost (the sale
   * took pool cost from FIFO lots) and the pool total stays exact.
   */
  const respread = () => {
    const lotsOpen = openLots();
    if (lotsOpen.length === 0) return;
    const pool = lots.reduce((sum, l) => sum + remainingCost(l), 0n);
    for (const lot of lots) if (unitsOpen(lot) === 0n) lot.cost = lot.closedCost;
    const shares = allocate(pool, lotsOpen.map(unitsOpen));
    lotsOpen.forEach((lot, i) => {
      lot.cost = lot.closedCost + shares[i];
    });
  };

  /** Net cash of a sale or return of capital: every split but the holding and gain splits. */
  const netOf = (txn: Transaction, holdingSplit: Split): bigint =>
    txn.splits
      .filter((s) => s !== holdingSplit && !ctx.gainIds.has(s.account_id))
      .reduce((sum, s) => sum + BigInt(s.amount_cents), 0n);

  for (const txn of ctx.events) {
    if (options.until !== undefined && txn.date > options.until) break;
    const hs = holdingSplitOf(txn, ctx.account.id);
    if (hs === undefined) continue;
    const q = BigInt(hs.quantity ?? 0);
    const counterpart = counterpartOf(txn, hs, ctx);

    if (counterpart !== undefined && q > 0n) {
      // Transfer in kind: the source's assignments for this transaction become lots here.
      const sourceAssignments = await repos.lots.listAssignmentsByCloseSplit(counterpart.id);
      let moved = 0n;
      const fromSource: { openDate: string; quantity: bigint; cost: bigint }[] = [];
      for (const a of sourceAssignments) {
        const sourceLot = await repos.lots.get(a.lot_id);
        if (sourceLot === null) continue;
        fromSource.push({
          openDate: sourceLot.open_date,
          quantity: BigInt(a.quantity),
          cost: BigInt(a.cost_cents),
        });
        moved += BigInt(a.quantity);
      }
      if (moved === q) {
        for (const lot of fromSource) addLot(txn.id, lot.openDate, lot.quantity, lot.cost);
      } else {
        addLot(txn.id, txn.date, q, BigInt(hs.amount_cents));
      }
      continue;
    }

    if (counterpart !== undefined && q < 0n) {
      const { picks } = choose(txn, -q);
      const pickCosts = costs(picks, -q, false);
      close(txn, picks, pickCosts, pickCosts);
      outcomes.set(txn.id, {
        kind: "transfer_out",
        cost: pickCosts.reduce((a, b) => a + b, 0n),
        destinationId: counterpart.account_id,
      });
      continue;
    }

    if (txn.splits.every((s) => s.amount_cents === 0)) {
      // Stock split or reverse split: rescale open lots, basis unchanged.
      const lotsOpen = openLots();
      const totalOpen = lotsOpen.reduce((sum, l) => sum + unitsOpen(l), 0n);
      const newTotal = totalOpen + q;
      if (totalOpen === 0n || newTotal <= 0n) {
        throw new ValidationError(`The split on ${txn.date} needs units held before it.`);
      }
      const rescaled = allocate(newTotal, lotsOpen.map(unitsOpen));
      lotsOpen.forEach((lot, i) => {
        if (rescaled[i] === 0n) {
          throw new ValidationError(`The split on ${txn.date} would leave a lot with no units.`);
        }
        lot.quantity = lot.closedQuantity + rescaled[i];
      });
      continue;
    }

    if (q > 0n) {
      const cost = BigInt(hs.amount_cents);
      if (cost <= 0n) {
        throw new ValidationError(`The purchase on ${txn.date} needs a cost above zero.`);
      }
      addLot(txn.id, txn.date, q, cost);
      continue;
    }

    if (q < 0n) {
      const { picks, specific } = choose(txn, -q);
      const average = !specific && ctx.method === "average" && ctx.commodity.kind === "mutual_fund";
      const pickCosts = costs(picks, -q, average);
      const net = netOf(txn, hs);
      const proceeds = allocate(
        net,
        picks.map((p) => p.quantity),
      );
      close(txn, picks, pickCosts, proceeds);
      if (average) respread();
      let shortGain = 0n;
      let longGain = 0n;
      picks.forEach((p, i) => {
        const gain = proceeds[i] - pickCosts[i];
        if (holdingTerm(p.lot.openDate, txn.date) === "long") longGain += gain;
        else shortGain += gain;
      });
      outcomes.set(txn.id, {
        kind: "sale",
        cost: pickCosts.reduce((a, b) => a + b, 0n),
        shortGain,
        longGain,
      });
      continue;
    }

    // Return of capital: lower open lots' remaining cost pro rata by open quantity.
    const distribution = netOf(txn, hs);
    if (distribution < 0n) {
      throw new ValidationError(`The return of capital on ${txn.date} must pay cash in.`);
    }
    const lotsOpen = openLots();
    const basis = lotsOpen.reduce(
      (sum, l) => sum + (remainingCost(l) > 0n ? remainingCost(l) : 0n),
      0n,
    );
    const used = distribution < basis ? distribution : basis;
    let left = used;
    let active = lotsOpen.filter((l) => remainingCost(l) > 0n);
    while (left > 0n && active.length > 0) {
      const parts = allocate(left, active.map(unitsOpen));
      let overflow = 0n;
      const next: EngineLot[] = [];
      active.forEach((lot, i) => {
        const room = remainingCost(lot);
        const take = parts[i] < room ? parts[i] : room;
        lot.cost -= take;
        overflow += parts[i] - take;
        if (remainingCost(lot) > 0n) next.push(lot);
      });
      left = overflow;
      active = next;
    }
    outcomes.set(txn.id, { kind: "roc", used, excess: distribution - used });
  }
  return { lots, assignments, outcomes, inferred };
}

/** The picks currently stored for each closing transaction of the account. */
async function storedPicks(
  repos: Repositories,
  ctx: ReplayContext,
): Promise<Map<number, LotChoice[]>> {
  const splitTxn = new Map<number, number>();
  for (const txn of ctx.events) for (const s of txn.splits) splitTxn.set(s.id, txn.id);
  const lotTxn = new Map<number, number>();
  for (const lot of await repos.lots.listByAccount(ctx.account.id)) {
    const txnId = splitTxn.get(lot.open_split_id);
    if (txnId !== undefined) lotTxn.set(lot.id, txnId);
  }
  const out = new Map<number, LotChoice[]>();
  for (const a of await repos.lots.listAssignmentsByAccount(ctx.account.id)) {
    const closeTxn = splitTxn.get(a.close_split_id);
    const openTxn = lotTxn.get(a.lot_id);
    if (closeTxn === undefined || openTxn === undefined) continue;
    const list = out.get(closeTxn) ?? [];
    const same = list.find((c) => c.openTransactionId === openTxn);
    if (same !== undefined) same.quantity += a.quantity;
    else list.push({ openTransactionId: openTxn, quantity: a.quantity });
    out.set(closeTxn, list);
  }
  return out;
}

/** Holding accounts that receive transfers in kind from the account. */
function transferDestinations(ctx: ReplayContext): number[] {
  const out: number[] = [];
  for (const txn of ctx.events) {
    const hs = holdingSplitOf(txn, ctx.account.id);
    if (hs === undefined || (hs.quantity ?? 0) >= 0) continue;
    const counterpart = counterpartOf(txn, hs, ctx);
    if (counterpart !== undefined && !out.includes(counterpart.account_id)) {
      out.push(counterpart.account_id);
    }
  }
  return out;
}

/**
 * The specific-lot choices currently in force for the accounts (and the accounts they
 * transfer to): stored picks that differ from what the default method would pick. Take
 * this snapshot BEFORE an edit and pass it to `rebuildLots` after it.
 */
export async function snapshotLotChoices(
  repos: Repositories,
  accountIds: readonly number[],
): Promise<LotChoices> {
  const out: LotChoices = new Map();
  const queue = [...accountIds];
  while (queue.length > 0) {
    const id = queue.shift() as number;
    if (out.has(id)) continue;
    const account = await repos.ledger.getAccount(id);
    if (account === null || account.commodity_id === undefined || account.commodity_id === null) {
      continue;
    }
    const ctx = await replayContext(repos, id);
    const stored = await storedPicks(repos, ctx);
    const { inferred } = await replay(repos, ctx, { stored });
    out.set(id, inferred);
    queue.push(...transferDestinations(ctx));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rebuild (writes)
// ---------------------------------------------------------------------------

function toNewSplit(s: Split): NewSplit {
  const split: NewSplit = {
    account_id: s.account_id,
    amount_cents: s.amount_cents,
    memo: s.memo,
    reconcile_state: s.reconcile_state,
  };
  if (s.quantity !== undefined && s.quantity !== null) split.quantity = s.quantity;
  return split;
}

function splitKey(s: {
  account_id: number;
  amount_cents: number;
  quantity?: number | null;
}): string {
  return JSON.stringify([s.account_id, s.amount_cents, s.quantity ?? null]);
}

function sameSplits(a: readonly NewSplit[], b: readonly NewSplit[]): boolean {
  if (a.length !== b.length) return false;
  const ka = a.map(splitKey).sort();
  const kb = b.map(splitKey).sort();
  return ka.every((k, i) => k === kb[i]);
}

async function desiredSplits(
  repos: Repositories,
  ctx: ReplayContext,
  txn: Transaction,
  outcome: Outcome,
): Promise<NewSplit[]> {
  const hs = holdingSplitOf(txn, ctx.account.id) as Split;
  if (outcome.kind === "transfer_out") {
    return txn.splits.map((s) => {
      const split = toNewSplit(s);
      if (s === hs) split.amount_cents = toSafeNumber(-outcome.cost, "Cost");
      else if (s.account_id === outcome.destinationId && (s.quantity ?? 0) > 0) {
        split.amount_cents = toSafeNumber(outcome.cost, "Cost");
      }
      return split;
    });
  }
  const kept = txn.splits
    .filter((s) => !ctx.gainIds.has(s.account_id))
    .map((s) => {
      const split = toNewSplit(s);
      if (s === hs) {
        const basis = outcome.kind === "sale" ? outcome.cost : outcome.used;
        split.amount_cents = toSafeNumber(-basis, "Cost");
      }
      return split;
    });
  const gains: [IncomeKey, bigint][] =
    outcome.kind === "roc"
      ? [[ctx.sheltered ? "retirementGains" : "longTermGains", outcome.excess]]
      : ctx.sheltered
        ? [["retirementGains", outcome.shortGain + outcome.longGain]]
        : [
            ["shortTermGains", outcome.shortGain],
            ["longTermGains", outcome.longGain],
          ];
  for (const [key, gain] of gains) {
    if (gain === 0n) continue;
    const accountId = await incomeAccountId(repos, key);
    ctx.gainIds.add(accountId);
    kept.push({ account_id: accountId, amount_cents: toSafeNumber(-gain, "Gain") });
  }
  return kept;
}

function describeTxn(txn: Transaction): string {
  const memo = txn.memo === null || txn.memo === "" ? "" : ` "${txn.memo}"`;
  return `${txn.date}${memo}`;
}

async function rebuildOne(
  repos: Repositories,
  accountId: number,
  choices: LotChoices,
  visited: Set<number>,
): Promise<void> {
  if (visited.has(accountId)) return;
  visited.add(accountId);
  const ctx = await replayContext(repos, accountId);
  const result = await replay(repos, ctx, { choices: choices.get(accountId) });

  // Re-post the cost and gain splits that changed (split ids change, so do this first).
  const current = new Map(ctx.events.map((t) => [t.id, t]));
  for (const txn of ctx.events) {
    const outcome = result.outcomes.get(txn.id);
    if (outcome === undefined) continue;
    const wanted = await desiredSplits(repos, ctx, txn, outcome);
    if (sameSplits(wanted, txn.splits.map(toNewSplit))) continue;
    if (txn.splits.some((s) => s.reconcile_state === "y")) {
      throw new ReconciledTransactionError(
        `The investment transaction on ${describeTxn(txn)} is reconciled, and this change would alter its cost basis or gain. Un-reconcile it in the Register first.`,
      );
    }
    const replaced = await repos.ledger.replaceTransaction(txn.id, {
      date: txn.date,
      payee_id: txn.payee_id,
      memo: txn.memo,
      check_number: txn.check_number,
      splits: wanted,
    });
    if (replaced !== null) current.set(txn.id, replaced);
  }

  const holdingSplitId = (txnId: number): number => {
    const txn = current.get(txnId);
    const split = txn === undefined ? undefined : holdingSplitOf(txn, accountId);
    if (split === undefined) throw new ValidationError("A holding split could not be found.");
    return split.id;
  };

  await repos.lots.deleteForAccount(accountId);
  const commodityId = ctx.commodity.id;
  const lotIds = new Map<EngineLot, number>();
  for (const lot of result.lots) {
    const created = await repos.lots.create({
      account_id: accountId,
      commodity_id: commodityId,
      open_split_id: holdingSplitId(lot.openTransactionId),
      open_date: lot.openDate,
      quantity: toSafeNumber(lot.quantity, "Quantity"),
      cost_cents: toSafeNumber(lot.cost, "Cost"),
    });
    lotIds.set(lot, created.id);
  }
  for (const a of result.assignments) {
    await repos.lots.assign({
      lot_id: lotIds.get(a.lot) as number,
      close_split_id: holdingSplitId(a.transactionId),
      quantity: toSafeNumber(a.quantity, "Quantity"),
      cost_cents: toSafeNumber(a.cost, "Cost"),
      proceeds_cents: toSafeNumber(a.proceeds, "Proceeds"),
      term: a.term,
    });
  }

  for (const outcome of result.outcomes.values()) {
    if (outcome.kind === "transfer_out") {
      await rebuildOne(repos, outcome.destinationId, choices, visited);
    }
  }
}

/**
 * Recompute a holding account's lots and assignments from its splits in date order and
 * re-post realized-gain, cost and transfer splits that change. Also rebuilds every
 * account it transferred units to. `choices` is a {@link snapshotLotChoices} taken
 * before the edit; when omitted, the current stored choices are used.
 * @throws ReconciledTransactionError when a reconciled transaction would change
 * @throws ValidationError when units would be closed that are not held
 */
export async function rebuildLots(
  repos: Repositories,
  accountId: number,
  choices?: LotChoices,
): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const snapshot = choices ?? (await snapshotLotChoices(tx, [accountId]));
    await rebuildOne(tx, accountId, snapshot, new Set());
  });
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

interface EntryBase {
  /** ISO date `YYYY-MM-DD`. */
  date: string;
  memo?: string | null;
  payeeId?: number | null;
}

export interface BuyInput extends EntryBase {
  holdingAccountId: number;
  /** Scaled units bought (> 0). */
  quantity: number;
  /** Price of the units in cents, before the fee (> 0). */
  costCents: number;
  /** Commission or fee in cents, added to the lot's cost. Default 0. */
  feeCents?: number;
}

export interface SellLotChoice {
  lotId: number;
  /** Scaled units taken from that lot. */
  quantity: number;
}

export interface SellInput extends EntryBase {
  holdingAccountId: number;
  /** Scaled units sold (> 0). */
  quantity: number;
  /** Gross proceeds in cents (>= 0). */
  proceedsCents: number;
  /** Commission or fee in cents, taken from the proceeds. Default 0. */
  feeCents?: number;
  /** Specific lots to close; their quantities must sum to `quantity`. Default: the account's method. */
  lots?: SellLotChoice[];
}

export interface InvestmentCashInput extends EntryBase {
  /** The brokerage, or one of its holding accounts. */
  accountId: number;
  /** Cents (> 0). */
  amountCents: number;
}

export interface ReinvestedDividendInput extends EntryBase {
  holdingAccountId: number;
  /** Dividend reinvested, in cents (> 0); it becomes the new lot's cost. */
  amountCents: number;
  /** Scaled units bought (> 0). */
  quantity: number;
}

export interface CapitalGainDistributionInput extends EntryBase {
  accountId: number;
  /** Default 0. */
  shortTermCents?: number;
  /** Default 0. */
  longTermCents?: number;
}

export interface ReturnOfCapitalInput extends EntryBase {
  holdingAccountId: number;
  /** Cash received, in cents (> 0). */
  amountCents: number;
}

export interface StockSplitInput extends EntryBase {
  holdingAccountId: number;
  /** Change in scaled units: positive for a split, negative for a reverse split. */
  quantityChange: number;
}

export interface TransferInKindInput extends EntryBase {
  fromHoldingAccountId: number;
  /** The receiving brokerage; its holding account is found or created. */
  toBrokerageId: number;
  /** Scaled units moved (> 0). */
  quantity: number;
  /** Specific lots to move. Default: oldest first. */
  lots?: SellLotChoice[];
}

function requirePositive(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new ValidationError(`${label} must be a whole number above zero.`);
  }
}

function requireNonNegative(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(`${label} must be a whole number of at least zero.`);
  }
}

function label(commodity: Commodity): string {
  return commodity.symbol ?? commodity.name;
}

function header(input: EntryBase, memo: string): Omit<NewTransaction, "splits"> {
  return {
    date: input.date,
    memo: input.memo ?? memo,
    payee_id: input.payeeId ?? null,
  };
}

/**
 * Repositories (inside a replace) whose operations post without rebuilding lots; the
 * map collects the specific-lot choice of the posted transaction, by holding account.
 */
const deferredRebuilds = new WeakMap<
  Repositories,
  Map<number, { txnId: number; choice: LotChoice[] }>
>();

/**
 * Post a transaction and rebuild the holding accounts it touches, in one database
 * transaction, keeping the specific-lot choices in force before it.
 */
async function postAndRebuild(
  repos: Repositories,
  holdingIds: readonly number[],
  input: NewTransaction,
  extra?: { accountId: number; choice: LotChoice[] },
): Promise<Transaction> {
  const deferred = deferredRebuilds.get(repos);
  if (deferred !== undefined) {
    // Inside a replace: post only; the caller rebuilds every touched account once.
    const posted = await postTransaction(repos.ledger, input);
    if (extra !== undefined)
      deferred.set(extra.accountId, { txnId: posted.id, choice: extra.choice });
    return posted;
  }
  return repos.withTransaction(async (tx) => {
    const choices = await snapshotLotChoices(tx, holdingIds);
    const posted = await postTransaction(tx.ledger, input);
    if (extra !== undefined) {
      const forAccount = choices.get(extra.accountId) ?? new Map<number, LotChoice[]>();
      forAccount.set(posted.id, extra.choice);
      choices.set(extra.accountId, forAccount);
    }
    const visited = new Set<number>();
    for (const id of holdingIds) await rebuildOne(tx, id, choices, visited);
    const stored = await tx.ledger.getTransaction(posted.id);
    if (stored === null) throw new ValidationError("The transaction could not be read back.");
    return stored;
  });
}

/** Turn chosen lot ids into choices keyed by the lots' opening transactions. */
async function lotChoicesFor(
  repos: Repositories,
  accountId: number,
  quantity: number,
  lots: readonly SellLotChoice[],
): Promise<LotChoice[]> {
  const openLots = new Map((await repos.lots.listOpenByAccount(accountId)).map((l) => [l.id, l]));
  const out: LotChoice[] = [];
  let total = 0;
  for (const pick of lots) {
    requirePositive(pick.quantity, "A chosen lot's quantity");
    const lot = openLots.get(pick.lotId);
    if (lot === undefined) throw new ValidationError("A chosen lot is not open in this account.");
    const closed = (await repos.lots.listAssignmentsByLot(lot.id)).reduce(
      (sum, a) => sum + a.quantity,
      0,
    );
    if (pick.quantity > lot.quantity - closed) {
      throw new ValidationError("A chosen lot does not hold that many units.");
    }
    const location = await repos.ledger.getSplitLocation(lot.open_split_id);
    if (location === null) throw new ValidationError("A chosen lot has no opening split.");
    out.push({ openTransactionId: location.transaction_id, quantity: pick.quantity });
    total += pick.quantity;
  }
  if (total !== quantity) {
    throw new ValidationError("The chosen lots must add up to the quantity.");
  }
  return out;
}

/** Buy: cash out (cost plus fee), holding in at that cost with the units; opens a lot. */
export async function recordBuy(repos: Repositories, input: BuyInput): Promise<Transaction> {
  requirePositive(input.quantity, "Quantity");
  requirePositive(input.costCents, "Cost");
  const fee = input.feeCents ?? 0;
  requireNonNegative(fee, "Fee");
  return repos.withTransaction(async (tx) => {
    const h = await holdingContext(tx, input.holdingAccountId);
    const total = input.costCents + fee;
    return postAndRebuild(tx, [h.holding.id], {
      ...header(input, `Buy ${label(h.commodity)}`),
      splits: [
        { account_id: h.holding.id, amount_cents: total, quantity: input.quantity },
        { account_id: h.cash.id, amount_cents: -total },
      ],
    });
  });
}

/**
 * Sell: holding out at the closed lots' cost, cash in net of the fee, the gain or loss
 * to short-term or long-term (or Retirement Gains in a sheltered account). FIFO by
 * default; `lots` picks specific lots; an account set to `average` uses average cost
 * (mutual funds only).
 */
export async function recordSell(repos: Repositories, input: SellInput): Promise<Transaction> {
  requirePositive(input.quantity, "Quantity");
  requireNonNegative(input.proceedsCents, "Proceeds");
  const fee = input.feeCents ?? 0;
  requireNonNegative(fee, "Fee");
  return repos.withTransaction(async (tx) => {
    const h = await holdingContext(tx, input.holdingAccountId);
    const method = h.details.cost_basis_method;
    if (input.lots === undefined || input.lots.length === 0) {
      if (method === "specific") {
        throw new ValidationError("This account uses specific lots: choose the lots to sell.");
      }
      if (method === "average" && h.commodity.kind !== "mutual_fund") {
        throw new ValidationError("Average cost is allowed only for mutual funds.");
      }
    }
    const choice =
      input.lots === undefined || input.lots.length === 0
        ? undefined
        : await lotChoicesFor(tx, h.holding.id, input.quantity, input.lots);
    const net = input.proceedsCents - fee;
    // Provisional amounts; rebuildLots replaces them with the real cost and gain.
    const splits: NewSplit[] = [
      { account_id: h.cash.id, amount_cents: net },
      { account_id: h.holding.id, amount_cents: -net, quantity: -input.quantity },
    ];
    if (net === 0) {
      splits[1].amount_cents = -1;
      splits.push({
        account_id: await incomeAccountId(tx, h.sheltered ? "retirementGains" : "shortTermGains"),
        amount_cents: 1,
      });
    }
    return postAndRebuild(
      tx,
      [h.holding.id],
      { ...header(input, `Sell ${label(h.commodity)}`), splits },
      choice === undefined ? undefined : { accountId: h.holding.id, choice },
    );
  });
}

async function cashIncome(
  repos: Repositories,
  input: InvestmentCashInput,
  key: "dividends" | "interest",
  memo: string,
): Promise<Transaction> {
  requirePositive(input.amountCents, "Amount");
  return repos.withTransaction(async (tx) => {
    const b = await brokerageContext(tx, input.accountId);
    const income = await incomeAccountId(tx, b.sheltered ? "retirementGains" : key);
    return postTransaction(tx.ledger, {
      ...header(input, memo),
      splits: [
        { account_id: b.cash.id, amount_cents: input.amountCents },
        { account_id: income, amount_cents: -input.amountCents },
      ],
    });
  });
}

/** Cash dividend: cash in, Dividends income (Retirement Gains when sheltered). */
export async function recordDividend(
  repos: Repositories,
  input: InvestmentCashInput,
): Promise<Transaction> {
  return cashIncome(repos, input, "dividends", "Dividend");
}

/** Interest: cash in, Interest income (Retirement Gains when sheltered). */
export async function recordInterest(
  repos: Repositories,
  input: InvestmentCashInput,
): Promise<Transaction> {
  return cashIncome(repos, input, "interest", "Interest");
}

/** Reinvested dividend: Dividends income out, holding in with the units; opens a lot. */
export async function recordReinvestedDividend(
  repos: Repositories,
  input: ReinvestedDividendInput,
): Promise<Transaction> {
  requirePositive(input.amountCents, "Amount");
  requirePositive(input.quantity, "Quantity");
  return repos.withTransaction(async (tx) => {
    const h = await holdingContext(tx, input.holdingAccountId);
    const income = await incomeAccountId(tx, h.sheltered ? "retirementGains" : "dividends");
    return postAndRebuild(tx, [h.holding.id], {
      ...header(input, `Reinvested dividend ${label(h.commodity)}`),
      splits: [
        { account_id: income, amount_cents: -input.amountCents },
        { account_id: h.holding.id, amount_cents: input.amountCents, quantity: input.quantity },
      ],
    });
  });
}

/** Capital gain distribution: cash in, short-term and long-term gain income. */
export async function recordCapitalGainDistribution(
  repos: Repositories,
  input: CapitalGainDistributionInput,
): Promise<Transaction> {
  const short = input.shortTermCents ?? 0;
  const long = input.longTermCents ?? 0;
  requireNonNegative(short, "Short-term amount");
  requireNonNegative(long, "Long-term amount");
  requirePositive(short + long, "The distribution");
  return repos.withTransaction(async (tx) => {
    const b = await brokerageContext(tx, input.accountId);
    const splits: NewSplit[] = [{ account_id: b.cash.id, amount_cents: short + long }];
    if (b.sheltered) {
      splits.push({
        account_id: await incomeAccountId(tx, "retirementGains"),
        amount_cents: -(short + long),
      });
    } else {
      if (short > 0) {
        splits.push({
          account_id: await incomeAccountId(tx, "shortTermGains"),
          amount_cents: -short,
        });
      }
      if (long > 0) {
        splits.push({
          account_id: await incomeAccountId(tx, "longTermGains"),
          amount_cents: -long,
        });
      }
    }
    return postTransaction(tx.ledger, { ...header(input, "Capital gain distribution"), splits });
  });
}

/**
 * Return of capital: cash in; open lots' basis drops pro rata (never below 0) and any
 * excess over the remaining basis is a long-term gain.
 */
export async function recordReturnOfCapital(
  repos: Repositories,
  input: ReturnOfCapitalInput,
): Promise<Transaction> {
  requirePositive(input.amountCents, "Amount");
  return repos.withTransaction(async (tx) => {
    const h = await holdingContext(tx, input.holdingAccountId);
    return postAndRebuild(tx, [h.holding.id], {
      ...header(input, `Return of capital ${label(h.commodity)}`),
      splits: [
        { account_id: h.cash.id, amount_cents: input.amountCents },
        { account_id: h.holding.id, amount_cents: -input.amountCents, quantity: 0 },
      ],
    });
  });
}

/** Stock split or reverse split: quantity-only holding split, open lots rescaled. */
export async function recordStockSplit(
  repos: Repositories,
  input: StockSplitInput,
): Promise<Transaction> {
  if (!Number.isSafeInteger(input.quantityChange) || input.quantityChange === 0) {
    throw new ValidationError("A split must change the number of units.");
  }
  return repos.withTransaction(async (tx) => {
    const h = await holdingContext(tx, input.holdingAccountId);
    return postAndRebuild(tx, [h.holding.id], {
      ...header(input, `Split ${label(h.commodity)}`),
      splits: [
        { account_id: h.holding.id, amount_cents: 0, quantity: input.quantityChange },
        { account_id: h.cash.id, amount_cents: 0 },
      ],
    });
  });
}

/** Fee: cash out to Expenses > Investment Fees. */
export async function recordInvestmentFee(
  repos: Repositories,
  input: InvestmentCashInput,
): Promise<Transaction> {
  requirePositive(input.amountCents, "Amount");
  return repos.withTransaction(async (tx) => {
    const b = await brokerageContext(tx, input.accountId);
    const expense = await accountByPath(tx, "root_expense", INVESTMENT_FEES_PATH, true);
    if (expense === null) throw new ValidationError("The fee account could not be created.");
    return postTransaction(tx.ledger, {
      ...header(input, "Investment fee"),
      splits: [
        { account_id: b.cash.id, amount_cents: -input.amountCents },
        { account_id: expense.id, amount_cents: input.amountCents },
      ],
    });
  });
}

export interface CashTransferInput extends EntryBase {
  /** The brokerage, or one of its holding accounts. */
  investmentAccountId: number;
  /** The other side of the transfer: an ordinary ledger account outside the brokerage. */
  counterAccountId: number;
  /** Signed cents (not 0): positive moves money into the brokerage cash, negative out of it. */
  amount_cents: number;
}

/** Cash transfer: a two-split move between the brokerage's Cash and another account. */
export async function recordCashTransfer(
  repos: Repositories,
  input: CashTransferInput,
): Promise<Transaction> {
  if (!Number.isSafeInteger(input.amount_cents) || input.amount_cents === 0) {
    throw new ValidationError("A cash transfer must be a whole number of cents other than zero.");
  }
  return repos.withTransaction(async (tx) => {
    const b = await brokerageContext(tx, input.investmentAccountId);
    const counter = await requireAccount(tx, input.counterAccountId);
    if (counter.placeholder) {
      throw new ValidationError(
        `Account "${counter.name}" is a placeholder and cannot hold money.`,
      );
    }
    if (counter.id === b.cash.id) {
      throw new ValidationError("Choose an account other than the brokerage's own cash.");
    }
    if (counter.commodity_id !== undefined && counter.commodity_id !== null) {
      throw new ValidationError(`Account "${counter.name}" is a holding account.`);
    }
    return postTransaction(tx.ledger, {
      ...header(input, input.amount_cents > 0 ? "Cash in" : "Cash out"),
      splits: [
        { account_id: b.cash.id, amount_cents: input.amount_cents },
        { account_id: counter.id, amount_cents: -input.amount_cents },
      ],
    });
  });
}

export interface OpeningPositionInput extends EntryBase {
  investmentAccountId: number;
  commodityId: number;
  /** Scaled units held on `date` (> 0), in the commodity's own scale. */
  quantity: number;
  /** Total cost basis in cents (> 0). */
  cost_cents: number;
}

/**
 * Opening position: units already held when the history starts. The holding is funded from
 * the book's Opening Balances equity account (the same account `setOpeningBalance` uses), and
 * opens a lot at `cost_cents`.
 */
export async function recordOpeningPosition(
  repos: Repositories,
  input: OpeningPositionInput,
): Promise<Transaction> {
  requirePositive(input.quantity, "Quantity");
  requirePositive(input.cost_cents, "Cost");
  return repos.withTransaction(async (tx) => {
    const b = await brokerageContext(tx, input.investmentAccountId);
    const commodity = await requireCommodity(tx, input.commodityId);
    const opening = await tx.ledger.getSystemAccount("opening_balances");
    if (opening === null) throw new ValidationError("The Opening Balances account is missing.");
    const holding = await addHolding(tx, b.brokerage.id, commodity.id);
    return postAndRebuild(tx, [holding.id], {
      ...header(input, `Opening position ${label(commodity)}`),
      splits: [
        { account_id: holding.id, amount_cents: input.cost_cents, quantity: input.quantity },
        { account_id: opening.id, amount_cents: -input.cost_cents },
      ],
    });
  });
}

/**
 * Transfer in kind: units move to another brokerage's holding at cost; their lots keep
 * their open dates and basis.
 */
export async function transferInKind(
  repos: Repositories,
  input: TransferInKindInput,
): Promise<Transaction> {
  requirePositive(input.quantity, "Quantity");
  return repos.withTransaction(async (tx) => {
    const from = await holdingContext(tx, input.fromHoldingAccountId);
    if (from.brokerage.id === input.toBrokerageId) {
      throw new ValidationError("Choose a different investment account to transfer to.");
    }
    const to = await addHolding(tx, input.toBrokerageId, from.commodity.id);
    const choice =
      input.lots === undefined || input.lots.length === 0
        ? undefined
        : await lotChoicesFor(tx, from.holding.id, input.quantity, input.lots);
    // Provisional cost: the oldest open lots; rebuildLots sets the real cost.
    let estimate = 0n;
    let left = BigInt(input.quantity);
    for (const lot of await tx.lots.listOpenByAccount(from.holding.id)) {
      if (left === 0n) break;
      const assigned = await tx.lots.listAssignmentsByLot(lot.id);
      const openUnits =
        BigInt(lot.quantity) - assigned.reduce((sum, a) => sum + BigInt(a.quantity), 0n);
      const openCost =
        BigInt(lot.cost_cents) - assigned.reduce((sum, a) => sum + BigInt(a.cost_cents), 0n);
      const take = openUnits < left ? openUnits : left;
      if (take <= 0n) continue;
      estimate += take === openUnits ? openCost : divRoundHalfAway(openCost * take, openUnits);
      left -= take;
    }
    const cost = toSafeNumber(estimate, "Cost");
    return postAndRebuild(
      tx,
      [from.holding.id, to.id],
      {
        ...header(input, `Transfer ${label(from.commodity)}`),
        splits: [
          { account_id: from.holding.id, amount_cents: -cost, quantity: -input.quantity },
          { account_id: to.id, amount_cents: cost, quantity: input.quantity },
        ],
      },
      choice === undefined ? undefined : { accountId: from.holding.id, choice },
    );
  });
}

// ---------------------------------------------------------------------------
// Editing and deleting
// ---------------------------------------------------------------------------

async function holdingIdsOf(
  repos: Repositories,
  splits: readonly { account_id: number; quantity?: number | null }[],
): Promise<number[]> {
  const ids: number[] = [];
  for (const s of splits) {
    if (ids.includes(s.account_id)) continue;
    const account = await repos.ledger.getAccount(s.account_id);
    if (account?.commodity_id !== undefined && account.commodity_id !== null)
      ids.push(s.account_id);
  }
  // Sources (units out) first, so destinations rebuild from fresh assignments.
  const out = (id: number) => splits.some((s) => s.account_id === id && (s.quantity ?? 0) < 0);
  return [...ids.filter(out), ...ids.filter((id) => !out(id))];
}

/**
 * Edit an investment transaction: the ledger's checks (balance, quantities, reconciled
 * history, stale guard), then every touched holding account's lots are rebuilt with the
 * specific-lot choices kept where they still fit. All in one database transaction.
 * @returns the stored transaction, or `null` for an unknown id
 * @throws ReconciledTransactionError when the edit would change a reconciled sale
 */
export async function updateInvestmentTransaction(
  repos: Repositories,
  id: number,
  input: NewTransaction,
  options: StaleGuardOptions = {},
): Promise<Transaction | null> {
  return repos.withTransaction(async (tx) => {
    const existing = await tx.ledger.getTransaction(id);
    if (existing === null) return null;
    const affected = await holdingIdsOf(tx, [...existing.splits, ...input.splits]);
    const choices = await snapshotLotChoices(tx, affected);
    const updated = await updateHoldingTransaction(tx.ledger, id, input, options);
    if (updated === null) return null;
    const visited = new Set<number>();
    for (const accountId of affected) await rebuildOne(tx, accountId, choices, visited);
    return tx.ledger.getTransaction(id);
  });
}

/**
 * Delete an investment transaction and rebuild the lots of every holding account it
 * touched (a deleted sale reopens its lots).
 * @returns `false` for an unknown id
 */
export async function deleteInvestmentTransaction(
  repos: Repositories,
  id: number,
  options: StaleGuardOptions = {},
): Promise<boolean> {
  return repos.withTransaction(async (tx) => {
    const existing = await tx.ledger.getTransaction(id);
    if (existing === null) return false;
    const affected = await holdingIdsOf(tx, existing.splits);
    const choices = await snapshotLotChoices(tx, affected);
    const deleted = await deleteHoldingTransaction(tx.ledger, id, options);
    if (!deleted) return false;
    const visited = new Set<number>();
    for (const accountId of affected) await rebuildOne(tx, accountId, choices, visited);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Reading an investment transaction back as input, and replacing it
// ---------------------------------------------------------------------------

/** Input of each investment operation, by kind. */
export interface InvestmentInputs {
  buy: BuyInput;
  sell: SellInput;
  dividend: InvestmentCashInput;
  interest: InvestmentCashInput;
  reinvested_dividend: ReinvestedDividendInput;
  capital_gain_distribution: CapitalGainDistributionInput;
  return_of_capital: ReturnOfCapitalInput;
  stock_split: StockSplitInput;
  fee: InvestmentCashInput;
  transfer_in_kind: TransferInKindInput;
}

export type InvestmentKind = keyof InvestmentInputs;

/** An investment operation and its input. */
export type InvestmentEntry = {
  [K in InvestmentKind]: { kind: K; input: InvestmentInputs[K] };
}[InvestmentKind];

function unknownShape(): never {
  throw new ValidationError("This transaction is not a recognised investment transaction.");
}

/** The chosen lots of a close (sale or transfer out), by current lot id, ascending. */
async function closedLotsOf(repos: Repositories, closeSplitId: number): Promise<SellLotChoice[]> {
  const byLot = new Map<number, number>();
  for (const a of await repos.lots.listAssignmentsByCloseSplit(closeSplitId)) {
    byLot.set(a.lot_id, (byLot.get(a.lot_id) ?? 0) + a.quantity);
  }
  return [...byLot.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([lotId, quantity]) => ({ lotId, quantity }));
}

/** Specific lots of a close, when the sale is specific (or the account always is). */
async function specificLotsOf(
  repos: Repositories,
  txn: Transaction,
  holdingSplit: Split,
): Promise<SellLotChoice[] | undefined> {
  const account = await requireAccount(repos, holdingSplit.account_id);
  const details =
    account.parent_id === null ? null : await repos.investmentAccounts.get(account.parent_id);
  const inferred = (await snapshotLotChoices(repos, [account.id])).get(account.id)?.get(txn.id);
  if (inferred === undefined && details?.cost_basis_method !== "specific") return undefined;
  const lots = await closedLotsOf(repos, holdingSplit.id);
  return lots.length === 0 ? undefined : lots;
}

/**
 * Read an investment transaction back as the operation and input that would record it,
 * classifying its splits the way `rebuildLots` does and naming income and fee accounts.
 * Amounts come back as stored: a Buy's `costCents` and a Sell's `proceedsCents` include
 * the fee (`feeCents` is 0), cash kinds name the brokerage as `accountId`, and a sale or
 * transfer that closed specific lots lists them (current lot ids).
 * @throws ValidationError for an unknown id or a transaction of no known shape
 */
export async function investmentInputOf(
  repos: Repositories,
  transactionId: number,
): Promise<InvestmentEntry> {
  const txn = await repos.ledger.getTransaction(transactionId);
  if (txn === null) throw new ValidationError("This transaction no longer exists.");
  const accounts = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a]));
  const isHolding = (s: Split): boolean => {
    const a = accounts.get(s.account_id);
    return a?.commodity_id !== undefined && a.commodity_id !== null;
  };
  const base: EntryBase = { date: txn.date, memo: txn.memo, payeeId: txn.payee_id };
  const pathId = async (role: "root_income" | "root_expense", path: readonly string[]) =>
    (await accountByPath(repos, role, path, false))?.id ?? null;
  const incomeIds = {} as Record<IncomeKey, number | null>;
  for (const key of Object.keys(INVESTMENT_INCOME_PATHS) as IncomeKey[]) {
    incomeIds[key] = await pathId("root_income", INVESTMENT_INCOME_PATHS[key]);
  }
  const holdingSplits = txn.splits.filter(isHolding);

  if (holdingSplits.length === 0) {
    // Cash kinds: one brokerage Cash split and income or fee splits.
    let brokerageId: number | null = null;
    const others: Split[] = [];
    for (const s of txn.splits) {
      const a = accounts.get(s.account_id);
      if (
        brokerageId === null &&
        a !== undefined &&
        a.name === BROKERAGE_CASH_NAME &&
        a.parent_id !== null &&
        (await repos.investmentAccounts.get(a.parent_id)) !== null
      ) {
        brokerageId = a.parent_id;
        continue;
      }
      others.push(s);
    }
    if (brokerageId === null || others.length === 0) unknownShape();
    const cash = txn.splits.find((s) => !others.includes(s)) as Split;
    const amountCents = Math.abs(cash.amount_cents);
    const only = others.length === 1 ? others[0].account_id : null;
    const feesId = await pathId("root_expense", INVESTMENT_FEES_PATH);
    const cashInput = { ...base, accountId: brokerageId, amountCents };
    if (cash.amount_cents < 0) {
      if (only !== null && only === feesId) return { kind: "fee", input: cashInput };
      unknownShape();
    }
    if (only !== null && only === incomeIds.dividends) {
      return { kind: "dividend", input: cashInput };
    }
    if (only !== null && only === incomeIds.interest) {
      return { kind: "interest", input: cashInput };
    }
    if (only !== null && only === incomeIds.retirementGains) {
      // Sheltered accounts post every kind of income to Retirement Gains.
      if (txn.memo === "Interest") return { kind: "interest", input: cashInput };
      if (txn.memo === "Capital gain distribution") {
        return {
          kind: "capital_gain_distribution",
          input: { ...base, accountId: brokerageId, shortTermCents: 0, longTermCents: amountCents },
        };
      }
      return { kind: "dividend", input: cashInput };
    }
    let shortTermCents = 0;
    let longTermCents = 0;
    for (const s of others) {
      if (s.account_id === incomeIds.shortTermGains) shortTermCents += -s.amount_cents;
      else if (s.account_id === incomeIds.longTermGains) longTermCents += -s.amount_cents;
      else unknownShape();
    }
    return {
      kind: "capital_gain_distribution",
      input: { ...base, accountId: brokerageId, shortTermCents, longTermCents },
    };
  }

  if (holdingSplits.length === 2) {
    const out = holdingSplits.find((s) => (s.quantity ?? 0) < 0);
    const into = holdingSplits.find((s) => (s.quantity ?? 0) > 0);
    const toHolding = into === undefined ? undefined : accounts.get(into.account_id);
    if (out === undefined || into === undefined || toHolding?.parent_id == null) unknownShape();
    const lots = await specificLotsOf(repos, txn, out);
    return {
      kind: "transfer_in_kind",
      input: {
        ...base,
        fromHoldingAccountId: out.account_id,
        toBrokerageId: toHolding.parent_id,
        quantity: -(out.quantity ?? 0),
        ...(lots === undefined ? {} : { lots }),
      },
    };
  }
  if (holdingSplits.length !== 1) unknownShape();

  const hs = holdingSplits[0];
  const q = hs.quantity ?? 0;
  const holdingAccountId = hs.account_id;
  const holding = accounts.get(holdingAccountId) as LedgerAccount;
  const isCash = (s: Split): boolean => {
    const a = accounts.get(s.account_id);
    return a?.name === BROKERAGE_CASH_NAME && a.parent_id === holding.parent_id;
  };
  const rest = txn.splits.filter((s) => s !== hs);
  if (txn.splits.every((s) => s.amount_cents === 0)) {
    return { kind: "stock_split", input: { ...base, holdingAccountId, quantityChange: q } };
  }
  const gainIds = await gainAccountIds(repos);
  const netCash = rest
    .filter((s) => !gainIds.has(s.account_id))
    .reduce((sum, s) => sum + s.amount_cents, 0);
  if (q > 0) {
    if (rest.length !== 1) unknownShape();
    if (isCash(rest[0])) {
      return {
        kind: "buy",
        input: { ...base, holdingAccountId, quantity: q, costCents: hs.amount_cents, feeCents: 0 },
      };
    }
    if (
      rest[0].account_id === incomeIds.dividends ||
      rest[0].account_id === incomeIds.retirementGains
    ) {
      return {
        kind: "reinvested_dividend",
        input: { ...base, holdingAccountId, amountCents: hs.amount_cents, quantity: q },
      };
    }
    unknownShape();
  }
  if (!rest.filter((s) => !gainIds.has(s.account_id)).every(isCash)) unknownShape();
  if (q < 0) {
    const lots = await specificLotsOf(repos, txn, hs);
    return {
      kind: "sell",
      input: {
        ...base,
        holdingAccountId,
        quantity: -q,
        proceedsCents: netCash,
        feeCents: 0,
        ...(lots === undefined ? {} : { lots }),
      },
    };
  }
  return { kind: "return_of_capital", input: { ...base, holdingAccountId, amountCents: netCash } };
}

/** Chosen lots keyed by their opening transactions (read before anything changes). */
async function lotsByOpening(
  repos: Repositories,
  lots: readonly SellLotChoice[] | undefined,
): Promise<LotChoice[] | undefined> {
  if (lots === undefined || lots.length === 0) return undefined;
  const out: LotChoice[] = [];
  for (const pick of lots) {
    requirePositive(pick.quantity, "A chosen lot's quantity");
    const lot = await repos.lots.get(pick.lotId);
    const location = lot === null ? null : await repos.ledger.getSplitLocation(lot.open_split_id);
    if (location === null) throw new ValidationError("A chosen lot no longer exists.");
    out.push({ openTransactionId: location.transaction_id, quantity: pick.quantity });
  }
  return out;
}

/** Map choices by opening transaction back to the account's current open lots. */
async function lotsNow(
  repos: Repositories,
  accountId: number,
  choice: readonly LotChoice[],
): Promise<SellLotChoice[]> {
  const open: { id: number; txnId: number; units: number }[] = [];
  for (const lot of await repos.lots.listByAccount(accountId)) {
    const closed = (await repos.lots.listAssignmentsByLot(lot.id)).reduce(
      (sum, a) => sum + a.quantity,
      0,
    );
    const location = await repos.ledger.getSplitLocation(lot.open_split_id);
    if (location === null || lot.quantity - closed <= 0) continue;
    open.push({ id: lot.id, txnId: location.transaction_id, units: lot.quantity - closed });
  }
  open.sort((a, b) => a.id - b.id);
  const out: SellLotChoice[] = [];
  for (const c of choice) {
    let want = c.quantity;
    for (const lot of open) {
      if (want === 0) break;
      if (lot.txnId !== c.openTransactionId || lot.units === 0) continue;
      const take = Math.min(lot.units, want);
      out.push({ lotId: lot.id, quantity: take });
      lot.units -= take;
      want -= take;
    }
    if (want > 0) throw new ValidationError("A chosen lot does not hold that many units.");
  }
  return out;
}

async function recordEntry(repos: Repositories, entry: InvestmentEntry): Promise<Transaction> {
  switch (entry.kind) {
    case "buy":
      return recordBuy(repos, entry.input);
    case "sell":
      return recordSell(repos, entry.input);
    case "dividend":
      return recordDividend(repos, entry.input);
    case "interest":
      return recordInterest(repos, entry.input);
    case "reinvested_dividend":
      return recordReinvestedDividend(repos, entry.input);
    case "capital_gain_distribution":
      return recordCapitalGainDistribution(repos, entry.input);
    case "return_of_capital":
      return recordReturnOfCapital(repos, entry.input);
    case "stock_split":
      return recordStockSplit(repos, entry.input);
    case "fee":
      return recordInvestmentFee(repos, entry.input);
    case "transfer_in_kind":
      return transferInKind(repos, entry.input);
  }
}

/** True when the transaction moves units from one holding account to another. */
async function isTransferInKind(repos: Repositories, txn: Transaction): Promise<boolean> {
  const holdingIds = await holdingIdsOf(repos, txn.splits);
  const out = txn.splits.some((s) => holdingIds.includes(s.account_id) && (s.quantity ?? 0) < 0);
  const into = txn.splits.some((s) => holdingIds.includes(s.account_id) && (s.quantity ?? 0) > 0);
  return out && into;
}

/**
 * Replace a transfer in kind: delete it and record the new entry without rebuilding in
 * between (units the destination later sold are never missing, and the source never goes
 * short), then rebuild every holding account of the old and new transaction once, with
 * the specific-lot choices in force before the edit.
 */
async function replaceTransfer(
  tx: Repositories,
  existing: Transaction,
  entry: InvestmentEntry,
  picks: LotChoice[] | undefined,
  options: StaleGuardOptions,
): Promise<Transaction> {
  // Snapshot every holding account of the commodities involved: lots of one commodity
  // only interact through transfers of that commodity.
  const accounts = await tx.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const commodityIds = new Set<number>();
  const inputHolding =
    entry.kind === "transfer_in_kind"
      ? entry.input.fromHoldingAccountId
      : "holdingAccountId" in entry.input
        ? entry.input.holdingAccountId
        : undefined;
  for (const id of [...existing.splits.map((s) => s.account_id), inputHolding]) {
    const commodityId = id === undefined ? undefined : byId.get(id)?.commodity_id;
    if (commodityId !== undefined && commodityId !== null) commodityIds.add(commodityId);
  }
  const holdingIds = accounts
    .filter((a) => a.commodity_id !== undefined && a.commodity_id !== null)
    .filter((a) => commodityIds.has(a.commodity_id as number))
    .map((a) => a.id);
  const choices = await snapshotLotChoices(tx, holdingIds);

  if (!(await deleteHoldingTransaction(tx.ledger, existing.id, options))) {
    throw new ValidationError("This transaction no longer exists.");
  }
  const posted = new Map<number, { txnId: number; choice: LotChoice[] }>();
  const deferredTx: Repositories = { ...tx, withTransaction: (work) => work(deferredTx) };
  deferredRebuilds.set(deferredTx, posted);
  let recorded: Transaction;
  if (picks !== undefined && entry.kind === "sell") {
    const lots = await lotsNow(tx, entry.input.holdingAccountId, picks);
    recorded = await recordEntry(deferredTx, { kind: "sell", input: { ...entry.input, lots } });
  } else if (picks !== undefined && entry.kind === "transfer_in_kind") {
    const lots = await lotsNow(tx, entry.input.fromHoldingAccountId, picks);
    recorded = await recordEntry(deferredTx, {
      kind: "transfer_in_kind",
      input: { ...entry.input, lots },
    });
  } else {
    recorded = await recordEntry(deferredTx, entry);
  }

  // Lots the old transfer opened are now opened by the new transaction.
  for (const forAccount of choices.values()) {
    forAccount.delete(existing.id);
    for (const list of forAccount.values()) {
      for (const c of list) {
        if (c.openTransactionId === existing.id) c.openTransactionId = recorded.id;
      }
    }
  }
  for (const [accountId, { txnId, choice }] of posted) {
    const forAccount = choices.get(accountId) ?? new Map<number, LotChoice[]>();
    forAccount.set(txnId, choice);
    choices.set(accountId, forAccount);
  }
  const affected = await holdingIdsOf(tx, [...existing.splits, ...recorded.splits]);
  const visited = new Set<number>();
  for (const accountId of affected) await rebuildOne(tx, accountId, choices, visited);
  const stored = await tx.ledger.getTransaction(recorded.id);
  if (stored === null) throw new ValidationError("The transaction could not be read back.");
  return stored;
}

/**
 * Replace an investment transaction with a new operation of any kind: the old one is
 * deleted and the new one recorded inside one `repos.withTransaction`, so lots and later
 * gains are rebuilt and nothing is kept if any step fails. A transaction that takes units
 * out is deleted first; any other is deleted after the new one is recorded, so later
 * sales never see a moment without the units. A transfer in kind is deleted and the new
 * entry recorded with no rebuild in between, then every touched account is rebuilt once.
 * Reconciled and stale-guard rules of the
 * delete still apply. Chosen lots (`lots`) name current lot ids, as
 * {@link investmentInputOf} returns them.
 * @returns the new stored transaction (it has a new id)
 * @throws ValidationError for an unknown id or invalid input
 * @throws ReconciledTransactionError when a reconciled transaction would change
 */
export async function replaceInvestmentTransaction<K extends InvestmentKind>(
  repos: Repositories,
  transactionId: number,
  kind: K,
  input: InvestmentInputs[K],
  options: StaleGuardOptions = {},
): Promise<Transaction> {
  return repos.withTransaction(async (tx) => {
    const existing = await tx.ledger.getTransaction(transactionId);
    if (existing === null) throw new ValidationError("This transaction no longer exists.");
    const entry = { kind, input } as InvestmentEntry;
    const picks =
      entry.kind === "sell" || entry.kind === "transfer_in_kind"
        ? await lotsByOpening(tx, entry.input.lots)
        : undefined;
    const remove = async () => {
      if (!(await deleteInvestmentTransaction(tx, transactionId, options))) {
        throw new ValidationError("This transaction no longer exists.");
      }
    };
    const record = async () => {
      if (picks !== undefined && entry.kind === "sell") {
        const lots = await lotsNow(tx, entry.input.holdingAccountId, picks);
        return recordEntry(tx, { kind: "sell", input: { ...entry.input, lots } });
      }
      if (picks !== undefined && entry.kind === "transfer_in_kind") {
        const lots = await lotsNow(tx, entry.input.fromHoldingAccountId, picks);
        return recordEntry(tx, { kind: "transfer_in_kind", input: { ...entry.input, lots } });
      }
      return recordEntry(tx, entry);
    };
    // Retirement tags go with the old id when it is deleted; they follow the new one.
    const tags = await tx.retirementTags.getForTransaction(transactionId);
    const replaced = async (): Promise<Transaction> => {
      if (await isTransferInKind(tx, existing)) {
        return replaceTransfer(tx, existing, entry, picks, options);
      }
      if (existing.splits.some((s) => (s.quantity ?? 0) < 0)) {
        await remove();
        return record();
      }
      const recorded = await record();
      await remove();
      const stored = await tx.ledger.getTransaction(recorded.id);
      if (stored === null) throw new ValidationError("The transaction could not be read back.");
      return stored;
    };
    const result = await replaced();
    await tx.retirementTags.reattach(result.id, tags);
    return result;
  });
}

// ---------------------------------------------------------------------------
// Holdings and valuation
// ---------------------------------------------------------------------------

/** One holding account's position on a date. */
export interface HoldingPosition {
  accountId: number;
  accountName: string;
  /** The brokerage (parent) account. */
  brokerageId: number | null;
  commodity: Commodity;
  /** Scaled units held. */
  quantity: number;
  /** Remaining cost basis of the units held, in cents. */
  costBasisCents: number;
  /** The latest price on or before the date, or null when there is none. */
  price: Price | null;
  /** Null when there is no price (never 0 for "unknown"). */
  marketValueCents: number | null;
  /** Market value minus cost basis; null when there is no price. */
  unrealizedGainCents: number | null;
  /** Metal products only: how the value was found (absent when no spot price gives one). */
  valuation?: "melt" | "price" | "premium";
  /** Metal products only: the spot price used (null when there is none). */
  spotPrice?: Price | null;
}

/** Market value in cents of `quantity` units at `price`, or null without a price. */
export function marketValue(
  quantity: number,
  commodity: Pick<Commodity, "quantity_scale" | "price_scale">,
  price: Pick<Price, "price"> | null,
): number | null {
  if (price === null) return null;
  return valueCents(quantity, commodity.quantity_scale, price.price, commodity.price_scale);
}

/** Market value minus cost basis, or null when the value is unknown. */
export function unrealizedGain(
  marketValueCents: number | null,
  costBasisCents: number,
): number | null {
  return marketValueCents === null ? null : marketValueCents - costBasisCents;
}

/**
 * Positions of every holding account (or those under / equal to `accountId`) on `asOf`:
 * units and remaining basis replayed from the splits up to that date, valued at
 * `prices.latest`.
 */
export async function holdings(
  repos: Repositories,
  opts: { accountId?: number; asOf: string },
): Promise<HoldingPosition[]> {
  const accounts = await repos.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const within = (account: LedgerAccount): boolean => {
    if (opts.accountId === undefined) return true;
    let current: LedgerAccount | undefined = account;
    while (current !== undefined) {
      if (current.id === opts.accountId) return true;
      current = current.parent_id === null ? undefined : byId.get(current.parent_id);
    }
    return false;
  };
  const out: HoldingPosition[] = [];
  const metalProducts = new Map(
    (await repos.metalProducts.list()).map((p) => [p.commodity_id, p] as const),
  );
  // Loaded once, on the first product row (follow-up F6).
  let metalContext: MetalContext | undefined;
  for (const account of accounts) {
    if (account.commodity_id === undefined || account.commodity_id === null) continue;
    if (!within(account)) continue;
    const ctx = await replayContext(repos, account.id);
    const choices = (await snapshotLotChoices(repos, [account.id])).get(account.id);
    const { lots } = await replay(repos, ctx, { choices, until: opts.asOf });
    let quantity = 0n;
    let basis = 0n;
    for (const lot of lots) {
      quantity += unitsOpen(lot);
      basis += remainingCost(lot);
    }
    const units = toSafeNumber(quantity, "Quantity");
    const costBasisCents = toSafeNumber(basis, "Cost");
    const product =
      ctx.commodity.kind === "metal" ? metalProducts.get(ctx.commodity.id) : undefined;
    if (product !== undefined) {
      metalContext ??= await loadMetalContext(repos, new Set(metalProducts.keys()));
      const v = await metalProductValue(repos, {
        commodity: ctx.commodity,
        product,
        quantity: units,
        asOf: opts.asOf,
        context: metalContext,
      });
      const row: HoldingPosition = {
        accountId: account.id,
        accountName: account.name,
        brokerageId: account.parent_id,
        commodity: ctx.commodity,
        quantity: units,
        costBasisCents,
        price: v.price,
        marketValueCents: v.valueCents,
        unrealizedGainCents: unrealizedGain(v.valueCents, costBasisCents),
        spotPrice: v.spotPrice,
      };
      if (v.valuation !== null) row.valuation = v.valuation;
      out.push(row);
      continue;
    }
    const price = await repos.prices.latest(ctx.commodity.id, opts.asOf);
    const value = marketValue(units, ctx.commodity, price);
    out.push({
      accountId: account.id,
      accountName: account.name,
      brokerageId: account.parent_id,
      commodity: ctx.commodity,
      quantity: units,
      costBasisCents,
      price,
      marketValueCents: value,
      unrealizedGainCents: unrealizedGain(value, costBasisCents),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Removing a brokerage account (goal investments-polish, D10)
// ---------------------------------------------------------------------------

/** The brokerage account and every account under it, parents before children. */
async function brokerageTree(repos: Repositories, id: number): Promise<LedgerAccount[]> {
  if ((await repos.investmentAccounts.get(id)) === null) {
    throw new ValidationError("This account is not an investment account.");
  }
  const all = await repos.ledger.listAccounts();
  const root = all.find((a) => a.id === id);
  if (root === undefined) throw new ValidationError("This account no longer exists.");
  const tree: LedgerAccount[] = [root];
  for (let i = 0; i < tree.length; i += 1) {
    tree.push(...all.filter((a) => a.parent_id === tree[i].id));
  }
  return tree;
}

async function treeHasSplits(
  repos: Repositories,
  tree: readonly LedgerAccount[],
): Promise<boolean> {
  const ids = new Set(tree.map((a) => a.id));
  return (await repos.ledger.sumSplitsByAccount()).some((row) => ids.has(row.account_id));
}

/** Which action applies: `delete` when nothing was ever posted to the brokerage, else `close`. */
export async function brokerageRemoval(
  repos: Repositories,
  investmentAccountId: number,
): Promise<"delete" | "close"> {
  const tree = await brokerageTree(repos, investmentAccountId);
  return (await treeHasSplits(repos, tree)) ? "close" : "delete";
}

/**
 * `brokerageRemoval` for many brokerages at once (one read of the accounts, the details and the
 * split sums), so a list can load every action together. Unknown or non-brokerage ids are
 * refused with `ValidationError`, as the single-id form does.
 */
export async function brokerageRemovals(
  repos: Repositories,
  investmentAccountIds: readonly number[],
): Promise<Map<number, "delete" | "close">> {
  const out = new Map<number, "delete" | "close">();
  if (investmentAccountIds.length === 0) return out;
  const details = new Set((await repos.investmentAccounts.list()).map((d) => d.account_id));
  const all = await repos.ledger.listAccounts();
  const used = new Set((await repos.ledger.sumSplitsByAccount()).map((row) => row.account_id));
  for (const id of investmentAccountIds) {
    if (!details.has(id)) throw new ValidationError("This account is not an investment account.");
    if (!all.some((a) => a.id === id)) throw new ValidationError("This account no longer exists.");
    const tree = [id];
    for (let i = 0; i < tree.length; i += 1) {
      for (const a of all) if (a.parent_id === tree[i]) tree.push(a.id);
    }
    out.set(id, tree.some((accountId) => used.has(accountId)) ? "close" : "delete");
  }
  return out;
}

/**
 * Delete a brokerage that has no transactions: its details row, every child account and the
 * parent, in one transaction. Refuses with `EntityInUseError` when any split references the tree.
 */
export async function deleteBrokerageAccount(
  repos: Repositories,
  investmentAccountId: number,
): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const tree = await brokerageTree(tx, investmentAccountId);
    if (await treeHasSplits(tx, tree)) {
      throw new EntityInUseError(
        "This brokerage has transactions. Close it instead to keep its history.",
      );
    }
    // A business deposit account link would block the delete (foreign key); refuse in plain words.
    const treeIds = new Set(tree.map((a) => a.id));
    for (const business of await tx.businesses.listBusinesses(true)) {
      const linked = await tx.businesses.listDepositAccountIds(business.id);
      if (linked.some((id) => treeIds.has(id))) {
        throw new EntityInUseError(
          "This brokerage's cash account is a business deposit account. Remove it there first.",
        );
      }
    }
    // Lots need an opening split (lots.open_split_id NOT NULL), so a tree with no splits has none.
    await tx.investmentAccounts.delete(investmentAccountId);
    // Children before parents; the ledger refuses (EntityInUseError) when a payee default,
    // reconciliation or import still points at one of them.
    for (const account of [...tree].reverse()) {
      await tx.ledger.deleteAccount(account.id);
    }
  });
}

/**
 * Close a brokerage that has history: archive the parent and every child. Refused while any
 * account in the tree holds a position or the Cash account has a balance. Safe to repeat.
 */
export async function closeBrokerageAccount(
  repos: Repositories,
  investmentAccountId: number,
): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const tree = await brokerageTree(tx, investmentAccountId);
    const open = (await holdings(tx, { accountId: investmentAccountId, asOf: "9999-12-31" })).some(
      (h) => h.quantity !== 0,
    );
    // Cash accounts only: holding accounts carry cost basis, which the position check covers.
    const ids = new Set(
      tree.filter((a) => a.commodity_id === undefined || a.commodity_id === null).map((a) => a.id),
    );
    const cashLeft = (await tx.ledger.sumSplitsByAccount()).some(
      (row) => ids.has(row.account_id) && row.balance_cents !== 0,
    );
    if (open || cashLeft) throw new EntityInUseError("Sell or move its holdings and cash first.");
    for (const account of [...tree].reverse()) {
      if (!account.archived) await tx.ledger.archiveAccount(account.id);
    }
  });
}

/** A closed (archived) brokerage and its investment details. */
export interface ClosedBrokerage {
  account: LedgerAccount;
  details: InvestmentAccount;
}

/** Closed brokerages (archived parents with an investment details row), in account order. */
export async function listClosedBrokerages(repos: Repositories): Promise<ClosedBrokerage[]> {
  const details = await repos.investmentAccounts.list();
  const accounts = await repos.ledger.listAccounts();
  const out: ClosedBrokerage[] = [];
  for (const d of details) {
    const account = accounts.find((a) => a.id === d.account_id);
    if (account !== undefined && account.archived) out.push({ account, details: d });
  }
  return out;
}

/**
 * Reopen a closed brokerage: unarchive the parent and every child, through the same per-account
 * path as `reopenAccount`, in one transaction. Safe to repeat.
 * @throws ValidationError when the id is not a brokerage (investment account)
 */
export async function reopenBrokerageAccount(
  repos: Repositories,
  investmentAccountId: number,
): Promise<void> {
  await repos.withTransaction(async (tx) => {
    const tree = await brokerageTree(tx, investmentAccountId);
    for (const account of tree) await reopenAccount(tx, account.id);
  });
}
