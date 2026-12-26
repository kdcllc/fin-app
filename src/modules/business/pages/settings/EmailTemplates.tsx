/**
 * Email templates on Business settings → Email: a list of the templates (open one with a
 * double-click, Enter or Edit) and an editor dialog with a live preview filled with sample
 * values, so the email reads as the customer will see it. Edits go straight into the editor's
 * drafts and are saved with Save business; a blank field uses the default.
 */
import { useRef, useState } from "react";
import { Pencil } from "lucide-react";
import { Button, Dialog, Field, InlineAlert, TextInput } from "../../../../components";
import {
  customFieldKey,
  customPlaceholderValues,
  DEFAULT_EMAIL_TEMPLATES,
  EMAIL_PLACEHOLDERS,
  fillTemplate,
  type PlaceholderField,
  type EmailPlaceholderValues,
  type EmailTemplate,
  type EmailTemplateKind,
} from "../../../../core";
import { EMAIL_KINDS, unknownPlaceholders, type EmailDrafts } from "./business-editor-state";

/** Invented values for the preview only; never real customer data. */
function sampleValues(businessName: string): EmailPlaceholderValues {
  return {
    customer: "Contoso Ltd",
    number: "INV-0042",
    total: "$1,250.00",
    balance: "$450.00",
    due_date: "2026-08-14",
    days_overdue: "12",
    business: businessName.trim() !== "" ? businessName.trim() : "Your business",
  };
}

const PLACEHOLDER_HELP: Record<string, string> = {
  customer: "Customer name",
  number: "Invoice or estimate number",
  total: "Total",
  balance: "Amount still due",
  due_date: "Due date (valid-until date for estimates)",
  days_overdue: "Days past the due date",
  business: "Your business name",
};

export interface EmailTemplatesProps {
  drafts: EmailDrafts;
  /** The template in effect for each kind: the draft, or the default where it is blank. */
  resolved: Record<EmailTemplateKind, EmailTemplate>;
  businessName: string;
  /** The business's own custom fields: their keys are offered as placeholders and fill the preview. */
  customFields?: readonly PlaceholderField[];
  disabled: boolean;
  onChange: (kind: EmailTemplateKind, patch: Partial<{ subject: string; body: string }>) => void;
}

