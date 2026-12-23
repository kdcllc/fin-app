/**
 * Pure draft model for the Register entry row and split view: building drafts from
 * transactions, validating them and producing core split inputs. Money is integer cents;
 * amounts are parsed only with `parseCurrencyToCents`.
 */
import {
  CHECK_NUMBER_MAX_LENGTH,
  normalizeCheckNumber,
  type ReconcileState,
  type Transaction,
} from "../../core";
import { parseCurrencyToCents } from "../../ui-format";
import { centsToInput } from "./helpers";

/** One split line of a draft: debit and credit are separate non-negative dollar texts. */
export interface SplitDraft {
  key: number;
  accountText: string;
  debit: string;
  credit: string;
  memo: string;
  reconcileState: ReconcileState;
}

export interface Draft {
  /** `null` for the blank (new) row. */
  transactionId: number | null;
  date: string;
  /** Printed check number as typed; only used by registers that show the Check # column. */
  checkNumber: string;
  payeeText: string;
  memo: string;
  /** Simple mode: the counterpart account text (path or name). */
  transferText: string;
  /** Simple mode: amount in the debit (first) column. */
  debit: string;
  /** Simple mode: amount in the credit (second) column. */
  credit: string;
  /** Reconcile states kept for the two splits of a simple row. */
  currentState: ReconcileState;
  otherState: ReconcileState;
  splitView: boolean;
  splits: SplitDraft[];
  /** Key reserved for the trailing empty sub-row. */
  ghostKey: number;
  /** Archived accounts that may still be chosen (the transaction already uses them). */
  allowIds: number[];
  /**
   * True when the edited transaction has a reconciled (`y`) split: date, amounts and reconciled
   * accounts are locked; category, payee, memo and check number stay editable.
   */
  reconciled: boolean;
}

export interface AccountChoice {
  id: number;
  path: string;
  name: string;
  archived: boolean;
}

export type EntryErrorField =
  "date" | "check" | "transfer" | "amount" | "split-account" | "split-amount" | "balance";

export interface EntryError {
  /** `null` for errors that belong to no single field (core errors). */
  field: EntryErrorField | null;
  splitKey?: number;
  message: string;
}

export interface NewSplitInput {
  account_id: number;
  amount_cents: number;
  memo: string | null;
  reconcile_state: ReconcileState;
}

export type ValidationResult =
  | {
      ok: true;
      date: string;
      payeeText: string;
      memo: string | null;
      /** `undefined` when the register has no Check # column: the stored number is kept. */
      checkNumber: string | null | undefined;
      splits: NewSplitInput[];
    }
  | ({ ok: false } & EntryError);

let nextKey = 1;
export function newKey(): number {
  return nextKey++;
}

export function makeBlankDraft(today: string): Draft {
  return {
    transactionId: null,
    date: today,
    checkNumber: "",
    payeeText: "",
    memo: "",
    transferText: "",
    debit: "",
    credit: "",
    currentState: "n",
    otherState: "n",
    splitView: false,
    splits: [],
    ghostKey: newKey(),
    allowIds: [],
    reconciled: false,
  };
}

/** True when the draft equals a fresh blank row (nothing typed, no split view). */
export function isDraftBlank(draft: Draft, today: string): boolean {
  return (
    draft.date === today &&
    draft.checkNumber === "" &&
    draft.payeeText === "" &&
    draft.memo === "" &&
    draft.transferText === "" &&
    draft.debit === "" &&
    draft.credit === "" &&
    !draft.splitView
  );
}

/** Stable text of a draft's user-editable content, for unsaved-change detection. */
export function draftSignature(draft: Draft): string {
  return JSON.stringify({
    date: draft.date,
    checkNumber: draft.checkNumber,
    payeeText: draft.payeeText,
    memo: draft.memo,
    transferText: draft.transferText,
    debit: draft.debit,
    credit: draft.credit,
    splitView: draft.splitView,
    splits: draft.splits.map((s) => [s.accountText, s.debit, s.credit, s.memo]),
  });
}

function amountTexts(cents: number): { debit: string; credit: string } {
  if (cents >= 0) return { debit: centsToInput(cents), credit: "" };
  return { debit: "", credit: centsToInput(-cents) };
}

