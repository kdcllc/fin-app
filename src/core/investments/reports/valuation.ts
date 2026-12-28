/** Values every holding at a date with a flag for how the value was found. */
import type { Repositories } from "../../index";
import type { CommodityKind } from "../investment-types";
import { BROKERAGE_CASH_NAME, holdings, type HoldingPosition } from "../investments";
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
  const balances = new Map(
    (await repos.ledger.sumSplitsByAccount(date)).map((r) => [r.account_id, r.balance_cents]),
  );
  for (const cash of accounts) {
    if (cash.name !== BROKERAGE_CASH_NAME || cash.parent_id === null) continue;
    const taxTreatment = treatment.get(cash.parent_id);
    if (taxTreatment === undefined) continue;
    if (
      opts.accountId !== undefined &&
      opts.accountId !== cash.id &&
      opts.accountId !== cash.parent_id
    ) {
      continue;
    }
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
