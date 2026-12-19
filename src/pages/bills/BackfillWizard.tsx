/**
 * Backfill wizard: import bill files from an old folder (`<payee>/<year>/<file>`) into the
 * book's bills library. Originals are copied, never modified. Five steps: folder, scan summary,
 * payee mapping, unrecognised files, import with a final report.
 */
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button, Checkbox, Dialog, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  extractBillFields,
  statementNameKey,
  type BillDocumentKind,
  type Repositories,
  type UnrecognisedReason,
} from "../../core";
import {
  rewriteIndexes,
  scanBackfillSource,
  storeBillDocument,
  type BackfillScan,
} from "../../bill-library";
import { MONTH_OPTIONS, baseName, errorText, kindLabel, periodOf } from "./bill-ui-helpers";

const NEW = "new";

const REASON_TEXT: Record<UnrecognisedReason, string> = {
  too_shallow: "not inside a payee and year folder",
  extra_nesting: "nested deeper than payee/year/file",
  junk_file: "system or hidden file",
  no_extension: "no file extension",
  year_mismatch: "file year differs from its folder year",
  invalid_month: "month is not 1 to 12",
  no_month: "no month in the name",
  unknown_kind: "name does not say statement or payment",
};

const SKIP_TEXT: Record<string, string> = {
  symlink: "link, not followed",
  unreadable: "could not be read",
  too_deep: "too many folder levels",
  system: "hidden or system file",
};

interface Decision {
  leave: boolean;
  payee: string;
  month: number;
  year: string;
  kind: BillDocumentKind;
}

interface Report {
  imported: string[];
  already: string[];
  leftOut: string[];
  skipped: string[];
  failed: Array<{ name: string; reason: string }>;
}

export interface BackfillWizardProps {
  repos: Repositories;
  onClose: () => void;
  /** After an import run (even partial): the grid should refresh. */
  onImported: () => void;
}

function decided(d: Decision | undefined): boolean {
  if (d === undefined) return false;
  if (d.leave) return true;
  const y = Number.parseInt(d.year, 10);
  return d.payee !== "" && Number.isInteger(y) && y > 1900 && y < 2200;
}

