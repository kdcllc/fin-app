import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useAccountChanges } from "../account-changes";
import { open } from "@tauri-apps/plugin-dialog";
import { X } from "lucide-react";
import {
  annotateImportRowsWithDedup,
  archiveYear,
  buildPayeeProposals,
  commitReviewedImport,
  DatabaseLockedError,
  matchImportPayees,
  matchPayee,
  normalizePayeeLabel,
  parsePaymentCells,
  type ImportCommitProgress,
  type ImportCommitStage,
  type ImportLogEntry,
  type ImportReviewRow,
  type ImportStage,
  type LedgerAccount,
  type Payee,
  type PayeeMatch,
  type Repositories,
} from "../core";
import {
  ActionReason,
  Button,
  Card,
  Combobox,
  DataTable,
  DateInput,
  EmptyState,
  IconButton,
  InlineAlert,
  PageHeader,
  Money,
  Select,
  Spinner,
  StatusBar,
  TextInput,
  Toast,
  TOAST_LONG_DURATION_MS,
  type ComboboxOption,
  type DataTableColumn,
} from "../components";
import { HelpLink } from "../help";
import { formatCents, parseCurrencyToCents } from "../ui-format";
import { accountOptions } from "./account-options";
import { WizardSteps } from "./import/WizardSteps";
import { archiveFeedback, archiveSource } from "./import/archive-source";
import type { EmbeddedImporterProps } from "./import-hub/embedded";
import { readXlsxWorkbookRaw, type RawWorkbookPayload } from "../xlsx-reader";

interface ImportPageProps {
  repos: Repositories;
  pickWorkbookPath?: () => Promise<string | null>;
  readWorkbook?: (path: string) => Promise<RawWorkbookPayload>;
  /** Optional hook for app-level busy-guard during import commit. */
  onBusyChange?: (busy: boolean) => void;
  /**
   * Runs the page inside the Import page: reads `paths[0]` at once, shows no page header, step
   * indicator or workbook picker, and reports its stage. Its `onBusyChange` wins over the page's.
   */
  embedded?: EmbeddedImporterProps;
}

interface UnparsedReviewCell {
  id: string;
  sheet: string;
  row: number;
  col: number;
  payee_label: string;
  raw_text: string;
  edited_text: string;
  state: "pending" | "skipped" | "fixed";
  error: string | null;
}

type WizardStep = "pick" | "review" | "done";

function rowCoordLabel(
  row: Pick<ImportReviewRow, "source_sheet" | "source_row" | "source_col" | "occurrence_index">,
): string {
  return `${row.source_sheet}!R${row.source_row}C${row.source_col}#${row.occurrence_index}`;
}

function unparsedCoordLabel(cell: Pick<UnparsedReviewCell, "sheet" | "row" | "col">): string {
  return `${cell.sheet}!R${cell.row}C${cell.col}`;
}

function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Commit progress is per-stage (see `ImportCommitStage`): the pre-commit
 * stages advance a determinate step bar, while "committing" is one atomic
 * batch with no meaningful per-row signal — it renders as indeterminate.
 */
const COMMIT_STAGE_STEP: Record<ImportCommitStage, number | null> = {
  reading: 1,
  annotating: 2,
  building: 3,
  committing: null,
  done: 4,
};

const COMMIT_STAGE_STEP_MAX = 4;

function commitStageLabel(progress: ImportCommitProgress): string {
  const rowCount = progress.total_rows.toLocaleString("en-US");
  switch (progress.stage) {
    case "reading":
      return "Reading existing records…";
    case "annotating":
      return `Checking ${rowCount} payments for duplicates…`;
    case "building":
      return `Preparing ${rowCount} payments…`;
    case "committing":
      return "Writing to database…";
    case "done":
      return "Import committed.";
  }
}

async function hashWorkbookSemanticPayload(payload: RawWorkbookPayload): Promise<string> {
  const source = JSON.stringify(payload);
  if (typeof crypto !== "undefined" && "subtle" in crypto) {
    const bytes = new TextEncoder().encode(source);
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return source;
}

function nameKey(name: string): string {
  return name.replace(/\s+/g, " ").trim().toLowerCase();
}

/** A payee name as typed: the existing payee it means (a live one first), else tidied spacing. */
function resolvePayeeName(text: string, payees: Payee[]): string {
  const name = text.trim();
  if (payees.some((p) => !p.archived && p.name.trim() === name)) return name;
  const key = nameKey(text);
  const same = payees.filter((p) => nameKey(p.name) === key);
  return (same.find((p) => !p.archived) ?? same[0])?.name ?? text.replace(/\s+/g, " ").trim();
}

const DEDUP_RANK = { new: 0, potential_duplicate: 1, exact_duplicate: 2 } as const;

/**
 * Duplicate check that also looks under the payee the workbook name matches without the remembered
 * aliases: an alias learned after an earlier import must not hide what that import posted.
 */
async function annotateMatchedRows(
  repos: Repositories,
  rows: ImportReviewRow[],
  payees: Payee[],
  matches: ReadonlyMap<string, PayeeMatch>,
): Promise<ImportReviewRow[]> {
  const annotated = await annotateImportRowsWithDedup(repos, rows);
  const plainNames = new Map<string, string | null>();
  for (const { source_payee_label: label } of rows) {
    if (label == null || plainNames.has(label)) continue;
    const match = matches.get(label);
    plainNames.set(
      label,
      match?.kind === "remembered"
        ? matchPayee(label, payees, new Map()).name
        : (match?.name ?? null),
    );
  }
  const alternates = rows.flatMap((row) => {
    const name = plainNames.get(row.source_payee_label ?? "") ?? null;
    return name === null || name === row.payee_name ? [] : [{ ...row, payee_name: name }];
  });
  if (alternates.length === 0) return annotated;
  const other = new Map(
    (await annotateImportRowsWithDedup(repos, alternates)).map((row) => [row.id, row.dedup]),
  );
  // Where both results are possible duplicates with different counts, one can come from the source
  // cell alone. The same row without any name gives the cell's count; the payee match's count wins.
  const unclear = annotated.filter((row) => {
    const dedup = other.get(row.id);
    return (
      row.dedup.kind === "potential_duplicate" &&
      dedup?.kind === "potential_duplicate" &&
      dedup.match_count !== row.dedup.match_count
    );
  });
  const byCell = new Map(
    unclear.length === 0
      ? []
      : (
          await annotateImportRowsWithDedup(
            repos,
            unclear.map((row) => ({ ...row, payee_name: "", source_payee_label: null })),
          )
        ).map((row) => [row.id, row.dedup]),
  );
  return annotated.map((row) => {
    const dedup = other.get(row.id);
    const cell = byCell.get(row.id);
    if (
      dedup !== undefined &&
      cell?.kind === "potential_duplicate" &&
      row.dedup.kind === "potential_duplicate" &&
      row.dedup.match_count === cell.match_count
    ) {
      return { ...row, dedup };
    }
    return dedup !== undefined && DEDUP_RANK[dedup.kind] > DEDUP_RANK[row.dedup.kind]
      ? { ...row, dedup }
      : row;
  });
}

/** The funding account the commit resolves a row's account name to. */
function ownAccountId(accountName: string, accounts: LedgerAccount[]): number | undefined {
  const key = accountName.trim().toLowerCase();
  return accounts
    .filter(
      (a) =>
        (a.type === "ASSET" || a.type === "LIABILITY") &&
        !a.placeholder &&
        a.system_role === null &&
        a.name.trim().toLowerCase() === key,
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id))[0]?.id;
}

