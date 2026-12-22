/**
 * One status card for the chosen statement file: its name, what was read, whether the balances
 * match and what needs a look before importing. Pure presentation; the file name and warnings
 * come from files or models and render as plain text; money is integer cents.
 */
import type { ReactNode } from "react";
import { Button, Card, Money, Spinner } from "../../components";

export interface StatementOverviewProps {
  fileName: string;
  /** Absent hides **Change file…** (the Import page chooses files itself). */
  onChangeFile?: () => void;
  changeDisabled: boolean;
  /** null: nothing read yet. */
  lineCount: number | null;
  period: { start: string; end: string } | null;
  openingCents: number | null;
  closingCents: number | null;
  /** null: the format has no balance check, so no balance text. */
  balance: "match" | "mismatch" | "unknown" | null;
  /** One plain line on what to check before importing; null shows none. */
  checkNote?: string | null;
  attentionCount: number;
  /** Failed checks to show in the open. */
  warnings: string[];
  busy: { text: string; elapsedSeconds: number; onCancel?: () => void } | null;
  children?: ReactNode;
}

function formatElapsed(seconds: number): string {
  const m = Math.floor(seconds / 60);
  return `${m}:${String(seconds % 60).padStart(2, "0")}`;
}

const BALANCE_TEXT = {
  match: "Balances match",
  mismatch: "Balances don't match",
  unknown: "Balances not found",
} as const;

export function StatementOverview({
  fileName,
  onChangeFile,
  changeDisabled,
  lineCount,
  period,
  openingCents,
  closingCents,
  balance,
  checkNote = null,
  attentionCount,
  warnings,
  busy,
  children,
}: StatementOverviewProps) {
  const title = (
    <span className="statements-overview__name" title={fileName}>
      {fileName}
    </span>
  );
  const changeButton =
    onChangeFile === undefined ? undefined : (
      <Button disabled={changeDisabled} onClick={onChangeFile}>
        Change file…
      </Button>
    );

  if (busy !== null) {
    return (
      <Card title={title} actions={changeButton} className="statements-overview">
        <p className="statements-overview__busy">
          <Spinner decorative />
          <span role="status">{busy.text}</span>
          <span className="statements-overview__elapsed">{formatElapsed(busy.elapsedSeconds)}</span>
          {busy.onCancel !== undefined && (
            <Button aria-label="Cancel reading statement" onClick={busy.onCancel}>
              Cancel
            </Button>
          )}
        </p>
      </Card>
    );
  }

  const ok = balance === "match" && attentionCount === 0 && warnings.length === 0;
  const neutral = balance === null && attentionCount === 0 && warnings.length === 0;
  const headline =
    lineCount === null
      ? null
      : `${lineCount === 1 ? "1 transaction" : `${lineCount} transactions`}${
          balance === null ? "" : ` · ${BALANCE_TEXT[balance]}`
        }`;
  const hasBalances = openingCents !== null || closingCents !== null;

  return (
    <Card title={title} actions={changeButton} className="statements-overview">
      {headline !== null && (
        <p
          className={`statements-overview__headline statements-overview__headline--${
            ok ? "ok" : neutral ? "neutral" : "warn"
          }`}
        >
          {ok && <span aria-hidden="true">✓ </span>}
          {headline}
        </p>
      )}
      {checkNote !== null && <p className="statements-overview__note">{checkNote}</p>}
      {warnings.length > 0 && (
        <div className="statements-overview__warnings">
          <h3 className="statements-overview__warnings-title">Check these before importing</h3>
          <ul>
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {(period !== null || hasBalances) && (
        <p className="statements-overview__facts">
          {period !== null && <span>{`${period.start} – ${period.end}`}</span>}
          {hasBalances && (
            <span>
              {openingCents !== null && (
                <span className="ui-visually-hidden">Opening balance </span>
              )}
              {openingCents !== null && <Money cents={openingCents} />}
              {openingCents !== null && closingCents !== null && (
                <span aria-hidden="true"> → </span>
              )}
              {closingCents !== null && (
                <>
                  <span className="ui-visually-hidden"> Closing balance </span>
                  <Money cents={closingCents} />
                </>
              )}
            </span>
          )}
        </p>
      )}
      {children}
    </Card>
  );
}
