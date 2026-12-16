/**
 * Per-line import choices and which of them the user set. Pure: when the account or the re-read
 * statement changes, values the user set carry over to the same line and the rest takes the new
 * suggestions. Money is integer cents.
 */
import {
  flipStatementLines,
  type AccountStatement,
  type PlanLineStatus,
  type PlanSuggestion,
} from "../../core";

export type LineDirection = "in" | "out";
export type LineAction = "import" | "link" | "ignore";
export type UserField = "payee" | "category" | "action";

export interface LineChoice {
  action: LineAction;
  counterpart: string;
  payee: string;
  /** The category suggestion behind `counterpart`, for its hint. Absent = the plan's own. */
  suggestion?: PlanSuggestion;
  /**
   * The matching transaction the line had when the user chose Import; null or absent = none.
   * A match with another transaction later was not part of that choice.
   */
  importedOver?: number | null;
  /** Fields the user set on this line. Absent = none. Directions are in `UserDirections`. */
  set?: Partial<Record<UserField, true>>;
}

/** What pairing needs from a line. */
export interface PairLine {
  line_key: string;
  date: string;
  amount_cents: number;
  payee: string | null;
  raw: string;
}

/** The directions the user set, with the statement lines their keys belong to. */
export interface UserDirections {
  lines: PairLine[];
  byKey: Record<string, LineDirection>;
}

