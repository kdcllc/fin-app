/**
 * Upload bill statement and payment files for one payee: choose or drop several files, give
 * each its kind, month and year, read each PDF's text and pre-fill its fields (regex,
 * optionally AI) with their source snippets, let the user review the selected file, then
 * store every file through `storeBillDocument`.
 */
import { useEffect, useRef, useState, type DragEvent } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Upload, X } from "lucide-react";
import { Button, Checkbox, Dialog, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  canonicalBillName,
  chooseBillForDocument,
  extractBillFields,
  extractBillFieldsWithAi,
  type BillExtraction,
  type BillMonthEntry,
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
import { useFileDrop } from "../../file-drop";
import { createOllamaProvider } from "../../llm-bridge";
import { parseCurrencyToCents } from "../../ui-format";
import {
  MONTH_OPTIONS,
  baseName,
  centsToInputText,
  errorText,
  fileToBase64,
  guessBillKind,
  kindLabel,
  periodOf,
} from "./bill-ui-helpers";

const NEW_PAYEE = "new";

type Kind = "statement" | "payment" | "other";

export interface BillUploadDialogProps {
  repos: Repositories;
  initialPayeeId?: number | null;
  initialYear: number;
  initialMonth?: number;
  /** Opened from one bill's window: payment and other files attach to it by default. */
  initialBillId?: number | null;
  onClose: () => void;
  /** Called after every file was saved; `warning` is a non-fatal problem (index file, unread text). */
  onSaved: (message: string, warning?: string) => void;
  /** Some files were saved but others failed (the dialog stays open): refresh what shows bills. */
  onChanged?: () => void;
}

interface AiConfig {
  baseUrl: string;
  model: string;
  numCtx: number;
}

/** One file waiting to be saved, with its own kind, period and reviewed fields. */
interface UploadItem {
  key: string;
  file: StoredFileInput;
  name: string;
  kind: Kind;
  month: number;
  year: string;
  reading: boolean;
  readNote: string | null;
  pageTexts: string[] | null;
  extraction: BillExtraction | null;
  amountText: string;
  dueDate: string;
  statementDate: string;
  /** The bill chosen for a payment/other file ("" = the default for the month). */
  billId: string;
  error: string | null;
}

const ORDINALS = ["first", "second", "third", "fourth", "fifth"];
function ordinal(n: number): string {
  return ORDINALS[n - 1] ?? `#${n}`;
}

function billOptionLabel(e: BillMonthEntry): string {
  const date = e.bill.statement_date ?? "no statement date";
  const due =
    e.bill.amount_due_cents === null
      ? "amount due unknown"
      : `$${centsToInputText(e.bill.amount_due_cents)}`;
  return `${date} · ${due}`;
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

/** The fields an extraction fills for a kind. */
function fieldsFrom(result: BillExtraction, kind: Kind) {
  if (kind === "statement") {
    return {
      amountText: centsToInputText(result.amountDue?.value ?? null),
      dueDate: result.dueDate?.value ?? "",
      statementDate: result.statementDate?.value ?? "",
    };
  }
  if (kind === "payment") {
    return {
      amountText: centsToInputText(result.paymentAmount?.value ?? null),
      dueDate: "",
      statementDate: result.paymentDate?.value ?? "",
    };
  }
  return {};
}

export function BillUploadDialog({
  repos,
  initialPayeeId = null,
  initialYear,
  initialMonth,
  initialBillId = null,
  onClose,
  onSaved,
  onChanged,
}: BillUploadDialogProps) {
  const [payees, setPayees] = useState<Array<{ id: number; name: string }>>([]);
  const [payeeChoice, setPayeeChoice] = useState<string>(
    initialPayeeId === null ? "" : String(initialPayeeId),
  );
  const [newPayeeName, setNewPayeeName] = useState("");
  /** What a newly added file starts with (the last values chosen). */
  const [defaults, setDefaults] = useState<{ kind: Kind; month: number; year: string }>({
    kind: "statement",
    month: initialMonth ?? new Date().getMonth() + 1,
    year: String(initialYear),
  });
  const [items, setItems] = useState<UploadItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [ai, setAi] = useState<AiConfig | null>(null);
  const [useAi, setUseAi] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const nextKey = useRef(0);
  /** Latest items, for async readers that finish after other edits. */
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  });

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

  const selected = items.find((i) => i.key === selectedKey) ?? null;
  const [loadedEntries, setLoadedEntries] = useState<{
    key: string;
    list: BillMonthEntry[];
  } | null>(null);
  const selMonth = selected?.month ?? null;
  const selYear = selected?.year ?? null;
  const payeeNumber = Number(payeeChoice);
  const selYearNumber = Number.parseInt(selYear ?? "", 10);
  const monthKey =
    selMonth !== null && Number.isInteger(payeeNumber) && payeeNumber > 0 && selYearNumber > 999
      ? `${payeeNumber}:${periodOf(selYearNumber, selMonth)}`
      : null;
  useEffect(() => {
    if (monthKey === null) return;
    const [id, period] = monthKey.split(":");
    let live = true;
    void repos.bills.listBillsForMonth(Number(id), period).then(
      (list) => {
        if (live) setLoadedEntries({ key: monthKey, list });
      },
      () => {
        if (live) setLoadedEntries({ key: monthKey, list: [] });
      },
    );
    return () => {
      live = false;
    };
  }, [repos, monthKey]);
  const monthEntries =
    loadedEntries !== null && loadedEntries.key === monthKey ? loadedEntries.list : [];
  const reading = items.some((i) => i.reading);

  function patch(key: string, change: Partial<UploadItem>): void {
    setItems((list) => list.map((i) => (i.key === key ? { ...i, ...change } : i)));
  }

  async function runExtraction(key: string, texts: string[], kind: Kind, withAi: boolean) {
    if (kind === "other") {
      patch(key, { extraction: null });
      return;
    }
    if (withAi && ai !== null) {
      patch(key, { readNote: "Reading the fields with AI…" });
      const result = await extractBillFieldsWithAi(createOllamaProvider(ai.baseUrl), texts, kind, {
        model: ai.model,
        numCtx: ai.numCtx,
      });
      patch(key, {
        readNote:
          result.error !== null
            ? `AI reading failed (${result.error}); using the text read.`
            : null,
        extraction: result.fields,
        ...fieldsFrom(result.fields, kind),
      });
      return;
    }
    const result = extractBillFields(texts, kind);
    patch(key, { extraction: result, ...fieldsFrom(result, kind) });
  }

  /** Read a PDF's text and pre-fill its fields; other files are entered by hand. */
  async function readItem(key: string, path: string, kindAtStart: Kind): Promise<void> {
    if (!/\.pdf$/i.test(path)) return;
    patch(key, { reading: true, readNote: "Reading the text of the PDF…" });
    try {
      const pages = await readDocumentPages(path);
      if (pages.error !== undefined) {
        patch(key, {
          reading: false,
          readNote: `Text not read: ${pages.error}. Enter the fields by hand.`,
        });
        return;
      }
      const texts = pages.pages.map((p) => p.text);
      patch(key, {
        reading: false,
        pageTexts: texts,
        readNote:
          pages.pagesUnread > 0
            ? `${pages.pagesUnread} ${pages.pagesUnread === 1 ? "page" : "pages"} not read.`
            : `Read ${pages.pageCount ?? texts.length} pages.`,
      });
      // The kind may have been changed while the file was read.
      const current = itemsRef.current.find((i) => i.key === key);
      await runExtraction(key, texts, current?.kind ?? kindAtStart, useAi);
    } catch (e) {
      patch(key, {
        reading: false,
        readNote: `Text not read: ${errorText(e)}. Enter the fields by hand.`,
      });
    }
  }

  function newItem(file: StoredFileInput, name: string, note: string | null = null): UploadItem {
    nextKey.current += 1;
    return {
      key: `f${nextKey.current}`,
      file,
      name,
      kind: guessBillKind(name, defaults.kind),
      month: defaults.month,
      year: defaults.year,
      reading: false,
      readNote: note,
      pageTexts: null,
      extraction: null,
      amountText: "",
      dueDate: "",
      statementDate: "",
      billId: initialBillId === null ? "" : String(initialBillId),
      error: null,
    };
  }

  /** Add files by path (chosen or dropped in the app); a file already in the list is skipped. */
  async function addPaths(paths: string[]): Promise<void> {
    setError(null);
    const have = new Set(
      itemsRef.current.map((i) => ("path" in i.file ? i.file.path : `${i.name}`)),
    );
    const fresh = paths
      .filter((p, idx) => !have.has(p) && paths.indexOf(p) === idx)
      .map((p) => newItem({ path: p }, baseName(p)));
    if (fresh.length === 0) return;
    setItems((list) => [...list, ...fresh]);
    setSelectedKey(fresh[0].key);
    // One after another: OCR of scanned pages is heavy.
    for (const item of fresh) {
      await readItem(item.key, (item.file as { path: string }).path, item.kind);
    }
  }

  async function chooseFiles() {
    setError(null);
    try {
      const picked = await open({ multiple: true, directory: false });
      const paths = picked === null ? [] : Array.isArray(picked) ? picked : [picked];
      await addPaths(paths);
    } catch (e) {
      setError(errorText(e));
    }
  }

  const dragging = useFileDrop(true, (paths) => void addPaths(paths));

  /** A plain browser (no Tauri): dropped files come as bytes; their text is read after saving. */
  async function onHtmlDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    setError(null);
    try {
      const fresh: UploadItem[] = [];
      for (const f of files) {
        fresh.push(
          newItem(
            { base64: await fileToBase64(f), name: f.name },
            f.name,
            "The text is read after saving; enter the fields by hand.",
          ),
        );
      }
      setItems((list) => [...list, ...fresh]);
      setSelectedKey(fresh[0].key);
    } catch (e) {
      setError(errorText(e));
    }
  }

  function removeItem(key: string) {
    const next = items.filter((i) => i.key !== key);
    setItems(next);
    if (selectedKey === key) setSelectedKey(next[0]?.key ?? null);
  }

  function changeKind(key: string, kind: Kind) {
    const item = items.find((i) => i.key === key);
    patch(key, { kind });
    setDefaults((d) => ({ ...d, kind }));
    if (item?.pageTexts) void runExtraction(key, item.pageTexts, kind, useAi);
  }

  /** The Month, Year and File kind fields edit the selected file, or the defaults. */
  const shown = selected ?? { ...defaults, key: null };
  function setMonth(month: number) {
    setDefaults((d) => ({ ...d, month }));
    if (selected) patch(selected.key, { month });
  }
  function setYear(year: string) {
    setDefaults((d) => ({ ...d, year }));
    if (selected) patch(selected.key, { year });
  }
  function setKind(kind: Kind) {
    if (selected) changeKind(selected.key, kind);
    else setDefaults((d) => ({ ...d, kind }));
  }

  function targetNameOf(item: Pick<UploadItem, "month" | "year" | "kind" | "name">): string {
    const y = Number.parseInt(item.year, 10);
    return Number.isInteger(y) && y > 999
      ? canonicalBillName(item.month, y, item.kind, ext(item.name))
      : "";
  }

  /** Checks one file's entries; returns what to store, or an error message. */
  function prepare(item: UploadItem) {
    const y = Number.parseInt(item.year, 10);
    if (!Number.isInteger(y) || y < 1900 || y > 2200) return "Enter a four-digit year.";
    let cents: number | null = null;
    if (item.kind === "statement" && item.amountText.trim() !== "") {
      cents = parseCurrencyToCents(item.amountText);
      if (cents === null) return "Enter the amount due as currency (for example: 45.67).";
    }
    let documentFields: { amountCents: number | null; docDate: string | null } | undefined;
    if (item.kind === "payment") {
      let paidCents: number | null = null;
      if (item.amountText.trim() !== "") {
        paidCents = parseCurrencyToCents(item.amountText);
        if (paidCents === null) return "Enter the payment amount as currency (for example: 45.67).";
      }
      const paidDate = item.statementDate.trim();
      if (paidDate !== "" && !/^\d{4}-\d{2}-\d{2}$/.test(paidDate)) {
        return "Enter the payment date as YYYY-MM-DD.";
      }
      documentFields = { amountCents: paidCents, docDate: paidDate === "" ? null : paidDate };
    }
    return {
      period: periodOf(y, item.month),
      fields:
        item.kind === "statement"
          ? {
              amount_due_cents: cents,
              due_date: item.dueDate === "" ? null : item.dueDate,
              statement_date: item.statementDate === "" ? null : item.statementDate,
              reviewed: true,
            }
          : undefined,
      documentFields,
    };
  }

  async function save() {
    setError(null);
    if (items.length === 0) {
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
    const prepared = items.map((item) => ({ item, ready: prepare(item) }));
    const invalid = prepared.find((p) => typeof p.ready === "string");
    if (invalid) {
      setSelectedKey(invalid.item.key);
      setError(
        items.length > 1 ? `${invalid.item.name}: ${String(invalid.ready)}` : String(invalid.ready),
      );
      return;
    }
    setSaving(true);
    let payeeId: number;
    try {
      payeeId =
        payeeChoice === NEW_PAYEE
          ? (await repos.payees.insert({ name: newPayeeName.trim() })).id
          : Number(payeeChoice);
    } catch (e) {
      setSaving(false);
      setError(errorText(e));
      return;
    }
    if (payeeChoice === NEW_PAYEE) setPayeeChoice(String(payeeId));
    const saved: string[] = [];
    const notes: string[] = [];
    const warnings: string[] = [];
    const failed: Array<{ key: string; message: string }> = [];
    for (const { item, ready } of prepared) {
      if (typeof ready === "string") continue;
      try {
        const result = await storeBillDocument(repos, {
          payeeId,
          period: ready.period,
          kind: item.kind,
          source: "upload",
          file: item.file,
          fields: ready.fields,
          documentFields: ready.documentFields,
          billId:
            item.kind === "statement" || item.billId === "" || item.billId === "new"
              ? null
              : Number(item.billId),
          newBill: item.kind !== "statement" && item.billId === "new",
        });
        saved.push(item.key);
        notes.push(
          !result.added
            ? `${item.name} was already on the bill; nothing was added.`
            : result.addedSecondBill
              ? `Saved as ${result.archive.relativePath}. Added as a ${ordinal(result.monthBillCount)} ${MONTH_OPTIONS.find((m) => m.value === item.month)?.name ?? ""} bill.`
              : `Saved as ${result.archive.relativePath}.`,
        );
        if (result.warning)
          warnings.push(prepared.length > 1 ? `${item.name}: ${result.warning}` : result.warning);
      } catch (e) {
        const message =
          e instanceof BillLibraryError
            ? e.stage === "archive"
              ? `The file could not be copied: ${e.message}`
              : e.message
            : errorText(e);
        failed.push({ key: item.key, message });
      }
    }
    setSaving(false);
    const warning = warnings.length > 0 ? warnings.join(" ") : undefined;
    if (failed.length === 0) {
      onSaved(
        saved.length === 1
          ? notes[0]
          : `Saved ${saved.length} bill files. ${notes.filter((n) => !n.startsWith("Saved as")).join(" ")}`.trim(),
        warning,
      );
      return;
    }
    // Keep only the files that failed, each with its message.
    const failedBy = new Map(failed.map((f) => [f.key, f.message]));
    setItems((list) =>
      list
        .filter((i) => failedBy.has(i.key))
        // One file: its error shows once, below.
        .map((i) => ({ ...i, error: items.length > 1 ? (failedBy.get(i.key) ?? null) : null })),
    );
    setSelectedKey(failed[0].key);
    const failedNames = items.filter((i) => failedBy.has(i.key)).map((i) => i.name);
    setError(
      items.length === 1
        ? failed[0].message
        : `${saved.length} saved; ${failed.length} could not be saved (${failedNames.join(", ")}): ${failed[0].message}`,
    );
    if (saved.length > 0) onChanged?.();
  }

  const kind = shown.kind;
  const fileCount = items.length;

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
            {fileCount > 1 ? `Save ${fileCount} bill files` : "Save bill file"}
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
        <div
          className={`bills-upload__drop${dragging ? " bills-upload__drop--over" : ""}`}
          data-testid="bill-drop-zone"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => void onHtmlDrop(e)}
        >
          <Upload size={20} aria-hidden="true" />
          <span>{dragging ? "Drop the files to add them" : "Drop bill files here, or"}</span>
          <Button onClick={() => void chooseFiles()}>Choose files</Button>
        </div>
        {fileCount > 0 && (
          <ul className="bills-upload__files" aria-label="Files to upload">
            {items.map((item) => (
              <li
                key={item.key}
                className={`bills-upload__item${item.key === selectedKey ? " bills-upload__item--selected" : ""}`}
              >
                <button
                  type="button"
                  className="bills-upload__item-name"
                  aria-pressed={item.key === selectedKey}
                  aria-label={`Review ${item.name}`}
                  onClick={() => setSelectedKey(item.key)}
                >
                  <span className="bills-upload__wrap">{item.name}</span>
                  <span className="muted">
                    {item.reading
                      ? "Reading…"
                      : `${MONTH_OPTIONS.find((m) => m.value === item.month)?.name ?? ""} ${item.year}`}
                    {item.error ? " · could not be saved" : ""}
                  </span>
                </button>
                <Select
                  aria-label={`Kind of ${item.name}`}
                  value={item.kind}
                  onChange={(e) => changeKind(item.key, e.currentTarget.value as Kind)}
                >
                  <option value="statement">{kindLabel("statement")}</option>
                  <option value="payment">{kindLabel("payment")}</option>
                  <option value="other">{kindLabel("other")}</option>
                </Select>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${item.name}`}
                  onClick={() => removeItem(item.key)}
                >
                  <X size={14} aria-hidden="true" />
                </Button>
              </li>
            ))}
          </ul>
        )}
        {fileCount > 1 && selected !== null && (
          <p className="bills-upload__wrap">{`Reviewing: ${selected.name}`}</p>
        )}
        <div className="bills-upload__row">
          <Field label="Month">
            <Select
              value={String(shown.month)}
              onChange={(e) => setMonth(Number(e.currentTarget.value))}
            >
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
              value={shown.year}
              onChange={(e) => setYear(e.currentTarget.value)}
            />
          </Field>
        </div>
        <Field label="File kind">
          <Select value={kind} onChange={(e) => setKind(e.currentTarget.value as Kind)}>
            <option value="statement">{kindLabel("statement")}</option>
            <option value="payment">{kindLabel("payment")}</option>
            <option value="other">{kindLabel("other")}</option>
          </Select>
        </Field>
        {selected !== null && kind !== "statement" && monthEntries.length > 0 && (
          <Field label="Bill">
            <Select
              value={
                selected.billId === "new" ||
                (selected.billId !== "" &&
                  monthEntries.some((e) => String(e.bill.id) === selected.billId))
                  ? selected.billId
                  : String(
                      chooseBillForDocument(monthEntries, {
                        kind,
                        amountCents: parseCurrencyToCents(selected.amountText),
                      }).billId ?? "",
                    )
              }
              onChange={(e) => patch(selected.key, { billId: e.currentTarget.value })}
            >
              {monthEntries.map((e) => (
                <option key={e.bill.id} value={String(e.bill.id)}>
                  {billOptionLabel(e)}
                </option>
              ))}
              <option value="new">A new bill (a separate payment this month)</option>
            </Select>
          </Field>
        )}
        {selected !== null && kind === "statement" && monthEntries.length > 0 && (
          <p className="muted">
            {monthEntries.length === 1 && !monthEntries[0].hasStatement
              ? "This month's bill has no statement yet; this one joins it."
              : "A statement with a different date than the bill already here is added as another bill for the month."}
          </p>
        )}
        {selected?.readNote && (
          <p role="status" className="muted">
            {selected.readNote}
          </p>
        )}
        {selected?.error && <InlineAlert tone="error">{selected.error}</InlineAlert>}
        {ai !== null && kind !== "other" && (
          <Checkbox
            label={`Also read the fields with AI (${ai.model})`}
            checked={useAi}
            onChange={(e) => {
              const next = e.currentTarget.checked;
              setUseAi(next);
              for (const item of items) {
                if (item.pageTexts !== null)
                  void runExtraction(item.key, item.pageTexts, item.kind, next);
              }
            }}
          />
        )}
        {selected !== null && kind === "statement" && (
          <fieldset className="bills-upload__review">
            <legend>Review the fields</legend>
            <Field label="Amount due">
              <TextInput
                inputMode="decimal"
                value={selected.amountText}
                onChange={(e) => patch(selected.key, { amountText: e.currentTarget.value })}
              />
            </Field>
            <Snippet field={selected.extraction?.amountDue ?? null} />
            <Field label="Due date (YYYY-MM-DD)">
              <TextInput
                value={selected.dueDate}
                onChange={(e) => patch(selected.key, { dueDate: e.currentTarget.value })}
              />
            </Field>
            <Snippet field={selected.extraction?.dueDate ?? null} />
            <Field label="Statement date (YYYY-MM-DD)">
              <TextInput
                value={selected.statementDate}
                onChange={(e) => patch(selected.key, { statementDate: e.currentTarget.value })}
              />
            </Field>
            <Snippet field={selected.extraction?.statementDate ?? null} />
          </fieldset>
        )}
        {selected !== null && kind === "payment" && (
          <fieldset className="bills-upload__review">
            <legend>Review the payment</legend>
            <Field label="Payment amount">
              <TextInput
                inputMode="decimal"
                value={selected.amountText}
                onChange={(e) => patch(selected.key, { amountText: e.currentTarget.value })}
              />
            </Field>
            <Snippet field={selected.extraction?.paymentAmount ?? null} />
            <Field label="Payment date (YYYY-MM-DD)">
              <TextInput
                value={selected.statementDate}
                onChange={(e) => patch(selected.key, { statementDate: e.currentTarget.value })}
              />
            </Field>
            <Snippet field={selected.extraction?.paymentDate ?? null} />
            <p className="muted">
              The payment file is stored with the bill; match it to the transaction from the bill
              panel.
            </p>
          </fieldset>
        )}
        <p className="bills-upload__wrap">
          {selected !== null && targetNameOf(selected) !== ""
            ? `It will be stored as ${targetNameOf(selected)}`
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