/** Rows that cannot be edited as a single transfer line need the split view. */
export function needsSplitView(tx: Transaction, currentId: number): boolean {
  if (tx.splits.length !== 2) return true;
  if (tx.splits.filter((s) => s.account_id === currentId).length !== 1) return true;
  return tx.splits.some((s) => s.memo !== null && s.memo.trim() !== "");
}

/**
 * Draft for a transaction. `labelOf` maps an account id to its path text.
 */
export function draftFromTransaction(
  tx: Transaction,
  currentId: number,
  labelOf: (accountId: number) => string,
  options: { asNew?: boolean; today?: string; forceSplit?: boolean } = {},
): Draft {
  const asNew = options.asNew === true;
  const split = options.forceSplit === true || needsSplitView(tx, currentId);
  const base: Draft = {
    ...makeBlankDraft(options.today ?? tx.date),
    transactionId: asNew ? null : tx.id,
    date: asNew ? (options.today ?? tx.date) : tx.date,
    payeeText: "",
    memo: tx.memo ?? "",
    checkNumber: asNew ? "" : (tx.check_number ?? ""),
    allowIds: asNew ? [] : tx.splits.map((s) => s.account_id),
    splitView: split,
    reconciled: !asNew && tx.splits.some((s) => s.reconcile_state === "y"),
  };
  if (split) {
    base.splits = tx.splits.map((s) => ({
      key: newKey(),
      accountText: labelOf(s.account_id),
      ...amountTexts(s.amount_cents),
      memo: s.memo ?? "",
      reconcileState: asNew ? "n" : s.reconcile_state,
    }));
    return base;
  }
  const current = tx.splits.find((s) => s.account_id === currentId);
  const other = tx.splits.find((s) => s.account_id !== currentId);
  if (current === undefined || other === undefined) return { ...base, splitView: true };
  const texts = amountTexts(current.amount_cents);
  return {
    ...base,
    transferText: labelOf(other.account_id),
    debit: current.amount_cents === 0 ? "0.00" : texts.debit,
    credit: texts.credit,
    currentState: asNew ? "n" : current.reconcile_state,
    otherState: asNew ? "n" : other.reconcile_state,
  };
}

function normalize(text: string): string {
  return text.trim().toLowerCase();
}

/** Like `normalize`, and the spaces around each ":" of an account path are ignored. */
function normalizePath(text: string): string {
  return normalize(text).replace(/\s*:\s*/g, ":");
}

/** Resolves typed text to an account by exact path, else by a unique exact name. */
export function resolveAccount(text: string, choices: AccountChoice[]): AccountChoice | null {
  const wanted = normalize(text);
  if (wanted === "") return null;
  const wantedPath = normalizePath(text);
  const byPath = choices.filter(
    (c) => normalize(c.path) === wanted || normalizePath(c.path) === wantedPath,
  );
  if (byPath.length === 1) return byPath[0];
  if (byPath.length > 1) return null;
  const byName = choices.filter((c) => normalize(c.name) === wanted);
  return byName.length === 1 ? byName[0] : null;
}

export function isIsoDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m === null) return false;
  const y = Number.parseInt(m[1], 10);
  const mo = Number.parseInt(m[2], 10);
  const d = Number.parseInt(m[3], 10);
  const parsed = new Date(Date.UTC(y, mo - 1, d));
  return (
    parsed.getUTCFullYear() === y && parsed.getUTCMonth() === mo - 1 && parsed.getUTCDate() === d
  );
}

type Parsed =
  { kind: "empty" } | { kind: "bad" } | { kind: "negative" } | { kind: "ok"; cents: number };

function parseCell(text: string): Parsed {
  if (text.trim() === "") return { kind: "empty" };
  const cents = parseCurrencyToCents(text);
  if (cents === null) return { kind: "bad" };
  if (cents < 0) return { kind: "negative" };
  return { kind: "ok", cents };
}

const BAD_AMOUNT = "Enter the amount as a dollar amount such as 1234.56.";
const NEGATIVE_AMOUNT = "Amounts cannot be negative; use the other amount column.";

