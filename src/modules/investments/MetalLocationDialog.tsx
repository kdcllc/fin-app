/** Dialog: add, rename or archive a place where metal is kept (a metals vault). */
import { useState } from "react";
import { Button, Dialog, Field, TextInput } from "../../components";
import {
  archiveMetalLocation,
  createMetalLocation,
  updateMetalLocation,
  type MetalLocation,
  type Repositories,
} from "../../core";
import { errorText } from "./data";

export type MetalLocationMode =
  | { kind: "add"; name?: string }
  | { kind: "edit"; location: MetalLocation }
  | { kind: "archive"; location: MetalLocation };

export interface MetalLocationDialogProps {
  repos: Repositories;
  mode: MetalLocationMode;
  onClose: () => void;
  onSaved: (message: string) => void;
}

export function MetalLocationDialog({ repos, mode, onClose, onSaved }: MetalLocationDialogProps) {
  const [name, setName] = useState(
    mode.kind === "add" ? (mode.name ?? "") : mode.location.account.name,
  );
  const [institution, setInstitution] = useState(
    mode.kind === "edit" ? (mode.location.details.institution ?? "") : "",
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const inst = institution.trim() === "" ? null : institution.trim();
      if (mode.kind === "add") {
        await createMetalLocation(repos, { name: name.trim(), institution: inst });
        onSaved(`Location "${name.trim()}" added.`);
      } else if (mode.kind === "edit") {
        await updateMetalLocation(repos, mode.location.account.id, {
          name: name.trim(),
          institution: inst,
        });
        onSaved("Location updated.");
      } else {
        await archiveMetalLocation(repos, mode.location.account.id);
        onSaved(`Location "${mode.location.account.name}" archived.`);
      }
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const title =
    mode.kind === "add"
      ? "Add location"
      : mode.kind === "edit"
        ? "Rename location"
        : "Archive location";
  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            {mode.kind === "archive" ? "Archive" : "Save"}
          </Button>
        </>
      }
    >
      <div className="investments-form">
        {mode.kind === "archive" ? (
          <p>
            Archive &quot;{mode.location.account.name}&quot;? A location that still holds pieces or
            cash cannot be archived.
          </p>
        ) : (
          <>
            <Field label="Name" required>
              <TextInput
                autoComplete="off"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label="Institution">
              <TextInput
                autoComplete="off"
                value={institution}
                onChange={(e) => setInstitution(e.target.value)}
              />
            </Field>
          </>
        )}
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
