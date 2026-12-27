/**
 * "Send to me": sends the message being reviewed to an address of the user's choosing, as a test.
 * The address starts as `defaultAddress`, can be edited, and is never saved. The caller's `send`
 * builds the test message (core `testMessage`) and sends it; this control only collects the
 * address, shows progress and says what happened. Pressing Enter in the field sends the test and
 * never submits an enclosing form.
 */
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "./Button";
import { Field, TextInput } from "./Field";
import { InlineAlert } from "./Feedback";
import { validTestAddress } from "../core";
import { toOutlookError } from "../outlook";

export interface TestSendControlProps {
  /** The address the field starts with (the sending address). */
  defaultAddress: string;
  /** Sends the test message to `to`; rejects on failure. */
  send: (to: string) => Promise<void>;
  /** The sentence shown for a rejected send. */
  errorText: (e: unknown) => string;
  /** Why the control is off (shown instead of the button's hint); omit when it is usable. */
  disabledReason?: string | null;
  /** Another action is running (also disables this one). */
  disabled?: boolean;
  /** Names what the test sends, to tell several controls apart ("letter to Sample Broker"). */
  context?: string;
  /**
   * Signs in again; offered as "Connect again" when the test failed because the sign-in expired.
   * Omit it when the page cannot sign in (the sentence still says to connect again).
   */
  onConnectAgain?: () => Promise<void>;
}

export function TestSendControl(props: TestSendControlProps) {
  const { defaultAddress, send, errorText, disabledReason, disabled, context, onConnectAgain } =
    props;
  // What the user typed; null shows the default.
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
  const hintId = useId();
  const goneRef = useRef(false);
  const lock = useRef(false);

  useEffect(() => {
    goneRef.current = false;
    return () => {
      goneRef.current = true;
    };
  }, []);

  const address = (typed ?? defaultAddress).trim();
  const valid = validTestAddress(address);
  const off = disabled === true || (disabledReason ?? null) !== null;
  const reason = disabledReason ?? null;
  const blocked = off || busy || !valid;
  const invalidText =
    address !== "" && !valid ? "Enter one email address, like someone@example.com." : undefined;

  async function run() {
    if (blocked || lock.current) return;
    lock.current = true;
    const to = address;
    setBusy(true);
    setError(null);
    setNotice(null);
    setExpired(false);
    try {
      await send(to);
      if (!goneRef.current) setNotice(`Test sent to ${to}. Nothing was recorded.`);
    } catch (e) {
      if (!goneRef.current) {
        setError(`Test not sent: ${errorText(e)}`);
        setExpired(toOutlookError(e).code === "sign_in_expired");
      }
    } finally {
      lock.current = false;
      if (!goneRef.current) setBusy(false);
    }
  }

  async function connectAgain() {
    if (onConnectAgain === undefined || busy || lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await onConnectAgain();
      if (!goneRef.current) {
        setError(null);
        setExpired(false);
      }
    } catch (e) {
      // A cancelled sign-in is the user's choice; anything else is said, and Connect again stays.
      if (!goneRef.current && toOutlookError(e).code !== "cancelled") setError(errorText(e));
    } finally {
      lock.current = false;
      if (!goneRef.current) setBusy(false);
    }
  }

  return (
    <div className="test-send" data-testid="test-send">
      <Field
        label="Send test to"
        error={invalidText}
        hint={
          <span id={hintId}>
            {reason ??
              "Sends this message to one address as a test, marked [Test]. It is not saved or recorded."}
          </span>
        }
      >
        <TextInput
          type="email"
          data-testid="test-send-address"
          value={typed ?? defaultAddress}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            void run();
          }}
          name="test-send-address"
          inputMode="email"
          autoComplete="off"
          spellCheck={false}
          disabled={off || busy}
        />
      </Field>
      <div className="test-send__row">
        <Button
          size="sm"
          data-testid="test-send-button"
          aria-label={context ? `Send to me: ${context}` : undefined}
          // A reason keeps the button focusable (aria-disabled); a busy send or a bad address
          // still disables it natively, since the field already says what is wrong.
          disabledReason={reason}
          disabled={blocked}
          aria-describedby={reason === null ? hintId : undefined}
          onClick={() => void run()}
        >
          {busy ? "Sending test…" : "Send to me"}
        </Button>
        {expired && onConnectAgain !== undefined && (
          <Button
            size="sm"
            variant="secondary"
            data-testid="test-send-connect"
            disabled={off || busy}
            onClick={() => void connectAgain()}
          >
            Connect again
          </Button>
        )}
      </div>
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
    </div>
  );
}
