/** Family page: household members, their details and consent. */
import { useCallback, useEffect, useState } from "react";
import {
  Button,
  Card,
  EmptyState,
  Field,
  InlineAlert,
  PageHeader,
  Select,
  TextInput,
} from "../../components";
import {
  CONSENTS,
  parseAddressLine,
  ValidationError,
  type DataBrokerAddress,
  type DataBrokerConsent,
  type PrivacyMember,
  type PrivacyMemberInput,
} from "../../core";
import type { ModulePageProps } from "../types";
import { useBookReadOnly } from "../../book-access";
import { CustomFieldsCard } from "./CustomFieldsCard";
import { ImportDialog } from "./ImportDialog";
import { CONSENT_LABELS, errorText, lines } from "./labels";

interface Draft {
  full_name: string;
  other_names: string;
  birth_year: string;
  addresses: string;
  phones: string;
  emails: string;
  relatives: string;
  consent: DataBrokerConsent;
}

const BLANK: Draft = {
  full_name: "",
  other_names: "",
  birth_year: "",
  addresses: "",
  phones: "",
  emails: "",
  relatives: "",
  consent: "self",
};

/** One address per line: "street, city, state, postal code" (street and postal code optional). */
function addressLine(a: DataBrokerAddress): string {
  return [a.street, a.city, a.state, a.postal_code]
    .filter((x) => x !== null && x !== "")
    .join(", ");
}

function toDraft(m: PrivacyMember): Draft {
  return {
    full_name: m.full_name,
    other_names: m.other_names.join("\n"),
    birth_year: m.birth_year === null ? "" : String(m.birth_year),
    addresses: m.addresses.map(addressLine).join("\n"),
    phones: m.phones.join("\n"),
    emails: m.emails.join("\n"),
    relatives: m.relatives.join("\n"),
    consent: m.consent,
  };
}

/** Thrown by `toInput` for an address line it cannot read; shown under the Addresses field. */
class AddressLineError extends ValidationError {}

function toInput(d: Draft): PrivacyMemberInput {
  const year = d.birth_year.trim();
  const addresses = lines(d.addresses).map((text, i) => {
    const r = parseAddressLine(text, i + 1);
    if ("error" in r) throw new AddressLineError(`member.addresses: ${r.error}`);
    return r.address;
  });
  return {
    full_name: d.full_name.trim(),
    other_names: lines(d.other_names),
    birth_year: year === "" ? null : Number(year),
    addresses,
    phones: lines(d.phones),
    emails: lines(d.emails),
    relatives: lines(d.relatives),
    consent: d.consent,
  };
}

/** Split a core message "member.field: rule" into its draft field and the rule text. */
function splitError(message: string | null): { field: keyof Draft | null; rule: string } {
  if (message === null) return { field: null, rule: "" };
  const at = message.indexOf(": ");
  if (at < 0) return { field: null, rule: message };
  const m = /^member\.([a-z_]+)/.exec(message.slice(0, at));
  const field = m?.[1] as keyof Draft | undefined;
  if (field !== undefined && field in BLANK) return { field, rule: message.slice(at + 2) };
  return { field: null, rule: message };
}

