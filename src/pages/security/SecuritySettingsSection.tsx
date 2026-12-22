/**
 * Settings → Security: encryption status, the setup wizard entry, convenience copy, change
 * passphrase, lock now, forget this computer and the idle-lock time. Calls only the wrappers in
 * `src/book-security.ts`.
 */
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import {
  changePassphrase,
  forgetDevice,
  lockBook,
  securityStatus,
  setConvenience,
  setIdleMinutes,
  type SecurityStatus,
} from "../../book-security";
import {
  ActionReason,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  Field,
  InlineAlert,
  Select,
  TextInput,
} from "../../components";
import { IDLE_LOCK_CHOICES } from "../../settings";
import { PassphraseFields } from "./UnlockScreen";
import { SecuritySetupWizard } from "./SecuritySetupWizard";
import { cryptoErrorText, passphraseReady, usePassphraseCheck } from "./security-flow";
import "../../styles/pages/security.css";

export interface SecuritySettingsSectionProps {
  /** The open book (the working copy in shared mode). */
  path: string;
  shared: boolean;
  /** The open book cannot be changed. */
  readOnly: boolean;
  /** Stored idle-lock minutes (0 = never). */
  idleMinutes: number;
  /** Persist the new idle-lock minutes. */
  onIdleMinutesChange: (minutes: number) => Promise<void> | void;
}

function idleLabel(minutes: number): string {
  if (minutes === 0) return "Never";
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

export function SecuritySettingsSection({
  path,
  shared,
  readOnly,
  idleMinutes,
  onIdleMinutesChange,
}: SecuritySettingsSectionProps) {
  const [status, setStatus] = useState<SecurityStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [forgetOpen, setForgetOpen] = useState(false);
  const [alsoCopy, setAlsoCopy] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [changing, setChanging] = useState(false);
  const reasonId = useId();
  const check = usePassphraseCheck(next);

  const refresh = useCallback(async () => {
    try {
      setStatus(await securityStatus(path));
    } catch (e) {
      setError(cryptoErrorText(e, "Could not read the security status."));
    }
  }, [path]);

  useEffect(() => {
    let cancelled = false;
    securityStatus(path)
      .then((s) => {
        if (!cancelled) setStatus(s);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(cryptoErrorText(e, "Could not read the security status."));
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  async function run(work: () => Promise<void>, done?: string) {
    setError(null);
    setMessage(null);
    try {
      await work();
      if (done) setMessage(done);
    } catch (e) {
      setError(cryptoErrorText(e));
    }
  }

  async function submitChange(event: FormEvent) {
    event.preventDefault();
    if (!passphraseReady(check, next, confirm) || current === "") return;
    const [oldValue, newValue] = [current, next];
    setChanging(true);
    await run(async () => {
      await changePassphrase(oldValue, newValue);
      setCurrent("");
      setNext("");
      setConfirm("");
    }, "Passphrase changed.");
    setChanging(false);
  }

  const encrypted = status?.encrypted === true;
  const wizardReason = readOnly
    ? "This book is read-only, so it cannot be encrypted now."
    : encrypted
      ? "This book is already encrypted."
      : null;

  if (wizardOpen) {
    return (
      <SecuritySetupWizard
        path={path}
        shared={shared}
        onClose={() => {
          setWizardOpen(false);
          void refresh();
        }}
        onEncrypted={() => void refresh()}
      />
    );
  }

  return (
    <Card title="Security">
      <div className="settings-stack">
        {status === null ? (
          <p className="settings-note">Checking…</p>
        ) : (
          <p>
            <strong>{encrypted ? "Encrypted" : "Not encrypted"}</strong>
            {encrypted && (
              <>
                {" · "}Remembered on this computer: {yesNo(status.deviceRemembered)}
                {" · "}Recovery copy on this computer: {yesNo(status.convenienceCopy)}
              </>
            )}
          </p>
        )}
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {message ? <InlineAlert tone="success">{message}</InlineAlert> : null}

        {!encrypted && status !== null && (
          <div>
            <Button
              variant="primary"
              disabled={wizardReason !== null}
              aria-describedby={reasonId}
              onClick={() => setWizardOpen(true)}
            >
              Encrypt this book…
            </Button>
            <ActionReason id={reasonId}>{wizardReason}</ActionReason>
          </div>
        )}

        {encrypted && (
          <>
            <Checkbox
              label="Keep a recovery copy on each of my computers"
              checked={status.convenienceEnabled}
              disabled={readOnly}
              onChange={(e) =>
                void run(async () => {
                  await setConvenience(e.target.checked);
                  await refresh();
                })
              }
            />
            <p className="settings-note">
              A recovery copy lets you get back in without your printed kit. Your other computers
              follow this choice the next time they unlock the book.
            </p>

            <form className="security-form" onSubmit={(e) => void submitChange(e)}>
              <h3 className="security-subtitle">Change passphrase</h3>
              <Field label="Current passphrase" required>
                <TextInput
                  type="password"
                  autoComplete="off"
                  value={current}
                  onChange={(e) => setCurrent(e.target.value)}
                />
              </Field>
              <PassphraseFields
                value={next}
                confirm={confirm}
                onValue={setNext}
                onConfirm={setConfirm}
                check={check}
              />
              <div className="security-actions">
                <Button
                  type="submit"
                  loading={changing}
                  disabled={readOnly || current === "" || !passphraseReady(check, next, confirm)}
                >
                  Change passphrase
                </Button>
              </div>
            </form>

            <div className="security-actions">
              <Button onClick={() => void run(() => lockBook())}>Lock now</Button>
              <Button
                onClick={() => {
                  setAlsoCopy(false);
                  setForgetOpen(true);
                }}
              >
                Forget this computer
              </Button>
            </div>
          </>
        )}

        <Field
          label="Lock after"
          hint="The book locks after this long without activity, and when the computer locks or sleeps."
        >
          {(props) => (
            <Select
              {...props}
              value={String(idleMinutes)}
              onChange={(e) => {
                const minutes = Number(e.target.value);
                void run(async () => {
                  await setIdleMinutes(minutes);
                  await onIdleMinutesChange(minutes);
                });
              }}
            >
              {IDLE_LOCK_CHOICES.map((m) => (
                <option key={m} value={String(m)}>
                  {idleLabel(m)}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>

      <ConfirmDialog
        open={forgetOpen}
        title="Forget this computer?"
        message={
          <>
            This computer will ask for your passphrase the next time the book opens.
            <br />
            <Checkbox
              label="Also remove this computer's recovery copy"
              checked={alsoCopy}
              onChange={(e) => setAlsoCopy(e.target.checked)}
            />
          </>
        }
        confirmLabel="Forget this computer"
        tone="danger"
        onCancel={() => setForgetOpen(false)}
        onConfirm={() => {
          setForgetOpen(false);
          void run(async () => {
            await forgetDevice(path, alsoCopy);
            await refresh();
          }, "This computer was forgotten.");
        }}
      />
    </Card>
  );
}
