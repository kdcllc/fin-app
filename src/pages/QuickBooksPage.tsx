import { useEffect, useId, useRef, type RefObject } from "react";
import { ArrowLeft } from "lucide-react";
import type { ImportStage, QuickbooksFileInput, QuickbooksSourceFile, Repositories } from "../core";
import {
  ActionReason,
  Button,
  Card,
  DateInput,
  Field,
  InlineAlert,
  PageHeader,
  Spinner,
} from "../components";
import { HelpLink } from "../help";
import type { EmbeddedImporterProps } from "./import-hub/embedded";
import { AccountsReview } from "./quickbooks/AccountsReview";
import { TransactionsReview } from "./quickbooks/TransactionsReview";
import {
  isDecidable,
  useQuickbooksImport,
  type QuickbooksImportState,
} from "./quickbooks/use-quickbooks-import";

export interface QuickBooksPageProps {
  repos: Repositories;
  /** Injectable file picker (tests); default is the Tauri open dialog. */
  pickFiles?: () => Promise<string[] | null>;
  /** Injectable file reader (tests); default is `readQuickbooksFile`. */
  readFile?: (path: string) => Promise<QuickbooksFileInput>;
  /** Injectable backup (tests); default backs up the open book with the saved retention. */
  backup?: () => Promise<void>;
  /**
   * Runs the page inside the Import page: reads every path in `paths` together at once, shows no
   * page header, step headings or file picker, and reports its stage. The review still waits for
   * the import mode (and the opening balance date).
   */
  embedded?: EmbeddedImporterProps;
}

const DETECTED_LABELS: Record<QuickbooksSourceFile["detected"], string> = {
  iif: "IIF lists and transactions",
  account_list: "Account list",
  journal: "Journal",
  unrecognized: "Not recognized — nothing was read from it",
};

const ONE_COMPANY_NOTE = "Import one QuickBooks company per fin-app book.";

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

interface StepProps {
  qb: QuickbooksImportState;
  headingRef: RefObject<HTMLHeadingElement | null>;
  /** Inside the Import page: no step heading, and the files come from that page. */
  embedded: boolean;
}

/** A step's heading; the Import page shows its own step bar instead. */
function StepHeading({
  headingRef,
  embedded,
  children,
}: Pick<StepProps, "headingRef" | "embedded"> & { children: string }) {
  if (embedded) return null;
  return (
    <h2 className="quickbooks-step-heading" ref={headingRef} tabIndex={-1}>
      {children}
    </h2>
  );
}

