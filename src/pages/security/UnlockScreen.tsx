/**
 * Unlock screen: shown before an encrypted book that this computer does not remember opens, and
 * whenever the backend locks the book. Passphrases live only in the input's local state and are
 * cleared right after submit; nothing is stored in app state, the settings store or localStorage.
 */
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import {
  normalizeRecoveryInput,
  parseCryptoError,
  securityStatus,
  setNewPassphrase,
  unlockBook,
  type PassphraseCheck,
  type SecurityStatus,
  type UnlockMethod,
} from "../../book-security";
import { Button, Card, Checkbox, Field, InlineAlert, TextInput } from "../../components";
import {
  ATTEMPTS_BEFORE_RECOVERY,
  cryptoErrorText,
  passphraseReady,
  usePassphraseCheck,
} from "./security-flow";
import "../../styles/pages/security.css";

const STRENGTH_LABELS = ["Very weak", "Weak", "Fair", "Good", "Strong"];

export function PassphraseMeter({ check }: { check: PassphraseCheck | null }) {
  if (check === null) {
    return null;
  }
  const score = Math.max(0, Math.min(4, Math.round(check.score)));
  return (
    <div className="security-meter">
      <div
        className="security-meter__bar"
        role="meter"
        aria-label="Passphrase strength"
        aria-valuemin={0}
        aria-valuemax={4}
        aria-valuenow={score}
        aria-valuetext={STRENGTH_LABELS[score]}
        data-score={score}
      >
        <span className="security-meter__fill" style={{ width: `${(score + 1) * 20}%` }} />
      </div>
      <p className="security-meter__text">
        {STRENGTH_LABELS[score]}
        {check.acceptable ? "" : " (too weak to use)"}
        {check.feedback ? `. ${check.feedback}` : ""}
      </p>
    </div>
  );
}

export interface PassphraseFieldsProps {
  value: string;
  confirm: string;
  onValue: (value: string) => void;
  onConfirm: (value: string) => void;
  check: PassphraseCheck | null;
  label?: string;
  firstFieldRef?: RefObject<HTMLInputElement | null>;
}

/** New passphrase + confirmation with a strength meter. */
export function PassphraseFields({
  value,
  confirm,
  onValue,
  onConfirm,
  check,
  label = "New passphrase",
  firstFieldRef,
}: PassphraseFieldsProps) {
  const mismatch = confirm !== "" && confirm !== value;
  return (
    <>
      <Field label={label} required>
        <TextInput
          ref={firstFieldRef}
          type="password"
          autoComplete="off"
          value={value}
          onChange={(e) => onValue(e.target.value)}
        />
      </Field>
      <PassphraseMeter check={check} />
      <Field
        label="Confirm passphrase"
        required
        error={mismatch ? "The two passphrases do not match." : undefined}
      >
        <TextInput
          type="password"
          autoComplete="off"
          value={confirm}
          onChange={(e) => onConfirm(e.target.value)}
        />
      </Field>
    </>
  );
}

export interface UnlockScreenProps {
  path: string;
  /** One line telling why the book locked; null on a normal open. */
  reason?: string | null;
  /** The book is unlocked (and a new passphrase, when asked for, was saved). */
  onUnlocked: () => void;
  /** Offered after a shared-book open: gives the book up and goes back to choosing one. */
  onChooseAnotherBook?: () => void;
}

function unlockErrorText(e: unknown, usingRecovery: boolean): string {
  const parsed = parseCryptoError(e);
  if (parsed?.kind === "wrong_secret") {
    // Backend backoff text ("wait 30 seconds ...") is shown as is; otherwise the plain line.
    if (/wait|second|try again|too many/i.test(parsed.message)) {
      return parsed.message;
    }
    return usingRecovery ? "That recovery key did not work." : "That passphrase did not work.";
  }
  if (parsed?.kind === "header_missing") {
    return "The key file (.keys) is missing next to this book. Restore it from a backup of the book, or copy it from your other computer, into the same folder as the book, then try again.";
  }
  return cryptoErrorText(e, "Could not unlock the book.");
}

