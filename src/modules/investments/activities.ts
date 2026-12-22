/** Names and menu lists of the investment activities other than Buy and Sell. */
import type { InvestmentKind } from "../../core";

export type ActivityKind = Exclude<InvestmentKind, "buy" | "sell">;

export const ACTIVITY_TITLES: Readonly<Record<ActivityKind, string>> = {
  dividend: "Dividend",
  interest: "Interest",
  reinvested_dividend: "Reinvested dividend",
  capital_gain_distribution: "Capital gain distribution",
  return_of_capital: "Return of capital",
  stock_split: "Split",
  fee: "Fee",
  transfer_in_kind: "Transfer in kind",
};

/** Kinds that apply to one holding (offered from holding detail). */
export const HOLDING_ACTIVITIES: readonly ActivityKind[] = [
  "reinvested_dividend",
  "return_of_capital",
  "stock_split",
  "transfer_in_kind",
  "dividend",
  "capital_gain_distribution",
];

/** Every activity, in menu order (Portfolio's More menu). */
export const ALL_ACTIVITIES: readonly ActivityKind[] = [
  "dividend",
  "interest",
  "reinvested_dividend",
  "capital_gain_distribution",
  "return_of_capital",
  "stock_split",
  "fee",
  "transfer_in_kind",
];
