/**
 * The letter template editor on Privacy settings: the subject and body templates of a first
 * letter, placeholder chips (built-in and custom) that insert at the cursor, the rules core checks
 * shown as you type, and a live preview of the real letter for a chosen person and broker. A blank
 * template uses the default; Reset to default clears both.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Card,
  Field,
  InlineAlert,
  Select,
  TestSendControl,
  TextInput,
  testSendErrorText,
} from "../../components";
import {
  BUILTIN_PLACEHOLDERS,
  DEFAULT_LETTER_BODY,
  DEFAULT_LETTER_SUBJECT,
  checkTemplate,
  emailBrokersOn,
  previewLetters,
  sendTestLetter,
  type LetterPreview,
  type PrivacyCustomField,
  type PrivacyMember,
  type PrivacySettings,
  type Repositories,
} from "../../core";
import { outlookSend } from "../../outlook";
import type { ModuleOutlookState } from "./DataBrokersOutlook";
import { LETTER_PLACEHOLDER_HELP, errorText, useActiveCatalog } from "./labels";

type Target = "subject" | "body";

export interface LetterTemplateEditorProps {
  repos: Repositories;
  /** Bumped when custom fields change, so the chips and the preview follow. */
  fieldsVersion?: number;
  readOnly?: boolean;
  /** The Data brokers Outlook connection; without it the preview's "Send to me" is off. */
  outlook?: ModuleOutlookState;
}