export function UnlockScreen({
  path,
  reason = null,
  onUnlocked,
  onChooseAnotherBook,
}: UnlockScreenProps) {
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [secret, setSecret] = useState("");
  const [remember, setRemember] = useState(true);
  const [mode, setMode] = useState<"passphrase" | "recovery">("passphrase");
  const [failures, setFailures] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mustSetNew, setMustSetNew] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    securityStatus(path)
      .then((s) => {
        if (!cancelled) setStatus(s ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path]);

  useEffect(() => {
    if (!mustSetNew) inputRef.current?.focus();
  }, [mode, mustSetNew]);

  async function attempt(method: UnlockMethod, usingRecovery: boolean) {
    setBusy(true);
    setError(null);
    try {
      const result = await unlockBook(path, method, remember);
      if (result.mustSetNewPassphrase) {
        setMustSetNew(true);
      } else {
        onUnlocked();
      }
    } catch (e) {
      setFailures((n) => n + 1);
      setError(unlockErrorText(e, usingRecovery));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const typed = secret;
    if (typed === "" || busy) return;
    setSecret("");
    if (mode === "recovery") {
      void attempt({ kind: "recovery", secret: normalizeRecoveryInput(typed) }, true);
    } else {
      void attempt({ kind: "passphrase", secret: typed }, false);
    }
  }

  if (mustSetNew) {
    return (
      <main className="centered security-screen">
        <NewPassphraseCard onDone={onUnlocked} />
      </main>
    );
  }

  const recovery = mode === "recovery";
  return (
    <main className="centered security-screen">
      <Card title="Unlock your book">
        <form className="security-form" onSubmit={submit}>
          {reason ? <p className="security-reason">{reason}</p> : null}
          <Field
            label={recovery ? "Recovery key" : "Passphrase"}
            hint={recovery ? "Spaces, dashes and lower case are fine." : undefined}
            required
          >
            <TextInput
              ref={inputRef}
              type={recovery ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
          </Field>
          {error ? (
            <p className="security-error" role="alert">
              {error}
            </p>
          ) : null}
          <Checkbox
            label="Remember on this computer"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          <div className="security-actions">
            <Button type="submit" variant="primary" loading={busy} disabled={secret === ""}>
              Unlock
            </Button>
            {status?.convenienceCopy ? (
              <Button disabled={busy} onClick={() => void attempt({ kind: "convenience" }, false)}>
                Use this computer's recovery copy
              </Button>
            ) : null}
            {failures >= ATTEMPTS_BEFORE_RECOVERY || recovery ? (
              <Button
                disabled={busy}
                onClick={() => {
                  setMode(recovery ? "passphrase" : "recovery");
                  setSecret("");
                  setError(null);
                }}
              >
                {recovery ? "Use passphrase" : "Use recovery key"}
              </Button>
            ) : null}
            {onChooseAnotherBook ? (
              <Button variant="ghost" disabled={busy} onClick={onChooseAnotherBook}>
                Choose another book
              </Button>
            ) : null}
          </div>
        </form>
      </Card>
    </main>
  );
}

/** Blocking form shown after a recovery-key or recovery-copy unlock: a new passphrase is required. */
function NewPassphraseCard({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = usePassphraseCheck(value);
  const firstRef = useRef<HTMLInputElement>(null);
  useEffect(() => firstRef.current?.focus(), []);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!passphraseReady(check, value, confirm) || busy) return;
    const next = value;
    setBusy(true);
    setError(null);
    try {
      await setNewPassphrase(next);
      setValue("");
      setConfirm("");
      onDone();
    } catch (e) {
      setError(cryptoErrorText(e, "Could not save the new passphrase."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Choose a new passphrase">
      <form className="security-form" onSubmit={save}>
        <InlineAlert tone="info">
          You unlocked with a recovery key, so your old passphrase no longer applies. Choose a new
          passphrase to continue.
        </InlineAlert>
        <PassphraseFields
          value={value}
          confirm={confirm}
          onValue={setValue}
          onConfirm={setConfirm}
          check={check}
          firstFieldRef={firstRef}
        />
        {error ? (
          <p className="security-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="security-actions">
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={!passphraseReady(check, value, confirm)}
          >
            Save new passphrase
          </Button>
        </div>
      </form>
    </Card>
  );
}
