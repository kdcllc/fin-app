/**
 * Estimate draft editor: customer, issue date, valid-until, lines, tax, discount, notes and
 * custom fields, with live totals from `computeTotals` (the same function the core stores with).
 * Money, percent and quantity text are converted with the core's string parsers; no floats.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  Button,
  Checkbox,
  DateInput,
  Field,
  IconButton,
  InlineAlert,
  Money,
  Select,
  TextInput,
} from "../../../components";
import {
  addDaysIso,
  computeTotals,
  createEstimate,
  formatBpAsPercent,
  formatLocalIsoDate,
  getBusiness,
  getEstimateDetail,
  listCustomers,
  parseMoneyToCents,
  parsePercentToBp,
  parseQuantityToMilli,
  updateEstimate,
  type Business,
  type Customer,
  type DiscountKind,
  type EstimateDetail,
  type NewCustomField,
  type NewInvoiceLine,
  type Repositories,
} from "../../../core";
import { CustomFieldsEditor } from "./CustomFieldsEditor";
import { centsToDollarText, milliToText } from "./invoice-format";

function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "object" && e !== null) {
    const obj = e as { kind?: unknown; message?: unknown };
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
  description: string;
  qty: string;
  price: string;
  taxable: boolean;
}

function parseLines(rows: LineRow[]): { lines: NewInvoiceLine[]; errors: string[] } {
  const lines: NewInvoiceLine[] = [];
  const errors: string[] = [];
  rows.forEach((row, index) => {
    const n = index + 1;
    const qty = parseQuantityToMilli(row.qty);
    const price = parseMoneyToCents(row.price);
    if (qty === null) errors.push(`Line ${n}: enter a quantity such as 7.5.`);
    if (price === null) errors.push(`Line ${n}: enter a dollar amount such as 125.00.`);
    lines.push({
      kind: "item",
      service_date: null,
      description: row.description,
      quantity_milli: qty ?? 0,
      unit_price_cents: price ?? 0,
      taxable: row.taxable,
    });
  });
  return { lines, errors };
}

export interface EstimateEditorProps {
  repos: Repositories;
  businessId: number;
  /** `null` creates a new estimate. */
  estimateId: number | null;
  /** Called after a save; `id` is the saved estimate id. */
  onDone: (id: number, message: string) => void;
  onCancel: () => void;
}

