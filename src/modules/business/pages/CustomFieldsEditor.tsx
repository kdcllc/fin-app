/**
 * Reusable editor for custom fields (label + value + "print on invoice") with add, remove and
 * reorder. Controlled: the parent owns `fields` and persists them (e.g. `saveCustomFields`).
 * Reused by the business, customer and invoice editors.
 */
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Button, Checkbox, IconButton, TextInput } from "../../../components";
import type { CustomFieldOwner, NewCustomField } from "../../../core";

export interface CustomFieldsEditorProps {
  owner: CustomFieldOwner;
  fields: NewCustomField[];
  onChange: (fields: NewCustomField[]) => void;
  disabled?: boolean;
  /** Accessible group label; defaults to "Custom fields (<owner kind>)". */
  label?: string;
}

function ownerKind(owner: CustomFieldOwner): string {
  if ("business_id" in owner) return "business";
  if ("customer_id" in owner) return "customer";
  return "invoice";
}

export function CustomFieldsEditor({
  owner,
  fields,
  onChange,
  disabled,
  label,
}: CustomFieldsEditorProps) {
  const kind = ownerKind(owner);

  function update(index: number, patch: Partial<NewCustomField>) {
    onChange(fields.map((field, i) => (i === index ? { ...field, ...patch } : field)));
  }

  function move(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= fields.length) return;
    const next = [...fields];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  }

  return (
    <div
      className="custom-fields-editor"
      role="group"
      aria-label={label ?? `Custom fields (${kind})`}
    >
      {fields.length === 0 && <p className="ui-field__hint">No custom fields.</p>}
      {fields.map((field, index) => {
        const n = index + 1;
        return (
          <div
            // Rows are positional and fully controlled, so the index is a stable identity.
            key={index}
            className="custom-fields-editor__row"
            role="group"
            aria-label={`Custom field ${n}`}
          >
            <TextInput
              aria-label={`Custom field ${n} label`}
              placeholder="Label"
              value={field.label}
              disabled={disabled}
              onChange={(event) => update(index, { label: event.target.value })}
            />
            <TextInput
              aria-label={`Custom field ${n} value`}
              placeholder="Value"
              value={field.value}
              disabled={disabled}
              onChange={(event) => update(index, { value: event.target.value })}
            />
            <Checkbox
              label="Print on invoice"
              aria-label={`Custom field ${n} print on invoice`}
              checked={field.print_on_invoice ?? true}
              disabled={disabled}
              onChange={(event) => update(index, { print_on_invoice: event.target.checked })}
            />
            <IconButton
              label={`Move custom field ${n} up`}
              icon={<ArrowUp size={14} />}
              disabled={disabled || index === 0}
              onClick={() => move(index, -1)}
            />
            <IconButton
              label={`Move custom field ${n} down`}
              icon={<ArrowDown size={14} />}
              disabled={disabled || index === fields.length - 1}
              onClick={() => move(index, 1)}
            />
            <IconButton
              label={`Remove custom field ${n}`}
              icon={<Trash2 size={14} />}
              disabled={disabled}
              onClick={() => onChange(fields.filter((_, i) => i !== index))}
            />
          </div>
        );
      })}
      <Button
        size="sm"
        icon={<Plus size={14} />}
        disabled={disabled}
        onClick={() => onChange([...fields, { label: "", value: "", print_on_invoice: true }])}
      >
        Add custom field
      </Button>
    </div>
  );
}
