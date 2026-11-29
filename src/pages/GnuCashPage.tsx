import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  DatabaseLockedError,
  GnucashMappingConflictError,
  SUPPORTED_GNUCASH_RESAVE,
  applyAccountMapping,
  applyCategoryMapping,
  clearMapping,
  commitFullGnucashImport,
  commitGnucashImport,
  formatCentsDecimal,
  mappingAccountTargets,
  mappingCategoryTargets,
  mappingStatus,
  planFullGnucashImport,
  planGnucashImport,
  suggestAccountMappings,
  suggestCategoryMappings,
  summarizeFullImport,
  type Account,
  type Category,
  type Database,
  type FullImportPlan,
  type GnucashAccount,
  type GnucashAccountType,
  type GnucashBook,
  type GnucashBookProbe,
  type GnucashImportFieldDiff,
  type GnucashImportPlan,
  type GnucashTransactionList,
  type Payee,
  type Repositories,
} from "../core";
import { backupNow } from "../backup";
import { loadSettings } from "../settings";
import {
  gnucashListAccounts,
  gnucashListTransactions,
  gnucashProbeBook,
  gnucashReadBook,
  loadGnucashBookState,
  updateGnucashBookState,
  type GnucashBookState,
} from "../gnucash-book";

export interface GnuCashPageProps {
  db: Database;
  repos: Repositories;
  pickBookPath?: () => Promise<string | null>;
}

type GnuCashTab = "link" | "mapping" | "import" | "full-import";
type ImportStep = "setup" | "review" | "done";

const TABS: { id: GnuCashTab; label: string }[] = [
  { id: "link", label: "Link book" },
  { id: "mapping", label: "Account mapping" },
  { id: "import", label: "Import" },
  { id: "full-import", label: "Full import" },
];

const ACCOUNT_ELIGIBLE_TYPES = new Set<GnucashAccountType>(["BANK", "CASH", "CREDIT", "LIABILITY"]);

