import { ValidationError } from "./errors";

/** Longest check number the `transactions.check_number` column accepts. */
export const CHECK_NUMBER_MAX_LENGTH = 20;

/** Trim a check number; empty becomes null; longer than 20 characters is a ValidationError. */
export function normalizeCheckNumber(text: string | null | undefined): string | null {
  const trimmed = (text ?? "").trim();
  if (trimmed === "") return null;
  if (trimmed.length > CHECK_NUMBER_MAX_LENGTH) {
    throw new ValidationError(
      `A check number can be at most ${CHECK_NUMBER_MAX_LENGTH} characters.`,
    );
  }
  return trimmed;
}

/** True when `text` can be stored in the check_number column as typed (digits only, 1-20). */
export function isStorableDigitCheckNumber(text: string): boolean {
  return /^[0-9]{1,20}$/.test(text);
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every memo that migration 25 could have left for `memo` when it is one of the three old forms for
 * `checkNumber`: GnuCash `[text ](#N)`, statement `Check N[ — rest]`, QuickBooks `Type #N[: rest]`.
 * The migration strips by source, so a memo holding two forms matches both; the order is the
 * GnuCash form, the statement form, then the QuickBooks form. Empty when no form matches.
 */
export function legacyCleanedForms(
  memo: string | null,
  checkNumber: string | null,
): (string | null)[] {
  if (memo === null || checkNumber === null) return [];
  const n = escapeRegExp(checkNumber);
  const forms: (string | null)[] = [];
  if (memo === `(#${checkNumber})`) forms.push(null);
  const gnucash = new RegExp(`^([\\s\\S]+) \\(#${n}\\)$`).exec(memo);
  if (gnucash !== null) forms.push(gnucash[1]);
  if (memo === `Check ${checkNumber}`) forms.push(null);
  const statement = new RegExp(`^Check ${n} — ([\\s\\S]+)$`).exec(memo);
  if (statement !== null) forms.push(statement[1]);
  const quickbooks = new RegExp(`^([^#:]+) #${n}(: [\\s\\S]*)?$`).exec(memo);
  if (quickbooks !== null) forms.push(`${quickbooks[1]}${quickbooks[2] ?? ""}`);
  return forms;
}

/** The first cleaned form of `memo` (see {@link legacyCleanedForms}); `undefined` when none. */
export function stripLegacyCheckText(
  memo: string | null,
  checkNumber: string | null,
): string | null | undefined {
  const forms = legacyCleanedForms(memo, checkNumber);
  return forms.length === 0 ? undefined : forms[0];
}

/** True when a stored memo equals the book's memo, or any cleaned form of it does. */
export function memoMatchesBook(
  stored: string | null,
  book: string | null,
  checkNumber: string | null,
): boolean {
  return stored === book || legacyCleanedForms(stored, checkNumber).some((form) => form === book);
}

/** The memo to write for a stored memo: the cleaned one when the book has the number in its column. */
export function memoToWrite(stored: string | null, checkNumber: string | null): string | null {
  const stripped = stripLegacyCheckText(stored, checkNumber);
  return stripped === undefined ? stored : stripped;
}

/** Words that mark a description as something other than a check: fees, returns, transfers, deposits. */
const NOT_A_CHECK =
  /\b(?:fees?|charges?|returns?|returned|reversals?|stop\s+payments?|orders?|transfers?|xfers?|adjustments?|deposits?)\b/i;

/** `check`, `cheque` or `chk`, then an optional `paid` or `withdrawal`, then a separator, then 1-8 digits. */
const DESCRIPTION_CHECK =
  /^(check|cheque|chk)(?:\s+(?:paid|withdrawal))?(?:(\s*#\s*:?\s*|\s+(?:no\.?|num|number)\s*:?\s*)|(\s*:?\s+))(\d{1,8})(?![\d])/i;

/** What may follow the digits: the end, a space, "*", ":", ";", ")", or "-", "." or "," without a digit after it. */
const DIGITS_END = /^(?:$|[\s*:;)]|[-.,](?!\d))/;

/**
 * The check number a statement description spells out, or null. The whole description must start
 * with check, cheque or chk (see R3 of the statement check-number task): dates, amounts, check
 * cards, fees and returns never match. `bareDigits` (PDF only) also accepts a description that is
 * only 1-8 digits with an optional trailing "*".
 */
export function checkNumberFromDescription(
  text: string | null | undefined,
  options?: { bareDigits?: boolean },
): string | null {
  const s = (text ?? "").trim();
  if (s === "") return null;
  if (options?.bareDigits === true) {
    const bare = /^(\d{1,8})\*?$/.exec(s);
    if (bare !== null) return /^0+$/.test(bare[1]) ? null : bare[1];
  }
  const m = DESCRIPTION_CHECK.exec(s);
  if (m === null) return null;
  const digits = m[4];
  const rest = s.slice(m[0].length);
  if (!DIGITS_END.test(rest)) return null;
  // "Chk" with only a space also names a checking account: the digits must end the text.
  if (m[1].toLowerCase() === "chk" && m[3] !== undefined && !/^\*?$/.test(rest)) return null;
  if (NOT_A_CHECK.test(rest) || /^0+$/.test(digits)) return null;
  return digits;
}

/**
 * The check number a CSV check-column cell holds: the trimmed cell, or null when it is empty or
 * only zeros and dashes ("0", "-", "--").
 */
export function checkNumberFromCsvCell(cell: string | null | undefined): string | null {
  const s = (cell ?? "").trim();
  return s === "" || /^[0\-‐-―−]+$/.test(s) ? null : s;
}
