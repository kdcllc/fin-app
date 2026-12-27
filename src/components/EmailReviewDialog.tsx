/**
 * The one review dialog every email goes through: From, To, Cc, Subject, Message and the attached
 * files. Sends with Outlook when an account is connected, or opens the mail program with the
 * edited text. What gets marked (sent, reminded) is the caller's `record`, run only after a
 * success; a failure or an unknown outcome marks nothing.
 */
import { useEffect, useId, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { GENERIC_ERROR_TEXT, MAIL_PROGRAM_ERROR_TEXT, validationMessage } from "./error-text";
import { OutlookError, outlookSend, sendAsFor, toOutlookError } from "../outlook";
import { testMessage } from "../core";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { Field, TextInput } from "./Field";
import { InlineAlert } from "./Feedback";
import { TestSendControl } from "./TestSendControl";

export interface EmailAttachment {
  name: string;
  /** Archived file path, inside the open book's invoice archive. */
  path: string;
}

export interface EmailReviewDraft {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
}

export type EmailReviewOutcome = "sent" | "mail" | "marked" | "unrecorded";

export interface EmailReviewAccount {
  address: string;
  connectionId: string;
}

export interface EmailReviewDialogProps {
  open: boolean;
  title: string;
  draft: EmailReviewDraft;
  /** The connected Outlook account, or `null` to offer only the mail program. */
  account: EmailReviewAccount | null;
  clientId: string | null;
  attachments: EmailAttachment[];
  readOnly: boolean;
  /** The `mailto:` URL for the edited text (supplied by the page; the components stay free of Business code). */
  toMailto: (input: { to: string[]; cc: string[]; subject: string; body: string }) => string;
  /** Runs after an email went out; marks what the page marks today. */
  record: () => Promise<void>;
  onSettled: (outcome: EmailReviewOutcome, to: string) => void;
  onClose: () => void;
  /** Sign in again; resolves with the new account, rejects with an `OutlookError`. */
  onConnectAgain?: () => Promise<EmailReviewAccount | null>;
  /** Produces the PDF and shows it in the file manager. */
  onShowFile: () => Promise<void>;
  /** Link to the Email tab of Business settings, when the page can open it. */
  onOpenSettings?: () => void;
}

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function splitAddresses(text: string): string[] {
  return text
    .split(/[,;\n]/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

function wrongAddresses(list: string[]): string | null {
  const bad = list.filter((a) => !EMAIL_RE.test(a));
  if (bad.length === 0) return null;
  return bad.length === 1
    ? `"${bad[0]}" is not a valid email address.`
    : `${bad.map((a) => `"${a}"`).join(", ")} are not valid email addresses.`;
}

/** A `ValidationError`'s own sentence; any other error becomes a generic sentence. */
function errorText(e: unknown): string {
  return validationMessage(e) ?? GENERIC_ERROR_TEXT;
}

/** What to tell the user for a failed Outlook command. */
// eslint-disable-next-line react-refresh/only-export-components
export function outlookErrorText(error: OutlookError): string {
  switch (error.code) {
    case "invalid_client_id":
      return "Microsoft did not accept this application (client) ID. Check it in Business settings, Email tab.";
    case "cancelled":
      return "Sign-in was cancelled.";
    case "timeout":
      return "Sign-in took too long. Try again.";
    case "denied":
      return "Microsoft did not allow this sign-in.";
    case "admin_approval":
      return "An administrator of your organization must approve fin-app once before this account can be used.";
    case "sign_in_expired":
      return "The Outlook sign-in has expired. Connect again to send.";
    case "no_password_store":
      return "This computer's password store is not available, so the sign-in cannot be kept.";
    case "offline":
      return "Could not reach Microsoft. Check the internet connection and try again.";
    case "busy":
      return error.retryAfterSecs !== null
        ? `Microsoft asks to wait ${error.retryAfterSecs} seconds before trying again.`
        : "Microsoft is busy. Try again in a moment.";
    case "too_large":
      return "The message and its files are too large to send with Outlook.";
    case "bad_attachment":
      return "A file to attach is missing from the invoice archive or cannot be read.";
    case "bad_address":
      return "Outlook did not accept one of the addresses.";
    case "send_unknown":
      return "It is not known whether the email was sent.";
    case "needs_read_permission":
      return "Sign in again so fin-app can read broker replies.";
    default:
      return "Outlook couldn't complete this. Try again.";
  }
}

/** Shown when a test send is pressed while another send from the same dialog is running. */
export const SEND_IN_PROGRESS_TEXT = "Another send is in progress — try again in a moment.";

/** A test send that did not start because another action holds the dialog. */
// eslint-disable-next-line react-refresh/only-export-components
export class SendInProgressError extends Error {
  constructor() {
    super(SEND_IN_PROGRESS_TEXT);
    this.name = "SendInProgressError";
  }
}

/** The sentence for a failed test send (any Outlook failure, or a generic one). */
// eslint-disable-next-line react-refresh/only-export-components
export function testSendErrorText(e: unknown): string {
  if (e instanceof SendInProgressError) return SEND_IN_PROGRESS_TEXT;
  return outlookErrorText(toOutlookError(e));
}

type Phase = "edit" | "unknown" | "unrecorded";

export function EmailReviewDialog(props: EmailReviewDialogProps) {
  const { open, title, draft, clientId, attachments, readOnly } = props;
  const [account, setAccount] = useState(props.account);
  const [to, setTo] = useState(draft.to.join(", "));
  const [cc, setCc] = useState(draft.cc.join(", "));
  const [subject, setSubject] = useState(draft.subject);
  const [message, setMessage] = useState(draft.body);
  const [phase, setPhase] = useState<Phase>("edit");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const [unrecordedText, setUnrecordedText] = useState<string | null>(null);
  const [alias, setAlias] = useState<string | null>(null);
  const lock = useRef(false);
  const formId = useId();
  const connectionId = account?.connectionId ?? null;

  // The test goes out from the alias when one is set, so it starts there (as on the Letters page).
  useEffect(() => {
    if (connectionId === null) return;
    let live = true;
    void sendAsFor(connectionId).then((a) => {
      if (live) setAlias(a);
    });
    return () => {
      live = false;
    };
  }, [connectionId]);

  const toList = splitAddresses(to);
  const ccList = splitAddresses(cc);
  const toError = wrongAddresses(toList);
  const ccError = wrongAddresses(ccList);
  const addressesOk = toError === null && ccError === null;
  const connected = account !== null && clientId !== null;
  const readOnlyReason = readOnly ? "This book is read-only, so nothing can be sent." : null;
  const noRecipient = connected && toList.length === 0;
  const sendBlock =
    readOnlyReason ?? (noRecipient ? "Add at least one address in To to send with Outlook." : null);

  /** One action at a time: a double click or Enter while one runs does nothing. */
  async function exclusive(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setWorking(true);
    setError(null);
    setExpired(false);
    try {
      await action();
    } finally {
      lock.current = false;
      setWorking(false);
    }
  }

  async function runRecord(outcome: "sent" | "mail" | "marked") {
    const target = toList.join(", ");
    try {
      await props.record();
    } catch (e) {
      if (outcome === "sent") {
        setUnrecordedText(errorText(e));
        setPhase("unrecorded");
        props.onSettled("unrecorded", target);
      } else {
        setError(`The email was handled, but it could not be recorded: ${errorText(e)}`);
        if (outcome === "marked") setPhase("unknown");
      }
      return;
    }
    props.onSettled(outcome, target);
  }

  function sendWithOutlook() {
    if (!connected || !addressesOk || sendBlock !== null) return Promise.resolve();
    return exclusive(async () => {
      try {
        await outlookSend(clientId, account.connectionId, {
          to: toList,
          cc: ccList,
          subject,
          body: message,
          attachments: attachments.map((a) => a.path),
        });
      } catch (e) {
        const err = toOutlookError(e);
        if (err.code === "send_unknown") {
          setPhase("unknown");
        } else {
          setError(outlookErrorText(err));
          setExpired(err.code === "sign_in_expired");
        }
        return;
      }
      await runRecord("sent");
    });
  }

  /**
   * The test send: the current subject, message and files to one address, with `testMessage`.
   * It never runs `record`, never closes the dialog and marks nothing.
   */
  function sendTest(to: string): Promise<void> {
    if (!connected) return Promise.resolve();
    // Never resolve silently: the control would say "Test sent" for a send that did not happen.
    if (lock.current) return Promise.reject(new SendInProgressError());
    return exclusive(async () => {
      await outlookSend(
        clientId,
        account.connectionId,
        testMessage({ subject, body: message, attachments: attachments.map((a) => a.path) }, to),
      );
    });
  }

  function openMail() {
    if (!addressesOk || readOnlyReason !== null) return Promise.resolve();
    return exclusive(async () => {
      try {
        await openUrl(props.toMailto({ to: toList, cc: ccList, subject, body: message }));
      } catch {
        setError(MAIL_PROGRAM_ERROR_TEXT);
        return;
      }
      await runRecord("mail");
    });
  }

  function markAsSent() {
    return exclusive(() => runRecord("marked"));
  }

  function connectAgain() {
    if (!props.onConnectAgain) return Promise.resolve();
    const connect = props.onConnectAgain;
    return exclusive(async () => {
      try {
        const next = await connect();
        if (next) setAccount(next);
      } catch (e) {
        setError(outlookErrorText(toOutlookError(e)));
      }
    });
  }

  /** "Connect again" next to a failed test send: signs in and swaps in the new account. */
  async function testConnectAgain(): Promise<void> {
    if (!props.onConnectAgain) return;
    const next = await props.onConnectAgain();
    if (next) setAccount(next);
  }

  function showFile() {
    return exclusive(async () => {
      try {
        await props.onShowFile();
      } catch (e) {
        setError(errorText(e));
      }
    });
  }

  function close() {
    if (lock.current) return;
    props.onClose();
  }

  function submit(event: { preventDefault: () => void }) {
    event.preventDefault();
    if (phase !== "edit") return;
    void (connected ? sendWithOutlook() : openMail());
  }

  const mailVariant = connected ? "secondary" : "primary";
  let footer;
  if (phase === "unknown") {
    footer = (
      <>
        <Button variant="secondary" disabled={working} onClick={close}>
          Close
        </Button>
        <Button variant="primary" disabled={working || readOnly} onClick={() => void markAsSent()}>
          Mark as sent
        </Button>
      </>
    );
  } else if (phase === "unrecorded") {
    footer = (
      <Button variant="primary" onClick={close}>
        Close
      </Button>
    );
  } else {
    footer = (
      <>
        <Button variant="secondary" disabled={working} onClick={close}>
          Cancel
        </Button>
        {expired && props.onConnectAgain && (
          <Button variant="secondary" disabled={working} onClick={() => void connectAgain()}>
            Connect again
          </Button>
        )}
        <Button
          variant={mailVariant}
          type={connected ? "button" : "submit"}
          form={connected ? undefined : formId}
          disabled={working || !addressesOk || readOnlyReason !== null}
          onClick={connected ? () => void openMail() : undefined}
        >
          Open in mail program
        </Button>
        {connected && (
          <Button
            variant="primary"
            type="submit"
            form={formId}
            disabled={working || !addressesOk || sendBlock !== null}
          >
            {working ? "Sending…" : "Send"}
          </Button>
        )}
      </>
    );
  }

  const locked = phase !== "edit" || working;

  return (
    <Dialog open={open} title={title} onClose={close} className="email-review" footer={footer}>
      <form id={formId} className="email-review__form" onSubmit={submit} noValidate>
        <div className="email-review__from">
          <span className="email-review__label">From</span>
          <span>{connected ? account.address : "Your mail program"}</span>
        </div>
        <Field
          label="To (one or more)"
          hint="Separate addresses with commas. It starts with the customer's billing emails."
          error={toError ?? undefined}
        >
          <TextInput
            name="to"
            inputMode="email"
            spellCheck={false}
            autoComplete="off"
            value={to}
            onChange={(e) => setTo(e.target.value)}
            disabled={locked}
            placeholder="name@example.com, other@example.com"
          />
        </Field>
        <Field
          label="Cc"
          hint="Optional. Separate addresses with commas."
          error={ccError ?? undefined}
        >
          <TextInput
            name="cc"
            inputMode="email"
            spellCheck={false}
            autoComplete="off"
            value={cc}
            onChange={(e) => setCc(e.target.value)}
            disabled={locked}
          />
        </Field>
        <Field label="Subject">
          <TextInput
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            disabled={locked}
          />
        </Field>
        <Field label="Message">
          <textarea
            className="ui-input email-review__message"
            rows={9}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            disabled={locked}
          />
        </Field>
        {connected && (
          <div className="email-review__files">
            <span className="email-review__label">Attached</span>
            {attachments.length === 0 ? (
              <span>No files</span>
            ) : (
              <ul aria-label="Attached files">
                {attachments.map((a) => (
                  <li key={a.path}>{a.name}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {connected && phase === "edit" && (
          <TestSendControl
            defaultAddress={alias ?? account.address}
            send={sendTest}
            errorText={testSendErrorText}
            disabled={working}
            onConnectAgain={props.onConnectAgain ? testConnectAgain : undefined}
          />
        )}
        {!connected && (
          <div className="email-review__hint">
            <p className="ui-field__hint">
              The PDF is not attached automatically: attach it by hand in your mail program.
            </p>
            <Button size="sm" disabled={working} onClick={() => void showFile()}>
              Show file
            </Button>
          </div>
        )}
        {!connected && (
          <p className="ui-field__hint email-review__hint">
            To send with Outlook from fin-app, connect an account in Business settings, Email tab.{" "}
            {props.onOpenSettings && (
              <a
                href="#"
                onClick={(e) => {
                  e.preventDefault();
                  props.onOpenSettings?.();
                }}
              >
                Open Business settings
              </a>
            )}
          </p>
        )}
        {connected && (
          <div className="email-review__hint">
            <p className="ui-field__hint">
              Open in mail program uses this text; attach the PDF by hand.
            </p>
            <Button size="sm" disabled={working} onClick={() => void showFile()}>
              Show file
            </Button>
          </div>
        )}
        {sendBlock !== null && <p className="email-review__reason">{sendBlock}</p>}
        {phase === "unknown" && (
          <InlineAlert tone="warning">
            The email may have been sent. Check Sent Items in Outlook before sending again. Nothing
            was marked as sent.
          </InlineAlert>
        )}
        {phase === "unrecorded" && (
          <InlineAlert tone="warning">
            {`The email was sent, but it could not be recorded: ${unrecordedText ?? ""}. Do not send it again.`}
          </InlineAlert>
        )}
        {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      </form>
    </Dialog>
  );
}