export function EmailTemplates({
  drafts,
  resolved,
  businessName,
  customFields = [],
  disabled,
  onChange,
}: EmailTemplatesProps) {
  const [openKind, setOpenKind] = useState<EmailTemplateKind | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const values = sampleValues(businessName);
  const custom = customPlaceholderValues({ business: customFields });
  const customKeys = [
    ...new Set(
      customFields.map((f) => customFieldKey(f.label)).filter((k): k is string => k !== null),
    ),
  ];
  const open = EMAIL_KINDS.find((k) => k.kind === openKind) ?? null;

  function insertPlaceholder(kind: EmailTemplateKind, placeholder: string) {
    const token = `{${placeholder}}`;
    const area = bodyRef.current;
    const body = drafts[kind].body !== "" ? drafts[kind].body : DEFAULT_EMAIL_TEMPLATES[kind].body;
    if (area === null) {
      onChange(kind, { body: body + token });
      return;
    }
    const start = drafts[kind].body === "" ? body.length : area.selectionStart;
    const end = drafts[kind].body === "" ? body.length : area.selectionEnd;
    onChange(kind, { body: body.slice(0, start) + token + body.slice(end) });
    requestAnimationFrame(() => {
      area.focus();
      area.setSelectionRange(start + token.length, start + token.length);
    });
  }

  return (
    <>
      <p className="ui-field__hint">
        Double-click a template, or select it and press Enter, to edit it and see a preview.
      </p>
      <table className="ui-table email-templates" aria-label="Email templates">
        <thead>
          <tr>
            <th scope="col">Template</th>
            <th scope="col">Subject</th>
            <th scope="col">Text</th>
            <th scope="col">
              <span className="ui-visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {EMAIL_KINDS.map(({ kind, label }) => {
            const custom = drafts[kind].subject.trim() !== "" || drafts[kind].body.trim() !== "";
            return (
              <tr
                key={kind}
                tabIndex={0}
                className="email-templates__row"
                aria-label={`${label} email`}
                onDoubleClick={() => setOpenKind(kind)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.target === e.currentTarget) {
                    e.preventDefault();
                    setOpenKind(kind);
                  }
                }}
              >
                <th scope="row">{label}</th>
                <td className="email-templates__subject" title={resolved[kind].subject}>
                  {resolved[kind].subject}
                </td>
                <td>
                  <span
                    className={`email-templates__badge${custom ? " email-templates__badge--custom" : ""}`}
                  >
                    {custom ? "Customized" : "Default"}
                  </span>
                </td>
                <td className="email-templates__actions">
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Pencil size={14} />}
                    aria-label={`Edit ${label.toLowerCase()} email`}
                    onClick={() => setOpenKind(kind)}
                  >
                    Edit
                  </Button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <Dialog
        open={open !== null}
        title={open === null ? "Email template" : `${open.label} email`}
        className="email-template-dialog"
        onClose={() => setOpenKind(null)}
        footer={
          open === null ? null : (
            <>
              <Button
                disabled={disabled}
                onClick={() => onChange(open.kind, { subject: "", body: "" })}
              >
                {`Reset ${open.label.toLowerCase()} email to default`}
              </Button>
              <Button variant="primary" onClick={() => setOpenKind(null)}>
                Done
              </Button>
            </>
          )
        }
      >
        {open !== null && (
          <div className="email-template-dialog__grid">
            <div className="email-template-dialog__edit">
              <Field label={`${open.label} email subject`} hint="Blank uses the default.">
                <TextInput
                  value={drafts[open.kind].subject}
                  placeholder={DEFAULT_EMAIL_TEMPLATES[open.kind].subject}
                  onChange={(e) => onChange(open.kind, { subject: e.target.value })}
                  disabled={disabled}
                />
              </Field>
              <Field label={`${open.label} email body`} hint="Blank uses the default.">
                <textarea
                  ref={bodyRef}
                  rows={10}
                  value={drafts[open.kind].body}
                  placeholder={DEFAULT_EMAIL_TEMPLATES[open.kind].body}
                  onChange={(e) => onChange(open.kind, { body: e.target.value })}
                  disabled={disabled}
                />
              </Field>
              <div
                className="email-template-dialog__placeholders"
                role="group"
                aria-label="Insert a placeholder"
              >
                {EMAIL_PLACEHOLDERS.map((p) => (
                  <Button
                    key={p}
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    title={PLACEHOLDER_HELP[p]}
                    onClick={() => insertPlaceholder(open.kind, p)}
                  >
                    {`{${p}}`}
                  </Button>
                ))}
                {customKeys.map((k) => (
                  <Button
                    key={`custom-${k}`}
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    title="Custom field"
                    aria-label={`Insert custom field {${k}}`}
                    onClick={() => insertPlaceholder(open.kind, k)}
                  >
                    {`{${k}} (custom)`}
                  </Button>
                ))}
              </div>
              <p className="ui-field__hint">
                Custom fields fill as {"{key}"}, the label in lowercase with _ for spaces. An
                invoice&apos;s or estimate&apos;s own field beats the customer&apos;s, which beats
                the business&apos;s. The preview fills only this business&apos;s fields; invoice and
                customer keys show as {"{key}"} here.
              </p>
              {(() => {
                const unknown = unknownPlaceholders(
                  `${drafts[open.kind].subject}\n${drafts[open.kind].body}`,
                  customKeys,
                );
                return unknown.length > 0 ? (
                  <InlineAlert tone="warning">{`Unknown placeholder: ${unknown.join(", ")}`}</InlineAlert>
                ) : null;
              })()}
            </div>
            <section
              className="email-template-dialog__preview"
              aria-label={`${open.label} email preview`}
            >
              <h3>Preview</h3>
              <p className="email-template-dialog__meta">
                <span>To: {values.customer}</span>
                <span>From: {values.business}</span>
              </p>
              <p className="email-template-dialog__subject">
                {fillTemplate(resolved[open.kind].subject, values, custom)}
              </p>
              <div className="email-template-dialog__body">
                {fillTemplate(resolved[open.kind].body, values, custom)}
              </div>
              <p className="email-template-dialog__note">
                Sample values. The real email uses the invoice&apos;s own details and attaches its
                PDF.
              </p>
            </section>
          </div>
        )}
      </Dialog>
    </>
  );
}
