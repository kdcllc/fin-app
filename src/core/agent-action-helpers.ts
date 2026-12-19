/**
 * Shared resolution helpers for the confirmable chat actions that touch payees and ledger
 * transactions (bill payments, receipts). Reads only; nothing here writes. Money is integer
 * cents parsed from decimal digits, never from float arithmetic.
 */
import type { AgentToolContext } from "./agent-tool-types";
import {
  AgentToolError,
  bad,
  formatMoney,
  normalizeText,
  sanitizeUntrustedText,
} from "./agent-tools";
import type { Account, Category, Payee } from "./entities";
import { loadPayeeMatchContext, matchPayee } from "./payee-match";

const DAY_MS = 86_400_000;

export const clean = (value: string | null | undefined): string =>
  sanitizeUntrustedText(value ?? "");
export const display = (cents: number): string => formatMoney(cents).display;

const dayMs = (iso: string): number => Date.parse(`${iso}T00:00:00Z`);
export const addDays = (iso: string, n: number): string =>
  new Date(dayMs(iso) + n * DAY_MS).toISOString().slice(0, 10);
export const dayGap = (a: string, b: string): number => Math.abs(dayMs(a) - dayMs(b)) / DAY_MS;

export function parseDate(value: string, label: string): string {
  const ok =
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(dayMs(value)) &&
    new Date(dayMs(value)).toISOString().slice(0, 10) === value;
  if (!ok) bad(`${label} must be a valid YYYY-MM-DD date`);
  return value;
}

/** Dollars (number or decimal text, at most 2 decimals) to positive integer cents, by digits. */
export function toCents(value: unknown, label: string): number {
  const m = /^\$?((?:\d{1,3}(?:,\d{3})+)|\d+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  const whole = m === null ? NaN : Number(m[1].replace(/,/g, ""));
  const cents =
    m === null || !Number.isSafeInteger(whole)
      ? null
      : whole * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  if (cents === null || cents <= 0 || !Number.isSafeInteger(cents)) {
    bad(`${label} must be a positive amount with at most 2 decimals`);
  }
  return cents as number;
}

/** One row by name: exact (case and spacing ignored), else the only one containing the text. */
export function pickByName<T extends { name: string }>(rows: T[], wanted: string, what: string): T {
  const key = normalizeText(wanted);
  const exact = rows.filter((r) => normalizeText(r.name) === key);
  if (exact.length === 1) return exact[0];
  const partial = rows.filter((r) => normalizeText(r.name).includes(key));
  if (partial.length === 1) return partial[0];
  const names = (exact.length > 1 ? exact : partial.length > 0 ? partial : rows)
    .slice(0, 10)
    .map((r) => clean(r.name))
    .join(", ");
  throw new AgentToolError(
    "needs_input",
    `${exact.length + partial.length === 0 ? "no" : "more than one"} ${what} matches "${clean(wanted)}"; ask the user which of: ${names}`,
  );
}

/**
 * The payee for a receipt or payment text: remembered alias, exact or strong match. Null means
 * "create it", allowed only when `allowNew` (the user said so); otherwise asks the user.
 */
export async function resolveActionPayee(
  ctx: AgentToolContext,
  payeeText: string,
  allowNew: boolean,
): Promise<Payee | null> {
  const { payees, aliasByKey } = await loadPayeeMatchContext(ctx.repos, [payeeText]);
  const match = matchPayee(payeeText, payees, aliasByKey);
  const payee = match.payee_id === null ? null : await ctx.repos.payees.get(match.payee_id);
  if (payee === null && !allowNew) {
    const close = match.candidates.map((c) => clean(c.name)).join(", ");
    throw new AgentToolError(
      "needs_input",
      close === ""
        ? `no payee matches "${clean(payeeText)}"; ask the user whether to create it as a new payee`
        : `no payee matches "${clean(payeeText)}" exactly; ask the user whether it is one of: ${close}, or a new payee`,
    );
  }
  return payee;
}

/** The paying account: the named one, else the payee's default, else the only account. */
export async function resolveFundingAccount(
  ctx: AgentToolContext,
  accountText: string | undefined,
  payee: Payee | null,
): Promise<Account> {
  const accounts = await ctx.repos.accounts.list();
  if (accountText !== undefined) return pickByName(accounts, accountText, "account");
  const fallback =
    (payee?.default_account_id != null
      ? accounts.find((a) => a.id === payee.default_account_id)
      : undefined) ?? (accounts.length === 1 ? accounts[0] : undefined);
  if (fallback !== undefined) return fallback;
  throw new AgentToolError(
    "needs_input",
    `no matching transaction is in the book; ask which account paid it: ${accounts
      .slice(0, 10)
      .map((a) => clean(a.name))
      .join(", ")}`,
  );
}

/** A category by name (null text = none given). */
export async function resolveCategory(
  ctx: AgentToolContext,
  categoryText: string,
): Promise<Category> {
  return pickByName(await ctx.repos.categories.list(), categoryText, "category");
}