export interface SplitTotals {
  /** Sum of every parsed split (debit minus credit), integer cents. */
  total: number;
  /** True when any split has an unparsable, negative or doubly-filled amount. */
  invalid: boolean;
}

export function splitTotals(splits: SplitDraft[]): SplitTotals {
  let total = 0;
  let invalid = false;
  for (const split of splits) {
    const debit = parseCell(split.debit);
    const credit = parseCell(split.credit);
    if (debit.kind === "bad" || debit.kind === "negative") invalid = true;
    if (credit.kind === "bad" || credit.kind === "negative") invalid = true;
    if (debit.kind === "ok" && credit.kind === "ok") invalid = true;
    if (debit.kind === "ok") total += debit.cents;
    if (credit.kind === "ok") total -= credit.cents;
  }
  return { total, invalid };
}

export interface ValidateContext {
  currentId: number;
  choices: AccountChoice[];
  firstColumn: string;
  secondColumn: string;
  /** True when the register shows the Check # column; otherwise the stored number is kept. */
  checkColumn?: boolean;
  /** The Uncategorized account: a blank Transfer posts there. Absent: Transfer is required. */
  uncategorizedId?: number | null;
}

function selectable(context: ValidateContext, draft: Draft): AccountChoice[] {
  return context.choices.filter((c) => !c.archived || draft.allowIds.includes(c.id));
}

/** Validates a draft and builds the core splits; the first problem found is returned. */
export function validateDraft(draft: Draft, context: ValidateContext): ValidationResult {
  const fail = (error: EntryError): ValidationResult => ({ ok: false, ...error });
  if (!isIsoDate(draft.date)) {
    return fail({ field: "date", message: "Enter a valid date (YYYY-MM-DD)." });
  }
  const memo = draft.memo.trim() === "" ? null : draft.memo.trim();
  let checkNumber: string | null | undefined;
  if (context.checkColumn === true) {
    const typed = draft.checkNumber.trim();
    if (typed.length > CHECK_NUMBER_MAX_LENGTH) {
      return fail({
        field: "check",
        message: `A check number can be at most ${CHECK_NUMBER_MAX_LENGTH} characters.`,
      });
    }
    checkNumber = normalizeCheckNumber(typed);
  }
  const choices = selectable(context, draft);

  if (!draft.splitView) {
    const blank = draft.transferText.trim() === "";
    const fallback =
      blank && context.uncategorizedId != null
        ? (context.choices.find((c) => c.id === context.uncategorizedId) ?? null)
        : null;
    const transfer = fallback ?? resolveAccount(draft.transferText, choices);
    if (transfer === null) {
      return fail({
        field: "transfer",
        message:
          "Choose a transfer account from the list: a category (for example an expense) or another account.",
      });
    }
    if (transfer.id === context.currentId) {
      return fail({
        field: "transfer",
        message: "The transfer account must be a different account.",
      });
    }
    const debit = parseCell(draft.debit);
    const credit = parseCell(draft.credit);
    if (debit.kind === "empty" && credit.kind === "empty") {
      return fail({
        field: "amount",
        message: `Enter an amount in the ${context.firstColumn} or ${context.secondColumn} column.`,
      });
    }
    if (debit.kind !== "empty" && credit.kind !== "empty") {
      return fail({
        field: "amount",
        message: `Enter an amount in only one column: ${context.firstColumn} or ${context.secondColumn}.`,
      });
    }
    const filled = debit.kind === "empty" ? credit : debit;
    if (filled.kind === "bad") return fail({ field: "amount", message: BAD_AMOUNT });
    if (filled.kind === "negative") return fail({ field: "amount", message: NEGATIVE_AMOUNT });
    if (filled.kind !== "ok" || filled.cents === 0) {
      return fail({ field: "amount", message: "The amount must not be zero." });
    }
    const raw = debit.kind === "ok" ? filled.cents : -filled.cents;
    return {
      ok: true,
      date: draft.date,
      payeeText: draft.payeeText.trim(),
      memo,
      checkNumber,
      splits: [
        {
          account_id: context.currentId,
          amount_cents: raw,
          memo: null,
          reconcile_state: draft.currentState,
        },
        {
          account_id: transfer.id,
          amount_cents: -raw,
          memo: null,
          reconcile_state: draft.otherState,
        },
      ],
    };
  }

  const splits: NewSplitInput[] = [];
  for (const split of draft.splits) {
    const account = resolveAccount(split.accountText, choices);
    if (account === null) {
      return fail({
        field: "split-account",
        splitKey: split.key,
        message: "Choose an account for every split.",
      });
    }
    const debit = parseCell(split.debit);
    const credit = parseCell(split.credit);
    if (debit.kind === "empty" && credit.kind === "empty") {
      return fail({
        field: "split-amount",
        splitKey: split.key,
        message: "Enter an amount for every split.",
      });
    }
    if (debit.kind !== "empty" && credit.kind !== "empty") {
      return fail({
        field: "split-amount",
        splitKey: split.key,
        message: `Enter an amount in only one column: ${context.firstColumn} or ${context.secondColumn}.`,
      });
    }
    const filled = debit.kind === "empty" ? credit : debit;
    if (filled.kind === "bad")
      return fail({ field: "split-amount", splitKey: split.key, message: BAD_AMOUNT });
    if (filled.kind === "negative") {
      return fail({ field: "split-amount", splitKey: split.key, message: NEGATIVE_AMOUNT });
    }
    if (filled.kind !== "ok") {
      return fail({ field: "split-amount", splitKey: split.key, message: BAD_AMOUNT });
    }
    splits.push({
      account_id: account.id,
      amount_cents: debit.kind === "ok" ? filled.cents : -filled.cents,
      memo: split.memo.trim() === "" ? null : split.memo.trim(),
      reconcile_state: split.reconcileState,
    });
  }
  if (splits.length < 2) {
    return fail({ field: "balance", message: "A transaction needs at least two splits." });
  }
  if (!splits.some((s) => s.account_id === context.currentId)) {
    return fail({ field: "balance", message: "Include a split for this register's account." });
  }
  const total = splits.reduce((sum, s) => sum + s.amount_cents, 0);
  if (total !== 0) {
    return fail({ field: "balance", message: "The splits must balance before saving." });
  }
  return {
    ok: true,
    date: draft.date,
    payeeText: draft.payeeText.trim(),
    memo,
    checkNumber,
    splits,
  };
}