export function LetterTemplateEditor({
  repos,
  fieldsVersion = 0,
  readOnly = false,
  outlook,
}: LetterTemplateEditorProps) {
  useActiveCatalog(repos);
  const [settings, setSettings] = useState<PrivacySettings | null>(null);
  const [members, setMembers] = useState<PrivacyMember[]>([]);
  const [fields, setFields] = useState<PrivacyCustomField[]>([]);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [memberId, setMemberId] = useState<number | null>(null);
  const [brokerId, setBrokerId] = useState<string>("");
  const [preview, setPreview] = useState<LetterPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const lastTarget = useRef<Target>("body");

  useEffect(() => {
    let live = true;
    void Promise.all([repos.privacySettings.get(), repos.privacyMembers.list()])
      .then(([s, m]) => {
        if (!live) return;
        setSettings(s);
        setSubject(s.letter_subject_template ?? "");
        setBody(s.letter_body_template ?? "");
        setMembers(m);
        setMemberId((current) => current ?? m[0]?.id ?? null);
      })
      .catch((e: unknown) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [repos]);

  useEffect(() => {
    let live = true;
    void repos.privacyCustomFields
      .list()
      .then((f) => {
        if (live) setFields(f);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [repos, fieldsVersion]);

  const brokers = settings === null ? [] : emailBrokersOn(settings);
  const customKeys = useMemo(() => [...new Set(fields.map((f) => f.key))].sort(), [fields]);
  const subjectCheck = checkTemplate("letter_subject_template", subject, customKeys);
  const bodyCheck = checkTemplate("letter_body_template", body, customKeys);
  const chosenBroker = brokerId !== "" ? brokerId : (brokers[0]?.id ?? "");

  useEffect(() => {
    if (memberId === null || chosenBroker === "") return;
    let live = true;
    void previewLetters(repos, {
      memberId,
      brokerId: chosenBroker,
      draft: {
        subject_template: subject.trim() === "" ? null : subject,
        body_template: body.trim() === "" ? null : body,
      },
    })
      .then(([p]) => {
        if (live) setPreview(p ?? null);
      })
      .catch((e: unknown) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [repos, memberId, chosenBroker, subject, body, fieldsVersion]);

  if (settings === null) {
    return (
      <Card title="Letter template">
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </Card>
    );
  }

  function insert(key: string) {
    const token = `{${key}}`;
    const target = lastTarget.current;
    const value = target === "subject" ? subject : body;
    const set = target === "subject" ? setSubject : setBody;
    const el = target === "subject" ? subjectRef.current : bodyRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    setSaved(false);
    set(value.slice(0, start) + token + value.slice(end));
    if (el !== null) {
      requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(start + token.length, start + token.length);
      });
    }
  }

  async function store(nextSubject: string | null, nextBody: string | null) {
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      // The other settings come fresh from the book, so this saves only the templates.
      const next = await repos.privacySettings.save({
        ...(await repos.privacySettings.get()),
        letter_subject_template: nextSubject,
        letter_body_template: nextBody,
      });
      setSettings(next);
      setSubject(next.letter_subject_template ?? "");
      setBody(next.letter_body_template ?? "");
      setSaved(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const connection = outlook?.connection ?? null;
  const clientId = outlook?.clientId ?? null;
  const chosen = members.find((m) => m.id === memberId) ?? null;
  // A preview left over from a person or broker no longer chosen is not shown.
  const shown =
    preview !== null && chosen !== null && preview.member_id === chosen.id ? preview : null;

  return (
    <Card title="Letter template">
      <div className="settings-stack data-brokers-template">
        <p className="ui-field__hint">
          The subject and text of each first letter. The legal request always goes in through{" "}
          {"{request}"} and can&apos;t be edited; the reference code always ends the subject. Leave
          a field blank to use the default. Follow-up letters don&apos;t change.
        </p>
        <Field
          label="Letter subject template"
          hint="Blank uses the default."
          error={subjectCheck.errors.length > 0 ? subjectCheck.errors.join(" ") : undefined}
        >
          <TextInput
            ref={subjectRef}
            value={subject}
            placeholder={DEFAULT_LETTER_SUBJECT}
            disabled={readOnly}
            onFocus={() => {
              lastTarget.current = "subject";
            }}
            onChange={(e) => {
              setSaved(false);
              setSubject(e.target.value);
            }}
          />
        </Field>
        <Field
          label="Letter body template"
          hint="Blank uses the default. Must hold {request} once."
          error={bodyCheck.errors.length > 0 ? bodyCheck.errors.join(" ") : undefined}
        >
          <textarea
            ref={bodyRef}
            className="ui-input"
            rows={12}
            value={body}
            placeholder={DEFAULT_LETTER_BODY}
            disabled={readOnly}
            onFocus={() => {
              lastTarget.current = "body";
            }}
            onChange={(e) => {
              setSaved(false);
              setBody(e.target.value);
            }}
          />
        </Field>
        <div
          className="data-brokers-template__chips"
          role="group"
          aria-label="Insert a placeholder"
        >
          {BUILTIN_PLACEHOLDERS.map((p) => (
            <Button
              key={p}
              size="sm"
              variant="ghost"
              disabled={readOnly}
              title={LETTER_PLACEHOLDER_HELP[p]}
              onClick={() => insert(p)}
            >
              {`{${p}}`}
            </Button>
          ))}
          {customKeys.map((k) => (
            <Button
              key={`custom-${k}`}
              size="sm"
              variant="ghost"
              disabled={readOnly}
              title="Custom field"
              aria-label={`Insert custom field {${k}}`}
              onClick={() => insert(k)}
            >
              {`{${k}} (custom)`}
            </Button>
          ))}
        </div>
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
        {saved && <InlineAlert tone="success">Saved.</InlineAlert>}
        <div className="settings-actions">
          <Button
            variant="primary"
            disabled={readOnly || busy}
            onClick={() =>
              void store(subject.trim() === "" ? null : subject, body.trim() === "" ? null : body)
            }
          >
            Save template
          </Button>
          <Button disabled={readOnly || busy} onClick={() => void store(null, null)}>
            Reset to default
          </Button>
        </div>

        <section className="data-brokers-template__preview" aria-label="Letter preview">
          <h3>Preview</h3>
          <div className="data-brokers-template__pickers">
            <Field label="Preview for person">
              <Select
                value={memberId === null ? "" : String(memberId)}
                onChange={(e) => setMemberId(e.target.value === "" ? null : Number(e.target.value))}
              >
                {members.length === 0 && <option value="">No one added yet</option>}
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.consent === "none" ? `${m.full_name} (no consent)` : m.full_name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Preview to broker">
              <Select value={chosenBroker} onChange={(e) => setBrokerId(e.target.value)}>
                {brokers.length === 0 && <option value="">No broker with an email address</option>}
                {brokers.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {chosen === null && <p>Add a person on the Family page to see a preview.</p>}
          {shown !== null && shown.status !== "letter" && shown.reason !== null && (
            <InlineAlert tone={shown.status === "template_fallback" ? "warning" : "info"}>
              {shown.status === "template_fallback"
                ? `This person gets the default letter: ${shown.reason}`
                : `No letter: ${shown.reason}`}
            </InlineAlert>
          )}
          {shown?.subject != null && (
            <dl className="data-brokers-letter">
              <dt>Subject</dt>
              <dd data-testid="letter-preview-subject">{shown.subject}</dd>
            </dl>
          )}
          {shown?.body != null && (
            <pre className="data-brokers-body" data-testid="letter-preview-body">
              {shown.body}
            </pre>
          )}
          {shown?.subject != null && shown.body != null && (
            <TestSendControl
              defaultAddress={connection === null ? "" : (connection.sendAs ?? connection.address)}
              send={(to) =>
                clientId === null || connection === null
                  ? Promise.reject(new Error("No Outlook account is connected."))
                  : sendTestLetter(
                      (message) => outlookSend(clientId, connection.connectionId, message),
                      { subject: shown.subject as string, body: shown.body as string },
                      to,
                    )
              }
              errorText={testSendErrorText}
              disabledReason={
                connection === null
                  ? "Connect an Outlook account on the Letters page to send a test."
                  : null
              }
              context="letter preview"
            />
          )}
        </section>
      </div>
    </Card>
  );
}
