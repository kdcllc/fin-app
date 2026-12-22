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

const CANDIDATE_CAP = 25;

const words = (text: string): Set<string> =>
  new Set(normalizeText(text).split(" ").filter(Boolean));

/**
 * Candidate labels for an "ask the user which of" message: closest first (most words shared with
 * the wanted text, then alphabetical), at most 25, with a note that says how many were left out.
 */
export function candidateList(
  items: { label: string; text: string }[],
  wanted: string,
  moreHint: string,
): string {
  const want = words(wanted);
  const shared = (text: string): number => [...words(text)].filter((w) => want.has(w)).length;
  const ranked = items
    .map((item) => ({ label: clean(item.label), score: shared(item.text) }))
    .sort((x, y) => y.score - x.score || x.label.localeCompare(y.label));
  const shown = ranked.slice(0, CANDIDATE_CAP).map((r) => r.label);
  const more = ranked.length - shown.length;
  return more > 0 ? `${shown.join(", ")}, and ${more} more — ${moreHint}` : shown.join(", ");
}

/** One row by name: exact (case and spacing ignored), else the only one containing the text. */
export function pickByName<T extends { name: string }>(rows: T[], wanted: string, what: string): T {
  const key = normalizeText(wanted);
  const exact = rows.filter((r) => normalizeText(r.name) === key);
  if (exact.length === 1) return exact[0];
  const partial = rows.filter((r) => normalizeText(r.name).includes(key));
  if (partial.length === 1) return partial[0];
  const pool = exact.length > 1 ? exact : partial.length > 0 ? partial : rows;
  const names = candidateList(
    pool.map((r) => ({ label: r.name, text: r.name })),
    wanted,
    "ask the user to name it more exactly",
  );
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

/** The account as `list_accounts` shows it: its colon-joined path, else its name. */
const accountLabel = (a: Account, paths: Map<number, string>): string => paths.get(a.id) ?? a.name;

/**
 * One funding account for the text: exact leaf name, exact full path, path suffix (colons or
 * spaces), the account id, then the only name or path containing it. The first step with any hit
 * decides; several hits at that step ask the user.
 */
function matchFundingAccount(
  accounts: Account[],
  paths: Map<number, string>,
  accountText: string,
): Account {
  const key = normalizeText(accountText);
  const norm = new Map(accounts.map((a) => [a.id, normalizeText(accountLabel(a, paths))]));
  const idText = accountText.trim();
  const numericOnly = /^\d+$/.test(idText);
  const steps: ((a: Account) => boolean)[] = [
    (a) => key !== "" && normalizeText(a.name) === key,
    (a) => key !== "" && norm.get(a.id) === key,
    // Whole-word path suffix or whole-word name prefix: both count, so "Checking" cannot
    // silently pick "Main Checking" when "Checking Reserve" exists too.
    (a) =>
      key !== "" &&
      ((norm.get(a.id) ?? "").endsWith(` ${key}`) || normalizeText(a.name).startsWith(`${key} `)),
    (a) => /^[1-9]\d*$/.test(idText) && a.id === Number(idText),
    (a) =>
      key !== "" && (normalizeText(a.name).includes(key) || (norm.get(a.id) ?? "").includes(key)),
  ];
  // Digits-only text is an exact name or an account id, nothing looser.
  const usable = numericOnly ? [steps[0], steps[3]] : steps;
  for (const step of usable) {
    const hits = accounts.filter(step);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      throw new AgentToolError(
        "needs_input",
        `more than one account matches "${clean(accountText)}"; ask the user which of: ${accountCandidates(hits, paths, accountText)}`,
      );
    }
  }
  if (numericOnly) {
    throw new AgentToolError(
      "needs_input",
      `no account with the id ${clean(idText)} is open for payments; ask the user which of: ${accountCandidates(accounts, paths, accountText)}`,
    );
  }
  throw new AgentToolError(
    "needs_input",
    `no account matches "${clean(accountText)}"; ask the user which of: ${accountCandidates(accounts, paths, accountText)}`,
  );
}

const accountCandidates = (accounts: Account[], paths: Map<number, string>, wanted: string) =>
  candidateList(
    accounts.map((a) => ({ label: accountLabel(a, paths), text: accountLabel(a, paths) })),
    wanted,
    "call list_accounts to see them all",
  );

/** The paying account: the named one, else the payee's default, else the only account. */
export async function resolveFundingAccount(
  ctx: AgentToolContext,
  accountText: string | undefined,
  payee: Payee | null,
): Promise<Account> {
  const accounts = await ctx.repos.accounts.list();
  const paths = new Map(
    (await ctx.repos.agentQueries.accountTree()).map((node) => [node.id, node.path]),
  );
  if (accountText !== undefined) return matchFundingAccount(accounts, paths, accountText);
  const fallback =
    (payee?.default_account_id != null
      ? accounts.find((a) => a.id === payee.default_account_id)
      : undefined) ?? (accounts.length === 1 ? accounts[0] : undefined);
  if (fallback !== undefined) return fallback;
  throw new AgentToolError(
    "needs_input",
    `no matching transaction is in the book; ask which account paid it: ${accountCandidates(accounts, paths, "")}`,
  );
}

/** A category by name (null text = none given). */
export async function resolveCategory(
  ctx: AgentToolContext,
  categoryText: string,
): Promise<Category> {
  return pickByName(await ctx.repos.categories.list(), categoryText, "category");
}