/** Switches a simple draft to split view (two lines: this account and the transfer). */
export function toSplitView(draft: Draft, currentLabel: string): Draft {
  if (draft.splitView) return draft;
  return {
    ...draft,
    splitView: true,
    splits: [
      {
        key: newKey(),
        accountText: currentLabel,
        debit: draft.debit,
        credit: draft.credit,
        memo: "",
        reconcileState: draft.currentState,
      },
      {
        key: newKey(),
        accountText: draft.transferText,
        debit: draft.credit,
        credit: draft.debit,
        memo: "",
        reconcileState: draft.otherState,
      },
    ],
    ghostKey: newKey(),
  };
}

/**
 * Switches split view back to a simple line. Returns an explanation when the splits cannot be
 * shown as one transfer (more than two lines, split memos, or no line on this account).
 */
export function toSimpleView(
  draft: Draft,
  currentId: number,
  choices: AccountChoice[],
): Draft | string {
  if (!draft.splitView) return draft;
  if (draft.splits.length !== 2) {
    return "Remove splits until two remain before leaving split view.";
  }
  if (draft.splits.some((s) => s.memo.trim() !== "")) {
    return "Clear the split memos before leaving split view.";
  }
  const usable = selectable({ currentId, choices, firstColumn: "", secondColumn: "" }, draft);
  const idx = draft.splits.map((s) => resolveAccount(s.accountText, usable)?.id ?? null);
  const currentIndex = idx.indexOf(currentId);
  if (currentIndex < 0 || idx.lastIndexOf(currentId) !== currentIndex) {
    return "Exactly one split must be on this register's account to leave split view.";
  }
  const current = draft.splits[currentIndex];
  const other = draft.splits[1 - currentIndex];
  return {
    ...draft,
    splitView: false,
    transferText: other.accountText,
    debit: current.debit,
    credit: current.credit,
    currentState: current.reconcileState,
    otherState: other.reconcileState,
    splits: [],
  };
}