/** Expense categories with this name; `open` ones can be posted to. */
function categoriesNamed(
  name: string,
  accounts: LedgerAccount[],
): { all: LedgerAccount[]; open: LedgerAccount[] } {
  const key = name.trim().toLowerCase();
  const all = accounts.filter(
    (a) => a.type === "EXPENSE" && a.system_role === null && a.name.trim().toLowerCase() === key,
  );
  return { all, open: all.filter((a) => !a.archived && !a.placeholder) };
}

type CategoryState = "ok" | "new" | "ambiguous" | "own-account";

function categoryStatesOf(
  rows: ImportReviewRow[],
  accounts: LedgerAccount[],
): Map<string, CategoryState> {
  const ownIds = new Map<string, number | undefined>();
  const byName = new Map<string, CategoryState>();
  const states = new Map<string, CategoryState>();
  for (const row of rows) {
    const name = row.category_name;
    let state: CategoryState = "ok";
    if (row.category_id != null) {
      if (!ownIds.has(row.account_name)) {
        ownIds.set(row.account_name, ownAccountId(row.account_name, accounts));
      }
      if (row.category_id === ownIds.get(row.account_name)) state = "own-account";
    } else if (name !== null) {
      const known = byName.get(name);
      if (known !== undefined) state = known;
      else {
        const { all, open: usable } = categoriesNamed(name, accounts);
        if (all.length === 0) state = "new";
        else if (usable.length > 1) state = "ambiguous";
        byName.set(name, state);
      }
    }
    states.set(row.id, state);
  }
  return states;
}

/** The commit will not import this row, so it needs no category. */
function willBeSkipped({ dedup }: ImportReviewRow): boolean {
  return (
    dedup.kind === "exact_duplicate" ||
    (dedup.kind === "potential_duplicate" && dedup.decision === "skip")
  );
}

/** Why these rows cannot be committed yet, one sentence per reason. */
function openReasons(
  rows: ImportReviewRow[],
  categoryStates: ReadonlyMap<string, CategoryState>,
  unparsedCells: UnparsedReviewCell[],
  filePath: string | null,
): string[] {
  const reasons: string[] = [];
  const unparsed = unparsedCells.filter((cell) => cell.state === "pending").length;
  if (unparsed > 0) {
    reasons.push(`${unparsed} unparsed cell(s) must be fixed or skipped before commit.`);
  } else if (rows.length === 0) {
    reasons.push(
      filePath === null ? "Choose a workbook first." : "There are no payment rows to import.",
    );
  }
  const undecided = rows.filter(
    (row) => row.dedup.kind === "potential_duplicate" && row.dedup.decision === null,
  ).length;
  if (undecided > 0) {
    reasons.push(`${undecided} potential duplicate row(s) require keep/skip decisions.`);
  }
  const invalid = rows.filter(
    (row) =>
      row.payee_name.trim().length === 0 ||
      row.account_name.trim().length === 0 ||
      row.date.trim().length === 0 ||
      !Number.isInteger(row.amount_cents),
  ).length;
  if (invalid > 0) reasons.push(`${invalid} row(s) have invalid required fields.`);
  const needCategory = rows.filter((row) => {
    const state = categoryStates.get(row.id);
    return !willBeSkipped(row) && (state === "ambiguous" || state === "own-account");
  }).length;
  if (needCategory > 0) {
    reasons.push(`${needCategory} row(s) need a category choice before commit.`);
  }
  return reasons;
}

/** What the duplicate check of a row depends on. */
function dedupKey(row: ImportReviewRow): string {
  return JSON.stringify([
    row.source_payee_label ?? null,
    row.payee_name,
    row.account_name,
    row.date,
    row.amount_cents,
  ]);
}

/** Core errors name a row by its id; the page names it by its cell. */
function withCellNames(message: string, rows: ImportReviewRow[]): string {
  if (rows.length === 0) return message;
  const labels = new Map(rows.map((row) => [row.id, rowCoordLabel(row)]));
  // Longest first: one id can be the start of another.
  const ids = [...labels.keys()]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return message.replace(new RegExp(ids.join("|"), "g"), (id) => labels.get(id) ?? id);
}

