/**
 * Upload a bill statement or payment file: pick payee, month and kind, read the PDF text,
 * pre-fill the fields (regex, optionally AI) with their source snippets, let the user review,
 * then store the file through `storeBillDocument`.
 */
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Button, Checkbox, Dialog, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  canonicalBillName,
  extractBillFields,
  extractBillFieldsWithAi,
  type BillExtraction,
  type ExtractedField,
  type Repositories,
} from "../../core";
import {
  BillLibraryError,
  readDocumentPages,
  storeBillDocument,
  type StoredFileInput,
} from "../../bill-library";
import { loadAiSettings, resolveStatementsModel } from "../../ai-settings";
import { createOllamaProvider } from "../../llm-bridge";
import { parseCurrencyToCents } from "../../ui-format";
import {
  MONTH_OPTIONS,
  baseName,
  centsToInputText,
  errorText,
  fileToBase64,
  kindLabel,
  periodOf,
} from "./bill-ui-helpers";

const NEW_PAYEE = "new";

export interface BillUploadDialogProps {
  repos: Repositories;
  initialPayeeId?: number | null;
  initialYear: number;
  initialMonth?: number;
  onClose: () => void;
  /** Called after a successful save; `warning` is a non-fatal problem (index file, unread text). */
  onSaved: (message: string, warning?: string) => void;
}

interface AiConfig {
  baseUrl: string;
  model: string;
  numCtx: number;
}

