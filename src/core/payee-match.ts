/**
 * Payee matching for statement and spreadsheet import. `matchPayee` is pure; `matchImportPayees`
 * loads payees and aliases in a fixed number of queries. No SQL here.
 */
import type { Payee } from "./entities";
import type { Repositories } from "./index";
import {
  GENERIC_WORDS,
  keyDroppedDigits,
  legacyStatementNameKey,
  payeeNameKey,
  statementNameKey,
} from "./payee-key";
import { matchScore, normalizeText, trigramSet } from "./text-match";

export interface PayeeMatchCandidate {
  payee_id: number;
  name: string;
  score: number;
}

export interface PayeeMatch {
  kind: "remembered" | "exact" | "strong" | "none";
  payee_id: number | null;
  name: string | null;
  candidates: PayeeMatchCandidate[];
}

export interface MatchablePayee {
  id: number;
  name: string;
  archived?: boolean;
}

export interface AliasHit {
  payee_id: number;
  payee_name: string;
}

const MAX_CANDIDATES = 5;
const MARKERS = [["debit", "card", "purchase"], ["pos", "purchase"], ["paypal"], ["sq"], ["tst"]];

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/** `normalizeText` with an apostrophe inside a word joining it: "Maple's" is the word "maples". */
const normalizeName = payeeNameKey;

/** Drop leading processor markers from normalized text, repeatedly. */
function dropMarkers(text: string): string {
  let tokens = text === "" ? [] : text.split(" ");
  let changed = true;
  while (changed && tokens.length > 0) {
    changed = false;
    for (const marker of MARKERS) {
      if (tokens.length > marker.length && marker.every((m, i) => tokens[i] === m)) {
        tokens = tokens.slice(marker.length);
        changed = true;
        break;
      }
    }
  }
  return tokens.join(" ");
}

/**
 * A trailing "paid with <card>" phrase names how the bill was paid, not who was paid:
 * "Payment to Riverbend Water paid with Visa card" is Riverbend Water, not the card issuer.
 * The phrase must mention a card word so vendor names that contain "with" stay whole.
 */
const FUNDING_TAIL_RE =
  /\s(?:(?:paid|pay(?:ment)?|charged)\s+)?(?:w\/|with|by|using|via|on)\s+.*\b(?:card|visa|master\s?card|amex|american express|discover|credit)\b.*$/iu;

/** The text without its "paid with <card>" tail; unchanged when there is none or nothing would be left. */
export function dropFundingTail(raw: string): string {
  const cut = raw.replace(FUNDING_TAIL_RE, "").trim();
  return cut === "" ? raw : cut;
}

/** Processor tags written before a `*`: the merchant follows the star ("SQ *Blue Heron Cafe"). */
const STAR_PREFIXES = new Set(["sq", "tst", "paypal", "pp", "sp", "py", "ic", "dd", "doordash"]);

/**
 * The merchant part of a statement description, for naming and matching a payee. A card line
 * often reads `<merchant>*<reference> <city> <state>`, with a new reference on every charge,
 * so the whole text would make a new payee each time: the merchant is the part before the
 * first `*`, or the part after it when the part before is a processor tag ("SQ *Cafe"). Text
 * without a `*` is unchanged apart from a "paid with <card>" tail and extra spaces.
 */
export function statementPayeeName(raw: string): string {
  const text = dropFundingTail(raw).replace(/\s+/g, " ").trim();
  const star = text.indexOf("*");
  if (star < 0) return text;
  const head = text.slice(0, star).trim();
  const tail = text.slice(star + 1).trim();
  const headKey = normalizeText(head).replace(/ /g, "");
  if (head === "" || STAR_PREFIXES.has(headKey)) {
    // The merchant follows the tag; a second star starts its reference.
    const merchant = tail.split("*")[0].trim();
    return merchant === "" ? text : merchant;
  }
  return head;
}

