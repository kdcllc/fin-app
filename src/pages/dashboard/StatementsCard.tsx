/**
 * "Statements": bank and credit accounts with stored statements, the latest stored month and how
 * many of the last three completed months are missing. No SQL: data comes from
 * `repos.statementLibrary` and `repos.ledger`.
 */
import { useEffect, useState } from "react";
import { Button, Card, EmptyState } from "../../components";
import type { Repositories } from "../../core";
import { isStatementAccount } from "../import-hub/statement-helpers";
import { AccountStatementsPanel } from "../statement-library/AccountStatementsPanel";
import { buildStatementRows, type StatementsCardRow } from "./statement-rows";
import { MONTH_NAMES } from "../statement-library/use-statement-library";

const RECENT_MONTHS = 3;

function monthLabel(month: string): string {
  const [y, m] = month.split("-");
  return `${MONTH_NAMES[Number(m) - 1] ?? m} ${y}`;
}

export interface StatementsCardProps {
  repos: Repositories;
  onUpload?: () => void;
  /** Overridable clock (tests). */
  today?: Date;
}

export function StatementsCard({ repos, onUpload, today }: StatementsCardProps) {
  const [rows, setRows] = useState<StatementsCardRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<{ id: number; name: string } | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [files, accounts] = await Promise.all([
          repos.statementLibrary.listAll(),
          repos.ledger.listAccounts(),
        ]);
        if (!live) return;
        // Only bank, cash, savings and card accounts: a file filed under any other account
        // (an expense or a loan) is not a monthly statement to track.
        const eligible = accounts.filter(isStatementAccount);
        const names = new Map(eligible.map((a) => [a.id, a.name]));
        setRows(buildStatementRows(files, names, today ?? new Date(), new Set(names.keys())));
        setFailed(false);
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [repos, today, reload]);

  return (
    <Card
      title="Statements"
      actions={
        onUpload ? (
          <Button size="sm" variant="ghost" onClick={onUpload}>
            Upload statements
          </Button>
        ) : undefined
      }
    >
      {failed ? (
        <p className="muted">The statements could not be loaded.</p>
      ) : rows === null ? (
        <p className="muted">Loading…</p>
      ) : rows.length === 0 ? (
        <EmptyState
          title="No statements stored yet"
          description="Store the monthly statements of your bank and card accounts here, search them with Ask, and see which months are missing. Use Upload statements to start."
        />
      ) : (
        <ul className="dash-statements" aria-label="Accounts with stored statements">
          {rows.map((row) => (
            <li key={row.accountId} className="dash-statements__row statement-card-row">
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Open statements of ${row.name}`}
                onClick={() => setOpen({ id: row.accountId, name: row.name })}
              >
                {row.name}
              </Button>
              <span className="dash-statements__latest">
                {row.latestMonth !== null
                  ? `Latest ${monthLabel(row.latestMonth)}`
                  : "No month set"}
              </span>
              <span
                className={
                  row.missing > 0
                    ? "dash-statements__missing dash-statements__missing--some"
                    : "dash-statements__missing"
                }
              >
                {row.missing === 0
                  ? `Last ${RECENT_MONTHS} months complete`
                  : `${row.missing} of last ${RECENT_MONTHS} months missing`}
              </span>
            </li>
          ))}
        </ul>
      )}
      {open !== null ? (
        <AccountStatementsPanel
          repos={repos}
          account={open}
          onClose={() => {
            setOpen(null);
            setReload((n) => n + 1);
          }}
          {...(onUpload ? { onImportStatement: () => onUpload() } : {})}
        />
      ) : null}
    </Card>
  );
}