function ext(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

function Snippet({ field }: { field: ExtractedField<unknown> | null }) {
  if (field === null) return null;
  return (
    <span className="bills-snippet">
      {`Read from: "${field.snippet}" (${field.origin === "ai" ? "AI" : "text"}, ${field.confidence} confidence)`}
    </span>
  );
}

export function BillUploadDialog({
  repos,
  initialPayeeId = null,
  initialYear,
  initialMonth,
  onClose,
  onSaved,
}: BillUploadDialogProps) {
  const [payees, setPayees] = useState<Array<{ id: number; name: string }>>([]);
  const [payeeChoice, setPayeeChoice] = useState<string>(
    initialPayeeId === null ? "" : String(initialPayeeId),
  );
  const [newPayeeName, setNewPayeeName] = useState("");
  const [year, setYear] = useState(String(initialYear));
  const [month, setMonth] = useState(initialMonth ?? new Date().getMonth() + 1);
  const [kind, setKind] = useState<"statement" | "payment" | "other">("statement");
  const [file, setFile] = useState<StoredFileInput | null>(null);
  const [fileName, setFileName] = useState("");
  const [reading, setReading] = useState(false);
  const [readNote, setReadNote] = useState<string | null>(null);
  const [pageTexts, setPageTexts] = useState<string[] | null>(null);
  const [extraction, setExtraction] = useState<BillExtraction | null>(null);
  const [ai, setAi] = useState<AiConfig | null>(null);
  const [useAi, setUseAi] = useState(false);
  const [amountText, setAmountText] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [statementDate, setStatementDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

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
    void loadAiSettings().then(
      (s) => {
        const model = resolveStatementsModel(s);
        if (live && model !== null) setAi({ baseUrl: s.baseUrl, model, numCtx: s.numCtx });
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [repos]);

  function applyExtraction(result: BillExtraction, forKind: typeof kind) {
    setExtraction(result);
    if (forKind === "statement") {
      setAmountText(centsToInputText(result.amountDue?.value ?? null));
      setDueDate(result.dueDate?.value ?? "");
      setStatementDate(result.statementDate?.value ?? "");
    } else if (forKind === "payment") {
      setAmountText(centsToInputText(result.paymentAmount?.value ?? null));
      setDueDate("");
      setStatementDate(result.paymentDate?.value ?? "");
    }
  }

  async function runExtraction(texts: string[], forKind: typeof kind, withAi: boolean) {
    if (forKind === "other") {
      setExtraction(null);
      return;
    }
    if (withAi && ai !== null) {
      setReadNote("Reading the fields with AI…");
      const result = await extractBillFieldsWithAi(
        createOllamaProvider(ai.baseUrl),
        texts,
        forKind,
        {
          model: ai.model,
          numCtx: ai.numCtx,
        },
      );
      if (result.error !== null)
        setReadNote(`AI reading failed (${result.error}); using the text read.`);
      else setReadNote(null);
      applyExtraction(result.fields, forKind);
      return;
    }
    setReadNote(null);
    applyExtraction(extractBillFields(texts, forKind), forKind);
  }

  async function chooseFile() {
    setError(null);
    try {
      const picked = await open({ multiple: false, directory: false });
      if (typeof picked !== "string") return;
      setFile({ path: picked });
      setFileName(baseName(picked));
      if (!/\.pdf$/i.test(picked)) {
        setPageTexts(null);
        setExtraction(null);
        return;
      }
      setReading(true);
      setReadNote("Reading the text of the PDF…");
      const pages = await readDocumentPages(picked);
      setReading(false);
      if (pages.error !== undefined) {
        setReadNote(`Text not read: ${pages.error}. Enter the fields by hand.`);
        setPageTexts(null);
        return;
      }
      const texts = pages.pages.map((p) => p.text);
      setPageTexts(texts);
      setReadNote(
        pages.pagesUnread > 0
          ? `${pages.pagesUnread} ${pages.pagesUnread === 1 ? "page" : "pages"} not read.`
          : `Read ${pages.pageCount ?? texts.length} pages.`,
      );
      await runExtraction(texts, kind, useAi);
    } catch (e) {
      setReading(false);
      setError(errorText(e));
    }
  }

  async function chooseDropped(picked: File | undefined) {
    if (picked === undefined) return;
    setError(null);
    try {
      setFile({ base64: await fileToBase64(picked), name: picked.name });
      setFileName(picked.name);
      setPageTexts(null);
      setExtraction(null);
      setReadNote("The text is read after saving; enter the fields by hand.");
    } catch (e) {
      setError(errorText(e));
    }
  }

  function changeKind(next: typeof kind) {
    setKind(next);
    if (pageTexts !== null) void runExtraction(pageTexts, next, useAi);
  }

  const yearNumber = Number.parseInt(year, 10);
  const targetName =
    Number.isInteger(yearNumber) && yearNumber > 999
      ? canonicalBillName(month, yearNumber, kind, ext(fileName))
      : "";

  async function save() {
    setError(null);
    if (!Number.isInteger(yearNumber) || yearNumber < 1900 || yearNumber > 2200) {
      setError("Enter a four-digit year.");
      return;
    }
    if (file === null) {
      setError("Choose a file first.");
      return;
    }
    if (payeeChoice === "") {
      setError("Choose a payee.");
      return;
    }
    if (payeeChoice === NEW_PAYEE && newPayeeName.trim() === "") {
      setError("Enter a name for the new payee.");
      return;
    }
    let cents: number | null = null;
    if (kind === "statement" && amountText.trim() !== "") {
      cents = parseCurrencyToCents(amountText);
      if (cents === null) {
        setError("Enter the amount due as currency (for example: 45.67).");
        return;
      }
    }
    let documentFields: { amountCents: number | null; docDate: string | null } | undefined;
    if (kind === "payment") {
      let paidCents: number | null = null;
      if (amountText.trim() !== "") {
        paidCents = parseCurrencyToCents(amountText);
        if (paidCents === null) {
          setError("Enter the payment amount as currency (for example: 45.67).");
          return;
        }
      }
      const paidDate = statementDate.trim();
      if (paidDate !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) {
        setError("Enter the payment date as YYYY-MM-DD.");
        return;
      }
      documentFields = { amountCents: paidCents, docDate: paidDate === "" ? null : paidDate };
    }
    setSaving(true);
    try {
      const payeeId =
        payeeChoice === NEW_PAYEE
          ? (await repos.payees.insert({ name: newPayeeName.trim() })).id
          : Number(payeeChoice);
      const result = await storeBillDocument(repos, {
        payeeId,
        period: periodOf(yearNumber, month),
        kind,
        source: "upload",
        file,
        fields:
          kind === "statement"
            ? {
                amount_due_cents: cents,
                due_date: dueDate === "" ? null : dueDate,
                statement_date: statementDate === "" ? null : statementDate,
                reviewed: true,
              }
            : undefined,
        documentFields,
      });
      const where = result.added
        ? `Saved as ${result.archive.relativePath}.`
        : "This file was already on the bill; nothing was added.";
      onSaved(where, result.warning);
    } catch (e) {
      setError(
        e instanceof BillLibraryError
          ? e.stage === "archive"
            ? `The file could not be copied: ${e.message}`
            : e.message
          : errorText(e),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      title="Upload bill file"
      className="bills-upload-dialog"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={saving || reading} onClick={() => void save()}>
            Save bill file
          </Button>
        </>
      }
    >
      <div className="bills-upload">
        <Field label="Payee">
          <Select value={payeeChoice} onChange={(e) => setPayeeChoice(e.currentTarget.value)}>
            <option value="">Choose a payee</option>
            {payees.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {p.name}
              </option>
            ))}
            <option value={NEW_PAYEE}>Create a new payee</option>
          </Select>
        </Field>
        {payeeChoice === NEW_PAYEE && (
          <Field label="New payee name">
            <TextInput
              value={newPayeeName}
              onChange={(e) => setNewPayeeName(e.currentTarget.value)}
            />
          </Field>
        )}
        <div className="bills-upload__row">
          <Field label="Month">
            <Select value={String(month)} onChange={(e) => setMonth(Number(e.currentTarget.value))}>
              {MONTH_OPTIONS.map((m) => (
                <option key={m.value} value={String(m.value)}>
                  {m.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Year">
            <TextInput
              inputMode="numeric"
              value={year}
              onChange={(e) => setYear(e.currentTarget.value)}
            />
          </Field>
        </div>
        <Field label="File kind">
          <Select value={kind} onChange={(e) => changeKind(e.currentTarget.value as typeof kind)}>
            <option value="statement">{kindLabel("statement")}</option>
            <option value="payment">{kindLabel("payment")}</option>
            <option value="other">{kindLabel("other")}</option>
          </Select>
        </Field>
        <div className="bills-upload__file">
          <Button onClick={() => void chooseFile()}>Choose file</Button>
          <Field label="Or drop a file here">
            <input
              type="file"
              className="ui-input"
              onChange={(e) => void chooseDropped(e.currentTarget.files?.[0])}
            />
          </Field>
          {fileName !== "" && <p className="bills-upload__wrap">{`File: ${fileName}`}</p>}
        </div>
        {readNote !== null && (
          <p role="status" className="muted">
            {readNote}
          </p>
        )}
        {ai !== null && kind !== "other" && (
          <Checkbox
            label={`Also read the fields with AI (${ai.model})`}
            checked={useAi}
            onChange={(e) => {
              const next = e.currentTarget.checked;
              setUseAi(next);
              if (pageTexts !== null) void runExtraction(pageTexts, kind, next);
            }}
          />
        )}
        {kind === "statement" && (
          <fieldset className="bills-upload__review">
            <legend>Review the fields</legend>
            <Field label="Amount due">
              <TextInput
                inputMode="decimal"
                value={amountText}
                onChange={(e) => setAmountText(e.currentTarget.value)}
              />
            </Field>
            <Snippet field={extraction?.amountDue ?? null} />
            <Field label="Due date (YYYY-MM-DD)">
              <TextInput value={dueDate} onChange={(e) => setDueDate(e.currentTarget.value)} />
            </Field>
            <Snippet field={extraction?.dueDate ?? null} />
            <Field label="Statement date (YYYY-MM-DD)">
              <TextInput
                value={statementDate}
                onChange={(e) => setStatementDate(e.currentTarget.value)}
              />
            </Field>
            <Snippet field={extraction?.statementDate ?? null} />
          </fieldset>
        )}
        {kind === "payment" && (
          <fieldset className="bills-upload__review">
            <legend>Review the payment</legend>
            <Field label="Payment amount">
              <TextInput
                inputMode="decimal"
                value={amountText}
                onChange={(e) => setAmountText(e.currentTarget.value)}
              />
            </Field>
            <Snippet field={extraction?.paymentAmount ?? null} />
            <Field label="Payment date (YYYY-MM-DD)">
              <TextInput
                value={statementDate}
                onChange={(e) => setStatementDate(e.currentTarget.value)}
              />
            </Field>
            <Snippet field={extraction?.paymentDate ?? null} />
            <p className="muted">
              The payment file is stored with the bill; match it to the transaction from the bill
              panel.
            </p>
          </fieldset>
        )}
        <p className="bills-upload__wrap">
          {targetName !== "" && fileName !== ""
            ? `It will be stored as ${targetName}`
            : "The stored name is shown once a file is chosen."}
        </p>
        {error && (
          <InlineAlert tone="error" onDismiss={() => setError(null)}>
            {error}
          </InlineAlert>
        )}
      </div>
    </Dialog>
  );
}