/**
 * Key under which two payee names count as possible copies in Manage Entities: the merchant
 * part (`statementPayeeName`), case, spaces and punctuation ignored, without company suffixes
 * such as ".com", "Inc" or "LLC". "Northwind", "Northwind.com" and "NORTHWIND.COM*7Q2XK91 BELLEVUE
 * WA" share a key. Empty when nothing is left.
 */
export function payeeDuplicateKey(name: string): string {
  const merchant = normalizeName(statementPayeeName(name));
  const tokens = merchant === "" ? [] : merchant.split(" ").filter((t) => !SUFFIXES.has(t));
  return tokens.length > 0 ? tokens.join(" ") : merchant;
}

/** At least 4 letters and not made only of generic words (uses the key rule of payee-key.ts). */
function isStrongName(normalized: string): boolean {
  if (normalized.replace(/[^\p{L}]/gu, "").length < 4) return false;
  // A trailing digit token survives in the key only when the key rule treats the text as generic.
  return !/\d/.test(statementNameKey(`${normalized.replace(/\d/g, "")} 7`) ?? "7");
}

const SUFFIXES = new Set(["com", "www", "inc", "llc", "corp", "co"]);

interface PreparedPayee {
  payee: MatchablePayee;
  name: string;
  grams: Set<string>;
  strong: boolean;
  words: number;
}

/** Payee names normalized once, to be reused for every statement text. */
export interface PreparedPayees {
  live: PreparedPayee[];
  exact: Map<string, MatchablePayee>;
}

export function preparePayees(payees: MatchablePayee[]): PreparedPayees {
  const sorted = payees.filter((p) => p.archived !== true).sort((a, b) => a.id - b.id);
  const exact = new Map<string, MatchablePayee>();
  const live = sorted.map((payee) => {
    const key = collapse(payee.name);
    if (!exact.has(key)) exact.set(key, payee);
    const name = normalizeName(payee.name);
    return {
      payee,
      name,
      grams: trigramSet(name),
      strong: isStrongName(name),
      words: name === "" ? 0 : name.split(" ").length,
    };
  });
  return { live, exact };
}

/**
 * A one-word name is strong only when nothing else is left in the text: before the name only
 * digit tokens and suffixes may stand, after it also generic words.
 */
function oneWordStands(tokens: string[], name: string): boolean {
  const droppable = (t: string, generic: boolean) =>
    /\d/.test(t) || SUFFIXES.has(t) || (generic && GENERIC_WORDS.has(t));
  return tokens.some(
    (t, i) =>
      t === name &&
      tokens.slice(0, i).every((x) => droppable(x, false)) &&
      tokens.slice(i + 1).every((x) => droppable(x, true)),
  );
}

/** Match many texts against one prepared payee list, reusing the result for a repeated text. */
export function matchMany(
  texts: (string | null)[],
  payees: MatchablePayee[],
  aliasByKey: Map<string, AliasHit>,
): PayeeMatch[] {
  const prepared = preparePayees(payees);
  const seen = new Map<string, PayeeMatch>();
  return texts.map((text) => {
    if (text === null) return matchPayee(text, payees, aliasByKey, prepared);
    let m = seen.get(text);
    if (m === undefined) {
      m = matchPayee(text, payees, aliasByKey, prepared);
      seen.set(text, m);
    }
    return m;
  });
}

const NONE: PayeeMatch = { kind: "none", payee_id: null, name: null, candidates: [] };

/**
 * Remembered alias, then exact name, then strong, then none. An exact name comes first when the
 * alias key dropped the text's digits: "Loan 3333" is not the payee remembered for "Loan 1111".
 * Archived payees never match.
 * Pass `prepared` (from `preparePayees`) to reuse normalized names across many texts.
 */