export function ImportPage({
  repos,
  pickWorkbookPath,
  readWorkbook = readXlsxWorkbookRaw,
  onBusyChange: onBusyChangeProp,
  embedded,
}: ImportPageProps) {
  const isEmbedded = embedded !== undefined;
  const onBusyChange = embedded?.onBusyChange ?? onBusyChangeProp;
  const { notify: notifyTransactionChange, version: accountVersion } = useAccountChanges();
  const [step, setStep] = useState<WizardStep>("pick");
  const [filePath, setFilePath] = useState<string | null>(null);
  const [contentHash, setContentHash] = useState<string>("");
  const [rows, setRows] = useState<ImportReviewRow[]>([]);
  /** The newest rows, also between renders; change them with `updateRows` only. */
  const rowsRef = useRef<ImportReviewRow[]>([]);
  /** `dedupKey` of each row when its duplicate state was last worked out, by row id. */
  const checkedKeys = useRef(new Map<string, string>());
  /** The running duplicate check; `again` asks it for one more pass over the newest rows. */
  const runningCheck = useRef<{ again: boolean; result: Promise<boolean> } | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);
  /** True from the click on Commit until that commit is written or blocked. */
  const commitWaits = useRef(false);
  /** A clicked commit that waits for the duplicate check. */
  const [commitWaiting, setCommitWaiting] = useState(false);
  const [unparsedCells, setUnparsedCells] = useState<UnparsedReviewCell[]>([]);
  const [loading, setLoading] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [commitProgress, setCommitProgress] = useState<ImportCommitProgress | null>(null);
  const [workbookWarnings, setWorkbookWarnings] = useState<string[]>([]);
  const [previousImportByHash, setPreviousImportByHash] = useState<ImportLogEntry | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archiveNote, setArchiveNote] = useState<{
    tone: "success" | "warning";
    text: string;
  } | null>(null);
  const [payees, setPayees] = useState<Payee[]>([]);
  const [accounts, setAccounts] = useState<LedgerAccount[]>([]);
  /** How each workbook name was matched. */
  const [payeeMatches, setPayeeMatches] = useState<ReadonlyMap<string, PayeeMatch>>(new Map());
  /** The newest payees and matches, for checks that started in an earlier render. */
  const matching = useRef<{ payees: Payee[]; matches: ReadonlyMap<string, PayeeMatch> }>({
    payees: [],
    matches: new Map(),
  });
  /** Rows whose category the user set. */
  const [categorySetIds, setCategorySetIds] = useState<ReadonlySet<string>>(new Set());
  /** Search text in one category field while the user types. */
  const [categoryDraft, setCategoryDraft] = useState<{ id: string; text: string } | null>(null);
  /** Bumped by every workbook read, so a slower earlier read never replaces a newer one. */
  const loadSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const hintId = useId();
  const commitReasonId = useId();

  const payeeKeys = useMemo(() => new Set(payees.map((p) => nameKey(p.name))), [payees]);

  /** Payee options per workbook name: its candidates first, then every other payee. */
  const payeeOptions = useMemo(() => {
    const all: ComboboxOption[] = payees
      .filter((p) => !p.archived)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((p) => ({ id: p.id, label: p.name, group: "All payees" }));
    const byLabel = new Map<string, ComboboxOption[]>();
    for (const [label, match] of payeeMatches) {
      const suggested = new Map<number, ComboboxOption>();
      const suggest = (id: number, name: string) => {
        if (!suggested.has(id)) suggested.set(id, { id, label: name, group: "Suggested" });
      };
      if (match.payee_id !== null && match.name !== null) suggest(match.payee_id, match.name);
      for (const candidate of match.candidates) suggest(candidate.payee_id, candidate.name);
      byLabel.set(label, [...suggested.values(), ...all.filter((o) => !suggested.has(o.id))]);
    }
    return { all, byLabel };
  }, [payees, payeeMatches]);

  const allCategoryOptions = useMemo(() => accountOptions(accounts), [accounts]);
  const categoryOptionById = useMemo(
    () => new Map(allCategoryOptions.map((o) => [o.id, o])),
    [allCategoryOptions],
  );

  /** Per account name: the category options without the account itself. */
  const categoryOptionsFor = useMemo(() => {
    const result = new Map<string, ComboboxOption[]>();
    for (const { account_name } of rows) {
      if (result.has(account_name)) continue;
      const ownId = ownAccountId(account_name, accounts);
      result.set(
        account_name,
        ownId === undefined ? allCategoryOptions : allCategoryOptions.filter((o) => o.id !== ownId),
      );
    }
    return result;
  }, [rows, accounts, allCategoryOptions]);

  const categoryStates = useMemo(() => categoryStatesOf(rows, accounts), [rows, accounts]);

  /** How many rows `Apply to N similar rows` at each row would change. */
  const similarCounts = useMemo(() => {
    const bySource = new Map<string, ImportReviewRow[]>();
    for (const row of rows) {
      if (row.source_payee_label == null) continue;
      const group = bySource.get(row.source_payee_label);
      if (group) group.push(row);
      else bySource.set(row.source_payee_label, [row]);
    }
    const counts = new Map<string, number>();
    for (const group of bySource.values()) {
      const total = group.length;
      const payeeUnset = group.filter((r) => r.payee_set_by_user !== true).length;
      const categoryUnset = group.filter((r) => !categorySetIds.has(r.id)).length;
      const bothSet = group.filter(
        (r) => r.payee_set_by_user === true && categorySetIds.has(r.id),
      ).length;
      for (const row of group) {
        const payee = row.payee_set_by_user === true && row.payee_name.trim() !== "";
        const category = categorySetIds.has(row.id);
        if (payee && category) counts.set(row.id, total - bothSet);
        else if (payee) counts.set(row.id, payeeUnset);
        else if (category) counts.set(row.id, categoryUnset);
      }
    }
    return counts;
  }, [rows, categorySetIds]);

  const commitReasons = useMemo(
    () => openReasons(rows, categoryStates, unparsedCells, filePath),
    [rows, categoryStates, unparsedCells, filePath],
  );
  const commitDisabled = loading || committing || commitReasons.length > 0;

  function updateRows(change: (current: ImportReviewRow[]) => ImportReviewRow[]) {
    rowsRef.current = change(rowsRef.current);
    setRows(rowsRef.current);
  }

  function markChecked(checked: ImportReviewRow[]) {
    for (const row of checked) checkedKeys.current.set(row.id, dedupKey(row));
  }

  function setMatching(nextPayees: Payee[], matches: ReadonlyMap<string, PayeeMatch>) {
    matching.current = { payees: nextPayees, matches };
    setPayees(nextPayees);
    setPayeeMatches(matches);
  }

  async function loadLists(): Promise<{ payees: Payee[]; accounts: LedgerAccount[] }> {
    const [payeeList, accountList] = await Promise.all([
      repos.payees.list({ includeArchived: true }),
      repos.ledger.listAccounts(),
    ]);
    return { payees: payeeList, accounts: accountList };
  }

  /** Put the matched payee and the one category of that name on freshly parsed rows. */
  async function matchParsedRows(parsedRows: ImportReviewRow[]) {
    const names = [...new Set(parsedRows.map((row) => row.payee_name))];
    const [found, lists] = await Promise.all([matchImportPayees(repos, names), loadLists()]);
    const matches = new Map(names.map((name, i) => [name, found[i]]));
    const matched = parsedRows.map((row): ImportReviewRow => {
      const usable =
        row.category_name === null ? [] : categoriesNamed(row.category_name, lists.accounts).open;
      return {
        ...row,
        payee_name: matches.get(row.payee_name)?.name ?? row.payee_name,
        source_payee_label: row.payee_name,
        ...(usable.length === 1
          ? { category_id: usable[0].id, category_name: usable[0].name }
          : undefined),
      };
    });
    return { ...lists, matches, rows: matched };
  }

  /**
   * Take new duplicate states only for rows whose checked fields are still the same. Everything
   * else, the decision included, stays as it is in the newest row.
   */
  function takeDedup(checked: ImportReviewRow[], annotated: ImportReviewRow[]) {
    const results = new Map(
      checked.map((row, i) => [row.id, { key: dedupKey(row), dedup: annotated[i].dedup }]),
    );
    updateRows((current) =>
      current.map((row) => {
        const result = results.get(row.id);
        if (result === undefined || result.key !== dedupKey(row)) return row;
        checkedKeys.current.set(row.id, result.key);
        const { dedup } = result;
        if (dedup.kind !== "potential_duplicate") return { ...row, dedup };
        const decision = row.dedup.kind === "potential_duplicate" ? row.dedup.decision : null;
        return { ...row, dedup: { ...dedup, decision } };
      }),
    );
  }

  const hasUncheckedRows = () =>
    rowsRef.current.some((row) => checkedKeys.current.get(row.id) !== dedupKey(row));

  async function runCheck(run: { again: boolean }): Promise<boolean> {
    let failure: string | null;
    setChecking(true);
    do {
      run.again = false;
      failure = null;
      const checked = rowsRef.current;
      const { payees: known, matches } = matching.current;
      try {
        // A typed name means the payee the commit will send it to.
        const named = checked.map((row) => ({
          ...row,
          payee_name: resolvePayeeName(row.payee_name, known),
        }));
        takeDedup(checked, await annotateMatchedRows(repos, named, known, matches));
      } catch (e) {
        failure = toUiErrorMessage(e);
      }
    } while (run.again);
    runningCheck.current = null;
    setChecking(false);
    setCheckError(failure);
    return failure === null;
  }

  /** Check every row again; one check runs at a time. Resolves to false when it failed. */
  function checkDuplicates(): Promise<boolean> {
    if (runningCheck.current !== null) {
      runningCheck.current.again = true;
      return runningCheck.current.result;
    }
    const run = { again: false, result: Promise.resolve(true) };
    runningCheck.current = run;
    run.result = runCheck(run);
    return run.result;
  }

  /** An edit is finished: check again if it changed what the check depends on. */
  function finishEdit() {
    if (hasUncheckedRows()) void checkDuplicates();
  }

  /** Wait until the newest rows are checked; false when the check failed. */
  async function settleDuplicates(): Promise<boolean> {
    while (runningCheck.current !== null || hasUncheckedRows()) {
      if (!(await (runningCheck.current?.result ?? checkDuplicates()))) return false;
    }
    return true;
  }

  function clearMessages() {
    setError(null);
    setCheckError(null);
    setStatusMessage(null);
    setArchiveNote(null);
    setWorkbookWarnings([]);
    setPreviousImportByHash(null);
  }

  async function chooseWorkbook() {
    clearMessages();
    setLoading(true);
    const seq = (loadSeq.current += 1);

    try {
      const chosenPath =
        pickWorkbookPath !== undefined
          ? await pickWorkbookPath()
          : ((await open({
              multiple: false,
              directory: false,
              title: "Choose workbook to import",
              filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
            })) as string | null);

      if (!chosenPath) {
        setLoading(false);
        return;
      }

      await readChosenWorkbook(chosenPath, seq);
    } catch (e) {
      if (seq === loadSeq.current) setError(toUiErrorMessage(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }

  /** Reads and checks a workbook, then shows its rows for review. Throws when it cannot be read. */
  async function readChosenWorkbook(path: string, seq: number) {
    const payload = await readWorkbook(path);
    const semanticPayloadHash = await hashWorkbookSemanticPayload(payload);
    const nextContentHash = payload.fileSha256 || semanticPayloadHash;
    const priorImport = await repos.importLog.findLatestByContentHash(nextContentHash);
    const nextRows: ImportReviewRow[] = [];
    const nextUnparsed: UnparsedReviewCell[] = [];

    for (const sheet of payload.sheets) {
      for (const cell of sheet.nonEmptyCells) {
        if (cell.row <= 1 || cell.col <= 1) continue;

        const rowCells = sheet.rows[cell.row - 1] ?? [];
        const rawPayeeLabel = (rowCells[0] ?? "").trim();
        if (rawPayeeLabel.length === 0) {
          nextUnparsed.push({
            id: `${sheet.name}:${cell.row}:${cell.col}:missing-payee`,
            sheet: sheet.name,
            row: cell.row,
            col: cell.col,
            payee_label: "",
            raw_text: cell.value,
            edited_text: cell.value,
            state: "pending",
            error:
              "Missing payee label for non-empty payment cell. Skip or fix in source workbook.",
          });
          continue;
        }

        const normalized = normalizePayeeLabel(rawPayeeLabel);
        const parsed = parsePaymentCells([
          {
            sheet: sheet.name,
            row: cell.row,
            col: cell.col,
            text: cell.value,
          },
        ]);

        if (parsed.unparsed.length > 0) {
          const unparsed = parsed.unparsed[0];
          nextUnparsed.push({
            id: `${unparsed.sheet}:${unparsed.row}:${unparsed.col}`,
            sheet: unparsed.sheet,
            row: unparsed.row,
            col: unparsed.col,
            payee_label: rawPayeeLabel,
            raw_text: unparsed.raw_text,
            edited_text: unparsed.raw_text,
            state: "pending",
            error: null,
          });
          continue;
        }

        for (const record of parsed.parsed) {
          nextRows.push({
            id: `${record.sheet}:${record.row}:${record.col}:${record.occurrence_index}`,
            payee_name: normalized.payee,
            account_name:
              normalized.account_hint.payment_method ??
              (normalized.account_hint.last4
                ? `Account ${normalized.account_hint.last4}`
                : "Checking"),
            account_kind: "checking",
            category_name: normalized.category_suggestion,
            date: record.date,
            amount_cents: record.amount_cents,
            source_sheet: record.sheet,
            source_row: record.row,
            source_col: record.col,
            occurrence_index: record.occurrence_index,
            memo: null,
            dedup: { kind: "new" },
          });
        }
      }
    }

    const matched = await matchParsedRows(nextRows);
    const dedupedRows = await annotateMatchedRows(
      repos,
      matched.rows,
      matched.payees,
      matched.matches,
    );

    const nextWorkbookWarnings = payload.warnings.map((warning) => {
      if (warning.kind === "skipped_non_year_sheet") {
        return `Skipped sheet "${warning.sheet_name}": ${warning.reason}.`;
      }
      return "Workbook warning detected during read.";
    });

    // A newer read (another file chosen meanwhile) wins.
    if (seq !== loadSeq.current || !mounted.current) return;
    setMatching(matched.payees, matched.matches);
    setAccounts(matched.accounts);
    setCategorySetIds(new Set());
    setCategoryDraft(null);
    checkedKeys.current = new Map();
    markChecked(dedupedRows);
    updateRows(() => dedupedRows);
    setUnparsedCells(nextUnparsed);
    setFilePath(path);
    setContentHash(nextContentHash);
    setWorkbookWarnings(nextWorkbookWarnings);
    setPreviousImportByHash(priorImport);
    setStep("review");
  }

  /** Embedded: forgets the earlier workbook at once and reads the newly chosen one. */
  function readEmbeddedWorkbook(path: string | null) {
    clearMessages();
    setStep("pick");
    setFilePath(null);
    setContentHash("");
    setUnparsedCells([]);
    setCategorySetIds(new Set());
    setCategoryDraft(null);
    checkedKeys.current = new Map();
    updateRows(() => []);
    const seq = (loadSeq.current += 1);
    if (path === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void readChosenWorkbook(path, seq)
      .catch((e: unknown) => {
        if (seq === loadSeq.current && mounted.current) setError(toUiErrorMessage(e));
      })
      .finally(() => {
        if (seq === loadSeq.current && mounted.current) setLoading(false);
      });
  }

  // The newest read function, for the effect below that runs only when the chosen paths change.
  const readEmbeddedRef = useRef<(path: string | null) => void>(() => {});
  useEffect(() => {
    readEmbeddedRef.current = readEmbeddedWorkbook;
  });
  const embeddedKey = embedded === undefined ? null : embedded.paths.join("\n");
  const embeddedPath = embedded?.paths[0] ?? null;
  useEffect(() => {
    if (embeddedKey === null) return;
    readEmbeddedRef.current(embeddedPath);
  }, [embeddedKey, embeddedPath]);

  function patchRow(id: string, patch: Partial<ImportReviewRow>) {
    if (commitWaits.current) return;
    updateRows((current) =>
      current.map((row) => {
        if (row.id !== id) return row;
        return { ...row, ...patch };
      }),
    );
  }

  function setPayee(id: string, name: string) {
    patchRow(id, { payee_name: name, payee_set_by_user: true });
  }

  function leavePayee(id: string) {
    updateRows((current) =>
      current.map((row) => {
        if (row.id !== id || row.payee_set_by_user !== true) return row;
        const name = resolvePayeeName(row.payee_name, payees);
        return name === row.payee_name ? row : { ...row, payee_name: name };
      }),
    );
    finishEdit();
  }

  function setCategory(id: string, option: ComboboxOption | null) {
    patchRow(id, { category_id: option?.id ?? null, category_name: option?.label ?? null });
    setCategorySetIds((current) => new Set(current).add(id));
    setCategoryDraft(null);
  }

  /** Copy the fields the user set on this row to rows of the same workbook name where they are not set. */
  function applyToSimilar(id: string) {
    const source = rows.find((row) => row.id === id);
    if (source?.source_payee_label == null) return;
    const withPayee = source.payee_set_by_user === true && source.payee_name.trim() !== "";
    const withCategory = categorySetIds.has(id);
    const similar = (row: ImportReviewRow) => row.source_payee_label === source.source_payee_label;
    updateRows((current) =>
      current.map((row) => {
        if (row.id === id || !similar(row)) return row;
        const next = { ...row };
        if (withPayee && row.payee_set_by_user !== true) {
          next.payee_name = source.payee_name;
          next.payee_set_by_user = true;
        }
        if (withCategory && !categorySetIds.has(row.id)) {
          next.category_id = source.category_id;
          next.category_name = source.category_name;
        }
        return next;
      }),
    );
    finishEdit();
    if (withCategory) {
      setCategorySetIds(
        (current) => new Set([...current, ...rows.filter(similar).map((row) => row.id)]),
      );
    }
  }

  function markSkipUnparsed(id: string) {
    setUnparsedCells((current) =>
      current.map((cell) =>
        cell.id === id
          ? {
              ...cell,
              state: "skipped",
              error: null,
            }
          : cell,
      ),
    );
  }

  async function reparseUnparsed(id: string) {
    const target = unparsedCells.find((cell) => cell.id === id);
    if (!target) return;

    if (target.payee_label.trim().length === 0) {
      setUnparsedCells((current) =>
        current.map((cell) =>
          cell.id === id
            ? {
                ...cell,
                error:
                  "Missing payee label for non-empty payment cell. Skip or fix in source workbook.",
              }
            : cell,
        ),
      );
      return;
    }

    const parsed = parsePaymentCells([
      {
        sheet: target.sheet,
        row: target.row,
        col: target.col,
        text: target.edited_text,
      },
    ]);

    if (parsed.unparsed.length > 0) {
      setUnparsedCells((current) =>
        current.map((cell) =>
          cell.id === id ? { ...cell, error: "Still unparsed. Use MM/DD $amount or skip." } : cell,
        ),
      );
      return;
    }

    const normalized = normalizePayeeLabel(target.payee_label);
    const insertedRows: ImportReviewRow[] = parsed.parsed.map((record) => ({
      id: `${record.sheet}:${record.row}:${record.col}:${record.occurrence_index}:fixed`,
      payee_name: normalized.payee,
      account_name:
        normalized.account_hint.payment_method ??
        (normalized.account_hint.last4 ? `Account ${normalized.account_hint.last4}` : "Checking"),
      account_kind: "checking",
      category_name: normalized.category_suggestion,
      date: record.date,
      amount_cents: record.amount_cents,
      source_sheet: record.sheet,
      source_row: record.row,
      source_col: record.col,
      occurrence_index: record.occurrence_index,
      memo: null,
      dedup: { kind: "new" },
    }));

    setError(null);
    try {
      const matched = await matchParsedRows(insertedRows);
      const before = rowsRef.current;
      const annotated = await annotateMatchedRows(
        repos,
        [...before, ...matched.rows],
        matched.payees,
        new Map([...matching.current.matches, ...matched.matches]),
      );
      setMatching(matched.payees, new Map([...matching.current.matches, ...matched.matches]));
      setAccounts(matched.accounts);
      takeDedup(before, annotated.slice(0, before.length));
      const added = annotated
        .slice(before.length)
        .filter((row) => !rowsRef.current.some((existing) => existing.id === row.id));
      markChecked(added);
      updateRows((current) => [...current, ...added]);
    } catch (e) {
      setError(toUiErrorMessage(e));
      return;
    }

    setUnparsedCells((current) =>
      current.map((cell) =>
        cell.id === id
          ? {
              ...cell,
              state: "fixed",
              error: null,
            }
          : cell,
      ),
    );
  }

  async function commitImport() {
    if (!filePath || commitWaits.current) return;

    setError(null);
    setStatusMessage(null);
    setArchiveNote(null);
    commitWaits.current = true;
    setCommitWaiting(true);
    onBusyChange?.(true);
    const checked = await settleDuplicates();
    setCommitWaiting(false);
    // The check can have opened a reason; the page shows it next to the button. Nobody sees a
    // result after the page was left, so nothing is written then.
    const rows = rowsRef.current;
    const states = categoryStatesOf(rows, accounts);
    if (
      !mounted.current ||
      !checked ||
      openReasons(rows, states, unparsedCells, filePath).length > 0
    ) {
      commitWaits.current = false;
      onBusyChange?.(false);
      return;
    }

    setCommitting(true);
    setCommitProgress(null);
    try {
      // Typed names go to the payee they mean, also when the field was never left.
      const currentPayees = await repos.payees.list({ includeArchived: true });
      const result = await commitReviewedImport(repos, {
        source_file: filePath,
        content_hash: contentHash,
        rows: rows.map((row) => ({
          ...row,
          payee_name: resolvePayeeName(row.payee_name, currentPayees),
        })),
        on_progress: setCommitProgress,
      });
      notifyTransactionChange();

      setStatusMessage(
        `Imported ${result.inserted_count} rows (${result.skipped_exact_duplicates} exact duplicates skipped, ${result.skipped_potential_duplicates} potential duplicates skipped).`,
      );
      setCheckError(null);
      setStep("done");
      // The "New" labels follow the book. The import is done, so a failed reload changes nothing.
      const lists = await loadLists().catch(() => null);
      if (lists !== null) {
        setMatching(lists.payees, matching.current.matches);
        setAccounts(lists.accounts);
      }

      const accountNames = Array.from(new Set(rows.map((row) => row.account_name.trim())));
      const outcome = await archiveSource({
        sourcePath: filePath,
        accountLabel: accountNames.length === 1 ? accountNames[0] : "Spreadsheet imports",
        year: archiveYear(null, null, new Date()),
        record: (archive) => repos.importLog.setArchive(result.import_log_id, archive),
      });
      setArchiveNote(archiveFeedback(outcome));
    } catch (e) {
      setError(withCellNames(toUiErrorMessage(e), rows));
    } finally {
      commitWaits.current = false;
      onBusyChange?.(false);
      setCommitting(false);
      setCommitProgress(null);
    }
  }

  const payeeProposals = useMemo(
    () => buildPayeeProposals(rows.map((row) => row.payee_name)),
    [rows],
  );
  const totalCents = useMemo(() => rows.reduce((sum, row) => sum + row.amount_cents, 0), [rows]);
  // An account or payee changed on another page (this page stays mounted while hidden): load the
  // lists again. The page's own commit reloads them itself.
  const seenAccountVersion = useRef(accountVersion);
  useEffect(() => {
    if (seenAccountVersion.current === accountVersion) return;
    seenAccountVersion.current = accountVersion;
    if (committing) return;
    void loadLists()
      .then((lists) => {
        if (!mounted.current) return;
        setMatching(lists.payees, matching.current.matches);
        setAccounts(lists.accounts);
      })
      .catch(() => undefined);
    // Runs on a version change only; `committing` is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountVersion]);
  const busy = loading || committing;
  const busyOrWaiting = busy || commitWaiting;
  /** The commit works on the rows as shown, so they cannot change until it is done. */
  const rowsLocked = committing || commitWaiting;

  function editUnparsed(id: string, value: string) {
    setUnparsedCells((current) =>
      current.map((entry) =>
        entry.id === id ? { ...entry, edited_text: value, error: null } : entry,
      ),
    );
  }

  const unparsedColumns: Array<DataTableColumn<UnparsedReviewCell>> = [
    { id: "source", header: "Source", cell: (cell) => unparsedCoordLabel(cell), width: "md" },
    { id: "payee", header: "Payee label", cell: (cell) => cell.payee_label, width: "md" },
    { id: "raw", header: "Raw text", cell: (cell) => cell.raw_text, width: "md" },
    {
      id: "fix",
      header: "Fix",
      width: "lg",
      cell: (cell) => (
        <>
          <TextInput
            aria-label={`Fix for ${unparsedCoordLabel(cell)}`}
            value={cell.edited_text}
            disabled={cell.state !== "pending"}
            onChange={(e) => editUnparsed(cell.id, e.currentTarget.value)}
          />
          {cell.error && <div className="import-cell-error">{cell.error}</div>}
        </>
      ),
    },
    {
      id: "status",
      header: "Status",
      width: "sm",
      cell: (cell) => (
        <>
          <span className="import-flag">Unparsed</span> {cell.state}
        </>
      ),
    },
    {
      id: "actions",
      header: "Actions",
      width: "md",
      cell: (cell) => (
        <div className="import-row-actions">
          <Button
            size="sm"
            disabled={cell.state !== "pending"}
            aria-label={`Reparse ${unparsedCoordLabel(cell)}`}
            onClick={() => void reparseUnparsed(cell.id)}
          >
            Reparse
          </Button>
          <Button
            size="sm"
            disabled={cell.state !== "pending"}
            aria-label={`Skip cell ${unparsedCoordLabel(cell)}`}
            onClick={() => markSkipUnparsed(cell.id)}
          >
            Skip cell
          </Button>
        </div>
      ),
    },
  ];

  /** How the payee was set; an exact match says nothing. */
  function payeeStatus(row: ImportReviewRow): string | null {
    if (row.payee_name.trim() === "") return null;
    if (!payeeKeys.has(nameKey(row.payee_name))) return "New payee";
    if (row.payee_set_by_user === true || row.source_payee_label == null) return null;
    const kind = payeeMatches.get(row.source_payee_label)?.kind;
    return kind === "strong" ? "Matched" : kind === "remembered" ? "Remembered" : null;
  }

  const rowColumns: Array<DataTableColumn<ImportReviewRow>> = [
    { id: "source", header: "Source", cell: (row) => rowCoordLabel(row), width: "md" },
    {
      id: "payee",
      header: "Payee",
      width: "lg",
      cell: (row) => {
        const source = row.source_payee_label ?? null;
        const describedBy = `${hintId}-payee-${row.id}`;
        const similar = similarCounts.get(row.id) ?? 0;
        const status = payeeStatus(row);
        const applyText = `Apply to ${similar} similar ${similar === 1 ? "row" : "rows"}`;
        return (
          <div className="import-picker" onBlur={() => leavePayee(row.id)}>
            <Combobox
              label={`Payee for ${rowCoordLabel(row)}`}
              value={row.payee_name}
              onChange={(text) => setPayee(row.id, text)}
              onSelect={finishEdit}
              onCreate={(text) => {
                setPayee(row.id, resolvePayeeName(text, payees));
                finishEdit();
              }}
              searchGroups={false}
              disabled={rowsLocked}
              options={
                (source === null ? undefined : payeeOptions.byLabel.get(source)) ?? payeeOptions.all
              }
              describedBy={describedBy}
              title={row.payee_name}
            />
            <div id={describedBy} className="import-hint">
              {status !== null && <span className="import-tag">{status}</span>}
              {source !== null && source !== row.payee_name && (
                <span>{`From workbook: ${source}`}</span>
              )}
            </div>
            {similar > 0 && (
              <Button
                size="sm"
                disabled={rowsLocked}
                aria-label={`${applyText} for ${rowCoordLabel(row)}`}
                onClick={() => applyToSimilar(row.id)}
              >
                {applyText}
              </Button>
            )}
          </div>
        );
      },
    },
    {
      id: "account",
      header: "Account",
      width: "md",
      cell: (row) => (
        <TextInput
          aria-label={`Account for ${rowCoordLabel(row)}`}
          value={row.account_name}
          disabled={rowsLocked}
          onChange={(e) => patchRow(row.id, { account_name: e.currentTarget.value })}
          onBlur={finishEdit}
        />
      ),
    },
    {
      id: "category",
      header: "Category",
      width: "lg",
      cell: (row) => {
        const committed = row.category_name ?? "";
        const describedBy = `${hintId}-category-${row.id}`;
        const state = categoryStates.get(row.id) ?? "ok";
        const problem =
          (state === "ambiguous" || state === "own-account") && !willBeSkipped(row) ? state : null;
        const chosen =
          row.category_id == null ? undefined : categoryOptionById.get(row.category_id);
        return (
          <div className="import-picker">
            <div className="import-picker__row">
              <Combobox
                mode="select"
                disabled={rowsLocked}
                label={`Category for ${rowCoordLabel(row)}`}
                value={categoryDraft?.id === row.id ? categoryDraft.text : committed}
                onChange={(text) =>
                  setCategoryDraft(text === committed ? null : { id: row.id, text })
                }
                onSelect={(option) => setCategory(row.id, option)}
                options={categoryOptionsFor.get(row.account_name) ?? allCategoryOptions}
                selectedId={row.category_id ?? null}
                invalid={problem !== null}
                describedBy={describedBy}
                emptyText="No matching category"
                title={committed}
              />
              {row.category_name !== null && (
                <IconButton
                  size="sm"
                  label={`Clear category for ${rowCoordLabel(row)}`}
                  icon={<X size={14} />}
                  disabled={rowsLocked}
                  onClick={(e) => {
                    // The button goes away, so keep the focus in this cell.
                    e.currentTarget.parentElement?.querySelector("input")?.focus();
                    setCategory(row.id, null);
                  }}
                />
              )}
            </div>
            <div id={describedBy} className="import-hint">
              {state === "new" && <span className="import-tag">New category</span>}
              {problem === "ambiguous" && (
                <span className="import-cell-error">
                  Several categories have this name. Choose one.
                </span>
              )}
              {problem === "own-account" && (
                <span className="import-cell-error">
                  This is the row’s own account. Choose another.
                </span>
              )}
              {chosen !== undefined && state === "ok" && <span>{chosen.hint ?? chosen.group}</span>}
            </div>
          </div>
        );
      },
    },
    {
      id: "date",
      header: "Date",
      width: "md",
      cell: (row) => (
        <div onBlur={finishEdit}>
          <DateInput
            aria-label={`Date for ${rowCoordLabel(row)}`}
            value={row.date}
            disabled={rowsLocked}
            onChange={(iso) => {
              patchRow(row.id, { date: iso });
              // A date from the calendar is a finished edit; an emptied field is not.
              if (iso !== "") finishEdit();
            }}
          />
        </div>
      ),
    },
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      cell: (row) => (
        <TextInput
          className="import-amount-input"
          inputMode="decimal"
          aria-label={`Amount for ${rowCoordLabel(row)}`}
          value={formatCents(row.amount_cents, { currency: false })}
          disabled={rowsLocked}
          onChange={(e) => {
            const parsed = parseCurrencyToCents(e.currentTarget.value.trim().replace(/^\+/, ""));
            if (parsed !== null) {
              patchRow(row.id, { amount_cents: parsed });
            }
          }}
          onBlur={finishEdit}
        />
      ),
    },
    {
      id: "dedup",
      header: "Duplicate review",
      width: "lg",
      cell: (row) => {
        if (row.dedup.kind === "new") return <span>new</span>;
        if (row.dedup.kind === "exact_duplicate") return <span>exact duplicate (auto-skip)</span>;
        const matchCount = row.dedup.match_count;
        return (
          <div className="import-dedup">
            <span className="import-flag">Possible duplicate</span>
            <span>{matchCount} similar row(s)</span>
            <Select
              aria-label={`Duplicate decision for ${rowCoordLabel(row)}`}
              value={row.dedup.decision ?? ""}
              disabled={rowsLocked}
              onChange={(e) => {
                const decision = e.currentTarget.value;
                patchRow(row.id, {
                  dedup: {
                    kind: "potential_duplicate",
                    match_count: matchCount,
                    decision: decision === "keep" || decision === "skip" ? decision : null,
                  },
                });
              }}
            >
              <option value="">choose…</option>
              <option value="keep">keep row</option>
              <option value="skip">skip row</option>
            </Select>
          </div>
        );
      },
    },
  ];

  // Embedded: the Import page's step bar follows the read, the review and the commit.
  const stage: ImportStage =
    step === "done" ? "done" : step === "review" && !loading ? "review" : "check";
  const onStageChange = embedded?.onStageChange;
  const onStageChangeRef = useRef(onStageChange);
  useEffect(() => {
    onStageChangeRef.current = onStageChange;
  });
  const reportedStage = useRef<ImportStage | null>(null);
  useEffect(() => {
    if (!isEmbedded || reportedStage.current === stage) return;
    reportedStage.current = stage;
    onStageChangeRef.current?.(stage);
  }, [isEmbedded, stage]);

  return (
    <section className={isEmbedded ? "import-page" : "page import-page"}>
      {!isEmbedded && (
        <>
          <PageHeader
            title="Import"
            subtitle="Pick a workbook, review parsed rows, resolve issues, then commit atomically."
            actions={<HelpLink topic="import-spreadsheet" />}
          />

          <WizardSteps
            current={step}
            steps={[
              { id: "pick", label: "Choose file" },
              { id: "review", label: "Review" },
              { id: "done", label: "Result" },
            ]}
          />
        </>
      )}

      {error !== null && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}
      {checkError !== null && (
        <InlineAlert tone="error" onDismiss={() => setCheckError(null)}>
          {checkError}
        </InlineAlert>
      )}
      <Toast
        message={statusMessage}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setStatusMessage(null)}
      />
      <Toast
        message={archiveNote?.tone === "success" ? archiveNote.text : null}
        durationMs={TOAST_LONG_DURATION_MS}
        onDismiss={() => setArchiveNote(null)}
      />
      {archiveNote !== null && archiveNote.tone !== "success" && (
        <InlineAlert tone={archiveNote.tone}>{archiveNote.text}</InlineAlert>
      )}

      <Card title="Workbook">
        <div className="import-actions">
          {!isEmbedded && (
            <Button
              variant={step === "review" ? "secondary" : "primary"}
              disabled={busyOrWaiting}
              onClick={() => void chooseWorkbook()}
            >
              {loading ? "Loading workbook…" : "Choose workbook"}
            </Button>
          )}
          {step === "review" && (
            <Button disabled={busyOrWaiting} onClick={() => void checkDuplicates()}>
              Refresh duplicate check
            </Button>
          )}
          <Button
            variant="primary"
            disabled={commitDisabled}
            aria-describedby={commitReasonId}
            onClick={() => void commitImport()}
          >
            {committing ? "Committing…" : "Commit import"}
          </Button>
          <ActionReason id={commitReasonId} className="import-reason">
            {commitReasons.join(" ")}
          </ActionReason>
          {checking && <span role="status">Checking for duplicates…</span>}
          {busy && <Spinner label={loading ? "Loading workbook" : "Committing import"} />}
        </div>

        {committing && commitProgress !== null && (
          <div className="import-commit-progress" role="status">
            {COMMIT_STAGE_STEP[commitProgress.stage] === null ? (
              <progress aria-label="Commit progress" />
            ) : (
              <progress
                aria-label="Commit progress"
                value={COMMIT_STAGE_STEP[commitProgress.stage] ?? 0}
                max={COMMIT_STAGE_STEP_MAX}
              />
            )}
            <span>{commitStageLabel(commitProgress)}</span>
          </div>
        )}

        {filePath && (
          <p className="import-file">
            Workbook: <code>{filePath}</code>
          </p>
        )}
      </Card>

      {previousImportByHash !== null && (
        <InlineAlert tone="warning">
          Warning: this exact workbook file hash was imported before (import #
          {previousImportByHash.id} at {previousImportByHash.imported_at} from{" "}
          {previousImportByHash.source_file}).
        </InlineAlert>
      )}

      {workbookWarnings.map((warning) => (
        <InlineAlert key={warning} tone="warning">
          Workbook warning: {warning}
        </InlineAlert>
      ))}

      {unparsedCells.length > 0 && (
        <Card title="Unparsed cells" className="import-unparsed">
          <DataTable
            aria-label="Unparsed cells"
            columns={unparsedColumns}
            rows={unparsedCells}
            getRowId={(cell) => cell.id}
          />
        </Card>
      )}

      <Card title="Editable payment rows">
        {rows.length > 0 && (
          <StatusBar
            items={[
              { id: "rows", label: "Rows", value: rows.length },
              { id: "total", label: "Total", value: <Money cents={totalCents} /> },
            ]}
          />
        )}
        <DataTable
          aria-label="Payment rows"
          columns={rowColumns}
          rows={rows}
          getRowId={(row) => row.id}
          zebra
          emptyState={
            !loading && error === null ? (
              <EmptyState title="No parsed rows yet. Pick a workbook to begin." />
            ) : undefined
          }
        />
      </Card>

      {payeeProposals.length > 0 && (
        <Card title="Payee normalization preview">
          <ul className="import-payee-proposals">
            {payeeProposals.map((proposal) => (
              <li key={proposal.payee}>
                <strong>{proposal.payee}</strong> ({proposal.labels.length} label variant(s))
              </li>
            ))}
          </ul>
        </Card>
      )}
    </section>
  );
}
