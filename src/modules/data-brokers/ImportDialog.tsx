/**
 * Import wizard: pick the data-broker-removal export folder, read the full plan and report,
 * choose keep / replace / add for every person already in the book, confirm, apply. The
 * folder is only read; every imported value is shown as plain text.
 */
import { open } from "@tauri-apps/plugin-dialog";
import { useId, useState } from "react";
import { Button, Dialog, InlineAlert } from "../../components";
import {
  activeCatalog,
  applyImport,
  planImport,
  readSourceExport,
  type ConflictChoice,
  type ImportPlan,
  type ImportResult,
  type PlannedPerson,
  type PrivacyMember,
  type Repositories,
} from "../../core";
import { readExport } from "./ipc";
import { CONSENT_LABELS, folderErrorText, importErrorText, useActiveCatalog } from "./labels";

const brokerName = (id: string) => activeCatalog().find((b) => b.id === id)?.name ?? id;

const FIELD_LABELS: readonly [keyof NonNullable<PlannedPerson["fields"]>, string][] = [
  ["full_name", "Full name"],
  ["other_names", "Other names"],
  ["birth_year", "Birth year"],
  ["addresses", "Addresses"],
  ["phones", "Phone numbers"],
  ["emails", "Email addresses"],
  ["relatives", "Relatives"],
  ["consent", "Consent"],
];

const show = (v: unknown): string => {
  if (v === null || v === undefined || v === "") return "none";
  if (Array.isArray(v)) return v.length === 0 ? "none" : v.map(show).join("; ");
  if (typeof v === "object") {
    return Object.values(v as Record<string, unknown>)
      .filter((x) => x !== null && x !== "")
      .map(String)
      .join(", ");
  }
  return String(v);
};

/** A field's value as plain text; consent shows its label, never the stored value. */
const showField = (key: string, v: unknown): string =>
  key === "consent" && typeof v === "string" && v in CONSENT_LABELS
    ? CONSENT_LABELS[v as keyof typeof CONSENT_LABELS]
    : show(v);

/** The fields a replace would change, as "Label: old → new". */
function changedFields(p: PlannedPerson, existing: PrivacyMember | undefined): string[] {
  if (p.fields === null || existing === undefined) return [];
  const out: string[] = [];
  for (const [k, label] of FIELD_LABELS) {
    const before = showField(k, existing[k]);
    const after = showField(k, p.fields[k]);
    if (before !== after) out.push(`${label}: ${before} → ${after}`);
  }
  return out;
}

const CHOICE_LABELS: Readonly<Record<ConflictChoice, string>> = {
  keep: "Keep the one in the book",
  replace: "Replace it with the imported one",
  add: "Add the imported one as another person",
};

export interface ImportDialogProps {
  repos: Repositories;
  open: boolean;
  onClose: () => void;
  /** Called after a successful import. */
  onImported: () => void;
}

type Step = "pick" | "report" | "confirm" | "done";