export function matchPayee(
  raw: string | null,
  payees: MatchablePayee[],
  aliasByKey: Map<string, AliasHit>,
  prepared: PreparedPayees = preparePayees(payees),
): PayeeMatch {
  if (raw === null || raw.trim() === "") return { ...NONE, candidates: [] };
  const cleaned = dropMarkers(normalizeName(raw));
  const queryGrams = trigramSet(cleaned);

  const scored: PayeeMatchCandidate[] = [];
  if (cleaned !== "") {
    for (const p of prepared.live) {
      const score = Math.max(
        matchScore(cleaned, p.name, queryGrams, p.grams) ?? 0,
        matchScore(p.name, cleaned, p.grams, queryGrams) ?? 0,
      );
      if (score > 0) scored.push({ payee_id: p.payee.id, name: p.payee.name, score });
    }
    scored.sort((a, b) => b.score - a.score || a.payee_id - b.payee_id);
  }
  const top = (must: number[] = []): PayeeMatchCandidate[] => {
    const forced = scored.filter((c) => must.includes(c.payee_id)).slice(0, MAX_CANDIDATES);
    const rest = scored.filter((c) => !forced.includes(c));
    return [...forced, ...rest.slice(0, MAX_CANDIDATES - forced.length)].sort(
      (a, b) => b.score - a.score || a.payee_id - b.payee_id,
    );
  };
  const result = (
    kind: PayeeMatch["kind"],
    id: number | null,
    name: string | null,
  ): PayeeMatch => ({
    kind,
    payee_id: id,
    name,
    candidates: top(),
  });

  const key = statementNameKey(raw);
  const legacyKey = legacyStatementNameKey(raw);
  const alias =
    key === null
      ? undefined
      : (aliasByKey.get(key) ??
        (legacyKey === null || legacyKey === key ? undefined : aliasByKey.get(legacyKey)));
  const exact = prepared.exact.get(collapse(raw));
  const exactFirst = exact !== undefined && key !== null && keyDroppedDigits(raw, key);
  if (alias !== undefined && !exactFirst) {
    return result("remembered", alias.payee_id, alias.payee_name);
  }
  if (exact !== undefined) return result("exact", exact.id, exact.name);

  // The strong search skips a "paid with <card>" tail so the card issuer never wins over the vendor,
  // and looks only at the merchant part of a card line, so "Northwind" matches
  // "NORTHWIND.COM*7Q2XK91 BELLEVUE WA" (the reference and place are not part of the name).
  const payeePart = dropMarkers(normalizeName(statementPayeeName(raw)));
  const haystack = ` ${payeePart} `;
  const tokens = payeePart === "" ? [] : payeePart.split(" ");
  let bestLength = 0;
  let best: PreparedPayee[] = [];
  for (const p of prepared.live) {
    if (!p.strong || !haystack.includes(` ${p.name} `)) continue;
    if (p.words === 1 && !oneWordStands(tokens, p.name)) continue;
    if (p.name.length > bestLength) {
      bestLength = p.name.length;
      best = [p];
    } else if (p.name.length === bestLength) {
      best.push(p);
    }
  }
  if (best.length === 1) return result("strong", best[0].payee.id, best[0].payee.name);
  return {
    kind: "none",
    payee_id: null,
    name: null,
    candidates: top(best.map((p) => p.payee.id)),
  };
}

/** Load the payees and the aliases for these texts: exactly two queries. */
export async function loadPayeeMatchContext(
  repos: Repositories,
  texts: (string | null)[],
): Promise<{ payees: Payee[]; aliasByKey: Map<string, AliasHit> }> {
  const payees = await repos.payees.list();
  const keys = [
    ...new Set(
      texts
        .flatMap((t) => [statementNameKey(t), legacyStatementNameKey(t)])
        .filter((k): k is string => k !== null),
    ),
  ];
  const aliasByKey = new Map<string, AliasHit>();
  for (const a of await repos.payeeAliases.findByKeys(keys)) {
    aliasByKey.set(a.alias_key, { payee_id: a.payee_id, payee_name: a.payee_name });
  }
  return { payees, aliasByKey };
}

/** A `PayeeMatch` per input name, with a fixed number of queries (for the spreadsheet import). */
export async function matchImportPayees(
  repos: Repositories,
  names: string[],
): Promise<PayeeMatch[]> {
  const { payees, aliasByKey } = await loadPayeeMatchContext(repos, names);
  return matchMany(names, payees, aliasByKey);
}
