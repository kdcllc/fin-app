import { useRef, useState } from "react";
import { useAccountChanges } from "../../account-changes";
import { open } from "@tauri-apps/plugin-dialog";
import {
  commitQuickbooksImport,
  parseQuickbooksFiles,
  localToday,
  planQuickbooksImport,
  summarizeQuickbooksImport,
  type AccountSubtype,
  type AccountType,
  type QuickbooksAccountPlan,
  type QuickbooksBook,
  type QuickbooksDecisions,
  type QuickbooksFileInput,
  type QuickbooksImportMode,
  type QuickbooksImportSummary,
  type QuickbooksPlan,
  type Repositories,
} from "../../core";
import { backupNow } from "../../backup";
import { loadBookSettings } from "../../book-settings";
import { readQuickbooksFile } from "../../quickbooks-files";
import { loadSettings } from "../../settings";
import { SUBTYPES_BY_TYPE, toUiErrorMessage } from "../accounts/account-utils";

export type QuickbooksStep = "pick" | "review" | "done";

/** The user's choice for an account the plan creates or matches. */
export type AccountChoice =
  | { kind: "create"; ledger_type: AccountType | null; subtype: AccountSubtype | null }
  | { kind: "match"; account_id: number };

export interface ChosenFile {
  path: string;
  name: string;
}

export interface QuickbooksReview {
  book: QuickbooksBook;
  plan: QuickbooksPlan;
  /** Positive-side total (integer cents) of each possible duplicate's existing transaction. */
  existingTotals: Record<number, number>;
  /** Splits (account, integer cents) of each possible duplicate's existing transaction. */
  existingSplits: Record<number, ExistingSplit[]>;
}

/** One split of a possible duplicate's existing fin-app transaction. */
export interface ExistingSplit {
  account_id: number;
  amount_cents: number;
}

type PossibleDuplicate = QuickbooksPlan["possible_duplicates"][number];

export interface UseQuickbooksImportOptions {
  repos: Repositories;
  pickFiles?: () => Promise<string[] | null>;
  readFile?: (path: string) => Promise<QuickbooksFileInput>;
  backup?: () => Promise<void>;
}

const FILE_EXTENSIONS = ["iif", "csv", "xlsx", "IIF", "CSV", "XLSX"];

async function defaultPickFiles(): Promise<string[] | null> {
  const picked = await open({
    multiple: true,
    filters: [{ name: "QuickBooks exports", extensions: FILE_EXTENSIONS }],
  });
  if (picked === null) return null;
  return Array.isArray(picked) ? picked : [picked];
}

