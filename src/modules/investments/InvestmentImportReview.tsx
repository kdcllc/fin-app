/**
 * Investment import review: one screen for brokerage OFX, brokerage CSV and GnuCash investments.
 * Pick (or create) the brokerage account, see securities and lines with their status, settle
 * unknown cost bases and counter accounts, then Import. Nothing is written before Import.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ActionReason,
  Button,
  Card,
  Checkbox,
  DataTable,
  DateInput,
  Field,
  InlineAlert,
  Money,
  Select,
  Spinner,
  TextInput,
  type DataTableColumn,
} from "../../components";
import {
  buildReview,
  commitReview,
  gnucashInvestmentFiles,
  guessInvestmentCsvMapping,
  investmentCsvHeaderSignature,
  loadInvestmentCsvMappingChecked,
  parseCsvTable,
  parseInvestmentOfxByAccount,
  parseInvestmentRows,
  saveInvestmentCsvMapping,
  unresolvedLines,
  type BasisResolution,
  type ImportCommitResult,
  type ImportResolutions,
  type ImportReview,
  type InvestmentCsvMapping,
  type LedgerAccount,
  type ParsedInvestmentFile,
  type ReviewLine,
  type StagedSecurityKind,
} from "../../core";
import { gnucashReadBook } from "../../gnucash-book";
import { HelpLink } from "../../help";
import { readStatementFile } from "../../statement-file";
import { formatCents } from "../../ui-format";
import type { ModuleImporterReviewProps } from "../types";
import { AddBrokerageDialog } from "./AddBrokerageDialog";
import { errorText, listBrokerages, type Brokerage } from "./data";
import { ImportCsvMappingCard } from "./ImportCsvMappingCard";
import {
  accountChoices,
  baseNameOf,
  bookCurrencyOf,
  formatScaled,
  otherAccountNotes,
  parseCentsInput,
  parseQuantityInput,
  sourceKindOf,
  type AccountChoice,
} from "./investment-import-helpers";

const SECURITY_KINDS: StagedSecurityKind[] = ["stock", "etf", "mutual_fund", "other"];

const KIND_WORDS: Record<string, string> = {
  buy: "Buy",
  sell: "Sell",
  dividend: "Dividend",
  reinvested_dividend: "Reinvested dividend",
  interest: "Interest",
  fee: "Fee",
  cash_in: "Cash in",
  cash_out: "Cash out",
  split: "Split",
};

interface CsvState {
  header: string[];
  rows: string[][];
  mapping: InvestmentCsvMapping;
  signature: string;
  usedSaved: boolean;
  /** Set when a saved mapping exists but could not be read (it was ignored). */
  note: string | null;
}

/** One account of the file: a GnuCash brokerage, or one account of a multi-account OFX. */
interface GnucashParent {
  label: string;
  file: ParsedInvestmentFile;
}

/** State that starts over (back to `initial`) whenever `tag` changes, without an effect. */
/** Stable "nothing yet" values: `useTagged` hands back its initial value until the tag matches, so a fresh literal each render would change identity every render. */
const NO_RESOLUTIONS: ImportResolutions = {};
const NO_EDITS: Record<string, { name?: string; kind?: StagedSecurityKind }> = {};

function useTagged<T>(initial: T, tag: unknown): [T, (update: (prev: T) => T) => void] {
  const [held, setHeld] = useState<{ tag: unknown; value: T }>({ tag, value: initial });
  const value = Object.is(held.tag, tag) ? held.value : initial;
  const set = (update: (prev: T) => T): void =>
    setHeld((prev) => ({ tag, value: update(Object.is(prev.tag, tag) ? prev.value : initial) }));
  return [value, set];
}

async function readText(path: string): Promise<string> {
  return new TextDecoder("utf-8").decode(await readStatementFile(path));
}