function toUiErrorMessage(error: unknown): string {
  if (error instanceof DatabaseLockedError) {
    return "Database is locked by another program — most likely an external SQLite tool (for example the sqlite3 CLI or DB Browser) has this book file open. Close it, then try again.";
  }
  if (error instanceof GnucashMappingConflictError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

const XML_LINKED_NOTE =
  "XML book linked — use Full import. Account mapping and Import need a sqlite3 book.";

type OverlapChoice = "link" | "import";

function toCurrency(amountCents: number): string {
  const formatted = formatCentsDecimal(amountCents);
  if (formatted.startsWith("-")) {
    return `-$${formatted.slice(1)}`;
  }
  return `$${formatted}`;
}

function defaultYearDateWindow(): { from: string; to: string } {
  const year = new Date().getFullYear();
  const today = new Date().toISOString().slice(0, 10);
  return { from: `${year}-01-01`, to: today };
}

function probeBlockingMessage(probe: GnucashBookProbe): string {
  switch (probe.status) {
    case "missing":
      return "The linked GnuCash book file could not be found. It may have been moved or deleted.";
    case "xml":
      return "The linked file is a GnuCash XML book. Use Full import, or open it in GnuCash, choose File → Save As, save as sqlite3, and link that file for mapping or import.";
    case "unknown-schema":
      return `The linked GnuCash book uses an unsupported schema (${probe.detail}). Re-save the book in GnuCash with GnuCash-Resave ${SUPPORTED_GNUCASH_RESAVE}.`;
    case "unreadable":
      return probe.detail.length > 0
        ? `The linked GnuCash book could not be read: ${probe.detail}`
        : "The linked GnuCash book could not be read.";
    default:
      return "The linked GnuCash book is not usable.";
  }
}

function formatDiffValue(field: string, value: string | number | null): string {
  if (value === null) return "—";
  if (field === "amount_cents" && typeof value === "number") {
    return toCurrency(value);
  }
  return String(value);
}

interface AccountTreeNode {
  account: GnucashAccount;
  children: AccountTreeNode[];
}

function buildAccountTree(allAccounts: GnucashAccount[]): AccountTreeNode[] {
  // The ROOT account is bookkeeping, never a row; its children render at the top level.
  const accounts = allAccounts.filter((account) => account.account_type !== "ROOT");
  const knownGuids = new Set(accounts.map((account) => account.guid));
  const childrenByParent = new Map<string | null, GnucashAccount[]>();
  for (const account of accounts) {
    // Accounts whose parent is absent from the input (e.g. filtered-out ROOT or
    // placeholder parents) become roots so they are never orphaned.
    const parent =
      account.parent_guid !== null && knownGuids.has(account.parent_guid)
        ? account.parent_guid
        : null;
    const siblings = childrenByParent.get(parent) ?? [];
    siblings.push(account);
    childrenByParent.set(parent, siblings);
  }

  function build(parentGuid: string | null): AccountTreeNode[] {
    const siblings = (childrenByParent.get(parentGuid) ?? []).sort((a, b) =>
      a.full_path.localeCompare(b.full_path),
    );
    return siblings.map((account) => ({
      account,
      children: build(account.guid),
    }));
  }

  return build(null);
}

function normalizeName(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim().toLowerCase();
}

const LINK_CHANGE_WARNING =
  "Changing this link means a later Full import may create a second account for it.";
const LINK_CHANGE_WARNING_ORPHAN = `${LINK_CHANGE_WARNING} This can't be undone here.`;

function eligibleImportAccounts(accounts: GnucashAccount[]): GnucashAccount[] {
  return accounts.filter(
    (account) => !account.placeholder && ACCOUNT_ELIGIBLE_TYPES.has(account.account_type),
  );
}

function isTabBlocked(
  tab: GnuCashTab,
  bookPath: string | null,
  probe: GnucashBookProbe | null,
  probing: boolean,
): boolean {
  if (tab === "link") return false;
  if (bookPath === null) return true;
  if (probing || probe === null) return true;
  return probe.status !== "ok";
}

function tabBlockingReason(
  bookPath: string | null,
  probe: GnucashBookProbe | null,
  probing: boolean,
): string {
  if (bookPath === null) {
    return "Link a GnuCash sqlite3 book before using mapping or import.";
  }
  if (probing || probe === null) {
    return "Checking linked GnuCash book…";
  }
  if (probe.status !== "ok") {
    return probeBlockingMessage(probe);
  }
  return "";
}

export function GnuCashPage({ db, repos, pickBookPath }: GnuCashPageProps) {
  const [tab, setTab] = useState<GnuCashTab>("link");
  const [bookState, setBookState] = useState<GnucashBookState | null>(null);
  const [probe, setProbe] = useState<GnucashBookProbe | null>(null);
  const [accountCount, setAccountCount] = useState<number | null>(null);
  const [linkLoading, setLinkLoading] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [linkNotice, setLinkNotice] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);

  const [finAccounts, setFinAccounts] = useState<Account[]>([]);
  const [finCategories, setFinCategories] = useState<Category[]>([]);
  const [gnucashAccounts, setGnucashAccounts] = useState<GnucashAccount[]>([]);
  const [mappingLoading, setMappingLoading] = useState(false);
  const [mappingError, setMappingError] = useState<string | null>(null);
  const [mappingActionError, setMappingActionError] = useState<string | null>(null);
  const [mappingBusy, setMappingBusy] = useState(false);
  const [pendingLinkChange, setPendingLinkChange] = useState<{
    key: string;
    run: () => void;
  } | null>(null);

  const [importAccountGuids, setImportAccountGuids] = useState<string[]>([]);
  const [importFrom, setImportFrom] = useState(() => defaultYearDateWindow().from);
  const [importTo, setImportTo] = useState(() => defaultYearDateWindow().to);
  const [importStep, setImportStep] = useState<ImportStep>("setup");
  const [importLoading, setImportLoading] = useState(false);
  const [importCommitting, setImportCommitting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const [importPlan, setImportPlan] = useState<GnucashImportPlan | null>(null);
  const [importList, setImportList] = useState<GnucashTransactionList | null>(null);
  const [approvedNew, setApprovedNew] = useState<Set<string>>(() => new Set());
  const [approvedUpdates, setApprovedUpdates] = useState<Set<string>>(() => new Set());
  const [approvedMerges, setApprovedMerges] = useState<Set<string>>(() => new Set());
  const [confirmedPayeeIds, setConfirmedPayeeIds] = useState<Record<string, number>>({});
  const [payees, setPayees] = useState<Payee[]>([]);

  const [fullBook, setFullBook] = useState<GnucashBook | null>(null);
  const [fullPlan, setFullPlan] = useState<FullImportPlan | null>(null);
  const [accountMatches, setAccountMatches] = useState<Record<string, number | "create">>({});
  const [overlapActions, setOverlapActions] = useState<Record<string, OverlapChoice>>({});
  const [fullLoading, setFullLoading] = useState(false);
  const [fullCommitting, setFullCommitting] = useState(false);
  const [fullConfirming, setFullConfirming] = useState(false);
  const [fullError, setFullError] = useState<string | null>(null);
  const [fullResult, setFullResult] = useState<string | null>(null);
  const confirmPanelRef = useRef<HTMLElement | null>(null);
  const resultRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    const el = confirmPanelRef.current;
    if (fullConfirming && el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [fullConfirming]);

  useEffect(() => {
    const el = resultRef.current;
    if (fullResult !== null && el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [fullResult]);

  const bookPath = bookState?.bookPath ?? null;
  const blocked = isTabBlocked(tab, bookPath, probe, probing);
  const blockingReason = tabBlockingReason(bookPath, probe, probing);

  const refreshProbe = useCallback(async (path: string) => {
    setProbing(true);
    setLinkError(null);
    try {
      const nextProbe = await gnucashProbeBook(path);
      setProbe(nextProbe);
      if (nextProbe.status === "ok") {
        const accounts = await gnucashListAccounts(path);
        setAccountCount(accounts.length);
        setGnucashAccounts(accounts);
      } else {
        setAccountCount(null);
      }
    } catch (error) {
      setProbe(null);
      setAccountCount(null);
      setLinkError(toUiErrorMessage(error));
    } finally {
      setProbing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLinkLoading(true);
      try {
        const state = await loadGnucashBookState();
        if (cancelled) return;
        setBookState(state);
        setImportAccountGuids(state.importAccountGuids);
        if (state.bookPath !== null) {
          await refreshProbe(state.bookPath);
        }
      } catch (error) {
        if (!cancelled) setLinkError(toUiErrorMessage(error));
      } finally {
        if (!cancelled) setLinkLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshProbe]);

  function handleTabChange(nextTab: GnuCashTab) {
    setTab(nextTab);
    const nextBlocked = isTabBlocked(nextTab, bookPath, probe, probing);
    if (nextTab === "mapping" && !nextBlocked) {
      void loadMappingData();
    }
  }
  const loadMappingData = useCallback(async () => {
    if (bookPath === null || probe?.status !== "ok") return;
    setMappingLoading(true);
    setMappingError(null);
    try {
      const [accounts, categories, gcAccounts, allPayees] = await Promise.all([
        repos.accounts.list({ includeArchived: true }),
        repos.categories.list({ includeArchived: true }),
        gnucashListAccounts(bookPath),
        repos.payees.list({ includeArchived: true }),
      ]);
      setFinAccounts(accounts);
      setFinCategories(categories);
      setGnucashAccounts(gcAccounts);
      setPayees(allPayees);
    } catch (error) {
      setMappingError(toUiErrorMessage(error));
    } finally {
      setMappingLoading(false);
    }
  }, [bookPath, probe?.status, repos]);

  const accountSuggestions = useMemo(
    () => suggestAccountMappings(finAccounts, gnucashAccounts),
    [finAccounts, gnucashAccounts],
  );

  const categorySuggestions = useMemo(
    () => suggestCategoryMappings(finCategories, gnucashAccounts),
    [finCategories, gnucashAccounts],
  );

  const mappingWarnings = useMemo(
    () => mappingStatus(finAccounts, finCategories, gnucashAccounts),
    [finAccounts, finCategories, gnucashAccounts],
  );

  const importTree = useMemo(
    () => buildAccountTree(eligibleImportAccounts(gnucashAccounts)),
    [gnucashAccounts],
  );

  async function chooseBook() {
    setLinkError(null);
    setLinkNotice(null);
    setLinkLoading(true);
    try {
      const chosenPath =
        pickBookPath !== undefined
          ? await pickBookPath()
          : ((await open({
              multiple: false,
              directory: false,
              title: "Choose GnuCash book",
              filters: [{ name: "GnuCash book", extensions: ["gnucash", "sqlite", "db", "sql"] }],
            })) as string | null);

      if (!chosenPath) {
        return;
      }

      const nextProbe = await gnucashProbeBook(chosenPath);
      if (nextProbe.status === "xml") {
        const state = await updateGnucashBookState({ bookPath: chosenPath });
        setBookState(state);
        setProbe(nextProbe);
        setAccountCount(null);
        resetFullImport();
      } else if (nextProbe.status === "ok") {
        const state = await updateGnucashBookState({ bookPath: chosenPath });
        setBookState(state);
        setProbe(nextProbe);
        const accounts = await gnucashListAccounts(chosenPath);
        setAccountCount(accounts.length);
        setGnucashAccounts(accounts);
        resetFullImport();
        setLinkNotice("GnuCash book linked successfully.");
      } else if (nextProbe.status === "unknown-schema") {
        setLinkError(
          `Unsupported GnuCash schema (${nextProbe.detail}). Re-save the book in GnuCash with GnuCash-Resave ${SUPPORTED_GNUCASH_RESAVE}, then try again.`,
        );
      } else if (nextProbe.status === "unreadable") {
        setLinkError(
          nextProbe.detail.length > 0
            ? `Could not read the selected file: ${nextProbe.detail}`
            : "Could not read the selected file.",
        );
      } else {
        setLinkError("The selected GnuCash book file could not be found.");
      }
    } catch (error) {
      setLinkError(toUiErrorMessage(error));
    } finally {
      setLinkLoading(false);
    }
  }

  function resetFullImport() {
    setFullBook(null);
    setFullPlan(null);
    setAccountMatches({});
    setOverlapActions({});
    setFullConfirming(false);
    setFullError(null);
    setFullResult(null);
  }

  async function loadFullBook() {
    if (bookPath === null) return;
    setFullError(null);
    setFullResult(null);
    setFullConfirming(false);
    setFullLoading(true);
    try {
      const book = await gnucashReadBook(bookPath);
      const plan = await planFullGnucashImport(repos, book);
      setFullBook(book);
      setFullPlan(plan);
      setAccountMatches({});
      setOverlapActions({});
    } catch (error) {
      setFullError(toUiErrorMessage(error));
    } finally {
      setFullLoading(false);
    }
  }

  async function changeAccountMatch(guid: string, choice: number | "create") {
    if (fullBook === null) return;
    const next = { ...accountMatches, [guid]: choice };
    setFullError(null);
    setFullLoading(true);
    try {
      const plan = await planFullGnucashImport(repos, fullBook, { accountMatches: next });
      setAccountMatches(next);
      setFullPlan(plan);
    } catch (error) {
      setFullError(toUiErrorMessage(error));
    } finally {
      setFullLoading(false);
    }
  }

  async function runFullCommit() {
    if (fullBook === null) return;
    setFullConfirming(false);
    setFullError(null);
    setFullResult(null);
    setFullCommitting(true);
    try {
      try {
        const settings = await loadSettings();
        await backupNow(settings.backups.retention);
      } catch (error) {
        setFullError(`Backup failed — nothing was imported: ${toUiErrorMessage(error)}`);
        return;
      }
      const result = await commitFullGnucashImport(
        repos,
        fullBook,
        { overlapActions },
        { accountMatches },
      );
      setFullResult(
        `Imported ${result.transactions_inserted} transactions, created ${result.accounts_created} accounts and ${result.payees_created} payees, matched ${result.accounts_linked} existing accounts, linked ${result.links_created} existing payments.`,
      );
      setAccountMatches({});
      setOverlapActions({});
      setFullPlan(await planFullGnucashImport(repos, fullBook));
    } catch (error) {
      setFullError(toUiErrorMessage(error));
    } finally {
      setFullCommitting(false);
    }
  }

  function renderFullImportTab(): ReactNode {
    if (bookPath === null) {
      return <p className="muted">Link a GnuCash book first.</p>;
    }
    const busy = fullLoading || fullCommitting;
    const plan = fullPlan;
    const pathByGuid = new Map(plan?.accounts.map((a) => [a.guid, a.full_path]) ?? []);
    const count = (action: string) => plan?.accounts.filter((a) => a.action === action).length ?? 0;
    const created = plan?.accounts.filter((a) => a.action === "create") ?? [];
    const mapped = plan?.accounts.filter((a) => a.action === "map") ?? [];
    const matchRows =
      plan?.accounts.filter((a) => a.match !== null || a.match_candidates.length > 0) ?? [];
    const summary = plan === null ? null : summarizeFullImport(plan, { overlapActions });
    const payeesToCreate = summary?.payees_to_create ?? [];
    const nothingToImport = summary?.nothing_to_write === true;

    return (
      <>
        <p className="muted">
          Read the whole linked book, review what will be created, then back up and import.
        </p>
        <p className="muted">{`Book: ${bookPath}`}</p>
        <div className="import-actions">
          <button
            type="button"
            className="primary"
            disabled={busy}
            onClick={() => void loadFullBook()}
          >
            {fullLoading && plan === null ? "Loading book…" : "Load book"}
          </button>
        </div>
        {fullError !== null && (
          <p className="error" role="alert">
            {fullError}
          </p>
        )}
        {fullResult !== null && (
          <p className="status" ref={resultRef}>
            {fullResult}
          </p>
        )}
        {plan !== null && (
          <>
            <section className="import-panel">
              <h2>Preview</h2>
              <p>
                {`Accounts: ${count("create")} to create, ${count("reuse")} reuse, ${count("match")} matched, ${count("map")} map to fin-app system accounts, ${count("skip")} skip`}
              </p>
              <p>{`Payees to create: ${payeesToCreate.length}`}</p>
              {nothingToImport && <p>Nothing to import — this book is already up to date.</p>}
              <p>
                {`Transactions: ${plan.new.length} new, ${plan.already_imported.length} already imported, ${plan.overlaps.length} overlaps, ${plan.not_imported.length} not imported`}
              </p>
            </section>

            {created.length > 0 && (
              <section className="import-panel">
                <h2>Accounts to create</h2>
                <ul>
                  {created.map((account) => {
                    const flags: string[] = [];
                    if (account.reparented) flags.push(`re-parented under ${account.parent_label}`);
                    if (account.archived) flags.push("archived");
                    if (account.placeholder) flags.push("placeholder");
                    if (account.reason === "placeholder has splits") {
                      flags.push("placeholder (may change if its only transactions are linked)");
                    }
                    const parent =
                      account.parent_guid === null
                        ? "top level"
                        : (pathByGuid.get(account.parent_guid) ?? "top level");
                    return (
                      <li key={`full-create-${account.guid}`}>
                        {`${account.full_path} — parent: ${parent}${flags.length > 0 ? ` [${flags.join(", ")}]` : ""}`}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            {matchRows.length > 0 && (
              <section className="import-panel">
                <h2>Match accounts</h2>
                <table className="import-table">
                  <thead>
                    <tr>
                      <th>GnuCash account</th>
                      <th>fin-app account</th>
                      <th>Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {matchRows.map((account) => {
                      const leaf = normalizeName(account.full_path.split(":").pop() ?? "");
                      const duplicate =
                        account.match === null
                          ? account.match_candidates.find(
                              (candidate) =>
                                !candidate.archived && normalizeName(candidate.name) === leaf,
                            )
                          : undefined;
                      const archivedLookalike =
                        account.match === null
                          ? account.match_candidates.find(
                              (candidate) =>
                                candidate.archived &&
                                (normalizeName(candidate.name) === leaf ||
                                  (candidate.last4 !== null &&
                                    /^\d{4}$/.test(candidate.last4) &&
                                    account.full_path
                                      .split(":")
                                      .pop()
                                      ?.includes(candidate.last4) === true)),
                            )
                          : undefined;
                      return (
                        <tr key={`full-match-${account.guid}`}>
                          <td>{account.full_path}</td>
                          <td>
                            <select
                              aria-label={`Match for ${account.full_path}`}
                              disabled={busy}
                              value={
                                account.match !== null ? String(account.match.account_id) : "create"
                              }
                              onChange={(event) => {
                                const value = event.currentTarget.value;
                                void changeAccountMatch(
                                  account.guid,
                                  value === "create" ? "create" : Number.parseInt(value, 10),
                                );
                              }}
                            >
                              {account.match_candidates.map((candidate) => (
                                <option
                                  key={candidate.account_id}
                                  value={String(candidate.account_id)}
                                >
                                  {candidate.archived
                                    ? `${candidate.name} (archived)`
                                    : candidate.name}
                                </option>
                              ))}
                              <option value="create">Create new</option>
                            </select>
                          </td>
                          <td>
                            {account.match !== null ? account.match.reason : ""}
                            {duplicate !== undefined && (
                              <p className="error">
                                {`fin-app already has an account named “${duplicate.name}” — Create new adds a second one.`}
                              </p>
                            )}
                            {archivedLookalike !== undefined && (
                              <p className="error">
                                {`An archived fin-app account “${archivedLookalike.name}” exists — its payments won't be checked for duplicates unless you choose it above.`}
                              </p>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </section>
            )}

            {mapped.length > 0 && (
              <section className="import-panel">
                <h2>Mapped accounts</h2>
                <ul>
                  {mapped.map((account) => (
                    <li key={`full-map-${account.guid}`}>
                      {`${account.full_path} — ${account.reason ?? "maps to a fin-app system account"}`}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {payeesToCreate.length > 0 && (
              <section className="import-panel">
                <h2>Payees to create</h2>
                <ul>
                  {payeesToCreate.map((name) => (
                    <li key={`full-payee-${name}`}>{name}</li>
                  ))}
                </ul>
              </section>
            )}

            {plan.overlaps.length > 0 && (
              <section className="import-panel">
                <h2>Overlaps</h2>
                <table className="import-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Amount</th>
                      <th>Existing</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {plan.overlaps.map((overlap) => (
                      <tr key={`full-overlap-${overlap.txn.txn_guid}`}>
                        <td>{overlap.txn.date}</td>
                        <td>{toCurrency(overlap.amount_cents)}</td>
                        <td>{`${overlap.existing_source} on ${overlap.existing_date}`}</td>
                        <td>
                          <select
                            aria-label={`Overlap action for ${overlap.txn.txn_guid}`}
                            disabled={busy}
                            value={overlapActions[overlap.txn.txn_guid] ?? "link"}
                            onChange={(event) => {
                              const value = event.currentTarget.value as OverlapChoice;
                              setOverlapActions((current) => ({
                                ...current,
                                [overlap.txn.txn_guid]: value,
                              }));
                            }}
                          >
                            <option value="link">Link to existing</option>
                            <option value="import">Import as new</option>
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            {plan.not_imported.length > 0 && (
              <section className="import-panel">
                <h2>Not imported</h2>
                <ul>
                  {plan.not_imported.map((item, index) => (
                    <li key={`full-skip-${item.kind}-${item.guid ?? index}-${index}`}>
                      {`${item.kind}: ${item.label} — ${item.reason}`}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <div className="import-actions">
              <button
                type="button"
                className="primary"
                disabled={busy || fullConfirming || nothingToImport}
                onClick={() => setFullConfirming(true)}
              >
                Back up and import
              </button>
            </div>
            {fullConfirming && (
              <section className="import-panel" ref={confirmPanelRef}>
                <p>This backs up your fin-app book, then imports the reviewed items. Continue?</p>
                <div className="import-actions">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy}
                    onClick={() => void runFullCommit()}
                  >
                    Confirm
                  </button>
                  <button type="button" disabled={busy} onClick={() => setFullConfirming(false)}>
                    Cancel
                  </button>
                </div>
              </section>
            )}
          </>
        )}
      </>
    );
  }

  function handleRelink() {
    setTab("link");
    void chooseBook();
  }

  async function handleApplyAccountMapping(accountId: number, guid: string) {
    setMappingActionError(null);
    setMappingBusy(true);
    try {
      await applyAccountMapping(repos, accountId, guid);
      await loadMappingData();
    } catch (error) {
      setMappingActionError(toUiErrorMessage(error));
    } finally {
      setMappingBusy(false);
    }
  }

  async function handleApplyCategoryMapping(categoryId: number, guid: string) {
    setMappingActionError(null);
    setMappingBusy(true);
    try {
      await applyCategoryMapping(repos, categoryId, guid);
      await loadMappingData();
    } catch (error) {
      setMappingActionError(toUiErrorMessage(error));
    } finally {
      setMappingBusy(false);
    }
  }

  async function handleClearMapping(kind: "account" | "category", id: number) {
    setMappingActionError(null);
    setMappingBusy(true);
    try {
      await clearMapping(repos, kind, id);
      await loadMappingData();
    } catch (error) {
      setMappingActionError(toUiErrorMessage(error));
    } finally {
      setMappingBusy(false);
    }
  }

  async function persistImportSelection(nextGuids: string[]) {
    setImportAccountGuids(nextGuids);
    try {
      const state = await updateGnucashBookState({ importAccountGuids: nextGuids });
      setBookState(state);
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    }
  }

  function toggleImportAccount(guid: string, checked: boolean) {
    const next = checked
      ? [...importAccountGuids, guid]
      : importAccountGuids.filter((value) => value !== guid);
    void persistImportSelection(next);
  }

  async function planImport() {
    if (bookPath === null) return;
    setImportError(null);
    setImportStatus(null);
    setImportLoading(true);
    try {
      const [list, allPayees] = await Promise.all([
        gnucashListTransactions(bookPath, importAccountGuids, importFrom, importTo),
        repos.payees.list({ includeArchived: true }),
      ]);
      const plan = await planGnucashImport(repos, list, { accountGuids: importAccountGuids });
      setImportList(list);
      setImportPlan(plan);
      setPayees(allPayees);
      setApprovedNew(new Set());
      setApprovedUpdates(new Set());
      setApprovedMerges(new Set());
      setConfirmedPayeeIds({});
      setImportStep("review");
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    } finally {
      setImportLoading(false);
    }
  }

  async function confirmCreatePayee(txnGuid: string, name: string) {
    setImportError(null);
    setImportCommitting(true);
    try {
      const created = await repos.payees.insert({ name });
      setConfirmedPayeeIds((current) => ({ ...current, [txnGuid]: created.id }));
      setPayees((current) => [...current, created]);
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    } finally {
      setImportCommitting(false);
    }
  }

  async function commitImport() {
    if (!importPlan || !importList) return;
    setImportError(null);
    setImportCommitting(true);
    try {
      const result = await commitGnucashImport(db, repos, {
        approvedNewTxnGuids: [...approvedNew],
        approvedUpdateTxnGuids: [...approvedUpdates],
        approvedMergeTxnGuids: [...approvedMerges],
        confirmedPayeeIds,
        list: importList,
        options: { accountGuids: importAccountGuids },
      });

      const unreadableCount = importPlan.unreadable.length;
      const updatedCount = approvedUpdates.size;
      const parts = [
        `${result.inserted} inserted`,
        `${result.merged} merged`,
        `${result.skipped} skipped`,
      ];
      if (updatedCount > 0) {
        parts.push(`${updatedCount} payment(s) updated`);
      }
      if (unreadableCount > 0) {
        parts.push(`${unreadableCount} unreadable (not imported)`);
      }
      setImportStatus(`Import complete: ${parts.join(", ")}.`);
      await updateGnucashBookState({ lastImportAt: new Date().toISOString() });
      setImportStep("done");
    } catch (error) {
      setImportError(toUiErrorMessage(error));
    } finally {
      setImportCommitting(false);
    }
  }

  function renderAccountTreeNodes(
    nodes: AccountTreeNode[],
    depth = 0,
    selectable = false,
  ): ReactNode {
    return nodes.map((node) => {
      const { account } = node;
      const isEligible = !account.placeholder && ACCOUNT_ELIGIBLE_TYPES.has(account.account_type);
      return (
        <div key={account.guid} style={{ marginLeft: `${depth * 1.25}rem` }}>
          {selectable && isEligible ? (
            <label>
              <input
                type="checkbox"
                checked={importAccountGuids.includes(account.guid)}
                onChange={(event) => toggleImportAccount(account.guid, event.currentTarget.checked)}
              />{" "}
              {account.full_path}
            </label>
          ) : (
            <span className={isEligible ? undefined : "muted"}>{account.full_path}</span>
          )}
          {node.children.length > 0
            ? renderAccountTreeNodes(node.children, depth + 1, selectable)
            : null}
        </div>
      );
    });
  }

  function renderDiffs(diffs: GnucashImportFieldDiff[]): ReactNode {
    return (
      <ul>
        {diffs.map((diff) => (
          <li key={`${diff.field}-${String(diff.existing)}-${String(diff.incoming)}`}>
            {diff.field}: {formatDiffValue(diff.field, diff.existing)} →{" "}
            {formatDiffValue(diff.field, diff.incoming)}
          </li>
        ))}
      </ul>
    );
  }

  function renderBlockingPanel(): ReactNode {
    return (
      <div className="import-panel">
        <p className="error">{blockingReason}</p>
        <button type="button" className="primary" onClick={() => handleRelink()}>
          Re-link book
        </button>
      </div>
    );
  }

  function renderLinkTab(): ReactNode {
    return (
      <>
        <p className="muted">
          Link a GnuCash book. Mapping and import need a sqlite3 book; XML books can use Full
          import.
        </p>
        <div className="import-actions">
          <button
            type="button"
            className="primary"
            disabled={linkLoading || probing}
            onClick={() => void chooseBook()}
          >
            {linkLoading ? "Working…" : "Choose / re-link book"}
          </button>
        </div>
        {linkError !== null && <p className="error">{linkError}</p>}
        {linkNotice !== null && <p className="status">{linkNotice}</p>}
        {probing && <p className="muted">Probing linked book…</p>}
        {bookPath !== null && probe?.status === "ok" && (
          <section className="import-panel">
            <h2>Linked book</h2>
            <p>
              <strong>Path:</strong> {bookPath}
            </p>
            <p>
              <strong>Schema version:</strong> {probe.schemaVersion}
            </p>
            <p>
              <strong>Accounts:</strong> {accountCount ?? "—"}
            </p>
            {bookState?.lastImportAt !== null && bookState?.lastImportAt !== undefined && (
              <p className="muted">Last import: {bookState.lastImportAt}</p>
            )}
          </section>
        )}
        {bookPath !== null && probe !== null && probe.status === "xml" && (
          <section className="import-panel">
            <p>
              <strong>Path:</strong> {bookPath}
            </p>
            <p className="status">{XML_LINKED_NOTE}</p>
          </section>
        )}
        {bookPath !== null && probe !== null && probe.status !== "ok" && probe.status !== "xml" && (
          <section className="import-panel">
            <p className="error">{probeBlockingMessage(probe)}</p>
          </section>
        )}
      </>
    );
  }

  function requestLinkChange(key: string, currentGuid: string | null, run: () => void): void {
    if (currentGuid === null) {
      run();
    } else {
      setPendingLinkChange({ key, run });
    }
  }

  function renderLinkCells(
    kind: "account" | "category",
    entity: { id: number; gnucash_guid: string | null },
    targets: GnucashAccount[],
  ): ReactNode {
    const key = `${kind}-${entity.id}`;
    const current = entity.gnucash_guid;
    const orphanLink = current !== null && !targets.some((target) => target.guid === current);
    const linkedLabel = gnucashAccounts.find((account) => account.guid === current)?.full_path;
    const apply = (guid: string) =>
      kind === "account"
        ? handleApplyAccountMapping(entity.id, guid)
        : handleApplyCategoryMapping(entity.id, guid);
    return (
      <>
        <td>
          <select
            value={current ?? ""}
            onChange={(event) => {
              const guid = event.currentTarget.value;
              requestLinkChange(key, current, () => {
                if (guid.length === 0) {
                  void handleClearMapping(kind, entity.id);
                } else {
                  void apply(guid);
                }
              });
            }}
            disabled={mappingBusy}
          >
            <option value="">— unmapped —</option>
            {orphanLink && <option value={current}>{`${linkedLabel ?? current} (linked)`}</option>}
            {targets.map((target) => (
              <option key={target.guid} value={target.guid}>
                {target.full_path}
              </option>
            ))}
          </select>
        </td>
        <td>
          {current !== null && (
            <button
              type="button"
              disabled={mappingBusy}
              onClick={() =>
                requestLinkChange(key, current, () => void handleClearMapping(kind, entity.id))
              }
            >
              Clear
            </button>
          )}
          {pendingLinkChange?.key === key && (
            <div role="group" aria-label="Confirm link change">
              <p className="error">
                {orphanLink ? LINK_CHANGE_WARNING_ORPHAN : LINK_CHANGE_WARNING}
              </p>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  const { run } = pendingLinkChange;
                  setPendingLinkChange(null);
                  run();
                }}
              >
                Continue
              </button>{" "}
              <button type="button" onClick={() => setPendingLinkChange(null)}>
                Cancel
              </button>
            </div>
          )}
        </td>
      </>
    );
  }

  function renderMappingTab(): ReactNode {
    if (blocked) return renderBlockingPanel();
    if (mappingLoading) return <p className="muted">Loading mappings…</p>;
    if (mappingError !== null) return <p className="error">{mappingError}</p>;

    const accountTargets = mappingAccountTargets(gnucashAccounts).sort((a, b) =>
      a.full_path.localeCompare(b.full_path),
    );
    const categoryTargets = mappingCategoryTargets(gnucashAccounts).sort((a, b) =>
      a.full_path.localeCompare(b.full_path),
    );

    return (
      <>
        {mappingActionError !== null && <p className="error">{mappingActionError}</p>}
        {(mappingWarnings.unmappedFinAccounts.length > 0 ||
          mappingWarnings.unmappedCategories.length > 0 ||
          mappingWarnings.unmappedGnucashAccounts.length > 0) && (
          <section className="import-panel">
            <h2>Unmapped warnings</h2>
            {mappingWarnings.unmappedFinAccounts.length > 0 && (
              <p>
                Unmapped fin-app accounts:{" "}
                {mappingWarnings.unmappedFinAccounts.map((account) => account.name).join(", ")}
              </p>
            )}
            {mappingWarnings.unmappedCategories.length > 0 && (
              <p>
                Unmapped categories:{" "}
                {mappingWarnings.unmappedCategories.map((category) => category.name).join(", ")}
              </p>
            )}
            {mappingWarnings.unmappedGnucashAccounts.length > 0 && (
              <p>
                Unmapped GnuCash accounts:{" "}
                {mappingWarnings.unmappedGnucashAccounts
                  .map((account) => account.full_path)
                  .join(", ")}
              </p>
            )}
          </section>
        )}

        {accountSuggestions.length > 0 && (
          <section className="import-panel">
            <h2>Account suggestions</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Fin account</th>
                  <th>GnuCash account</th>
                  <th>Reason</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {accountSuggestions.map((suggestion) => {
                  const finAccount = finAccounts.find(
                    (account) => account.id === suggestion.finEntityId,
                  );
                  const gcAccount = accountTargets.find(
                    (account) => account.guid === suggestion.gnucashGuid,
                  );
                  return (
                    <tr key={`account-suggestion-${suggestion.finEntityId}`}>
                      <td>{finAccount?.name ?? suggestion.finEntityId}</td>
                      <td>{gcAccount?.full_path ?? suggestion.gnucashGuid}</td>
                      <td>{suggestion.reason}</td>
                      <td>
                        <button
                          type="button"
                          disabled={mappingBusy}
                          onClick={() =>
                            void handleApplyAccountMapping(
                              suggestion.finEntityId,
                              suggestion.gnucashGuid,
                            )
                          }
                        >
                          Apply
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}

        <section className="import-panel">
          <h2>Fin-app accounts</h2>
          <table className="import-table">
            <thead>
              <tr>
                <th>Account</th>
                <th>Mapped GnuCash account</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {finAccounts.map((account) => (
                <tr key={`fin-account-${account.id}`}>
                  <td>{account.name}</td>
                  {renderLinkCells("account", account, accountTargets)}
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        {categorySuggestions.length > 0 && (
          <section className="import-panel">
            <h2>Category suggestions</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Category</th>
                  <th>GnuCash expense</th>
                  <th>Reason</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {categorySuggestions.map((suggestion) => {
                  const category = finCategories.find(
                    (entry) => entry.id === suggestion.finEntityId,
                  );
                  const gcAccount = categoryTargets.find(
                    (account) => account.guid === suggestion.gnucashGuid,
                  );
                  return (
                    <tr key={`category-suggestion-${suggestion.finEntityId}`}>
                      <td>{category?.name ?? suggestion.finEntityId}</td>
                      <td>{gcAccount?.full_path ?? suggestion.gnucashGuid}</td>
                      <td>{suggestion.reason}</td>
                      <td>
                        <button
                          type="button"
                          disabled={mappingBusy}
                          onClick={() =>
                            void handleApplyCategoryMapping(
                              suggestion.finEntityId,
                              suggestion.gnucashGuid,
                            )
                          }
                        >
                          Apply
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        )}

        <section className="import-panel">
          <h2>Categories</h2>
          <table className="import-table">
            <thead>
              <tr>
                <th>Category</th>
                <th>Mapped GnuCash expense</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {finCategories.map((category) => (
                <tr key={`fin-category-${category.id}`}>
                  <td>{category.name}</td>
                  {renderLinkCells("category", category, categoryTargets)}
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="import-panel">
          <h2>GnuCash account tree</h2>
          {renderAccountTreeNodes(buildAccountTree(gnucashAccounts))}
        </section>
      </>
    );
  }

  function renderImportTab(): ReactNode {
    if (blocked) return renderBlockingPanel();

    if (importStep === "setup") {
      return (
        <>
          <p className="muted">Select GnuCash accounts and a date window, then plan the import.</p>
          <div className="reports-filters">
            <label className="field">
              From
              <input
                aria-label="Import from date"
                type="date"
                value={importFrom}
                onChange={(event) => setImportFrom(event.currentTarget.value)}
              />
            </label>
            <label className="field">
              To
              <input
                aria-label="Import to date"
                type="date"
                value={importTo}
                onChange={(event) => setImportTo(event.currentTarget.value)}
              />
            </label>
          </div>
          <section className="import-panel">
            <h2>Import accounts</h2>
            {importTree.length === 0 ? (
              <p className="muted">No eligible GnuCash accounts loaded.</p>
            ) : (
              renderAccountTreeNodes(importTree, 0, true)
            )}
          </section>
          <div className="import-actions">
            <button
              type="button"
              className="primary"
              disabled={importLoading || importAccountGuids.length === 0}
              onClick={() => void planImport()}
            >
              {importLoading ? "Planning import…" : "Plan import"}
            </button>
          </div>
          {importError !== null && <p className="error">{importError}</p>}
        </>
      );
    }

    if (!importPlan) {
      return <p className="muted">No import plan loaded.</p>;
    }

    const payeeChoicesNeeded = importPlan.new.filter(
      (row) =>
        row.payeeCreateSuggestion !== undefined && confirmedPayeeIds[row.txnGuid] === undefined,
    );

    return (
      <>
        {importError !== null && <p className="error">{importError}</p>}
        {importStatus !== null && <p className="status">{importStatus}</p>}

        {importPlan.new.length > 0 && (
          <section className="import-panel">
            <h2>New ({importPlan.new.length})</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Approve</th>
                  <th>Date</th>
                  <th>Amount</th>
                  <th>Memo</th>
                  <th>Payee</th>
                </tr>
              </thead>
              <tbody>
                {importPlan.new.map((row) => (
                  <tr key={`import-new-${row.txnGuid}`}>
                    <td>
                      <input
                        type="checkbox"
                        checked={approvedNew.has(row.txnGuid)}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked;
                          setApprovedNew((current) => {
                            const next = new Set(current);
                            if (checked) next.add(row.txnGuid);
                            else next.delete(row.txnGuid);
                            return next;
                          });
                        }}
                      />
                    </td>
                    <td>{row.date}</td>
                    <td>{toCurrency(row.amount_cents)}</td>
                    <td>{row.memo}</td>
                    <td>
                      {row.payeeCreateSuggestion !== undefined ? (
                        <>
                          <span>Suggested: {row.payeeCreateSuggestion}</span>
                          <div className="import-actions">
                            <button
                              type="button"
                              disabled={importCommitting}
                              onClick={() =>
                                void confirmCreatePayee(row.txnGuid, row.payeeCreateSuggestion!)
                              }
                            >
                              Create payee
                            </button>
                            <select
                              value={confirmedPayeeIds[row.txnGuid]?.toString() ?? ""}
                              onChange={(event) => {
                                const id = Number.parseInt(event.currentTarget.value, 10);
                                if (Number.isInteger(id)) {
                                  setConfirmedPayeeIds((current) => ({
                                    ...current,
                                    [row.txnGuid]: id,
                                  }));
                                }
                              }}
                            >
                              <option value="">Use existing payee…</option>
                              {payees.map((payee) => (
                                <option key={payee.id} value={String(payee.id)}>
                                  {payee.name}
                                </option>
                              ))}
                            </select>
                          </div>
                        </>
                      ) : (
                        <span className="muted">Existing payee</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {importPlan.updated.length > 0 && (
          <section className="import-panel">
            <h2>Updated ({importPlan.updated.length})</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Decision</th>
                  <th>Payment</th>
                  <th>Changes</th>
                </tr>
              </thead>
              <tbody>
                {importPlan.updated.map((row) => (
                  <tr key={`import-updated-${row.txnGuid}`}>
                    <td>
                      <button
                        type="button"
                        className={approvedUpdates.has(row.txnGuid) ? "primary" : undefined}
                        onClick={() =>
                          setApprovedUpdates((current) => new Set(current).add(row.txnGuid))
                        }
                      >
                        Approve
                      </button>{" "}
                      <button
                        type="button"
                        onClick={() =>
                          setApprovedUpdates((current) => {
                            const next = new Set(current);
                            next.delete(row.txnGuid);
                            return next;
                          })
                        }
                      >
                        Reject
                      </button>
                    </td>
                    <td>#{row.paymentId}</td>
                    <td>{renderDiffs(row.diffs)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {importPlan.mergeCandidates.length > 0 && (
          <section className="import-panel">
            <h2>Merge candidates ({importPlan.mergeCandidates.length})</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Decision</th>
                  <th>Payment</th>
                  <th>Txn GUID</th>
                </tr>
              </thead>
              <tbody>
                {importPlan.mergeCandidates.map((row) => (
                  <tr key={`import-merge-${row.txnGuid}`}>
                    <td>
                      <button
                        type="button"
                        className={approvedMerges.has(row.txnGuid) ? "primary" : undefined}
                        onClick={() =>
                          setApprovedMerges((current) => new Set(current).add(row.txnGuid))
                        }
                      >
                        Approve
                      </button>{" "}
                      <button
                        type="button"
                        onClick={() =>
                          setApprovedMerges((current) => {
                            const next = new Set(current);
                            next.delete(row.txnGuid);
                            return next;
                          })
                        }
                      >
                        Reject
                      </button>
                    </td>
                    <td>#{row.paymentId}</td>
                    <td>{row.txnGuid}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {importPlan.unmappable.length > 0 && (
          <section className="import-panel">
            <h2>Unmappable ({importPlan.unmappable.length})</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Txn GUID</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {importPlan.unmappable.map((row) => (
                  <tr key={`import-unmappable-${row.txnGuid}`}>
                    <td>{row.txnGuid}</td>
                    <td>{row.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {importPlan.unreadable.length > 0 && (
          <section className="import-panel">
            <h2>Unreadable ({importPlan.unreadable.length})</h2>
            <table className="import-table">
              <thead>
                <tr>
                  <th>Txn GUID</th>
                  <th>Reason</th>
                </tr>
              </thead>
              <tbody>
                {importPlan.unreadable.map((row) => (
                  <tr key={`import-unreadable-${row.error.txn_guid}`}>
                    <td>{row.error.txn_guid}</td>
                    <td>{row.error.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}

        {payeeChoicesNeeded.length > 0 && (
          <p className="error">
            Confirm or select a payee for {payeeChoicesNeeded.length} new row(s) before commit.
          </p>
        )}

        <div className="import-actions">
          <button type="button" disabled={importCommitting} onClick={() => setImportStep("setup")}>
            Back
          </button>
          <button
            type="button"
            className="primary"
            disabled={
              importCommitting ||
              payeeChoicesNeeded.some(
                (row) =>
                  approvedNew.has(row.txnGuid) && confirmedPayeeIds[row.txnGuid] === undefined,
              )
            }
            onClick={() => void commitImport()}
          >
            {importCommitting ? "Committing…" : "Commit import"}
          </button>
        </div>
      </>
    );
  }

  function renderActiveTab(): ReactNode {
    switch (tab) {
      case "link":
        return renderLinkTab();
      case "mapping":
        return renderMappingTab();
      case "import":
        return renderImportTab();
      case "full-import":
        return renderFullImportTab();
    }
  }

  return (
    <section className="page">
      <h1>GnuCash</h1>
      <p className="muted">Link your GnuCash book, map accounts, and import.</p>

      <div className="import-actions" role="tablist" aria-label="GnuCash sections">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className={tab === entry.id ? "primary" : undefined}
            onClick={() => handleTabChange(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {renderActiveTab()}
    </section>
  );
}
