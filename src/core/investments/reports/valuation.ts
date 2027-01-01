/** Values every holding at a date with a flag for how the value was found. */
import type { Repositories } from "../../index";
import type { CommodityKind } from "../investment-types";
import { BROKERAGE_CASH_NAME, holdings, marketValue, type HoldingPosition } from "../investments";
import { loadMetalContext, metalProductValue } from "../metal-valuation";
import type { AssetType, ValuationFlag, ValuedHolding } from "./types";

export function assetTypeOf(kind: CommodityKind): AssetType {
  switch (kind) {
    case "stock":
      return "stock";
    case "etf":
    case "mutual_fund":
      return "fund";
    case "metal":
      return "metal";
    case "cash_equivalent":
      return "cash";
    default:
      return "other";
  }
}

function valued(
  p: HoldingPosition,
  date: string,
): Pick<ValuedHolding, "valueCents" | "flag" | "priceDate"> {
  if (p.marketValueCents === null) {
    return { valueCents: p.costBasisCents, flag: "no_price_at_cost", priceDate: null };
  }
  const priceDate = p.price?.date ?? p.spotPrice?.date ?? null;
  const flag: ValuationFlag = priceDate !== null && priceDate < date ? "stale_price" : "priced";
  return { valueCents: p.marketValueCents, flag, priceDate };
}

/**
 * Every holding (and each brokerage's non-zero Cash balance) valued on `date`. Reuses
 * `holdings`; metals keep its valuation. Money stays integer cents.
 */
export async function valueHoldingsAt(
  repos: Repositories,
  date: string,
  opts: { accountId?: number } = {},
): Promise<ValuedHolding[]> {
  const brokerages = await repos.investmentAccounts.list();
  const treatment = new Map(brokerages.map((b) => [b.account_id, b.tax_treatment] as const));
  const positions = await holdings(repos, { asOf: date, accountId: opts.accountId });
  const out: ValuedHolding[] = positions.map((p) => ({
    ...p,
    ...valued(p, date),
    assetType: assetTypeOf(p.commodity.kind),
    taxTreatment: (p.brokerageId !== null ? treatment.get(p.brokerageId) : undefined) ?? "taxable",
  }));

  const accounts = await repos.ledger.listAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  /** True when `filter` is the account itself or any ancestor of it. */
  const inside = (id: number, filter: number): boolean => {
    for (let cur = byId.get(id); cur !== undefined;) {
      if (cur.id === filter) return true;
      cur = cur.parent_id === null ? undefined : byId.get(cur.parent_id);
    }
    return false;
  };
  const balances = new Map(
    (await repos.ledger.sumSplitsByAccount(date)).map((r) => [r.account_id, r.balance_cents]),
  );
  for (const cash of accounts) {
    if (cash.name !== BROKERAGE_CASH_NAME || cash.parent_id === null) continue;
    const taxTreatment = treatment.get(cash.parent_id);
    if (taxTreatment === undefined) continue;
    // Any ancestor of the Cash account (its brokerage, a grandparent folder) keeps its row.
    if (opts.accountId !== undefined && !inside(cash.id, opts.accountId)) continue;
    const balance = balances.get(cash.id) ?? 0;
    if (balance === 0) continue;
    out.push({
      accountId: cash.id,
      accountName: cash.name,
      brokerageId: cash.parent_id,
      commodity: null,
      quantity: balance,
      costBasisCents: balance,
      price: null,
      marketValueCents: balance,
      unrealizedGainCents: 0,
      spotPrice: undefined,
      valueCents: balance,
      flag: "priced",
      priceDate: null,
      assetType: "cash",
      taxTreatment,
    });
  }
  return out;
}

/**
 * Commodity holdings (no Cash rows) valued on every date from one cumulative read of the
 * splits: units and remaining cost are running sums per holding account, so each date
 * costs a price lookup instead of a full lot replay.
 */
export async function valueHoldingsOverDates(
  repos: Repositories,
  dates: string[],
): Promise<Map<string, ValuedHolding[]>> {
  const out = new Map<string, ValuedHolding[]>(dates.map((d) => [d, []]));
  const totals = await repos.investmentReports.holdingTotalsAt(dates);
  if (totals.length === 0) return out;
  const accounts = new Map((await repos.ledger.listAccounts()).map((a) => [a.id, a]));
  const commodities = new Map(
    (await repos.commodities.list({ includeArchived: true })).map((c) => [c.id, c]),
  );
  const products = new Map((await repos.metalProducts.list()).map((p) => [p.commodity_id, p]));
  const treatment = new Map(
    (await repos.investmentAccounts.list()).map((b) => [b.account_id, b.tax_treatment] as const),
  );
  const metalContext = await loadMetalContext(repos, new Set(products.keys()));
  // Lot-replay positions per date, read only when a holding has no market value: its cost
  // must match `valueHoldingsAt` (a raw sale is not a lot sale, so a running sum is wrong).
  const replayed = new Map<string, Map<number, HoldingPosition>>();
  const replayAt = async (
    date: string,
    accountId: number,
  ): Promise<HoldingPosition | undefined> => {
    let byAccount = replayed.get(date);
    if (byAccount === undefined) {
      byAccount = new Map((await holdings(repos, { asOf: date })).map((p) => [p.accountId, p]));
      replayed.set(date, byAccount);
    }
    return byAccount.get(accountId);
  };
  for (const row of totals) {
    if (row.quantity === 0) continue;
    const account = accounts.get(row.account_id);
    const commodity =
      account?.commodity_id === undefined || account.commodity_id === null
        ? undefined
        : commodities.get(account.commodity_id);
    if (account === undefined || commodity === undefined) continue;
    const date = row.date;
    const product = commodity.kind === "metal" ? products.get(commodity.id) : undefined;
    let position: HoldingPosition;
    if (product !== undefined) {
      const v = await metalProductValue(repos, {
        commodity,
        product,
        quantity: row.quantity,
        asOf: date,
        context: metalContext,
      });
      position = {
        accountId: account.id,
        accountName: account.name,
        brokerageId: account.parent_id,
        commodity,
        quantity: row.quantity,
        costBasisCents: row.cost_cents,
        price: v.price,
        marketValueCents: v.valueCents,
        unrealizedGainCents: v.valueCents === null ? null : v.valueCents - row.cost_cents,
        spotPrice: v.spotPrice,
      };
    } else {
      const price = await repos.prices.latest(commodity.id, date);
      const value = marketValue(row.quantity, commodity, price);
      position = {
        accountId: account.id,
        accountName: account.name,
        brokerageId: account.parent_id,
        commodity,
        quantity: row.quantity,
        costBasisCents: row.cost_cents,
        price,
        marketValueCents: value,
        unrealizedGainCents: value === null ? null : value - row.cost_cents,
      };
    }
    if (position.marketValueCents === null) {
      const replay = await replayAt(date, account.id);
      if (replay === undefined) continue;
      position = replay;
    }
    out.get(date)?.push({
      ...position,
      ...valued(position, date),
      assetType: assetTypeOf(commodity.kind),
      taxTreatment:
        (position.brokerageId !== null ? treatment.get(position.brokerageId) : undefined) ??
        "taxable",
    });
  }
  return out;
}
