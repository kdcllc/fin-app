/**
 * Controls shared by both Outlook connection panels (Business email and Data brokers): the
 * "Send as" alias, "Test connection" (signs in and reads the profile, sends nothing) and
 * "Send test email" (from the alias, when set, to the address typed in "Send test email to", or
 * to the signed-in address when that is blank; the test address is not saved).
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "./Button";
import { Field, TextInput } from "./Field";
import { InlineAlert } from "./Feedback";
import { outlookErrorText } from "./EmailReviewDialog";
import { outlookCheckConnection, outlookSend, toOutlookError, validSendAs } from "../outlook";

export interface OutlookAccountToolsProps {
  clientId: string;
  connectionId: string;
  /** The signed-in (primary) address. */
  address: string;
  /** The saved alias, or null. */
  sendAs: string | null;
  /** Persist the alias; a blank value clears it. Rejects with a message to show. */
  onSaveSendAs: (value: string) => Promise<void>;
  /** Edits and tests are off (read-only book, waiting for sign-in, ...). */
  disabled?: boolean;
  /** This computer has no sign-in: the test buttons are hidden. */
  signInMissing?: boolean;
}

export function OutlookAccountTools(props: OutlookAccountToolsProps) {
  const { clientId, connectionId, address, sendAs, onSaveSendAs, disabled, signInMissing } = props;
  // What the user typed; null shows the saved alias.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? sendAs ?? "";
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "check" | "send" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testTo, setTestTo] = useState("");
  const [testToError, setTestToError] = useState<string | null>(null);
  const goneRef = useRef(false);

  useEffect(() => {
    goneRef.current = false;
    return () => {
      goneRef.current = true;
    };
  }, []);

  const dirty = text.trim() !== (sendAs ?? "");
  const off = disabled === true || busy !== null;

  async function save() {
    const value = text.trim();
    setError(null);
    setNotice(null);
    if (value !== "" && !validSendAs(value)) {
      setFieldError("Enter one email address, like letters-alias@outlook.com.");
      return;
    }
    setFieldError(null);
    setBusy("save");
    try {
      await onSaveSendAs(value);
      if (!goneRef.current) setDraft(null);
      if (!goneRef.current) {
        setNotice(value === "" ? "Send as cleared." : `Emails will be sent as ${value}.`);
      }
    } catch (e) {
      if (!goneRef.current) {
        setError(`Send as could not be saved: ${e instanceof Error ? e.message : String(e)}`);
      }
    } finally {
      if (!goneRef.current) setBusy(null);
    }
  }

  async function checkConnection() {
    setBusy("check");
    setError(null);
    setNotice(null);
    try {
      const who = await outlookCheckConnection(clientId, connectionId);
      if (!goneRef.current) setNotice(`Signed in as ${who.address}.`);
    } catch (e) {
      if (!goneRef.current) {
        setError(`Connection test failed: ${outlookErrorText(toOutlookError(e))}`);
      }
    } finally {
      if (!goneRef.current) setBusy(null);
    }
  }

  async function sendTest() {
    setError(null);
    setNotice(null);
    const typed = testTo.trim();
    if (typed !== "" && !validSendAs(typed)) {
      setTestToError("Enter one email address, like someone@example.com.");
      return;
    }
    setTestToError(null);
    const recipient = typed === "" ? address : typed;
    setBusy("send");
    try {
      await outlookSend(clientId, connectionId, {
        to: [recipient],
        cc: [],
        subject: "fin-app test email",
        body: "This test email was sent by fin-app to check the Outlook connection. No action is needed.",
        attachments: [],
      });
      if (!goneRef.current) {
        setNotice(
          sendAs
            ? `Test email sent from ${sendAs} to ${recipient}. Check that the message shows ${sendAs} as the sender.`
            : `Test email sent from ${address} to ${recipient}. Check that inbox.`,
        );
      }
    } catch (e) {
      if (!goneRef.current) {
        const err = toOutlookError(e);
        setError(
          err.code === "send_unknown"
            ? `Test email: ${outlookErrorText(err)}`
            : `Test email not sent: ${outlookErrorText(err)}`,
        );
      }
    } finally {
      if (!goneRef.current) setBusy(null);
    }
  }

  return (
    <div className="outlook-connection__tools">
      <Field
        label="Send as (alias)"
        error={fieldError ?? undefined}
        hint={`An alias of the signed-in account, e.g. letters-alias@outlook.com. Blank sends as ${address}.`}
      >
        <TextInput
          value={text}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="letters-alias@outlook.com"
          disabled={off}
        />
      </Field>
      <div className="outlook-connection__row">
        <Button disabled={off || !dirty} onClick={() => void save()}>
          Save
        </Button>
        {signInMissing !== true && (
          <Button disabled={off} onClick={() => void checkConnection()}>
            {busy === "check" ? "Testing connection…" : "Test connection"}
          </Button>
        )}
      </div>
      {signInMissing !== true && (
        <>
          <Field
            label="Send test email to"
            error={testToError ?? undefined}
            hint={`Any address, such as another of your mailboxes. Blank sends it to ${address}. Not saved.`}
          >
            <TextInput
              type="email"
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              placeholder={address}
              autoComplete="off"
              spellCheck={false}
              disabled={off}
            />
          </Field>
          <div className="outlook-connection__row">
            <Button disabled={off} onClick={() => void sendTest()}>
              {busy === "send" ? "Sending test email…" : "Send test email"}
            </Button>
          </div>
        </>
      )}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
    </div>
  );
}