export function ImportDialog({ repos, open: isOpen, onClose, onImported }: ImportDialogProps) {
  useActiveCatalog(repos);
  const [step, setStep] = useState<Step>("pick");
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [members, setMembers] = useState<PrivacyMember[]>([]);
  const [choices, setChoices] = useState<Record<string, ConflictChoice>>({});
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const reasonId = useId();

  const reset = () => {
    setStep("pick");
    setPlan(null);
    setChoices({});
    setError(null);
    setResult(null);
  };
  const close = () => {
    reset();
    onClose();
  };

  async function pick() {
    setError(null);
    let dir: string | string[] | null;
    try {
      dir = await open({ directory: true, title: "Choose the data-broker-removal export folder" });
    } catch {
      setError("The folder picker could not be opened.");
      return;
    }
    if (typeof dir !== "string") return;
    setBusy(true);
    try {
      let read;
      try {
        read = await readExport(dir);
      } catch (e) {
        setError(folderErrorText(e));
        return;
      }
      const planned = await planImport(repos, readSourceExport(read));
      setMembers(await repos.privacyMembers.list());
      setPlan(planned);
      setChoices({});
      setStep("report");
    } catch (e) {
      setError(importErrorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (plan === null) return;
    setBusy(true);
    setError(null);
    try {
      const r = await applyImport(repos, plan, choices, new Date());
      setResult(r);
      setStep("done");
      onImported();
    } catch (e) {
      setError(`Nothing was changed. ${importErrorText(e)}`);
      setStep("report");
    } finally {
      setBusy(false);
    }
  }

  const conflicts = plan?.people.filter((p) => p.action === "conflict") ?? [];
  const allChosen = conflicts.every((p) => choices[p.source.id] !== undefined);
  const toAdd = plan?.people.filter((p) => p.action === "add") ?? [];
  const letters = plan?.letters ?? [];
  const lettersIn = letters.filter((l) => l.status === "import" && !l.inBook);
  const picked = Object.values(choices);
  // Nothing to write: no one to add, no letters, no settings, and every conflict kept as it is.
  const importsNothing =
    toAdd.length === 0 &&
    lettersIn.length === 0 &&
    (plan?.settings.imported.length ?? 0) === 0 &&
    conflicts.every((p) => choices[p.source.id] === "keep");
  // Why Import is off, said next to it so a disabled button never leaves the user guessing.
  const importReason = !allChosen
    ? "Choose what to do with each person who is already in the book."
    : importsNothing
      ? "There is nothing to import: no new people, letters or settings, and everyone already in the book is kept."
      : null;
  const nameOf = (i: number) => plan?.people[i]?.source.full_name || "Unnamed person";
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

  let body;
  let footer;
  if (step === "pick") {
    body = (
      <>
        <p>
          Choose the export folder of the data-broker-removal project. fin-app only reads it and
          shows you everything before anything is added.
        </p>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </>
    );
    footer = (
      <>
        <Button variant="secondary" onClick={close}>
          Cancel
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void pick()}>
          {busy ? "Reading…" : "Choose folder"}
        </Button>
      </>
    );
  } else if (step === "report" && plan !== null) {
    body = (
      <div className="data-brokers-import">
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
        {plan.message !== null && (
          <InlineAlert tone="warning">{`Nothing to import: ${plan.message}.`}</InlineAlert>
        )}
        {importReason !== null && (
          <p id={reasonId} className="ui-field__hint">
            {importReason}
          </p>
        )}
        <h3>{`People to add (${toAdd.length})`}</h3>
        <ul>
          {toAdd.map((p) => (
            <li key={p.source.id}>{p.source.full_name}</li>
          ))}
        </ul>
        <h3>{`Already in the book (${conflicts.length})`}</h3>
        {conflicts.map((p) => {
          const existing = members.find((m) => m.id === p.existingId);
          const choice = choices[p.source.id];
          const changes = changedFields(p, existing);
          return (
            <fieldset key={p.source.id} className="data-brokers-conflict">
              <legend>{p.source.full_name}</legend>
              {p.possibleNamesake === true && (
                <p className="data-brokers-namesake">
                  Possibly a different person with the same name
                </p>
              )}
              {(["keep", "replace", "add"] as const).map((c) => (
                <label key={c} className="data-brokers-choice">
                  <input
                    type="radio"
                    name={`choice-${p.source.id}`}
                    checked={choice === c}
                    onChange={() => setChoices((prev) => ({ ...prev, [p.source.id]: c }))}
                  />{" "}
                  {CHOICE_LABELS[c]}
                </label>
              ))}
              {choice === "replace" && (
                <div>
                  {changes.length === 0 ? (
                    <p>Nothing would change.</p>
                  ) : (
                    <ul aria-label={`Fields that will change for ${p.source.full_name}`}>
                      {changes.map((c, i) => (
                        <li key={`${p.source.id}-change-${i}`}>{c}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              {p.reasons.length > 0 && (
                <ul>
                  {p.reasons.map((r, i) => (
                    <li key={`${p.source.id}-reason-${i}`}>{r}</li>
                  ))}
                </ul>
              )}
            </fieldset>
          );
        })}
        {plan.people.some((p) => p.action === "not_imported") && (
          <>
            <h3>Not imported: people</h3>
            <ul>
              {plan.people
                .filter((p) => p.action === "not_imported")
                .map((p) => (
                  <li key={p.source.id || `person-${p.index}`}>
                    {p.source.full_name || `Person ${p.index + 1}`}
                    <ul>
                      {p.reasons.map((r, i) => (
                        <li key={`reason-${i}`}>{r}</li>
                      ))}
                    </ul>
                  </li>
                ))}
            </ul>
          </>
        )}
        {toAdd.some((p) => p.reasons.length > 0) && (
          <>
            <h3>Fields left out of people to add</h3>
            <ul>
              {toAdd.flatMap((p) =>
                p.reasons.map((r, i) => (
                  <li key={`${p.source.id}-left-${i}`}>{`${p.source.full_name}: ${r}`}</li>
                )),
              )}
            </ul>
          </>
        )}
        <h3>Settings</h3>
        <p>
          {plan.settings.imported.length === 0
            ? "No settings will be imported."
            : `Imported: ${plan.settings.imported.join(", ")}.`}
        </p>
        {plan.settings.notImported.length > 0 && (
          <ul>
            {plan.settings.notImported.map((n, i) => (
              <li key={`setting-note-${i}`}>{`${n.item}: ${n.reason}`}</li>
            ))}
          </ul>
        )}
        <h3>{`Letters to add (${lettersIn.length})`}</h3>
        <ul>
          {lettersIn.map((l) => (
            <li key={`${l.person}-${l.broker_id}-${l.kind}`}>
              {`${nameOf(l.personIndex)} to ${brokerName(l.broker_id)} (${l.kind})`}
            </li>
          ))}
        </ul>
        {letters.some((l) => l.status !== "import" || l.inBook) && (
          <>
            <h3>Letters skipped or not imported</h3>
            <ul>
              {letters
                .filter((l) => l.status !== "import" || l.inBook)
                .map((l) => (
                  <li key={`${l.person}-${l.broker_id}-${l.kind}`}>
                    {`${nameOf(l.personIndex)} to ${brokerName(l.broker_id)} (${l.kind}): ${
                      l.reason ?? "already in the book"
                    }`}
                  </li>
                ))}
            </ul>
          </>
        )}
        {plan.notImported.length > 0 && (
          <>
            <h3>Files and fields not imported</h3>
            <ul>
              {plan.notImported.map((n, i) => (
                <li key={`not-imported-${i}`}>
                  {`${n.item}: ${n.reason}${n.count !== undefined ? ` (${n.count})` : ""}`}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    );
    footer = (
      <>
        <Button variant="secondary" onClick={close}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={!allChosen || importsNothing || busy}
          aria-describedby={importReason === null ? undefined : reasonId}
          onClick={() => setStep("confirm")}
        >
          Import
        </Button>
      </>
    );
  } else if (step === "confirm" && plan !== null) {
    body = (
      <>
        <p>This will change your book:</p>
        <ul>
          <li>{`${count(toAdd.length, "person", "people")} added`}</li>
          <li>{`${picked.filter((c) => c === "replace").length} replaced, ${picked.filter((c) => c === "add").length} added as another person, ${picked.filter((c) => c === "keep").length} kept as they are`}</li>
          <li>{`${count(lettersIn.length, "sent letter", "sent letters")} added`}</li>
          <li>{`${count(plan.settings.imported.length, "setting", "settings")} imported`}</li>
        </ul>
        <p>It all happens together: if anything fails, nothing is changed.</p>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </>
    );
    footer = (
      <>
        <Button variant="secondary" onClick={() => setStep("report")}>
          Back
        </Button>
        <Button variant="primary" disabled={busy} onClick={() => void apply()}>
          {busy ? "Importing…" : "Confirm import"}
        </Button>
      </>
    );
  } else {
    body = (
      <>
        <InlineAlert tone="success">Import finished.</InlineAlert>
        {result !== null && (
          <ul>
            <li>{`${count(result.peopleAdded, "person", "people")} added`}</li>
            <li>{`${result.peopleReplaced} replaced, ${result.peopleKept} kept`}</li>
            <li>{`${count(result.lettersAdded, "letter", "letters")} added, ${result.lettersSkipped} skipped`}</li>
            <li>{`${result.notImported} not imported`}</li>
          </ul>
        )}
      </>
    );
    footer = (
      <Button variant="primary" onClick={close}>
        Close
      </Button>
    );
  }

  return (
    <Dialog open={isOpen} title="Import from data-broker-removal" onClose={close} footer={footer}>
      {body}
    </Dialog>
  );
}