/** Back up with the book's retention (backup preferences travel with the book). */
async function defaultBackup(repos: Repositories): Promise<void> {
  const local = await loadSettings();
  const { backups } = await loadBookSettings(repos, local, { readOnly: true });
  await backupNow(backups.retention);
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

/** One key for a list of chosen files, in order. */
function filesKey(files: ChosenFile[]): string {
  return files.map((file) => file.path).join("\n");
}

function readErrorMessage(name: string, error: unknown): string {
  const message = toUiErrorMessage(error);
  return message.includes(name) ? message : `Could not read ${name}: ${message}`;
}

/** Valid subtype for `type`, else `null`. */
export function validSubtype(
  type: AccountType | null,
  subtype: AccountSubtype | null,
): AccountSubtype | null {
  if (type === null || subtype === null) return null;
  return (SUBTYPES_BY_TYPE[type] ?? []).includes(subtype) ? subtype : null;
}

/** The plan's own suggestion for a `create` or `match` account. */
export function defaultChoice(account: QuickbooksAccountPlan): AccountChoice {
  if (account.action === "match" && account.ledger_account_id !== null) {
    return { kind: "match", account_id: account.ledger_account_id };
  }
  return {
    kind: "create",
    ledger_type: account.ledger_type,
    subtype: validSubtype(account.ledger_type, account.subtype),
  };
}

export function isDecidable(account: QuickbooksAccountPlan): boolean {
  return account.action === "create" || account.action === "match";
}

/** QuickBooks pick → review → done flow: read and plan the files, back up, then commit. */
export function useQuickbooksImport({
  repos,
  pickFiles,
  readFile,
  backup,
}: UseQuickbooksImportOptions) {
  const { notify: notifyTransactionChange } = useAccountChanges();
  const [step, setStep] = useState<QuickbooksStep>("pick");
  const [files, setFiles] = useState<ChosenFile[]>([]);
  const [mode, setMode] = useState<QuickbooksImportMode>("full_history");
  const [openingDate, setOpeningDate] = useState<string>(localToday);
  const [busy, setBusy] = useState<"reading" | "importing" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [review, setReview] = useState<QuickbooksReview | null>(null);
  const [accountChoices, setAccountChoices] = useState<Record<string, AccountChoice>>({});
  const [duplicateActions, setDuplicateActions] = useState<Record<string, "import" | "link">>({});
  const [summary, setSummary] = useState<QuickbooksImportSummary | null>(null);
  /** Files read before the review was asked for (`loadPaths`), with the files they belong to. */
  const [preread, setPreread] = useState<{ key: string; inputs: QuickbooksFileInput[] } | null>(
    null,
  );
  /** Bumped by every `loadPaths`, so a slower earlier read never lands on newer files. */
  const loadSeq = useRef(0);

  const plan = review?.plan ?? null;
  const accountsByKey = new Map((plan?.accounts ?? []).map((account) => [account.key, account]));

  function choiceFor(account: QuickbooksAccountPlan): AccountChoice {
    return accountChoices[account.key] ?? defaultChoice(account);
  }

  /** The existing fin-app account a QuickBooks line goes to under the current choices. */
  function chosenExistingAccount(accountKey: string): number | null {
    const account = accountsByKey.get(accountKey);
    if (account === undefined) return null;
    if (account.action === "already_imported") return account.ledger_account_id;
    if (!isDecidable(account)) return null;
    const choice = choiceFor(account);
    return choice.kind === "match" ? choice.account_id : null;
  }

  /**
   * Whether `dup` can still be linked: its existing fin-app transaction has a split with the
   * same amount on the existing account chosen for one of its QuickBooks lines.
   */
  function canLink(dup: PossibleDuplicate): boolean {
    const splits = review?.existingSplits[dup.existing_transaction_id];
    if (splits === undefined) return false;
    return dup.txn.lines.some((line) => {
      const accountId = chosenExistingAccount(line.account_key);
      return (
        accountId !== null &&
        splits.some(
          (split) => split.account_id === accountId && split.amount_cents === line.amount_cents,
        )
      );
    });
  }

  /** The action a duplicate is committed with: `import` whenever it can no longer be linked. */
  function duplicateActionFor(dup: PossibleDuplicate): "import" | "link" {
    return canLink(dup) ? (duplicateActions[dup.txn.key] ?? "link") : "import";
  }

  function buildDecisions(): QuickbooksDecisions {
    const accountActions: QuickbooksDecisions["accountActions"] = {};
    for (const account of plan?.accounts ?? []) {
      if (!isDecidable(account)) continue;
      const choice = choiceFor(account);
      if (choice.kind === "match") {
        accountActions[account.key] = { action: "match", account_id: choice.account_id };
      } else if (choice.ledger_type !== null) {
        accountActions[account.key] = {
          action: "create",
          ledger_type: choice.ledger_type,
          subtype: validSubtype(choice.ledger_type, choice.subtype),
        };
      }
    }
    const duplicates: QuickbooksDecisions["duplicateActions"] = {};
    for (const dup of plan?.possible_duplicates ?? []) {
      duplicates[dup.txn.key] = duplicateActionFor(dup);
    }
    return { accountActions, duplicateActions: duplicates };
  }

  const decisions = buildDecisions();
  const untypedAccounts =
    plan?.accounts.filter((account) => {
      if (!isDecidable(account)) return false;
      const choice = choiceFor(account);
      return choice.kind === "create" && choice.ledger_type === null;
    }) ?? [];
  const preview = plan === null ? null : summarizeQuickbooksImport(plan, decisions);
  const nothingToImport =
    preview !== null &&
    preview.accounts_created + preview.accounts_matched === 0 &&
    preview.transactions_imported + preview.transactions_linked === 0;
  const importBlockedReason =
    untypedAccounts.length > 0
      ? `Choose a type for ${untypedAccounts.length === 1 ? "1 account" : `${untypedAccounts.length} accounts`} before importing: ${untypedAccounts.map((a) => a.full_name).join(", ")}.`
      : nothingToImport
        ? "Nothing to import — everything in these files is already in fin-app or cannot be imported."
        : null;

  async function chooseFiles() {
    setError(null);
    try {
      const paths = await (pickFiles ?? defaultPickFiles)();
      if (paths === null || paths.length === 0) return;
      setFiles((current) => {
        const known = new Set(current.map((file) => file.path));
        const added = paths
          .filter((path) => !known.has(path))
          .map((path) => ({ path, name: baseName(path) }));
        return [...current, ...added];
      });
    } catch (err) {
      setError(toUiErrorMessage(err));
    }
  }

  function removeFile(path: string) {
    setFiles((current) => current.filter((file) => file.path !== path));
  }

  async function startReview() {
    if (files.length === 0) return;
    if (mode === "opening_balances" && openingDate === "") {
      setError("Choose an opening balance date.");
      return;
    }
    setError(null);
    setBusy("reading");
    try {
      let inputs: QuickbooksFileInput[] = [];
      if (preread !== null && preread.key === filesKey(files)) {
        inputs = preread.inputs;
      } else {
        for (const file of files) {
          try {
            inputs.push(await (readFile ?? readQuickbooksFile)(file.path));
          } catch (err) {
            setError(readErrorMessage(file.name, err));
            return;
          }
        }
      }
      const book = parseQuickbooksFiles(inputs);
      const nextPlan = await planQuickbooksImport(
        repos,
        book,
        mode === "opening_balances" ? { mode, openingBalanceDate: openingDate } : { mode },
      );
      const existingTotals: Record<number, number> = {};
      const existingSplits: Record<number, ExistingSplit[]> = {};
      for (const dup of nextPlan.possible_duplicates) {
        const existing = await repos.ledger.getTransaction(dup.existing_transaction_id);
        if (existing !== null) {
          existingTotals[existing.id] = existing.splits.reduce(
            (sum, split) => (split.amount_cents > 0 ? sum + split.amount_cents : sum),
            0,
          );
          existingSplits[existing.id] = existing.splits.map((split) => ({
            account_id: split.account_id,
            amount_cents: split.amount_cents,
          }));
        }
      }
      setReview({ book, plan: nextPlan, existingTotals, existingSplits });
      setAccountChoices({});
      setDuplicateActions({});
      setSummary(null);
      setStep("review");
    } catch (err) {
      setError(toUiErrorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function setAccountChoice(key: string, choice: AccountChoice) {
    setAccountChoices((current) => ({ ...current, [key]: choice }));
  }

  function setDuplicateAction(key: string, action: "import" | "link") {
    setDuplicateActions((current) => ({ ...current, [key]: action }));
  }

  async function runImport() {
    if (plan === null || importBlockedReason !== null) return;
    setError(null);
    setBusy("importing");
    try {
      try {
        await (backup ?? (() => defaultBackup(repos)))();
      } catch (err) {
        setError(`Backup failed — nothing was imported: ${toUiErrorMessage(err)}`);
        return;
      }
      const result = await commitQuickbooksImport(repos, plan, decisions);
      notifyTransactionChange();
      setSummary(result);
      setStep("done");
    } catch (err) {
      setError(toUiErrorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  function backToPick() {
    setError(null);
    setStep("pick");
  }

  function reset() {
    setFiles([]);
    setReview(null);
    setAccountChoices({});
    setDuplicateActions({});
    setSummary(null);
    setError(null);
    setStep("pick");
  }

  /**
   * Starts over with these files and reads them at once (the Import page chose them). The review
   * still waits for the mode and the date; it plans with the files read here.
   */
  async function loadPaths(paths: string[]) {
    reset();
    const seq = (loadSeq.current += 1);
    setPreread(null);
    const chosen = paths.map((path) => ({ path, name: baseName(path) }));
    setFiles(chosen);
    if (chosen.length === 0) return;
    setBusy("reading");
    try {
      const inputs: QuickbooksFileInput[] = [];
      for (const file of chosen) {
        try {
          inputs.push(await (readFile ?? readQuickbooksFile)(file.path));
        } catch (err) {
          if (seq === loadSeq.current) setError(readErrorMessage(file.name, err));
          return;
        }
      }
      if (seq === loadSeq.current) setPreread({ key: filesKey(chosen), inputs });
    } finally {
      if (seq === loadSeq.current) setBusy(null);
    }
  }

  return {
    step,
    files,
    mode,
    setMode,
    openingDate,
    setOpeningDate,
    busy,
    error,
    review,
    summary,
    preview,
    untypedAccounts,
    importBlockedReason,
    choiceFor,
    duplicateActions,
    canLink,
    duplicateActionFor,
    chooseFiles,
    loadPaths,
    removeFile,
    startReview,
    setAccountChoice,
    setDuplicateAction,
    runImport,
    backToPick,
    reset,
  };
}

export type QuickbooksImportState = ReturnType<typeof useQuickbooksImport>;
