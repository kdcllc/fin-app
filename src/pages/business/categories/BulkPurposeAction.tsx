/** "Set purpose…" for ticked categories: confirm, apply in one write, offer Undo. */
import { useRef, useState } from "react";
import { Button, Dialog, Field, InlineAlert, Select, Toast } from "../../../components";
import {
  listBusinesses,
  setCategoriesPurpose,
  undoCategoriesPurpose,
  type Business,
  type CategoriesPurposeUndo,
} from "../../../core";
import type { CategoryBulkActionProps } from "../../../modules/types";
import {
  PAST_YEARS_NOTE,
  PERSONAL_KEY,
  PERSONAL_LABEL,
  businessKey,
  keyToPurpose,
} from "./purpose-text";

const UNDO_MS = 15000;

interface Notice {
  id: number;
  message: string;
  tone: "success" | "warning" | "error";
  undo?: CategoriesPurposeUndo;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function BulkPurposeAction({
  repos,
  accountIds,
  onChanged,
  disabledReason,
}: CategoryBulkActionProps) {
  const [open, setOpen] = useState(false);
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [choice, setChoice] = useState(PERSONAL_KEY);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const noticeId = useRef(0);
  const show = (next: Omit<Notice, "id">) => {
    noticeId.current += 1;
    setNotice({ ...next, id: noticeId.current });
  };

  async function start() {
    setError(null);
    setChoice(PERSONAL_KEY);
    setOpen(true);
    try {
      setBusinesses(await listBusinesses(repos));
    } catch (e) {
      setError(messageOf(e));
    }
  }

  async function apply() {
    setBusy(true);
    setError(null);
    try {
      const { changed, undo } = await setCategoriesPurpose(repos, accountIds, keyToPurpose(choice));
      setOpen(false);
      show({
        message: `Purpose set on ${changed} ${changed === 1 ? "category" : "categories"}.`,
        tone: "success",
        undo,
      });
      onChanged();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  }

  async function undo(value: CategoriesPurposeUndo) {
    setNotice(null);
    try {
      const result = await undoCategoriesPurpose(repos, value);
      show({
        message:
          `Undone: ${result.restored} ${result.restored === 1 ? "category" : "categories"} restored.` +
          (result.changed_since > 0
            ? ` ${result.changed_since} had changed since and stayed.`
            : ""),
        tone: result.changed_since > 0 ? "warning" : "success",
      });
      onChanged();
    } catch (e) {
      show({ message: `Undo failed. ${messageOf(e)}`, tone: "error" });
    }
  }

  const undoValue = notice?.undo;
  return (
    <>
      <Button
        size="sm"
        disabled={accountIds.length === 0 || disabledReason !== undefined}
        title={disabledReason}
        onClick={() => void start()}
      >
        Set purpose…
      </Button>
      <Dialog
        open={open}
        title="Set purpose"
        onClose={() => setOpen(false)}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>Cancel</Button>
            <Button variant="primary" disabled={busy} onClick={() => void apply()}>
              {`Set purpose on ${accountIds.length} ${accountIds.length === 1 ? "category" : "categories"}`}
            </Button>
          </>
        }
      >
        <div className="entity-form">
          {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
          <Field label="Purpose">
            <Select value={choice} onChange={(event) => setChoice(event.currentTarget.value)}>
              <option value={PERSONAL_KEY}>{PERSONAL_LABEL}</option>
              {businesses.map((b) => (
                <option key={b.id} value={businessKey(b.id)}>
                  {b.name}
                </option>
              ))}
            </Select>
          </Field>
          <p>{PAST_YEARS_NOTE}</p>
          <p>
            A tax line that belongs to the old purpose is removed. You can undo this right after.
          </p>
        </div>
      </Dialog>
      <Toast
        key={notice?.id ?? 0}
        message={notice?.message ?? null}
        tone={notice?.tone}
        durationMs={UNDO_MS}
        onDismiss={() => setNotice(null)}
        action={
          undoValue === undefined
            ? undefined
            : { label: "Undo", onClick: () => void undo(undoValue) }
        }
      />
    </>
  );
}
