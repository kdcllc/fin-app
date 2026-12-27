/**
 * Invoice draft editor: customer, period, hourly "fill days", hourly/item/expense lines, tax,
 * discount, notes, terms and custom fields, with live totals from `computeTotals` (the same
 * function the core stores with). Money, percent and quantity text are converted with the core's
 * string parsers; nothing here touches floats or SQL.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  DateInput,
  Field,
  IconButton,
  InlineAlert,
  Money,
  Select,
  TextInput,
} from "../../../components";
import {
  computeTotals,
  createDraft,
  deleteDraft,
  effectiveTermsDays,
  expandHourlyLines,
  formatBpAsPercent,
  getBusiness,
  getInvoiceDetail,
  listCustomers,
  parseMoneyToCents,
  parsePercentToBp,
  parseQuantityToMilli,
  totalQuantityMilli,
  updateDraft,
  type Business,
  type Customer,
  type DiscountKind,
  type InvoiceDetail,
  type LineKind,
  type NewCustomField,
  type NewInvoiceLine,
  type Repositories,
} from "../../../core";
import { CustomFieldsEditor } from "./CustomFieldsEditor";
import { INVALID_LOGO_MESSAGE } from "../invoice-files";
import { centsToDollarText, milliToText } from "./invoice-format";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
    if (obj.kind === "no_book_open") return "Open a book before archiving invoice documents.";
    if (obj.kind === "invalid_logo") return INVALID_LOGO_MESSAGE;
    if (typeof obj.message === "string") return obj.message;
    if (typeof obj.kind === "string") return obj.kind;
  }
  return String(e);
}

function blankToNull(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

interface LineRow {
  key: number;
  kind: LineKind;
  date: string;
  description: string;
  qty: string;
  price: string;
  taxable: boolean;
}

interface ParsedLines {
  lines: NewInvoiceLine[];
  errors: string[];
}

function parseLines(rows: LineRow[]): ParsedLines {
  const lines: NewInvoiceLine[] = [];
  const errors: string[] = [];
  rows.forEach((row, index) => {
    const n = index + 1;
    const qty = parseQuantityToMilli(row.qty);
    const price = parseMoneyToCents(row.price);
    if (qty === null) errors.push(`Line ${n}: enter a quantity such as 7.5.`);
    if (price === null) errors.push(`Line ${n}: enter a dollar amount such as 125.00.`);
    lines.push({
      kind: row.kind,
      service_date: row.date === "" ? null : row.date,
      description: row.description,
      quantity_milli: qty ?? 0,
      unit_price_cents: price ?? 0,
      taxable: row.taxable,
    });
  });
  return { lines, errors };
}

const KIND_LABEL: Record<LineKind, string> = {
  hourly: "Hourly",
  item: "Item",
  expense: "Expense",
};

export interface InvoiceEditorProps {
  repos: Repositories;
  businessId: number;
  /** `null` creates a new draft. */
  invoiceId: number | null;
  /** Called after a save or delete; `id` is the saved invoice id, or null after a delete. */
  onDone: (id: number | null, message: string) => void;
  onCancel: () => void;
}

