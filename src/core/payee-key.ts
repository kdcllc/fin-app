/** The name key both importers use to remember "this statement name means that payee". */
import { normalizeText } from "./text-match";

/** An apostrophe inside a word joins it: "Wendy's" is the word "wendys", not "wendy" and "s". */
export function joinApostrophes(value: string): string {
  return value.replace(/([\p{L}\p{N}])['\u2018\u2019\u02BC](?=[\p{L}\p{N}])/gu, "$1");
}

/**
 * The one key for comparing payee names: lower case, apostrophes inside words joined, other
 * punctuation to spaces, whitespace collapsed. Manage Entities and the statement line choices
 * both use it.
 */
export function payeeNameKey(name: string): string {
  return normalizeText(joinApostrophes(name));
}

/** Words that say nothing about who the payee is. */
export const GENERIC_WORDS = new Set(
  (
    "check deposit withdrawal transfer payment purchase atm debit credit pos fee interest online " +
    "ach to from no num number nbr id ref conf trace paid card the of for by via and zelle venmo " +
    "paypal cash app"
  ).split(" "),
);

/**
 * Pure key for a statement description: lower-case, punctuation to spaces,
 * whitespace collapsed, digit-bearing tokens dropped. When fewer than 4 letters
 * remain or every token is generic, the full text WITH digits is the key.
 */
export function statementNameKey(raw: string | null): string | null {
  return keyFrom(raw, payeeNameKey);
}

/**
 * The key the rule gave before apostrophes were joined ("Wendy's" was "wendy s"). Alias rows
 * stored under it still match: lookups try `statementNameKey` first, then this. No migration.
 */
export function legacyStatementNameKey(raw: string | null): string | null {
  return keyFrom(raw, normalizeText);
}

function keyFrom(raw: string | null, normalize: (s: string) => string): string | null {
  if (raw === null) return null;
  const full = normalize(raw);
  if (full === "") return null;
  const tokens = full.split(" ").filter((t) => !/\d/.test(t));
  const letters = tokens.join("").replace(/[^\p{L}]/gu, "").length;
  if (letters < 4 || tokens.every((t) => GENERIC_WORDS.has(t))) return full;
  return tokens.join(" ");
}

/** True when `key` (from `statementNameKey(raw)`) left out the digits of the text. */
export function keyDroppedDigits(raw: string, key: string): boolean {
  // The key rule drops either every token with a digit or none.
  return /\d/.test(raw) && !/\d/.test(key);
}