export function FamilyPage({ repos, onModuleChanged }: ModulePageProps) {
  const readOnly = useBookReadOnly();
  const [members, setMembers] = useState<PrivacyMember[] | null>(null);
  const [editing, setEditing] = useState<number | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(BLANK);
  const [error, setError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    setMembers(await repos.privacyMembers.list());
  }, [repos]);

  useEffect(() => {
    void repos.privacyMembers
      .list()
      .then(setMembers)
      .catch((e: unknown) => setError(errorText(e)));
  }, [repos]);

  const set = (k: keyof Draft, v: string) => setDraft((d) => ({ ...d, [k]: v }));

  const start = (m: PrivacyMember | null) => {
    setError(null);
    setDraft(m === null ? BLANK : toDraft(m));
    setEditing(m === null ? "new" : m.id);
  };

  const save = async () => {
    if (editing === null) return;
    setError(null);
    try {
      const before = members?.length ?? 0;
      if (editing === "new") await repos.privacyMembers.create(toInput(draft));
      else await repos.privacyMembers.update(editing, toInput(draft));
      setEditing(null);
      await load();
      if (editing === "new" && before === 0) onModuleChanged();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const archive = async (m: PrivacyMember) => {
    setError(null);
    try {
      await repos.privacyMembers.archive(m.id);
      await load();
      if ((members?.length ?? 0) <= 1) onModuleChanged();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const { field: errField, rule: errRule } = splitError(error);
  const fieldError = (k: keyof Draft) => (errField === k ? errRule : undefined);

  return (
    <section className="page data-brokers-page">
      <PageHeader
        title="Family"
        subtitle="The people the removal letters are written for. Each needs their consent."
        actions={
          <>
            <Button onClick={() => setImporting(true)}>Import from data-broker-removal…</Button>
            <Button variant="primary" onClick={() => start(null)}>
              Add a person
            </Button>
          </>
        }
      />
      {error !== null && editing === null && <InlineAlert tone="error">{error}</InlineAlert>}
      {editing !== null && (
        <Card title={editing === "new" ? "Add a person" : "Edit person"}>
          <form
            className="data-brokers-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <Field label="Full name" required error={fieldError("full_name")}>
              <TextInput
                value={draft.full_name}
                onChange={(e) => set("full_name", e.target.value)}
              />
            </Field>
            <Field label="Other names" hint="One per line." error={fieldError("other_names")}>
              <textarea
                className="ui-input"
                rows={2}
                value={draft.other_names}
                onChange={(e) => set("other_names", e.target.value)}
              />
            </Field>
            <Field label="Birth year" error={fieldError("birth_year")}>
              <TextInput
                inputMode="numeric"
                value={draft.birth_year}
                onChange={(e) => set("birth_year", e.target.value)}
              />
            </Field>
            <Field
              label="Addresses"
              hint="One per line, for example 42 Birch Lane, Oakmere, WA 99999. City and state are needed; street and ZIP code are optional. The state can be a code or a full name."
              error={fieldError("addresses")}
            >
              <textarea
                className="ui-input"
                rows={3}
                value={draft.addresses}
                onChange={(e) => set("addresses", e.target.value)}
              />
            </Field>
            <Field label="Phone numbers" hint="One per line." error={fieldError("phones")}>
              <textarea
                className="ui-input"
                rows={2}
                value={draft.phones}
                onChange={(e) => set("phones", e.target.value)}
              />
            </Field>
            <Field label="Email addresses" hint="One per line." error={fieldError("emails")}>
              <textarea
                className="ui-input"
                rows={2}
                value={draft.emails}
                onChange={(e) => set("emails", e.target.value)}
              />
            </Field>
            <Field label="Relatives" hint="One per line." error={fieldError("relatives")}>
              <textarea
                className="ui-input"
                rows={2}
                value={draft.relatives}
                onChange={(e) => set("relatives", e.target.value)}
              />
            </Field>
            <Field label="Consent" required error={fieldError("consent")}>
              <Select value={draft.consent} onChange={(e) => set("consent", e.target.value)}>
                {CONSENTS.map((c) => (
                  <option key={c} value={c}>
                    {CONSENT_LABELS[c]}
                  </option>
                ))}
              </Select>
            </Field>
            {error !== null && errField === null && <InlineAlert tone="error">{error}</InlineAlert>}
            <div className="data-brokers-actions">
              <Button variant="primary" type="submit">
                Save
              </Button>
              <Button onClick={() => setEditing(null)}>Cancel</Button>
            </div>
          </form>
        </Card>
      )}
      {typeof editing === "number" && (
        <CustomFieldsCard
          key={editing}
          repos={repos}
          memberId={editing}
          title={`Custom fields for ${members?.find((m) => m.id === editing)?.full_name ?? "this person"}`}
          hint="Values this person's letters can use as {key}. A person's field beats a household field with the same key (household fields are in Privacy settings)."
          readOnly={readOnly}
        />
      )}
      {members !== null && members.length === 0 && editing === null && (
        <EmptyState
          title="No one added yet"
          description="Add yourself or a family member to start. The Data brokers pages appear once someone is added."
        />
      )}
      {members !== null && members.length > 0 && (
        <ul className="data-brokers-list">
          {members.map((m) => (
            <li key={m.id} className="data-brokers-row">
              <div>
                <strong>{m.full_name}</strong>
                <div className={m.consent === "none" ? "data-brokers-skipped" : undefined}>
                  {CONSENT_LABELS[m.consent]}
                </div>
              </div>
              <div className="data-brokers-actions">
                <Button onClick={() => start(m)}>Edit {m.full_name}</Button>
                <Button onClick={() => void archive(m)}>Archive {m.full_name}</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <ImportDialog
        repos={repos}
        open={importing}
        onClose={() => setImporting(false)}
        onImported={() => {
          const before = members?.length ?? 0;
          void load().then(() => {
            if (before === 0) onModuleChanged();
          });
        }}
      />
    </section>
  );
}