function chipOf(
  rl: ReviewLine,
  resolutions: ImportResolutions,
  unresolvedKeys: ReadonlySet<string>,
): { text: string; tone: string } {
  const basis = resolutions.basis?.[rl.line.line_key];
  if (
    rl.status === "duplicate" &&
    rl.keepable &&
    resolutions.keepBoth?.[rl.line.line_key] === true
  ) {
    return { text: "Kept as a second transaction", tone: "ready" };
  }
  if (rl.status === "basis_unknown" && basis !== undefined) {
    return basis.kind === "skip"
      ? { text: "Skipped", tone: "skipped" }
      : { text: "Basis set", tone: "ready" };
  }
  switch (rl.status) {
    case "ready":
      return { text: "Ready", tone: "ready" };
    case "duplicate":
      return { text: "Already in your book", tone: "duplicate" };
    case "basis_unknown":
      return { text: "Basis unknown", tone: "attention" };
    case "needs_account":
      return unresolvedKeys.has(rl.line.line_key)
        ? { text: "Needs account", tone: "attention" }
        : { text: "Account set", tone: "ready" };
    case "not_supported":
      return { text: "Not supported", tone: "unsupported" };
  }
}

function AccountSelect({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  label: string;
  value: number | null;
  choices: AccountChoice[];
  disabled: boolean;
  onChange: (id: number | null) => void;
}) {
  return (
    <Field label={label}>
      {(props) => (
        <Select
          {...props}
          value={value === null ? "" : String(value)}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}
        >
          <option value="">Choose an account…</option>
          {choices.map((c) => (
            <option key={c.id} value={String(c.id)}>
              {c.path}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

function BasisRow({
  rl,
  securityName,
  resolution,
  onResolve,
}: {
  rl: ReviewLine;
  securityName: string;
  resolution: BasisResolution | undefined;
  onResolve: (resolution: BasisResolution | null) => void;
}) {
  const [quantity, setQuantity] = useState("");
  const [cost, setCost] = useState("");
  const [date, setDate] = useState(rl.line.date);
  const [error, setError] = useState<string | null>(null);
  const title = `${KIND_WORDS[rl.line.kind] ?? rl.line.kind} of ${securityName} on ${rl.line.date}`;

  if (resolution !== undefined) {
    return (
      <li className="investment-import__basis" aria-label={title}>
        <span>{title}: </span>
        {resolution.kind === "skip" ? (
          <span>skipped, nothing is written for it.</span>
        ) : (
          <span>
            opening position of {formatScaled(resolution.quantity)} shares costing{" "}
            <Money cents={resolution.cost_cents} tone="none" /> on {resolution.date}.
          </span>
        )}{" "}
        <Button size="sm" variant="secondary" onClick={() => onResolve(null)}>
          Change
        </Button>
      </li>
    );
  }

  function use() {
    const q = parseQuantityInput(quantity);
    const c = parseCentsInput(cost);
    if (q === null) return setError("Enter the number of shares you held, more than zero.");
    if (c === null) return setError("Enter the total cost you paid, in dollars.");
    if (date === "") return setError("Enter the date you opened the position.");
    setError(null);
    onResolve({ kind: "opening", date, quantity: q, cost_cents: c });
  }

  return (
    <li className="investment-import__basis" aria-label={title}>
      <p>
        <strong>{title}.</strong> {rl.reason ?? "No earlier purchase is known for these shares."}
      </p>
      <div className="investments-buttons">
        <Field label="Shares you held">
          {(props) => (
            <TextInput
              {...props}
              inputMode="decimal"
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
            />
          )}
        </Field>
        <Field label="Total cost (dollars)">
          {(props) => (
            <TextInput
              {...props}
              inputMode="decimal"
              value={cost}
              onChange={(e) => setCost(e.target.value)}
            />
          )}
        </Field>
        <Field label="Opening date">
          {(props) => <DateInput {...props} value={date} onChange={setDate} />}
        </Field>
      </div>
      {error !== null && (
        <p className="investments-error" role="alert">
          {error}
        </p>
      )}
      <div className="investments-buttons">
        <Button variant="secondary" onClick={use}>
          Use this opening position
        </Button>
        <Button variant="secondary" onClick={() => onResolve({ kind: "skip" })}>
          Skip this line
        </Button>
      </div>
    </li>
  );
}

export function InvestmentImportReview({
  repos,
  paths,
  onStage,
  onDone,
  onOpenPage,
  busy = false,
  onBusyChange,
}: ModuleImporterReviewProps) {
  const path = paths[0] ?? "";
  const source = paths.length === 1 ? sourceKindOf(path) : null;
  const fileName = baseNameOf(path);

  const [failure, setFailure] = useState<{ path: string; message: string } | null>(null);
  const [loadedPath, setLoadedPath] = useState<string | null>(null);
  const loadError = failure !== null && failure.path === path ? failure.message : null;
  const loading = source !== null && loadError === null && loadedPath !== path;
  const [csv, setCsv] = useState<CsvState | null>(null);
  const [parents, setParents] = useState<GnucashParent[] | null>(null);
  const [parentIndex, setParentIndex] = useState(0);
  const [mappingStatus, setMappingStatus] = useState<string | null>(null);

  const [brokerages, setBrokerages] = useState<Brokerage[] | null>(null);
  const [ledgerAccounts, setLedgerAccounts] = useState<LedgerAccount[]>([]);
  /** The brokerage account chosen for each account of the file (key 0 for a CSV or one account). */
  const [accountIds, setAccountIds] = useState<Record<number, number | null>>({});
  /** Accounts of a multi-account file already imported in this session. */
  const [importedIndexes, setImportedIndexes] = useState<ReadonlySet<number>>(new Set());
  const [adding, setAdding] = useState(false);

  const [analysis, setAnalysis] = useState<{
    parsed: ParsedInvestmentFile;
    accountId: number;
    review: ImportReview | null;
    error: string | null;
  } | null>(null);
  const [committing, setCommitting] = useState(false);
  const [result, setResult] = useState<ImportCommitResult | null>(null);
  const reasonId = useId();
  const locked = busy || committing;
  const accountKey = source === "ofx" ? parentIndex : 0;
  const accountId = accountIds[accountKey] ?? null;
  const setAccountId = (id: number | null) =>
    setAccountIds((prev) => ({ ...prev, [accountKey]: id }));

  // 1. Read the file.
  useEffect(() => {
    if (source === null) return;
    let cancelled = false;
    void (async () => {
      try {
        if (source === "ofx") {
          const files = parseInvestmentOfxByAccount(await readText(path));
          if (!cancelled) {
            setParents(
              files.map((file, i) => ({
                file,
                label:
                  file.account_hint === null
                    ? `Account ${i + 1}`
                    : `Account ending ${file.account_hint}`,
              })),
            );
            setParentIndex(0);
            setAccountIds({});
            setImportedIndexes(new Set());
          }
        } else if (source === "csv") {
          const table = parseCsvTable(await readText(path));
          const header = table.rows[0] ?? [];
          const rows = table.rows.slice(1);
          const signature = investmentCsvHeaderSignature(header);
          const { mapping: saved, note } = await loadInvestmentCsvMappingChecked(repos, signature);
          const mapping = saved ?? guessInvestmentCsvMapping(header, rows.slice(0, 50));
          if (!cancelled) {
            setCsv({ header, rows, mapping, signature, usedSaved: saved !== null, note });
          }
        } else {
          const book = await gnucashReadBook(path);
          const files = gnucashInvestmentFiles(book, bookCurrencyOf(book));
          if (files.length === 0) {
            throw new Error("This GnuCash book has no stock or mutual fund accounts to import.");
          }
          if (!cancelled) {
            setParents(
              files.map((file, i) => ({
                file,
                label: file.account_hint ?? `Brokerage ${i + 1}`,
              })),
            );
            setParentIndex(0);
          }
        }
      } catch (e) {
        if (!cancelled) setFailure({ path, message: errorText(e) });
      } finally {
        if (!cancelled) setLoadedPath(path);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source, path, repos]);

  // 2. Brokerage accounts and the ledger's accounts (for cash sides).
  const [accountsKey, setAccountsKey] = useState(0);
  useEffect(() => {
    let cancelled = false;
    Promise.all([listBrokerages(repos), repos.ledger.listAccounts()])
      .then(([list, accounts]) => {
        if (cancelled) return;
        setBrokerages(list);
        setLedgerAccounts(accounts);
      })
      .catch((e) => {
        if (!cancelled) setFailure({ path, message: errorText(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [repos, accountsKey, path]);

  // 3. The staged file for the current choices.
  const parsed = useMemo<ParsedInvestmentFile | null>(() => {
    if (source === "csv") {
      return csv === null ? null : parseInvestmentRows(csv.header, csv.rows, csv.mapping);
    }
    return parents?.[parentIndex]?.file ?? null;
  }, [source, csv, parents, parentIndex]);

  // 4. Analyse against the book whenever the file or the account changes. Writes nothing.
  useEffect(() => {
    if (parsed === null || accountId === null) return;
    let cancelled = false;
    buildReview(repos, parsed, accountId, fileName)
      .then((built) => {
        if (!cancelled) setAnalysis({ parsed, accountId, review: built, error: null });
      })
      .catch((e) => {
        if (!cancelled) setAnalysis({ parsed, accountId, review: null, error: errorText(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [repos, parsed, accountId, fileName]);

  const current =
    analysis !== null && analysis.parsed === parsed && analysis.accountId === accountId
      ? analysis
      : null;
  const baseReview = current?.review ?? null;
  const reviewError = current?.error ?? null;
  const [resolutions, setResolutionsState] = useTagged<ImportResolutions>(
    NO_RESOLUTIONS,
    baseReview,
  );
  const [acknowledged, setAckState] = useTagged(false, baseReview);
  const [commitError, setCommitErrorState] = useTagged<string | null>(null, baseReview);
  const [edits, setEdits] = useTagged<Record<string, { name?: string; kind?: StagedSecurityKind }>>(
    NO_EDITS,
    baseReview,
  );
  const review = useMemo<ImportReview | null>(
    () =>
      baseReview === null
        ? null
        : {
            ...baseReview,
            securities: baseReview.securities.map((s) =>
              edits[s.key] === undefined ? s : { ...s, staged: { ...s.staged, ...edits[s.key] } },
            ),
          },
    [baseReview, edits],
  );

  /** Keys of new securities whose name was emptied: they cannot be created without a name. */
  const blankNames = useMemo(
    () =>
      new Set(
        (review?.securities ?? [])
          .filter((s) => s.isNew && s.staged.name.trim() === "")
          .map((s) => s.key),
      ),
    [review],
  );

  const reviewing = review !== null;
  const onStageRef = useRef(onStage);
  useEffect(() => {
    onStageRef.current = onStage;
  });
  useEffect(() => {
    if (result !== null) onStageRef.current("done");
    else onStageRef.current(reviewing ? "review" : "check");
  }, [reviewing, result]);

  const choices = useMemo(
    () => accountChoices(ledgerAccounts, accountId),
    [ledgerAccounts, accountId],
  );
  const unresolved = useMemo(
    () => (review === null ? [] : unresolvedLines(review, resolutions)),
    [review, resolutions],
  );
  const unresolvedKeys = useMemo(() => new Set(unresolved.map((u) => u.line_key)), [unresolved]);
  const otherAccounts = useMemo(
    () => (review === null ? [] : otherAccountNotes(review.unparsed)),
    [review],
  );
  const counts = useMemo(() => {
    const c = { ready: 0, duplicate: 0, basis: 0, account: 0, unsupported: 0 };
    for (const rl of review?.lines ?? []) {
      if (rl.status === "ready") c.ready++;
      else if (rl.status === "duplicate") {
        if (rl.keepable && resolutions.keepBoth?.[rl.line.line_key] === true) c.ready++;
        else c.duplicate++;
      } else if (rl.status === "basis_unknown") c.basis++;
      else if (rl.status === "needs_account") {
        if (unresolvedKeys.has(rl.line.line_key)) c.account++;
        else c.ready++;
      } else c.unsupported++;
    }
    return c;
  }, [review, unresolvedKeys, resolutions]);

  const securityNames = useMemo(() => {
    const names = new Map<string, string>();
    for (const s of review?.securities ?? []) names.set(s.key, s.staged.symbol ?? s.staged.name);
    return names;
  }, [review]);

  // Why Import is off, in plain words; null when it can run.
  let blocked: string | null = null;
  if (accountId === null) blocked = "Choose the brokerage account these lines belong to.";
  else if (review === null) blocked = "Reading the file against your book…";
  else if (blankNames.size > 0) blocked = "Give every new security a name.";
  else if (unresolved.some((u) => u.status === "basis_unknown"))
    blocked = "Settle the lines with an unknown cost basis first.";
  else if (unresolved.length > 0) blocked = "Choose an account for every line that needs one.";
  else if (otherAccounts.length > 0 && !acknowledged)
    blocked = "Tick the box to import all lines into this account.";
  else if (counts.ready + counts.basis + counts.account === 0)
    blocked = "There is nothing new to import.";

  async function runCommit() {
    if (review === null) return;
    setCommitting(true);
    onBusyChange?.(true);
    setCommitErrorState(() => null);
    try {
      const done = await commitReview(repos, review, resolutions);
      setResult(done);
      setImportedIndexes((prev) => new Set(prev).add(accountKey));
      onDone(
        `Imported ${done.created} investment transaction${done.created === 1 ? "" : "s"}` +
          ` (${done.skippedDuplicates} already in your book, ${done.unparsed} not imported).`,
      );
    } catch (e) {
      setCommitErrorState(() => errorText(e));
    } finally {
      setCommitting(false);
      onBusyChange?.(false);
    }
  }

  function setBasis(lineKey: string, value: BasisResolution | null) {
    setResolutionsState((prev) => {
      const basis = { ...prev.basis };
      if (value === null) delete basis[lineKey];
      else basis[lineKey] = value;
      return { ...prev, basis };
    });
  }
  function setCounter(key: string, id: number | null) {
    setResolutionsState((prev) => {
      const accounts = { ...prev.accounts };
      if (id === null) delete accounts[key];
      else accounts[key] = id;
      return { ...prev, accounts };
    });
  }
  function setKeepBoth(lineKey: string, keep: boolean) {
    setResolutionsState((prev) => ({ ...prev, keepBoth: { ...prev.keepBoth, [lineKey]: keep } }));
  }
  function editSecurity(key: string, patch: { name?: string; kind?: StagedSecurityKind }) {
    setEdits((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }));
  }

  async function saveMapping() {
    if (csv === null) return;
    try {
      await saveInvestmentCsvMapping(repos, csv.signature, csv.mapping);
      setMappingStatus("Mapping saved for this file layout.");
    } catch (e) {
      setMappingStatus(`Could not save the mapping: ${errorText(e)}`);
    }
  }

  if (source === null) {
    return (
      <InlineAlert tone="warning">
        {paths.length > 1
          ? "Choose one investment file at a time."
          : "This file is not an OFX, CSV or GnuCash book fin-app can read as investments."}
      </InlineAlert>
    );
  }
  if (loadError !== null) return <InlineAlert tone="error">{loadError}</InlineAlert>;
  if (loading) return <Spinner label="Reading the file…" />;

  const unimported =
    source === "ofx" && parents !== null
      ? parents.findIndex((_, i) => !importedIndexes.has(i))
      : -1;
  const nextIndex = unimported >= 0 ? unimported : null;
  if (result !== null) {
    return (
      <Card className="investment-import investment-import--done">
        <h2>Investments imported</h2>
        <p role="status">
          {result.created} transaction{result.created === 1 ? "" : "s"} added,{" "}
          {result.skippedDuplicates} already in your book, {result.skippedByUser} skipped by you,{" "}
          {result.unparsed} not imported.
        </p>
        {nextIndex !== null && (
          <p>
            This file has {(parents?.length ?? 0) - importedIndexes.size} more account
            {(parents?.length ?? 0) - importedIndexes.size === 1 ? "" : "s"} to import.
          </p>
        )}
        <div className="investments-buttons">
          {nextIndex !== null && (
            <Button
              variant="secondary"
              onClick={() => {
                setResult(null);
                setParentIndex(nextIndex);
              }}
            >
              Import the next account
            </Button>
          )}
          <Button variant="primary" onClick={() => onOpenPage("investments-portfolio")}>
            Open Portfolio
          </Button>
        </div>
      </Card>
    );
  }

  const lineRows = (review?.lines ?? []).map((rl, i) => ({ rl, i }));
  const lineColumns: Array<DataTableColumn<{ rl: ReviewLine; i: number }>> = [
    { id: "date", header: "Date", cell: ({ rl }) => rl.line.date },
    { id: "kind", header: "Kind", cell: ({ rl }) => KIND_WORDS[rl.line.kind] ?? rl.line.kind },
    {
      id: "security",
      header: "Security",
      cell: ({ rl }) => (rl.securityKey === null ? "" : (securityNames.get(rl.securityKey) ?? "")),
    },
    {
      id: "quantity",
      header: "Shares",
      align: "end",
      cell: ({ rl }) => (rl.line.quantity === "0" ? "" : formatScaled(rl.line.quantity)),
    },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      cell: ({ rl }) => <Money cents={rl.line.amount_cents} />,
    },
    {
      id: "status",
      header: "Status",
      cell: ({ rl }) => {
        const chip = chipOf(rl, resolutions, unresolvedKeys);
        return (
          <>
            <span className={`investment-import__chip investment-import__chip--${chip.tone}`}>
              {chip.text}
            </span>
            {rl.status === "duplicate" && rl.keepable && (
              <Checkbox
                label="Keep both"
                aria-label={`Keep both: ${rl.line.date} ${KIND_WORDS[rl.line.kind] ?? rl.line.kind} ${formatCents(rl.line.amount_cents)}`}
                checked={resolutions.keepBoth?.[rl.line.line_key] === true}
                onChange={(e) => setKeepBoth(rl.line.line_key, e.target.checked)}
              />
            )}
          </>
        );
      },
    },
    { id: "note", header: "Note", cell: ({ rl }) => rl.reason ?? "" },
  ];

  // Counter-account pickers: one per hint, and one per hint-less cash line.
  const hintPickers = new Map<string, number | null>();
  const cashPickers: ReviewLine[] = [];
  for (const rl of review?.lines ?? []) {
    if (!rl.needsCounter || rl.status === "duplicate" || rl.status === "not_supported") continue;
    const hint = rl.line.counter_account_hint;
    if (hint === null) cashPickers.push(rl);
    else if (!hintPickers.has(hint)) hintPickers.set(hint, rl.counterAccountId);
  }

  const basisLines = (review?.lines ?? []).filter((rl) => rl.status === "basis_unknown");

  return (
    <div className="investment-import">
      <fieldset className="investment-import__lock" disabled={locked}>
        <Card>
          <h2>Import investments</h2>
          <HelpLink topic="import-investments" />
          <p className="muted">{fileName}</p>

          {parents !== null && parents.length > 1 && (
            <Field label={source === "ofx" ? "Account in this file" : "GnuCash brokerage"}>
              {(props) => (
                <Select
                  {...props}
                  value={String(parentIndex)}
                  onChange={(e) => setParentIndex(Number(e.target.value))}
                >
                  {parents.map((p, i) => (
                    <option key={i} value={String(i)}>
                      {p.label}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          )}

          <div className="investments-buttons">
            <Field label="Brokerage account">
              {(props) => (
                <Select
                  {...props}
                  value={accountId === null ? "" : String(accountId)}
                  onChange={(e) =>
                    setAccountId(e.target.value === "" ? null : Number(e.target.value))
                  }
                >
                  <option value="">Choose a brokerage account…</option>
                  {(brokerages ?? []).map((b) => (
                    <option key={b.account.id} value={String(b.account.id)}>
                      {b.account.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Button variant="secondary" onClick={() => setAdding(true)}>
              Add brokerage account
            </Button>
          </div>
          {adding && (
            <AddBrokerageDialog
              repos={repos}
              onClose={() => setAdding(false)}
              onSaved={(id) => {
                setAdding(false);
                setAccountsKey((n) => n + 1);
                setAccountId(id);
              }}
            />
          )}
        </Card>

        {csv !== null && (
          <>
            {csv.usedSaved && (
              <InlineAlert tone="info">
                Using the column mapping you saved for this file layout.
              </InlineAlert>
            )}
            {csv.note !== null && <InlineAlert tone="warning">{csv.note}</InlineAlert>}
            <ImportCsvMappingCard
              header={csv.header}
              rows={csv.rows}
              mapping={csv.mapping}
              onChange={(mapping) => {
                setMappingStatus(null);
                setCsv({ ...csv, mapping });
              }}
              onSave={() => void saveMapping()}
            />
            {mappingStatus !== null && <InlineAlert tone="info">{mappingStatus}</InlineAlert>}
          </>
        )}

        {reviewError !== null && <InlineAlert tone="error">{reviewError}</InlineAlert>}

        {review !== null && (
          <>
            {otherAccounts.length > 0 && (
              <InlineAlert tone="warning" title="More than one account in this file">
                <p>
                  This file also holds statements for the account
                  {otherAccounts.length === 1 ? "" : "s"} ending {otherAccounts.join(", ")}. fin-app
                  imports everything into the one account you chose.
                </p>
                <Checkbox
                  checked={acknowledged}
                  onChange={(e) => setAckState(() => e.target.checked)}
                  label="Import all lines into this account"
                />
              </InlineAlert>
            )}

            <Card>
              <h3>Summary</h3>
              <p role="status">
                {counts.ready} ready, {counts.duplicate} already in your book, {counts.basis} basis
                unknown, {counts.account} need an account, {counts.unsupported} not supported,{" "}
                {review.unparsed.length} not imported.
              </p>
            </Card>

            <Card>
              <h3>Securities</h3>
              <table className="investments-table" aria-label="Securities in this file">
                <thead>
                  <tr>
                    <th>Security</th>
                    <th>Identifier</th>
                    <th>In your book</th>
                    <th>Kind</th>
                  </tr>
                </thead>
                <tbody>
                  {review.securities.map((s) => (
                    <tr key={s.key}>
                      <td>
                        {s.isNew ? (
                          <>
                            <TextInput
                              aria-label={`Name of ${s.staged.symbol ?? s.key}`}
                              aria-invalid={blankNames.has(s.key) ? true : undefined}
                              aria-describedby={
                                blankNames.has(s.key) ? `${reasonId}-name-${s.key}` : undefined
                              }
                              value={s.staged.name}
                              onChange={(e) => editSecurity(s.key, { name: e.target.value })}
                            />
                            {blankNames.has(s.key) && (
                              <div
                                id={`${reasonId}-name-${s.key}`}
                                className="import-cell-error"
                                role="alert"
                              >
                                A new security needs a name.
                              </div>
                            )}
                          </>
                        ) : (
                          s.staged.name
                        )}
                      </td>
                      <td>{s.staged.symbol ?? s.staged.cusip ?? ""}</td>
                      <td>{s.isNew ? "New, created when you import" : "Matched"}</td>
                      <td>
                        {s.isNew ? (
                          <Select
                            aria-label={`Kind of ${s.staged.symbol ?? s.key}`}
                            value={s.staged.kind}
                            onChange={(e) =>
                              editSecurity(s.key, { kind: e.target.value as StagedSecurityKind })
                            }
                          >
                            {SECURITY_KINDS.map((k) => (
                              <option key={k} value={k}>
                                {k}
                              </option>
                            ))}
                          </Select>
                        ) : (
                          s.staged.kind
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>

            {(hintPickers.size > 0 || cashPickers.length > 0) && (
              <Card>
                <h3>Accounts for cash</h3>
                {[...hintPickers.entries()].map(([hint, def]) => (
                  <AccountSelect
                    key={hint}
                    label={`Account for "${hint}"`}
                    value={resolutions.accounts?.[hint] ?? def}
                    choices={choices}
                    disabled={locked}
                    onChange={(id) => setCounter(hint, id)}
                  />
                ))}
                {cashPickers.map((rl) => (
                  <AccountSelect
                    key={rl.line.line_key}
                    label={`Cash moves to/from (${rl.line.date}, ${KIND_WORDS[rl.line.kind] ?? rl.line.kind} ${formatCents(rl.line.amount_cents)})`}
                    value={resolutions.accounts?.[rl.line.line_key] ?? rl.counterAccountId}
                    choices={choices}
                    disabled={locked}
                    onChange={(id) => setCounter(rl.line.line_key, id)}
                  />
                ))}
              </Card>
            )}

            {basisLines.length > 0 && (
              <Card>
                <h3>Cost basis unknown</h3>
                <ul className="investment-import__basis-list">
                  {basisLines.map((rl) => (
                    <BasisRow
                      key={rl.line.line_key}
                      rl={rl}
                      securityName={
                        rl.securityKey === null
                          ? "a security"
                          : (securityNames.get(rl.securityKey) ?? "")
                      }
                      resolution={resolutions.basis?.[rl.line.line_key]}
                      onResolve={(value) => setBasis(rl.line.line_key, value)}
                    />
                  ))}
                </ul>
              </Card>
            )}

            <Card>
              <h3>Lines</h3>
              <DataTable
                aria-label="Investment lines"
                columns={lineColumns}
                rows={lineRows}
                getRowId={({ i }) => String(i)}
                emptyState="This file has no investment lines."
              />
            </Card>

            <Card>
              <h3>Not imported ({review.unparsed.length})</h3>
              {review.unparsed.length === 0 ? (
                <p className="muted">Everything in the file was read.</p>
              ) : (
                <DataTable
                  aria-label="Not imported"
                  columns={[
                    { id: "location", header: "Where", cell: ({ u }) => u.location },
                    { id: "content", header: "What it says", cell: ({ u }) => u.content },
                  ]}
                  rows={review.unparsed.map((u, i) => ({ u, i }))}
                  getRowId={({ i }) => `not-imported-${i}`}
                />
              )}
            </Card>
          </>
        )}

        {commitError !== null && <InlineAlert tone="error">{commitError}</InlineAlert>}

        <div className="investments-buttons">
          <Button
            variant="primary"
            disabled={blocked !== null || committing}
            aria-describedby={blocked !== null ? reasonId : undefined}
            onClick={() => void runCommit()}
          >
            Import
          </Button>
          {blocked !== null && <ActionReason id={reasonId}>{blocked}</ActionReason>}
        </div>
      </fieldset>
    </div>
  );
}