/** Payee text as names are compared: whitespace collapsed, lower case. */
export function payeeNameKey(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** A line the user can still import, link or skip. */
export function isImportable(line: { status: PlanLineStatus }): boolean {
  return line.status === "new" || line.status === "match";
}

export function lineDirection(line: { amount_cents: number }): LineDirection {
  return line.amount_cents >= 0 ? "in" : "out";
}

/** Applies the patch and marks the field as set by the user. */
export function setByUser(
  choice: LineChoice,
  field: UserField,
  patch: Partial<LineChoice>,
): LineChoice {
  return { ...choice, ...patch, set: { ...choice.set, [field]: true } };
}

function looseKey(line: PairLine): string {
  return `${line.date}|${Math.abs(line.amount_cents)}|${payeeNameKey(line.payee ?? line.raw)}`;
}

/**
 * For every new line the old line it pairs with: by `line_key`, then by date, absolute amount,
 * statement text and occurrence (the sign may change with the account kind). Each old line pairs once.
 */
export function pairLines<Old extends PairLine>(
  oldLines: Old[],
  newLines: PairLine[],
): Map<string, Old> {
  const pairs = new Map<string, Old>();
  const byKey = new Map(oldLines.map((l) => [l.line_key, l]));
  const used = new Set<string>();
  for (const n of newLines) {
    const o = byKey.get(n.line_key);
    if (o !== undefined) {
      pairs.set(n.line_key, o);
      used.add(o.line_key);
    }
  }
  const pool = new Map<string, Old[]>();
  for (const o of oldLines) {
    if (used.has(o.line_key)) continue;
    const key = looseKey(o);
    const list = pool.get(key);
    if (list === undefined) pool.set(key, [o]);
    else list.push(o);
  }
  for (const n of newLines) {
    if (pairs.has(n.line_key)) continue;
    const o = pool.get(looseKey(n))?.shift();
    if (o !== undefined) pairs.set(n.line_key, o);
  }
  return pairs;
}

/** The user's directions, keyed by the lines of `statement`. */
export function directionsFor(
  statement: AccountStatement,
  user: UserDirections | null,
): Record<string, LineDirection> {
  if (user === null) return {};
  const result: Record<string, LineDirection> = {};
  for (const [key, old] of pairLines(user.lines, statement.lines)) {
    const direction = user.byKey[old.line_key];
    if (direction !== undefined) result[key] = direction;
  }
  return result;
}

/** `statement` with the user's directions applied; the same object when no line differs. */
export function applyDirections(
  statement: AccountStatement,
  byKey: Record<string, LineDirection>,
): AccountStatement {
  const flips = statement.lines
    .filter((l) => byKey[l.line_key] !== undefined && byKey[l.line_key] !== lineDirection(l))
    .map((l) => l.line_key);
  return flips.length === 0 ? statement : flipStatementLines(statement, flips);
}

export interface CarryInput {
  oldLines: PairLine[];
  oldChoices: Record<string, LineChoice>;
  newLines: Array<PairLine & { match: { transaction_id: number } | null }>;
  /** The suggestions of the new plan. */
  fresh: Record<string, LineChoice>;
  newAccountId: number;
  /**
   * The category suggestion for a payee the user set; null = the payee does not exist.
   * `"keep"` keeps the one in place (same lines, same account: only a direction changed).
   */
  suggestFor: ((payee: string) => PlanSuggestion | null) | "keep";
}

export interface CarryResult {
  choices: Record<string, LineChoice>;
  /** How many user-set categories equalled the new statement account and were cleared. */
  clearedCategories: number;
}

/** Carries user-set values to the same lines of a new plan; the rest keeps the new suggestions. */
export function carryOver(input: CarryInput): CarryResult {
  const { suggestFor } = input;
  const pairs = pairLines(input.oldLines, input.newLines);
  const choices: Record<string, LineChoice> = {};
  let clearedCategories = 0;
  for (const line of input.newLines) {
    const fresh = input.fresh[line.line_key];
    if (fresh === undefined) continue;
    const old = pairs.get(line.line_key);
    const prev = old === undefined ? undefined : input.oldChoices[old.line_key];
    if (old === undefined || prev?.set === undefined) {
      choices[line.line_key] = fresh;
      continue;
    }
    const set = { ...prev.set };
    const next: LineChoice = { ...fresh };
    if (set.category && prev.counterpart === String(input.newAccountId)) {
      delete set.category;
      clearedCategories += 1;
    }
    if (set.category) next.counterpart = prev.counterpart;
    if (set.payee) {
      next.payee = prev.payee;
      if (!set.category) {
        if (suggestFor === "keep") {
          next.counterpart = prev.counterpart;
          if (prev.suggestion !== undefined) next.suggestion = prev.suggestion;
        } else {
          const suggestion = suggestFor(prev.payee);
          if (suggestion !== null) {
            next.counterpart = String(suggestion.account_id);
            next.suggestion = suggestion;
          }
        }
      }
    }
    if (set.action) {
      const matchId = line.match?.transaction_id ?? null;
      if (prev.action === "link" && matchId === null) {
        delete set.action;
      } else if (
        prev.action === "import" &&
        matchId !== null &&
        matchId !== (prev.importedOver ?? null)
      ) {
        // The transaction is in the account already: importing it would post it twice.
        next.action = "link";
        delete set.action;
      } else {
        next.action = prev.action;
        if (prev.importedOver !== undefined) next.importedOver = prev.importedOver;
      }
    }
    choices[line.line_key] = { ...next, set };
  }
  return { choices, clearedCategories };
}

const COPIED_FIELDS = ["payee", "category"] as const;

/** A planned line with the key of its statement name (`statementNameKey`); null = no name. */
export interface NamedLine {
  line_key: string;
  status: PlanLineStatus;
  nameKey: string | null;
}

/**
 * Other importable lines with the same statement name that lack at least one of the fields
 * (payee, category) the user set on the source line.
 */
export function similarLines(
  lines: NamedLine[],
  choices: Record<string, LineChoice>,
  sourceKey: string,
): string[] {
  const source = lines.find((l) => l.line_key === sourceKey);
  const set = choices[sourceKey]?.set;
  if (source === undefined || source.nameKey === null || !isImportable(source)) return [];
  const fields = COPIED_FIELDS.filter((f) => set?.[f] === true);
  if (fields.length === 0) return [];
  return lines
    .filter((l) => {
      const choice = choices[l.line_key];
      return (
        l.line_key !== sourceKey &&
        isImportable(l) &&
        l.nameKey === source.nameKey &&
        choice !== undefined &&
        fields.some((f) => choice.set?.[f] !== true)
      );
    })
    .map((l) => l.line_key);
}

/** Copies the fields the user set on the source line to the similar lines that lack them. */
export function applyToSimilar(
  lines: NamedLine[],
  choices: Record<string, LineChoice>,
  sourceKey: string,
): Record<string, LineChoice> {
  const source = choices[sourceKey];
  if (source === undefined) return choices;
  const result = { ...choices };
  for (const key of similarLines(lines, choices, sourceKey)) {
    let next = choices[key];
    if (source.set?.payee && !next.set?.payee) {
      next = setByUser(next, "payee", { payee: source.payee });
    }
    if (source.set?.category && !next.set?.category) {
      next = setByUser(next, "category", { counterpart: source.counterpart });
    }
    result[key] = next;
  }
  return result;
}