function PickStep({ qb, headingRef, embedded }: StepProps) {
  const reading = qb.busy === "reading";
  const openingMode = qb.mode === "opening_balances";
  const dateMissing = openingMode && qb.openingDate === "";
  return (
    <div className="quickbooks-stack">
      <StepHeading headingRef={headingRef} embedded={embedded}>
        Choose files
      </StepHeading>
      <p className="quickbooks-note">{ONE_COMPANY_NOTE}</p>

      <Card title="How to export from QuickBooks">
        <div className="quickbooks-help">
          <div>
            <h3 className="quickbooks-help__title">QuickBooks Online</h3>
            <ul className="quickbooks-list">
              <li>Reports › Account List › Export to CSV or Excel.</li>
              <li>Reports › Journal (dates: All Dates) › Export to CSV or Excel.</li>
            </ul>
          </div>
          <div>
            <h3 className="quickbooks-help__title">QuickBooks Desktop</h3>
            <ul className="quickbooks-list">
              <li>File › Utilities › Export › Lists to IIF Files › Chart of Accounts.</li>
              <li>Reports › Accountant &amp; Taxes › Journal › Excel › CSV file.</li>
            </ul>
          </div>
        </div>
      </Card>

      <Card
        title="Files"
        actions={
          embedded ? undefined : (
            <Button disabled={reading} onClick={() => void qb.chooseFiles()}>
              Choose files
            </Button>
          )
        }
      >
        {qb.files.length === 0 ? (
          <p className="quickbooks-note">No files chosen yet (.iif, .csv or .xlsx).</p>
        ) : (
          <ul className="quickbooks-files" aria-label="Chosen files">
            {qb.files.map((file) => (
              <li key={file.path} className="quickbooks-files__item">
                <span className="quickbooks-files__name">{file.name}</span>
                {!embedded && (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-label={`Remove ${file.name}`}
                    disabled={reading}
                    onClick={() => qb.removeFile(file.path)}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="What to import">
        <div className="quickbooks-stack">
          <div role="radiogroup" aria-label="Import mode" className="quickbooks-radio-group">
            <label className="quickbooks-radio">
              <input
                type="radio"
                name="quickbooks-mode"
                checked={qb.mode === "full_history"}
                disabled={reading}
                onChange={() => qb.setMode("full_history")}
              />
              Full history
            </label>
            <label className="quickbooks-radio">
              <input
                type="radio"
                name="quickbooks-mode"
                checked={openingMode}
                disabled={reading}
                onChange={() => qb.setMode("opening_balances")}
              />
              Accounts + opening balances
            </label>
          </div>
          {openingMode ? (
            <>
              <Field
                label="Opening balance date"
                required
                error={dateMissing ? "Choose an opening balance date." : undefined}
                className="quickbooks-date"
              >
                {(props) => (
                  <DateInput
                    {...props}
                    required
                    disabled={reading}
                    value={qb.openingDate}
                    onChange={qb.setOpeningDate}
                  />
                )}
              </Field>
              <p className="quickbooks-note">
                Creates the accounts and one opening balance per bank, card, asset and liability
                account on this date. Importing full history later for the same company would count
                balances twice.
              </p>
            </>
          ) : (
            <p className="quickbooks-note">
              Creates the accounts and imports every transaction in the Journal or IIF files.
            </p>
          )}
        </div>
      </Card>

      {qb.error !== null && <InlineAlert tone="error">{qb.error}</InlineAlert>}
      {reading && <Spinner label="Reading files…" />}

      <div className="quickbooks-actions">
        <Button
          variant="primary"
          disabled={reading || qb.files.length === 0 || dateMissing}
          onClick={() => void qb.startReview()}
        >
          Review import
        </Button>
      </div>
    </div>
  );
}

function ReviewStep({ qb, headingRef, embedded }: StepProps) {
  const reasonId = useId();
  const review = qb.review;
  if (review === null) return null;
  const { book, plan, existingTotals } = review;
  const importing = qb.busy === "importing";

  let toCreate = 0;
  let toMatch = 0;
  for (const account of plan.accounts) {
    if (!isDecidable(account)) continue;
    if (qb.choiceFor(account).kind === "create") toCreate += 1;
    else toMatch += 1;
  }
  const alreadyImported = plan.accounts.filter((a) => a.action === "already_imported").length;
  const skipped = plan.accounts.filter((a) => a.action === "skip").length;
  const importCount = qb.preview?.transactions_imported ?? 0;
  const reason = qb.importBlockedReason;

  return (
    <div className="quickbooks-stack">
      <StepHeading headingRef={headingRef} embedded={embedded}>
        Review import
      </StepHeading>
      <p className="quickbooks-note">
        {plan.mode === "opening_balances"
          ? `Accounts + opening balances on ${plan.opening_balance_date ?? ""}. ${ONE_COMPANY_NOTE}`
          : `Full history. ${ONE_COMPANY_NOTE}`}
      </p>

      <Card title="Summary">
        <div className="quickbooks-stack quickbooks-stack--tight">
          <p className="quickbooks-counts">
            {`Accounts: ${toCreate} to create, ${toMatch} to match, ${alreadyImported} already imported, ${skipped} skipped.`}
          </p>
          <p className="quickbooks-counts">
            {`Transactions: ${plan.new_transactions.length} new, ${plan.already_imported.length} already imported, ${plan.possible_duplicates.length} possible duplicates, ${plan.not_importable.length} not importable.`}
          </p>
          <p className="quickbooks-counts">{`Lines not imported: ${plan.unparsed.length}.`}</p>
        </div>
      </Card>

      <Card title="Files read">
        <ul className="quickbooks-list" aria-label="Files read">
          {book.files.map((file, index) => {
            const unrecognized = file.detected === "unrecognized";
            const name = file.sheet === null ? file.name : `${file.name} › ${file.sheet}`;
            return (
              <li
                key={`${file.name}-${file.sheet ?? ""}-${index}`}
                className={unrecognized ? "quickbooks-file--unrecognized" : undefined}
              >
                {`${name} — ${DETECTED_LABELS[file.detected]}`}
              </li>
            );
          })}
        </ul>
      </Card>

      <Card title="Accounts">
        <AccountsReview qb={qb} accounts={plan.accounts} />
      </Card>

      {(plan.possible_duplicates.length > 0 ||
        plan.not_importable.length > 0 ||
        plan.unparsed.length > 0) && (
        <Card title="Transactions and lines to check">
          <TransactionsReview qb={qb} plan={plan} existingTotals={existingTotals} />
        </Card>
      )}

      {qb.error !== null && <InlineAlert tone="error">{qb.error}</InlineAlert>}
      {importing && <Spinner label="Backing up and importing…" />}

      <div className="quickbooks-actions">
        <Button icon={<ArrowLeft size={16} />} disabled={importing} onClick={qb.backToPick}>
          Back to files
        </Button>
        <Button
          variant="primary"
          disabled={importing || reason !== null}
          aria-describedby={reason !== null ? reasonId : undefined}
          onClick={() => void qb.runImport()}
        >
          {`Back up and import ${plural(importCount, "transaction")}`}
        </Button>
      </div>
      <ActionReason id={reasonId} className="quickbooks-note">
        {reason}
      </ActionReason>
    </div>
  );
}

function DoneStep({ qb, headingRef, embedded }: StepProps) {
  const summary = qb.summary;
  return (
    <div className="quickbooks-stack">
      <StepHeading headingRef={headingRef} embedded={embedded}>
        Import complete
      </StepHeading>
      {summary !== null && (
        <Card title="Summary">
          <ul className="quickbooks-list" aria-label="Import summary">
            <li>{`Accounts: ${summary.accounts_created} created, ${summary.accounts_matched} matched.`}</li>
            <li>
              {`Transactions: ${summary.transactions_imported} imported, ${summary.transactions_linked} linked, ${summary.transactions_already_imported} already imported.`}
            </li>
            <li>{`Not importable: ${summary.not_importable}.`}</li>
            <li>{`Lines not imported: ${summary.unparsed}.`}</li>
          </ul>
        </Card>
      )}
      {!embedded && (
        <div className="quickbooks-actions">
          <Button variant="primary" onClick={qb.reset}>
            Import more files
          </Button>
        </div>
      )}
    </div>
  );
}

export function QuickBooksPage({
  repos,
  pickFiles,
  readFile,
  backup,
  embedded,
}: QuickBooksPageProps) {
  const qb = useQuickbooksImport({ repos, pickFiles, readFile, backup });
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const shownStep = useRef(qb.step);
  const isEmbedded = embedded !== undefined;

  useEffect(() => {
    if (shownStep.current === qb.step) return;
    shownStep.current = qb.step;
    headingRef.current?.focus();
  }, [qb.step]);

  // Embedded: read the chosen files together whenever the Import page chooses others.
  const loadPathsRef = useRef(qb.loadPaths);
  useEffect(() => {
    loadPathsRef.current = qb.loadPaths;
  });
  const embeddedKey = embedded === undefined ? null : embedded.paths.join("\n");
  useEffect(() => {
    if (embeddedKey === null) return;
    void loadPathsRef.current(embeddedKey === "" ? [] : embeddedKey.split("\n"));
  }, [embeddedKey]);

  // Embedded: the Import page's step bar follows the mode choice, the review and the commit.
  const stage: ImportStage = qb.step === "pick" ? "check" : qb.step;
  const onStageChange = embedded?.onStageChange;
  const onBusyChange = embedded?.onBusyChange;
  const callbacks = useRef({ onStageChange, onBusyChange });
  useEffect(() => {
    callbacks.current = { onStageChange, onBusyChange };
  });
  const reportedStage = useRef<ImportStage | null>(null);
  useEffect(() => {
    if (!isEmbedded || reportedStage.current === stage) return;
    reportedStage.current = stage;
    callbacks.current.onStageChange?.(stage);
  }, [isEmbedded, stage]);
  const busy = qb.busy !== null;
  const reportedBusy = useRef(false);
  useEffect(() => {
    if (!isEmbedded || reportedBusy.current === busy) return;
    reportedBusy.current = busy;
    callbacks.current.onBusyChange?.(busy);
  }, [isEmbedded, busy]);

  return (
    <section className={isEmbedded ? "quickbooks-page" : "page quickbooks-page"}>
      {!isEmbedded && (
        <PageHeader
          title="QuickBooks"
          subtitle="Bring your QuickBooks accounts and transactions into fin-app from exported files."
          actions={<HelpLink topic="import-quickbooks" />}
        />
      )}
      {qb.step === "pick" && <PickStep qb={qb} headingRef={headingRef} embedded={isEmbedded} />}
      {qb.step === "review" && <ReviewStep qb={qb} headingRef={headingRef} embedded={isEmbedded} />}
      {qb.step === "done" && <DoneStep qb={qb} headingRef={headingRef} embedded={isEmbedded} />}
    </section>
  );
}
