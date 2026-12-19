/** Upload a package of files to a policy, one kind per file, with per-file progress. */
import { useState, type ChangeEvent } from "react";
import { Button, Field, InlineAlert, Select } from "../../components";
import type { InsuranceDocumentKind, Repositories } from "../../core";
import { storeInsuranceDocument } from "../../bill-library";
import { pagesReadText } from "./document-text";

const KINDS: Array<{ value: InsuranceDocumentKind; label: string }> = [
  { value: "declarations", label: "Declarations" },
  { value: "policy", label: "Policy" },
  { value: "endorsement", label: "Endorsement" },
  { value: "other", label: "Other" },
];

interface Item {
  file: File;
  kind: InsuranceDocumentKind;
  state: "waiting" | "storing" | "stored" | "error";
  message: string;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("The file could not be read."));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

export function PackageUpload({
  repos,
  policyId,
  onStored,
}: {
  repos: Repositories;
  policyId: number;
  onStored: () => void;
}) {
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);

  function pick(event: ChangeEvent<HTMLInputElement>): void {
    const files = Array.from(event.target.files ?? []);
    setItems(files.map((file) => ({ file, kind: "policy", state: "waiting", message: "" })));
  }

  const patch = (index: number, change: Partial<Item>): void =>
    setItems((list) => list.map((it, i) => (i === index ? { ...it, ...change } : it)));

  async function upload(): Promise<void> {
    setBusy(true);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.state === "stored") continue;
      patch(i, { state: "storing", message: "Storing…" });
      try {
        const base64 = await readBase64(item.file);
        const result = await storeInsuranceDocument(repos, {
          policyId,
          kind: item.kind,
          source: "upload",
          file: { base64, name: item.file.name },
        });
        patch(i, {
          state: "stored",
          message: pagesReadText(result.document),
        });
      } catch (e) {
        patch(i, { state: "error", message: e instanceof Error ? e.message : "Upload failed." });
      }
    }
    setBusy(false);
    onStored();
  }

  return (
    <section className="insurance-upload" aria-label="Upload package">
      <h3>Upload package</h3>
      <Field label="Files">
        <input type="file" multiple onChange={pick} disabled={busy} />
      </Field>
      {items.length > 0 ? (
        <ul className="insurance-upload__list">
          {items.map((item, index) => (
            <li key={`${item.file.name}-${index}`} className="insurance-upload__item">
              <span className="insurance-upload__name">{item.file.name}</span>
              <Select
                aria-label={`Kind of ${item.file.name}`}
                value={item.kind}
                disabled={busy || item.state === "stored"}
                onChange={(e) => patch(index, { kind: e.target.value as InsuranceDocumentKind })}
              >
                {KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </Select>
              {item.state === "error" ? (
                <InlineAlert tone="error">{`${item.file.name}: ${item.message}`}</InlineAlert>
              ) : (
                <span className="insurance-upload__status" role="status">
                  {item.message}
                </span>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <Button variant="primary" disabled={busy || items.length === 0} onClick={() => void upload()}>
        {`Upload ${items.length} ${items.length === 1 ? "file" : "files"}`}
      </Button>
    </section>
  );
}