export function BackfillWizard({ repos, onClose, onImported }: BackfillWizardProps) {
  const [step, setStep] = useState(1);
  const [root, setRoot] = useState<string | null>(null);
  const [scan, setScan] = useState<BackfillScan | null>(null);
  const [payees, setPayees] = useState<Array<{ id: number; name: string }>>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [progress, setProgress] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void repos.payees.list().then(
      (list) => {
        if (live) setPayees(list.map((p) => ({ id: p.id, name: p.name })));
      },
      (e: unknown) => {
        if (live) setError(errorText(e));
      },
    );
    return () => {
      live = false;
    };
  }, [repos]);

  async function chooseFolder() {
    setError(null);
    try {
      const picked = await open({ directory: true, multiple: false });
      if (typeof picked !== "string") return;
      setRoot(picked);
      setBusy(true);
      const result = await scanBackfillSource(picked);
      setScan(result);
      const byKey = new Map<string, number>();
      for (const p of payees) {
        const key = statementNameKey(p.name);
        if (key !== null && !byKey.has(key)) byKey.set(key, p.id);
      }
      const initial: Record<string, string> = {};
      for (const r of result.recognised) {
        const label = r.classification.payeeLabel;
        const key = statementNameKey(label);
        const hit = key === null ? undefined : byKey.get(key);
        initial[label] = hit === undefined ? NEW : String(hit);
      }
      setMapping(initial);
      const dec: Record<string, Decision> = {};
      for (const u of result.unrecognised) {
        dec[u.entry.absolutePath] = {
          leave: false,
          payee: "",
          month: 1,
          year: String(new Date().getFullYear()),
          kind: "statement",
        };
      }
      setDecisions(dec);
      setStep(2);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function setDecision(path: string, patch: Partial<Decision>) {
    setDecisions((cur) => ({ ...cur, [path]: { ...cur[path], ...patch } }));
  }

  async function runImport() {
    if (scan === null) return;
    setBusy(true);
    setError(null);
    const out: Report = { imported: [], already: [], leftOut: [], skipped: [], failed: [] };
    for (const s of scan.skipped) {
      out.skipped.push(
        `${s.relativeSegments.join("/")} (${SKIP_TEXT[s.skippedReason ?? ""] ?? "skipped"})`,
      );
    }
    const jobs: Array<{
      path: string;
      label: string;
      payee: string;
      year: number;
      month: number;
      kind: BillDocumentKind;
    }> = [];
    for (const r of scan.recognised) {
      jobs.push({
        path: r.entry.absolutePath,
        label: r.classification.payeeLabel,
        payee: mapping[r.classification.payeeLabel] ?? NEW,
        year: r.classification.year,
        month: r.classification.month,
        kind: r.classification.kind,
      });
    }
    for (const u of scan.unrecognised) {
      const d = decisions[u.entry.absolutePath];
      if (d === undefined || d.leave) {
        out.leftOut.push(
          `${u.entry.relativeSegments.join("/")} (${REASON_TEXT[u.classification.reason]})`,
        );
        continue;
      }
      jobs.push({
        path: u.entry.absolutePath,
        label: "",
        payee: d.payee,
        year: Number.parseInt(d.year, 10),
        month: d.month,
        kind: d.kind,
      });
    }
    const created = new Map<string, number>();
    let n = 0;
    for (const job of jobs) {
      n += 1;
      const name = baseName(job.path);
      setProgress(`Importing ${n} of ${jobs.length}: ${name}`);
      try {
        let payeeId: number;
        if (job.payee === NEW) {
          const known = created.get(job.label);
          if (known !== undefined) payeeId = known;
          else {
            payeeId = (await repos.payees.insert({ name: job.label })).id;
            created.set(job.label, payeeId);
          }
        } else payeeId = Number(job.payee);
        const result = await storeBillDocument(repos, {
          payeeId,
          period: periodOf(job.year, job.month),
          kind: job.kind,
          source: "backfill",
          file: { path: job.path },
        });
        if (!result.added) {
          out.already.push(name);
          continue;
        }
        // Text + regex fields only, saved as unreviewed (goal decision D7).
        if (job.kind === "statement" && !result.bill.fields_reviewed) {
          const pages = await repos.bills.listPages("bill", result.document.id);
          if (pages.length > 0) {
            const ex = extractBillFields(
              pages.map((p) => p.text),
              "statement",
            );
            await repos.bills.updateFields(result.bill.id, {
              ...(result.bill.amount_due_cents === null && ex.amountDue
                ? { amount_due_cents: ex.amountDue.value }
                : {}),
              ...(result.bill.due_date === null && ex.dueDate
                ? { due_date: ex.dueDate.value }
                : {}),
              ...(result.bill.statement_date === null && ex.statementDate
                ? { statement_date: ex.statementDate.value }
                : {}),
              reviewed: false,
            });
          }
        }
        out.imported.push(result.warning ? `${name} (${result.warning})` : name);
      } catch (e) {
        out.failed.push({ name, reason: errorText(e) });
      }
    }
    try {
      await rewriteIndexes(repos);
    } catch (e) {
      console.warn("Bill index files could not be updated", e);
    }
    setProgress(null);
    setReport(out);
    setStep(6);
    setBusy(false);
    onImported();
  }

  const unrecognisedPending =
    scan?.unrecognised.filter((u) => !decided(decisions[u.entry.absolutePath])).length ?? 0;
  const labels = scan ? [...new Set(scan.recognised.map((r) => r.classification.payeeLabel))] : [];
  const total = scan ? scan.recognised.length + scan.unrecognised.length + scan.skipped.length : 0;

  return (
    <Dialog
      open
      title="Import bills from a folder"
      onClose={busy ? () => undefined : onClose}
      className="bills-wizard"
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {step === 6 ? "Close" : "Cancel"}
          </Button>
          {step === 2 && (
            <Button variant="primary" onClick={() => setStep(3)}>
              Next: payees
            </Button>
          )}
          {step === 3 && (
            <Button variant="primary" onClick={() => setStep(4)}>
              Next: other files
            </Button>
          )}
          {step === 4 && (
            <Button variant="primary" disabled={unrecognisedPending > 0} onClick={() => setStep(5)}>
              Next: import
            </Button>
          )}
          {step === 5 && (
            <Button variant="primary" disabled={busy} onClick={() => void runImport()}>
              Start import
            </Button>
          )}
        </>
      }
    >
      <p className="muted">
        Your original files are never changed or moved. They are copied into the bills folder of
        this book.
      </p>
      {error && (
        <InlineAlert tone="error" onDismiss={() => setError(null)}>
          {error}
        </InlineAlert>
      )}

      {step === 1 && (
        <div>
          <h3>Step 1 of 5: choose the folder</h3>
          <p>
            Pick the old folder. Files should sit in payee/year folders and be named like
            03-2024-statement.pdf.
          </p>
          <Button variant="primary" disabled={busy} onClick={() => void chooseFolder()}>
            Choose folder
          </Button>
          {root !== null && <p>{`Folder: ${root}`}</p>}
        </div>
      )}

      {step === 2 && scan !== null && (
        <div>
          <h3>Step 2 of 5: what was found</h3>
          <ul>
            <li>{`Recognised: ${scan.recognised.length}`}</li>
            <li>{`Unrecognised: ${scan.unrecognised.length}`}</li>
            <li>{`Skipped: ${scan.skipped.length}`}</li>
          </ul>
          <p>{`Total files: ${total}`}</p>
        </div>
      )}

      {step === 3 && scan !== null && (
        <div>
          <h3>Step 3 of 5: match payees</h3>
          {labels.length === 0 && <p className="muted">No recognised files, nothing to match.</p>}
          {labels.map((label) => (
            <Field key={label} label={`Payee for folder "${label}"`}>
              <Select
                value={mapping[label] ?? NEW}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setMapping((cur) => ({ ...cur, [label]: v }));
                }}
              >
                <option value={NEW}>{`Create payee "${label}"`}</option>
                {payees.map((p) => (
                  <option key={p.id} value={String(p.id)}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
          ))}
        </div>
      )}

      {step === 4 && scan !== null && (
        <div>
          <h3>Step 4 of 5: files that were not recognised</h3>
          {scan.unrecognised.length === 0 && <p className="muted">Every file was recognised.</p>}
          {unrecognisedPending > 0 && (
            <p role="status">{`${unrecognisedPending} files still need a payee and month, or Leave out.`}</p>
          )}
          {scan.unrecognised.map((u) => {
            const path = u.entry.absolutePath;
            const d = decisions[path];
            const name = u.entry.relativeSegments.join("/");
            return (
              <fieldset key={path} className="bills-wizard__row">
                <legend>{name}</legend>
                <p className="muted">{REASON_TEXT[u.classification.reason]}</p>
                <Checkbox
                  label={`Leave out ${name}`}
                  checked={d?.leave ?? false}
                  onChange={(e) => setDecision(path, { leave: e.currentTarget.checked })}
                />
                {!d?.leave && (
                  <div className="grid-cell-form">
                    <Field label={`Payee for ${name}`}>
                      <Select
                        value={d?.payee ?? ""}
                        onChange={(e) => setDecision(path, { payee: e.currentTarget.value })}
                      >
                        <option value="">Choose a payee</option>
                        {payees.map((p) => (
                          <option key={p.id} value={String(p.id)}>
                            {p.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label={`Month for ${name}`}>
                      <Select
                        value={String(d?.month ?? 1)}
                        onChange={(e) =>
                          setDecision(path, { month: Number(e.currentTarget.value) })
                        }
                      >
                        {MONTH_OPTIONS.map((m) => (
                          <option key={m.value} value={String(m.value)}>
                            {m.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label={`Year for ${name}`}>
                      <TextInput
                        inputMode="numeric"
                        value={d?.year ?? ""}
                        onChange={(e) => setDecision(path, { year: e.currentTarget.value })}
                      />
                    </Field>
                    <Field label={`Kind for ${name}`}>
                      <Select
                        value={d?.kind ?? "statement"}
                        onChange={(e) =>
                          setDecision(path, { kind: e.currentTarget.value as BillDocumentKind })
                        }
                      >
                        <option value="statement">{kindLabel("statement")}</option>
                        <option value="payment">{kindLabel("payment")}</option>
                        <option value="other">{kindLabel("other")}</option>
                      </Select>
                    </Field>
                  </div>
                )}
              </fieldset>
            );
          })}
          {scan.skipped.length > 0 && (
            <>
              <h4>Skipped files</h4>
              <ul>
                {scan.skipped.map((s) => (
                  <li key={s.absolutePath}>
                    {`${s.relativeSegments.join("/")} - ${SKIP_TEXT[s.skippedReason ?? ""] ?? "skipped"}`}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      {step === 5 && scan !== null && (
        <div>
          <h3>Step 5 of 5: import</h3>
          <p>
            The text of each PDF is read and the amount and dates are filled in where they are
            found. They are marked not reviewed; check them later in the bill panel.
          </p>
          {progress !== null && <p role="status">{progress}</p>}
        </div>
      )}

      {step === 6 && report !== null && (
        <div role="region" aria-label="Import report">
          <h3>Import finished</h3>
          <ul>
            <li>{`Imported: ${report.imported.length}`}</li>
            <li>{`Already imported: ${report.already.length}`}</li>
            <li>{`Left out: ${report.leftOut.length}`}</li>
            <li>{`Skipped: ${report.skipped.length}`}</li>
            <li>{`Failed: ${report.failed.length}`}</li>
          </ul>
          {report.leftOut.length > 0 && (
            <>
              <h4>Left out</h4>
              <ul>
                {report.leftOut.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </>
          )}
          {report.imported.length > 0 && (
            <>
              <h4>Imported</h4>
              <ul>
                {report.imported.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </>
          )}
          {report.skipped.length > 0 && (
            <>
              <h4>Skipped</h4>
              <ul>
                {report.skipped.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </>
          )}
          {report.already.length > 0 && (
            <>
              <h4>Already imported</h4>
              <ul>
                {report.already.map((x) => (
                  <li key={x}>{`${x} - already imported`}</li>
                ))}
              </ul>
            </>
          )}
          {report.failed.length > 0 && (
            <>
              <h4>Failed</h4>
              <ul>
                {report.failed.map((x) => (
                  <li key={x.name}>{`${x.name}: ${x.reason}`}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}
