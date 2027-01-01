/** Review table for statement files chosen for upload: month, basis, optional balance. */
import { X } from "lucide-react";
import { Button, Checkbox, TextInput } from "../../components";

export type UploadRowStatus = "pending" | "stored" | "already" | "error";

export interface UploadRow {
  key: string;
  path: string;
  name: string;
  /** `YYYY-MM` or "" when unknown. */
  month: string;
  basis: "text" | "filename" | "none" | "chosen";
  balanceText: string;
  status: UploadRowStatus;
  message: string | null;
}

const BASIS_TEXT: Record<UploadRow["basis"], string> = {
  text: "from statement text",
  filename: "from file name",
  none: "not found",
  chosen: "set by you",
};

export interface StatementUploadReviewProps {
  rows: UploadRow[];
  /** Files skipped because they are not statement files. */
  skipped: string[];
  storeWithoutMonth: boolean;
  onStoreWithoutMonth: (value: boolean) => void;
  onChange: (key: string, change: Partial<UploadRow>) => void;
  onRemove: (key: string) => void;
  onStore: () => void;
  onCancel: () => void;
  busy: boolean;
}

export function StatementUploadReview({
  rows,
  skipped,
  storeWithoutMonth,
  onStoreWithoutMonth,
  onChange,
  onRemove,
  onStore,
  onCancel,
  busy,
}: StatementUploadReviewProps) {
  const pending = rows.filter((r) => r.status === "pending" || r.status === "error");
  const missingMonth = pending.some((r) => r.month === "");
  const finished = pending.length === 0 && rows.length > 0;
  const blocked = pending.length === 0 || (missingMonth && !storeWithoutMonth);
  return (
    <section className="statement-review" aria-label="Review statements to store">
      {skipped.length > 0 ? (
        <ul className="statement-review__skipped" aria-label="Skipped files">
          {skipped.map((name) => (
            <li key={name}>{name}: not a statement file, skipped</li>
          ))}
        </ul>
      ) : null}
      {rows.length > 0 ? (
        <table className="statement-review__table">
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Month</th>
              <th scope="col">Ending balance</th>
              <th scope="col">Result</th>
              <th scope="col">
                <span className="visually-hidden">Remove</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="statement-review__name" title={r.path}>
                  {r.name}
                </td>
                <td>
                  <TextInput
                    type="month"
                    aria-label={`Month of ${r.name}`}
                    value={r.month}
                    disabled={busy || r.status === "stored" || r.status === "already"}
                    onChange={(e) =>
                      onChange(r.key, { month: e.currentTarget.value, basis: "chosen" })
                    }
                  />
                  <div className="statement-review__basis">{BASIS_TEXT[r.basis]}</div>
                </td>
                <td>
                  <TextInput
                    inputMode="decimal"
                    aria-label={`Ending balance of ${r.name}`}
                    placeholder="Optional"
                    value={r.balanceText}
                    disabled={busy || r.status === "stored" || r.status === "already"}
                    onChange={(e) => onChange(r.key, { balanceText: e.currentTarget.value })}
                  />
                </td>
                <td className="statement-review__result" role="status">
                  {r.status === "stored" ? "Stored" : null}
                  {r.status === "already" ? "already stored" : null}
                  {r.status === "error" ? r.message : null}
                </td>
                <td>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<X size={14} aria-hidden="true" />}
                    aria-label={`Remove ${r.name} from the list`}
                    disabled={busy}
                    onClick={() => onRemove(r.key)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      <div className="statement-review__footer">
        <Checkbox
          label="Store without month"
          checked={storeWithoutMonth}
          onChange={(e) => onStoreWithoutMonth(e.currentTarget.checked)}
        />
        {finished ? (
          // Everything is stored: one way out, not two that do the same.
          <Button variant="primary" onClick={onCancel} disabled={busy}>
            Done
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onCancel} disabled={busy}>
              Close review
            </Button>
            <Button variant="primary" onClick={onStore} disabled={blocked || busy} loading={busy}>
              {`Store ${pending.length} ${pending.length === 1 ? "statement" : "statements"}`}
            </Button>
          </>
        )}
      </div>
    </section>
  );
}