export function EstimateEditor({
  repos,
  businessId,
  estimateId,
  onDone,
  onCancel,
}: EstimateEditorProps) {
  const [business, setBusiness] = useState<Business | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [detail, setDetail] = useState<EstimateDetail | null>(null);

  const [customerId, setCustomerId] = useState("");
  const [issueDate, setIssueDate] = useState("");
  const [validUntil, setValidUntil] = useState("");
  const [validTouched, setValidTouched] = useState(false);
  const [taxText, setTaxText] = useState("0");
  const [discountKind, setDiscountKind] = useState<DiscountKind>("none");
  const [discountText, setDiscountText] = useState("");
  const [notes, setNotes] = useState("");
  const [rows, setRows] = useState<LineRow[]>([]);
  const [customFields, setCustomFields] = useState<NewCustomField[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const nextKey = useRef(1);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const today = formatLocalIsoDate(new Date());
        const [biz, list, existing] = await Promise.all([
          getBusiness(repos, businessId),
          listCustomers(repos, businessId, { includeArchived: true }),
          estimateId === null ? Promise.resolve(null) : getEstimateDetail(repos, estimateId, today),
        ]);
        if (cancelled) return;
        setBusiness(biz);
        setCustomers(list);
        if (existing) {
          setDetail(existing);
          setCustomerId(String(existing.customer_id));
          setIssueDate(existing.issue_date ?? today);
          setValidUntil(existing.valid_until ?? "");
          setValidTouched(true);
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
          setRows(
            existing.lines.map((line) => ({
              key: nextKey.current++,
              description: line.description,
              qty: milliToText(line.quantity_milli),
              price: centsToDollarText(line.unit_price_cents),
              taxable: line.taxable,
            })),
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
          setIssueDate(today);
          setValidUntil(addDaysIso(today, biz.estimate_valid_days));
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
  }, [repos, businessId, estimateId]);

  const customer = useMemo(
    () => customers.find((c) => String(c.id) === customerId) ?? null,
    [customers, customerId],
  );

  function onIssueDateChange(iso: string) {
    setIssueDate(iso);
    if (validTouched || business === null || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
    try {
      setValidUntil(addDaysIso(iso, business.estimate_valid_days));
    } catch {
      // an impossible calendar date: keep the previous valid-until until the date is fixed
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

  function addLine() {
    setRows((prev) => [
      ...prev,
      {
        key: nextKey.current++,
        description: customer?.line_prefix ?? "",
        qty: "1",
        price: "",
        taxable: true,
      },
    ]);
  }

  async function save() {
    const problems: string[] = [];
    if (customer === null) problems.push("Choose a customer.");
    if (issueDate === "") problems.push("Enter the issue date.");
    if (rows.length === 0) problems.push("Add at least one line.");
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
      customer_id: customer.id,
      issue_date: issueDate,
      valid_until: validUntil === "" ? null : validUntil,
      tax_rate_bp: taxBp,
      discount_kind: discountKind,
      discount_value: discountKind === "none" ? 0 : (discountValue ?? 0),
      notes: blankToNull(notes),
      lines: parsed.lines,
      custom_fields: customFields,
    };
    setSaving(true);
    try {
      if (detail) {
        const saved = await updateEstimate(repos, detail.id, common);
        onDone(saved.id, "Estimate saved.");
      } else {
        const saved = await createEstimate(repos, { ...common, business_id: businessId });
        onDone(saved.id, "Estimate created.");
      }
    } catch (e) {
      setErrors([errorMessage(e)]);
    } finally {
      setSaving(false);
    }
  }

  if (!loaded) {
    return errors.length > 0 ? (
      <InlineAlert tone="error">{errors[0]}</InlineAlert>
    ) : (
      <p>Loading estimate…</p>
    );
  }

  return (
    <form
      className="settings-stack"
      aria-label="Estimate editor"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      noValidate
    >
      <h2>{detail ? `Edit estimate ${detail.number ?? ""}` : "New estimate"}</h2>
      <Field label="Customer" required>
        <Select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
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
      <div className="toolbar-row">
        <Field label="Issue date" required>
          {(props) => (
            <DateInput
              id={props.id}
              aria-label="Issue date"
              value={issueDate}
              onChange={onIssueDateChange}
            />
          )}
        </Field>
        <Field
          label="Valid until"
          hint="Defaults to the issue date plus the business validity days."
        >
          {(props) => (
            <DateInput
              id={props.id}
              aria-label="Valid until"
              value={validUntil}
              onChange={(iso) => {
                setValidTouched(true);
                setValidUntil(iso);
              }}
            />
          )}
        </Field>
      </div>

      <div role="group" aria-label="Estimate lines">
        {rows.length === 0 && <p className="ui-field__hint">No lines yet.</p>}
        {rows.map((row, index) => {
          const n = index + 1;
          return (
            <div key={row.key} className="toolbar-row" role="group" aria-label={`Line ${n}`}>
              <TextInput
                autoComplete="off"
                aria-label={`Line ${n} description`}
                placeholder="Description…"
                value={row.description}
                onChange={(e) => updateRow(row.key, { description: e.target.value })}
              />
              <TextInput
                autoComplete="off"
                aria-label={`Line ${n} quantity`}
                inputMode="decimal"
                value={row.qty}
                onChange={(e) => updateRow(row.key, { qty: e.target.value })}
              />
              <TextInput
                autoComplete="off"
                aria-label={`Line ${n} unit price`}
                inputMode="decimal"
                placeholder="0.00…"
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
                label={`Remove line ${n}`}
                icon={<Trash2 size={14} />}
                onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
              />
            </div>
          );
        })}
        <Button size="sm" icon={<Plus size={14} />} onClick={addLine}>
          Add line
        </Button>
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

      <dl aria-label="Estimate totals">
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
      <fieldset className="settings-fieldset">
        <legend>Estimate custom fields</legend>
        <CustomFieldsEditor
          owner={{ invoice_id: detail?.id ?? 0 }}
          label="Custom fields (estimate)"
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
          Save estimate
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}
