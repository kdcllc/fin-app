/** Late fee rules: which rule applies, the fee amount, and the notice printed on an invoice. Collections re-exports the first two as `effectiveLateFeeRule` and `lateFeeAmountCents`. */
import type { Business, Customer, LateFeeRule } from "./business-types";
import { formatBpAsPercent } from "./business-parse";
import { addDaysIso } from "./invoice-math";

export function lateFeeRuleFor(business: Business, customer: Customer): LateFeeRule {
  if (customer.late_fee_override) {
    return {
      kind: customer.late_fee_kind ?? "none",
      value: customer.late_fee_value ?? 0,
      after_days: customer.late_fee_after_days ?? business.late_fee_after_days,
      source: "customer",
    };
  }
  return {
    kind: business.late_fee_kind,
    value: business.late_fee_value,
    after_days: business.late_fee_after_days,
    source: "business",
  };
}

/** Percent rules round half away from zero (BigInt, no float). */
export function lateFeeCentsFor(rule: LateFeeRule, balanceCents: number): number {
  if (rule.kind === "flat") return rule.value;
  if (rule.kind !== "percent") return 0;
  const negative = balanceCents < 0;
  const product = BigInt(Math.abs(balanceCents)) * BigInt(rule.value);
  const rounded = (product * 2n + 10000n) / 20000n;
  return Number(negative ? -rounded : rounded);
}

/** `$1,234.56` or `EUR 1,234.56`, integer arithmetic only. */
function money(cents: number, currency: string): string {
  const abs = Math.abs(cents);
  const whole = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const prefix =
    currency === "" || currency.toUpperCase() === "USD" ? "$" : `${currency.toUpperCase()} `;
  return `${cents < 0 ? "-" : ""}${prefix}${whole}.${String(abs % 100).padStart(2, "0")}`;
}

export interface LateFeeNotice {
  /** First day the fee can be added: the due date plus the rule's days. */
  applies_on: string;
  fee_cents: number;
  /** One sentence for the invoice, e.g. "1.5% of the unpaid balance ($15.00 now) is added if unpaid on 2027-02-14 (30 days after the due date)." */
  text: string;
}

/** What will be added after the due date, or null when no fee applies (no rule, no due date, nothing owed). */
export function lateFeeNotice(
  rule: LateFeeRule,
  dueDate: string | null,
  balanceCents: number,
  currency: string,
): LateFeeNotice | null {
  if (rule.kind === "none" || dueDate === null || balanceCents <= 0) return null;
  const feeCents = lateFeeCentsFor(rule, balanceCents);
  if (feeCents <= 0) return null;
  const appliesOn = addDaysIso(dueDate, rule.after_days);
  const what =
    rule.kind === "percent"
      ? `${formatBpAsPercent(rule.value)} of the unpaid balance (${money(feeCents, currency)} now)`
      : `A late fee of ${money(feeCents, currency)}`;
  const when =
    rule.after_days === 0
      ? "after the due date"
      : `on ${appliesOn} (${rule.after_days} ${rule.after_days === 1 ? "day" : "days"} after the due date)`;
  return {
    applies_on: appliesOn,
    fee_cents: feeCents,
    text: `${what} is added if unpaid ${when}.`,
  };
}