export function InvoiceEditor({
  repos,
  businessId,
  invoiceId,
  onDone,
  onCancel,
}: InvoiceEditorProps) {
  const [business, setBusiness] = useState<Business | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [detail, setDetail] = useState<InvoiceDetail | null>(null);

  const [customerId, setCustomerId] = useState("");
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [rate, setRate] = useState("");
  const [taxText, setTaxText] = useState("0");
  const [discountKind, setDiscountKind] = useState<DiscountKind>("none");
  const [discountText, setDiscountText] = useState("");
  const [notes, setNotes] = useState("");
  const [terms, setTerms] = useState("");
  const [rows, setRows] = useState<LineRow[]>([]);
  const [customFields, setCustomFields] = useState<NewCustomField[]>([]);
  const [backfill, setBackfill] = useState(false);
  const [hoursPerDay, setHoursPerDay] = useState("0");

  const [errors, setErrors] = useState<string[]>([]);
  const [fillError, setFillError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmFill, setConfirmFill] = useState(false);
  const nextKey = useRef(1);

  function newRow(kind: LineKind, patch: Partial<LineRow> = {}): LineRow {
    return {
      key: nextKey.current++,
      kind,
      date: "",
      description: "",
      qty: kind === "hourly" ? "0" : "1",
      price: "",
      taxable: true,
      ...patch,
    };
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [biz, list, existing] = await Promise.all([
          getBusiness(repos, businessId),
          listCustomers(repos, businessId, { includeArchived: true }),
          invoiceId === null ? Promise.resolve(null) : getInvoiceDetail(repos, invoiceId),
        ]);
        if (cancelled) return;
        setBusiness(biz);
        setCustomers(list);
        if (existing) {
          setDetail(existing);
          setCustomerId(String(existing.customer_id));
          setPeriodStart(existing.period_start ?? "");
          setPeriodEnd(existing.period_end ?? "");
          setRate(
            existing.hourly_rate_cents === null
              ? ""
              : centsToDollarText(existing.hourly_rate_cents),
          );
          setTaxText(formatBpAsPercent(existing.tax_rate_bp));
          setDiscountKind(existing.discount_kind);
          setDiscountText(
            existing.discount_kind === "percent"
              ? formatBpAsPercent(existing.discount_value)
              : existing.discount_kind === "amount"
                ? centsToDollarText(existing.discount_value)
                : "",
          );
          setNotes(existing.notes ?? "");
          setTerms(existing.terms_text ?? "");
          setRows(
            existing.lines.map((line) =>
              newRow(line.kind, {
                date: line.service_date ?? "",
                description: line.description,
                qty: milliToText(line.quantity_milli),
                price: centsToDollarText(line.unit_price_cents),
                taxable: line.taxable,
              }),
            ),
          );
          setCustomFields(
            existing.custom_fields.map((f) => ({
              label: f.label,
              value: f.value,
              sort_order: f.sort_order,
              print_on_invoice: f.print_on_invoice,
            })),
          );
        } else if (biz) {
          setTaxText(formatBpAsPercent(biz.default_tax_rate_bp));
        }
        setLoaded(true);
      } catch (e) {
        if (!cancelled) setErrors([errorMessage(e)]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, businessId, invoiceId]);

  const customer = useMemo(
    () => customers.find((c) => String(c.id) === customerId) ?? null,
    [customers, customerId],
  );

  function onCustomerChange(value: string) {
    setCustomerId(value);
    const picked = customers.find((c) => String(c.id) === value);
    if (!picked) return;
    // Customer defaults fill empty fields only.
    if (rate.trim() === "" && picked.default_rate_cents !== null) {
      setRate(centsToDollarText(picked.default_rate_cents));
    }
    if (terms.trim() === "" && business) {
      setTerms(`Payment due within ${effectiveTermsDays(picked, business)} days.`);
    }
  }

  const parsed = useMemo(() => parseLines(rows), [rows]);
  const taxBp = parsePercentToBp(taxText);
  const discountValue =
    discountKind === "percent"
      ? parsePercentToBp(discountText)
      : discountKind === "amount"
        ? parseMoneyToCents(discountText)
        : 0;
  const totals = useMemo(
    () =>
      computeTotals(parsed.lines, {
        tax_rate_bp: taxBp ?? 0,
        discount_kind: discountKind,
        discount_value: discountValue ?? 0,
      }),
    [parsed.lines, taxBp, discountKind, discountValue],
  );

  function updateRow(key: number, patch: Partial<LineRow>) {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  }

  function moveRow(index: number, delta: -1 | 1) {
    setRows((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function fillDays() {
    setFillError(null);
    const rateCents = parseMoneyToCents(rate);
    const hoursMilli = parseQuantityToMilli(hoursPerDay);
    if (periodStart === "" || periodEnd === "") {
      setFillError("Set the period start and end first.");
      return;
    }
    if (rateCents === null) {
      setFillError("Enter an hourly rate such as 125.00.");
      return;
    }
    if (hoursMilli === null) {
      setFillError("Enter hours per day such as 8 or 7.5.");
      return;
    }
    const meaningful = rows.some(
      (r) =>
        r.kind === "hourly" &&
        (r.description.trim() !== "" || (parseQuantityToMilli(r.qty) ?? 1) !== 0),
    );
    if (meaningful) {
      setConfirmFill(true);
      return;
    }
    applyFill(rateCents, hoursMilli);
  }

  function applyFill(rateCents: number, hoursMilli: number) {
    try {
      const expanded = expandHourlyLines(
        periodStart,
        periodEnd,
        rateCents,
        { default: hoursMilli },
        customer?.line_prefix ?? "",
      );
      setRows((prev) => [
        ...prev.filter((r) => r.kind !== "hourly"),
        ...expanded.map((line) =>
          newRow("hourly", {
            date: line.service_date ?? "",
            description: line.description,
            qty: milliToText(line.quantity_milli),
            price: centsToDollarText(line.unit_price_cents),
            taxable: line.taxable !== false,
          }),
        ),
      ]);
    } catch (e) {
      setFillError(errorMessage(e));
    }
  }

  function addLine(kind: LineKind) {
    const price = kind === "hourly" ? parseMoneyToCents(rate) : null;
    setRows((prev) => [
      ...prev,
      newRow(kind, {
        description: customer?.line_prefix ?? "",
        price: price === null ? "" : centsToDollarText(price),
      }),
    ]);
  }

  async function save() {
    const problems: string[] = [];
    if (customer === null) problems.push("Choose a customer.");
    let rateCents: number | null = null;
    if (rate.trim() !== "") {
      rateCents = parseMoneyToCents(rate);
      if (rateCents === null || rateCents < 0)
        problems.push("Enter an hourly rate such as 125.00.");
    }
    if (taxBp === null) problems.push("Enter a tax rate such as 8.25.");
    if (discountKind !== "none" && (discountValue === null || discountText.trim() === "")) {
      problems.push(
        discountKind === "percent"
          ? "Enter a discount percentage such as 10."
          : "Enter a discount amount such as 25.00.",
      );
    }
    problems.push(...parsed.errors);
    setErrors(problems);
    if (problems.length > 0 || customer === null || taxBp === null) return;

    const common = {
      period_start: periodStart === "" ? null : periodStart,
      period_end: periodEnd === "" ? null : periodEnd,
      hourly_rate_cents: rateCents,
      tax_rate_bp: taxBp,
      discount_kind: discountKind,
      discount_value: discountKind === "none" ? 0 : (discountValue ?? 0),
      notes: blankToNull(notes),
      terms_text: blankToNull(terms),
      lines: parsed.lines,
      custom_fields: customFields,
    };
    setSaving(true);
    try {
      if (detail) {
        const saved = await updateDraft(repos, detail.id, {
          ...common,
          customer_id: customer.id,
        });
        onDone(saved.id, "Draft saved.");
      } else {
        const saved = await createDraft(repos, {
          ...common,
          business_id: businessId,
          customer_id: customer.id,
          source: backfill ? "manual_backfill" : "app",
        });
        onDone(saved.id, "Draft created.");
      }
    } catch (e) {
      setErrors([errorMessage(e)]);
    } finally {
      setSaving(false);
    }
  }

  async function doDelete() {
    setConfirmDelete(false);
    if (!detail) return;
    try {
      await deleteDraft(repos, detail.id);
      onDone(null, "Draft deleted.");
    } catch (e) {
      setErrors([errorMessage(e)]);
    }
  }

  const canDelete = detail !== null && detail.status === "draft" && detail.number === null;

  if (!loaded) {
    return errors.length > 0 ? (
      <InlineAlert tone="error">{errors[0]}</InlineAlert>
    ) : (
      <p>Loading invoice…</p>
    );
  }

  return (
    <form
      className="settings-stack invoice-editor"
      aria-label="Invoice editor"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      noValidate
    >
      <h2>{detail ? "Edit draft" : "New invoice"}</h2>
      <Field label="Customer" required>
        <Select value={customerId} onChange={(e) => onCustomerChange(e.target.value)}>
          <option value="">Choose a customer…</option>
          {customers
            .filter(
              (c) => !c.archived || String(c.id) === customerId || c.id === detail?.customer_id,
            )
            .map((c) => (
              <option key={c.id} value={String(c.id)}>
                {c.archived ? `${c.name} (archived)` : c.name}
              </option>
            ))}
        </Select>
      </Field>
      {detail === null && (
        <Checkbox
          label="Past invoice (backfill)"
          checked={backfill}
          onChange={(e) => setBackfill(e.target.checked)}
        />
      )}
      <div className="toolbar-row">
        <Field label="Period start">
          {(props) => (
            <DateInput
              id={props.id}
              aria-label="Period start"
              value={periodStart}
              onChange={setPeriodStart}
            />
          )}
        </Field>
        <Field label="Period end">
          {(props) => (
            <DateInput
              id={props.id}
              aria-label="Period end"
              value={periodEnd}
              onChange={setPeriodEnd}
            />
          )}
        </Field>
        <Field label="Hourly rate ($)">
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={rate}
            onChange={(e) => setRate(e.target.value)}
          />
        </Field>
        <Field label="Hours per day">
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={hoursPerDay}
            onChange={(e) => setHoursPerDay(e.target.value)}
          />
        </Field>
        <Button onClick={fillDays}>Fill days</Button>
      </div>
      {fillError !== null && <InlineAlert tone="error">{fillError}</InlineAlert>}

      <div role="group" aria-label="Invoice lines" className="invoice-editor__lines">
        {rows.length > 0 && (
          <div className="invoice-editor__line invoice-editor__line--head" aria-hidden="true">
            <span>Date</span>
            <span>Description</span>
            <span className="invoice-editor__num">Qty</span>
            <span className="invoice-editor__num">Rate</span>
            <span>Tax</span>
            <span />
          </div>
        )}
        {rows.length === 0 && <p className="ui-field__hint">No lines yet.</p>}
        {rows.map((row, index) => {
          const n = index + 1;
          const qtyBad = row.qty.trim() !== "" && parseQuantityToMilli(row.qty) === null;
          const priceBad = row.price.trim() !== "" && parseMoneyToCents(row.price) === null;
          const qtyMsgId = `line-${row.key}-qty-msg`;
          const priceMsgId = `line-${row.key}-price-msg`;
          return (
            <div
              key={row.key}
              className="invoice-editor__line"
              role="group"
              aria-label={`Line ${n} (${KIND_LABEL[row.kind]})`}
            >
              <DateInput
                aria-label={`Line ${n} date`}
                value={row.date}
                onChange={(iso) => updateRow(row.key, { date: iso })}
              />
              <TextInput
                aria-label={`Line ${n} description`}
                placeholder="Description…"
                autoComplete="off"
                value={row.description}
                onChange={(e) => updateRow(row.key, { description: e.target.value })}
              />
              <TextInput
                aria-label={`Line ${n} ${row.kind === "hourly" ? "hours" : "quantity"}`}
                inputMode="decimal"
                className="invoice-editor__num"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={qtyBad || undefined}
                aria-describedby={qtyBad ? qtyMsgId : undefined}
                value={row.qty}
                onChange={(e) => updateRow(row.key, { qty: e.target.value })}
              />
              <TextInput
                aria-label={`Line ${n} unit price`}
                inputMode="decimal"
                placeholder="0.00…"
                className="invoice-editor__num"
                autoComplete="off"
                spellCheck={false}
                aria-invalid={priceBad || undefined}
                aria-describedby={priceBad ? priceMsgId : undefined}
                value={row.price}
                onChange={(e) => updateRow(row.key, { price: e.target.value })}
              />
              <Checkbox
                label="Taxable"
                aria-label={`Line ${n} taxable`}
                checked={row.taxable}
                onChange={(e) => updateRow(row.key, { taxable: e.target.checked })}
              />
              <IconButton
                label={`Move line ${n} up`}
                icon={<ArrowUp size={14} />}
                disabled={index === 0}
                onClick={() => moveRow(index, -1)}
              />
              <IconButton
                label={`Move line ${n} down`}
                icon={<ArrowDown size={14} />}
                disabled={index === rows.length - 1}
                onClick={() => moveRow(index, 1)}
              />
              <IconButton
                label={`Remove line ${n}`}
                icon={<Trash2 size={14} />}
                onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
              />
              {qtyBad && (
                <p id={qtyMsgId} className="invoice-editor__error">
                  Line {n}: enter a quantity such as 2.5.
                </p>
              )}
              {priceBad && (
                <p id={priceMsgId} className="invoice-editor__error">
                  Line {n}: enter a price such as 125.00.
                </p>
              )}
            </div>
          );
        })}
        {rows.length > 0 && (
          <p className="invoice-editor__total-qty" data-testid="editor-total-qty">
            Total qty{" "}
            {milliToText(
              totalQuantityMilli(parsed.lines.map((l) => ({ quantity_milli: l.quantity_milli }))),
            )}
          </p>
        )}
        <div className="toolbar-row" role="group" aria-label="Add line">
          <Button size="sm" icon={<Plus size={14} />} onClick={() => addLine("hourly")}>
            Add hourly line
          </Button>
          <Button size="sm" icon={<Plus size={14} />} onClick={() => addLine("item")}>
            Add item line
          </Button>
          <Button size="sm" icon={<Plus size={14} />} onClick={() => addLine("expense")}>
            Add expense line
          </Button>
        </div>
      </div>

      <div className="toolbar-row">
        <Field label="Tax (%)">
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={taxText}
            onChange={(e) => setTaxText(e.target.value)}
          />
        </Field>
        <Field label="Discount">
          <Select
            value={discountKind}
            onChange={(e) => setDiscountKind(e.target.value as DiscountKind)}
          >
            <option value="none">None</option>
            <option value="percent">Percent</option>
            <option value="amount">Amount</option>
          </Select>
        </Field>
        {discountKind !== "none" && (
          <Field label={discountKind === "percent" ? "Discount (%)" : "Discount ($)"}>
            <TextInput
              autoComplete="off"
              inputMode="decimal"
              value={discountText}
              onChange={(e) => setDiscountText(e.target.value)}
            />
          </Field>
        )}
      </div>

      <dl aria-label="Invoice totals" className="invoice-editor__totals">
        <dt>Subtotal</dt>
        <dd data-testid="total-subtotal">
          <Money cents={totals.subtotal_cents} tone="none" />
        </dd>
        <dt>Discount</dt>
        <dd data-testid="total-discount">
          <Money cents={totals.discount_cents} tone="none" />
        </dd>
        <dt>Tax</dt>
        <dd data-testid="total-tax">
          <Money cents={totals.tax_cents} tone="none" />
        </dd>
        <dt>Total</dt>
        <dd data-testid="total-total">
          <Money cents={totals.total_cents} tone="none" />
        </dd>
      </dl>

      <Field label="Notes">
        <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <Field label="Terms">
        <textarea rows={2} value={terms} onChange={(e) => setTerms(e.target.value)} />
      </Field>
      <fieldset className="settings-fieldset">
        <legend>Invoice custom fields</legend>
        <CustomFieldsEditor
          owner={{ invoice_id: detail?.id ?? 0 }}
          fields={customFields}
          onChange={setCustomFields}
        />
      </fieldset>

      {errors.length > 0 && (
        <InlineAlert tone="error">
          {errors.map((message) => (
            <div key={message}>{message}</div>
          ))}
        </InlineAlert>
      )}
      <div className="toolbar-row">
        <Button type="submit" variant="primary" loading={saving}>
          Save draft
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
        {canDelete && (
          <Button variant="danger" onClick={() => setConfirmDelete(true)}>
            Delete draft
          </Button>
        )}
      </div>
      <ConfirmDialog
        open={confirmFill}
        title="Replace hourly lines"
        message="Fill days will replace the existing hourly lines. Continue?"
        confirmLabel="Replace"
        onConfirm={() => {
          setConfirmFill(false);
          const rateCents = parseMoneyToCents(rate);
          const hoursMilli = parseQuantityToMilli(hoursPerDay);
          if (rateCents !== null && hoursMilli !== null) applyFill(rateCents, hoursMilli);
        }}
        onCancel={() => setConfirmFill(false)}
      />
      <ConfirmDialog
        open={confirmDelete}
        title="Delete draft"
        message="Delete this draft invoice? This cannot be undone."
        confirmLabel="Delete"
        tone="danger"
        onConfirm={() => void doDelete()}
        onCancel={() => setConfirmDelete(false)}
      />
    </form>
  );
}
