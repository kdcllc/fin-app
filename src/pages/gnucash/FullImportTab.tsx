import { useEffect, useRef } from "react";
import { summarizeFullImport, type FullImportPlan } from "../../core";
import {
  Button,
  Card,
  ConfirmDialog,
  DataTable,
  EmptyState,
  InlineAlert,
  Money,
  Select,
  Spinner,
} from "../../components";
import type { DataTableColumn } from "../../components";
import {
  FULL_IMPORT_CONFIRM,
  matchLookalikes,
  type FullPlanAccount,
  type OverlapChoice,
} from "./model";
import type { FullImportState } from "./use-full-import";

type Overlap = FullImportPlan["overlaps"][number];

interface FullImportTabProps {
  full: FullImportState;
  bookPath: string | null;
  onOpenLink: () => void;
}

export function FullImportTab({ full, bookPath, onOpenLink }: FullImportTabProps) {
  const {
    fullPlan: plan,
    overlapActions,
    fullLoading,
    fullCommitting,
    fullConfirming,
    fullError,
    fullResult,
  } = full;
  const resultRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = resultRef.current;
    if (fullResult !== null && el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [fullResult]);

  if (bookPath === null) {
    return (
      <EmptyState
        title="Link a GnuCash book first."
        action={
          <Button variant="primary" onClick={onOpenLink}>
            Go to Link book
          </Button>
        }
      />
    );
  }

  const busy = fullLoading || fullCommitting;
  const pathByGuid = new Map(plan?.accounts.map((a) => [a.guid, a.full_path]) ?? []);
  const count = (action: string) => plan?.accounts.filter((a) => a.action === action).length ?? 0;
  const created = plan?.accounts.filter((a) => a.action === "create") ?? [];
  const mapped = plan?.accounts.filter((a) => a.action === "map") ?? [];
  const matchRows =
    plan?.accounts.filter((a) => a.match !== null || a.match_candidates.length > 0) ?? [];
  const summary = plan === null ? null : summarizeFullImport(plan, { overlapActions });
  const payeesToCreate = summary?.payees_to_create ?? [];
  const nothingToImport = summary?.nothing_to_write === true;

  const matchColumns: Array<DataTableColumn<FullPlanAccount>> = [
    { id: "gnucash", header: "GnuCash account", cell: (account) => account.full_path },
    {
      id: "finapp",
      header: "fin-app account",
      cell: (account) => (
        <Select
          aria-label={`Match for ${account.full_path}`}
          disabled={busy}
          value={account.match !== null ? String(account.match.account_id) : "create"}
          onChange={(event) => {
            const value = event.currentTarget.value;
            void full.changeAccountMatch(
              account.guid,
              value === "create" ? "create" : Number.parseInt(value, 10),
            );
          }}
        >
          {account.match_candidates.map((candidate) => (
            <option key={candidate.account_id} value={String(candidate.account_id)}>
              {candidate.archived ? `${candidate.name} (archived)` : candidate.name}
            </option>
          ))}
          <option value="create">Create new</option>
        </Select>
      ),
    },
    {
      id: "reason",
      header: "Reason",
      cell: (account) => {
        const { duplicate, archivedLookalike } = matchLookalikes(account);
        return (
          <div className="gnucash-stack">
            {account.match !== null ? <span>{account.match.reason}</span> : null}
            {duplicate !== undefined && (
              <InlineAlert tone="warning">
                {`fin-app already has an account named “${duplicate.name}” — Create new adds a second one.`}
              </InlineAlert>
            )}
            {archivedLookalike !== undefined && (
              <InlineAlert tone="warning">
                {`An archived fin-app account “${archivedLookalike.name}” exists — its payments won't be checked for duplicates unless you choose it above.`}
              </InlineAlert>
            )}
          </div>
        );
      },
    },
  ];

  const overlapColumns: Array<DataTableColumn<Overlap>> = [
    { id: "date", header: "Date", width: "sm", cell: (overlap) => overlap.txn.date },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      width: "sm",
      cell: (overlap) => <Money cents={overlap.amount_cents} />,
    },
    {
      id: "existing",
      header: "Existing",
      cell: (overlap) => `${overlap.existing_source} on ${overlap.existing_date}`,
    },
    {
      id: "action",
      header: "Action",
      width: "md",
      cell: (overlap) => (
        <Select
          aria-label={`Overlap action for ${overlap.txn.txn_guid}`}
          disabled={busy}
          value={overlapActions[overlap.txn.txn_guid] ?? "link"}
          onChange={(event) => {
            const value = event.currentTarget.value as OverlapChoice;
            full.setOverlapActions((current) => ({ ...current, [overlap.txn.txn_guid]: value }));
          }}
        >
          <option value="link">Link to existing</option>
          <option value="import">Import as new</option>
        </Select>
      ),
    },
  ];

  return (
    <div className="gnucash-stack">
      <Card
        title="Full import"
        actions={
          <Button
            variant={plan === null ? "primary" : "secondary"}
            disabled={busy}
            onClick={() => void full.loadFullBook()}
          >
            {fullLoading && plan === null ? "Loading book…" : "Load book"}
          </Button>
        }
      >
        <div className="gnucash-stack">
          <p className="gnucash-note">
            Read the whole linked book, review what will be created, then back up and import.
          </p>
          <p className="gnucash-note">{`Book: ${bookPath}`}</p>
          {fullLoading && <Spinner label={plan === null ? "Reading book…" : "Updating preview…"} />}
        </div>
      </Card>
      {fullError !== null && <InlineAlert tone="error">{fullError}</InlineAlert>}
      {fullResult !== null && (
        <div ref={resultRef}>
          <InlineAlert tone="success">{fullResult}</InlineAlert>
        </div>
      )}

      {plan !== null && (
        <>
          <Card title="Preview">
            <div className="gnucash-stack">
              <p>
                {`Accounts: ${count("create")} to create, ${count("reuse")} reuse, ${count("match")} matched, ${count("map")} map to fin-app system accounts, ${count("skip")} skip`}
              </p>
              <p>{`Payees to create: ${payeesToCreate.length}`}</p>
              {nothingToImport && <p>Nothing to import — this book is already up to date.</p>}
              <p>
                {`Transactions: ${plan.new.length} new, ${plan.already_imported.length} already imported, ${plan.overlaps.length} overlaps, ${plan.not_imported.length} not imported`}
              </p>
            </div>
          </Card>

          {created.length > 0 && (
            <Card title="Accounts to create">
              <ul className="gnucash-list">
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
            </Card>
          )}

          {matchRows.length > 0 && (
            <Card title="Match accounts">
              <DataTable
                aria-label="Match accounts"
                columns={matchColumns}
                rows={matchRows}
                getRowId={(account) => `full-match-${account.guid}`}
              />
            </Card>
          )}

          {mapped.length > 0 && (
            <Card title="Mapped accounts">
              <ul className="gnucash-list">
                {mapped.map((account) => (
                  <li key={`full-map-${account.guid}`}>
                    {`${account.full_path} — ${account.reason ?? "maps to a fin-app system account"}`}
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {payeesToCreate.length > 0 && (
            <Card title="Payees to create">
              <ul className="gnucash-list">
                {payeesToCreate.map((name) => (
                  <li key={`full-payee-${name}`}>{name}</li>
                ))}
              </ul>
            </Card>
          )}

          {plan.overlaps.length > 0 && (
            <Card title="Overlaps">
              <DataTable
                aria-label="Overlaps"
                columns={overlapColumns}
                rows={plan.overlaps}
                getRowId={(overlap) => `full-overlap-${overlap.txn.txn_guid}`}
              />
            </Card>
          )}

          {plan.not_imported.length > 0 && (
            <Card title="Not imported">
              <ul className="gnucash-list">
                {plan.not_imported.map((item, index) => (
                  <li key={`full-skip-${item.kind}-${item.guid ?? index}-${index}`}>
                    {`${item.kind}: ${item.label} — ${item.reason}`}
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <div className="gnucash-actions">
            <Button
              variant="primary"
              disabled={busy || fullConfirming || nothingToImport}
              onClick={() => full.setFullConfirming(true)}
            >
              Back up and import
            </Button>
          </div>
          <ConfirmDialog
            open={fullConfirming}
            title="Back up and import"
            message={FULL_IMPORT_CONFIRM}
            confirmLabel="Confirm"
            onConfirm={() => void full.runFullCommit()}
            onCancel={() => full.setFullConfirming(false)}
          />
        </>
      )}
    </div>
  );
}
