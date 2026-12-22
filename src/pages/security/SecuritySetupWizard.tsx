/**
 * Setup wizard that encrypts the open book: what it does, a passphrase, a printed and confirmed
 * recovery kit, options plus an explicit acknowledgement, then the migration itself. Passphrases
 * and recovery keys live only in this component's state while it is open.
 */
import { useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import {
  enableEncryption,
  normalizeRecoveryInput,
  parseCryptoError,
  prepareSetup,
  type EnableResult,
  type SetupPrepared,
} from "../../book-security";
import { Button, Card, Checkbox, Field, InlineAlert, Spinner, TextInput } from "../../components";
import { PassphraseFields } from "./UnlockScreen";
import { RecoveryKitSheet } from "./RecoveryKitSheet";
import { cryptoErrorText, passphraseReady, usePassphraseCheck } from "./security-flow";
import "../../styles/pages/security.css";

export interface SecuritySetupWizardProps {
  /** The open book (the working copy in shared mode). */
  path: string;
  /** The book is a shared one used from two computers. */
  shared: boolean;
  /** Close the wizard (cancel, or after the done step). */
  onClose: () => void;
  /** Encryption finished; the caller refreshes its status. */
  onEncrypted?: (result: EnableResult) => void;
}

type Step = 1 | 2 | 3 | 4 | 5 | 6;
const STEP_TITLES: Record<Step, string> = {
  1: "What encryption does",
  2: "Choose a passphrase",
  3: "Your recovery kit",
  4: "Confirm and options",
  5: "Encrypting",
  6: "Done",
};

function groupsOf(key: string): string[] {
  return key.split("-");
}

export function SecuritySetupWizard({
  path,
  shared,
  onClose,
  onEncrypted,
}: SecuritySetupWizardProps) {
  const [step, setStep] = useState<Step>(1);
  const [version, setVersion] = useState<string>("this version");
  const [otherConfirmed, setOtherConfirmed] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [prepared, setPrepared] = useState<SetupPrepared | null>(null);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [typed, setTyped] = useState<[string, string]>(["", ""]);
  const [remember, setRemember] = useState(true);
  const [convenience, setConvenience] = useState(true);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<EnableResult | null>(null);
  const check = usePassphraseCheck(passphrase);
  const stepRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!shared) return;
    let cancelled = false;
    getVersion()
      .then((v) => {
        if (!cancelled) setVersion(v);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [shared]);

  // Focus the first field (or the step heading) whenever the step changes.
  useEffect(() => {
    const root = stepRef.current;
    if (root === null) return;
    const target = root.querySelector<HTMLElement>("input, button");
    (target ?? root).focus();
  }, [step]);

  async function goToKit() {
    setBusy(true);
    setError(null);
    try {
      const next = await prepareSetup(path, passphrase);
      setPrepared(next);
      setPassphrase("");
      setConfirm("");
      setTyped(["", ""]);
      setSaved(false);
      setStep(3);
    } catch (e) {
      setError(cryptoErrorText(e, "Could not prepare the recovery kit."));
    } finally {
      setBusy(false);
    }
  }

  async function encrypt() {
    if (prepared === null) return;
    const groups = prepared.confirmIndexes.map((_, i) => normalizeRecoveryInput(typed[i]));
    setBusy(true);
    setError(null);
    setStep(5);
    try {
      const done = await enableEncryption(prepared.setupId, groups, {
        rememberDevice: remember,
        convenienceCopy: convenience,
        otherComputerConfirmed: otherConfirmed,
      });
      setResult(done);
      setStep(6);
      onEncrypted?.(done);
    } catch (e) {
      const parsed = parseCryptoError(e);
      setError(
        parsed?.kind === "recovery_confirm_mismatch"
          ? "Those groups do not match your recovery key. Check the printed kit and try again."
          : cryptoErrorText(e, "Encryption failed."),
      );
      setStep(4);
    } finally {
      setBusy(false);
    }
  }

  async function copyKey() {
    if (prepared === null) return;
    try {
      await navigator.clipboard.writeText(prepared.recoveryKey);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  const typedOk = prepared !== null && typed.every((t) => normalizeRecoveryInput(t).length === 4);

  return (
    <Card title={`Encrypt this book: ${STEP_TITLES[step]}`}>
      <div className="security-form security-wizard" ref={stepRef} tabIndex={-1}>
        <p className="security-step">Step {Math.min(step, 5)} of 5</p>
        {step === 1 && (
          <>
            <p>
              Encryption protects the book file on this disk and in the shared folder. Anyone who
              copies the file without your passphrase cannot read it.
            </p>
            <p>
              It does not stop malware that runs on this computer while the book is unlocked. Old
              unencrypted backups and statement files stay as they are.
            </p>
            {shared && (
              <Checkbox
                label={`My other computer runs fin-app ${version} or newer`}
                checked={otherConfirmed}
                onChange={(e) => setOtherConfirmed(e.target.checked)}
              />
            )}
          </>
        )}
        {step === 2 && (
          <>
            <PassphraseFields
              value={passphrase}
              confirm={confirm}
              onValue={setPassphrase}
              onConfirm={setConfirm}
              check={check}
              label="Passphrase"
            />
          </>
        )}
        {step === 3 && prepared !== null && (
          <>
            <p>
              Write this recovery key down or print it, and keep it safe. It is the only way back in
              if you forget your passphrase.
            </p>
            <p className="security-key" data-testid="recovery-key">
              {groupsOf(prepared.recoveryKey).map((g, i) => (
                <span key={i} className="security-key__group">
                  {g}
                </span>
              ))}
            </p>
            <div className="security-actions">
              <Button onClick={() => window.print()}>Print</Button>
              <Button onClick={() => void copyKey()}>{copied ? "Copied" : "Copy"}</Button>
            </div>
            <Checkbox
              label="I printed or saved my recovery kit"
              checked={saved}
              onChange={(e) => setSaved(e.target.checked)}
            />
            <RecoveryKitSheet
              recoveryKey={prepared.recoveryKey}
              bookId={prepared.bookId}
              createdUnix={prepared.createdUnix}
            />
          </>
        )}
        {step === 4 && prepared !== null && (
          <>
            <p>Type the groups of your recovery key that are asked for, to prove you have it.</p>
            {prepared.confirmIndexes.map((index, i) => (
              <Field key={index} label={`Group ${index + 1} of your recovery key`} required>
                <TextInput
                  autoComplete="off"
                  spellCheck={false}
                  value={typed[i]}
                  onChange={(e) =>
                    setTyped((t) => (i === 0 ? [e.target.value, t[1]] : [t[0], e.target.value]))
                  }
                />
              </Field>
            ))}
            <Checkbox
              label="Remember on this computer"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            <Checkbox
              label="Keep a recovery copy on each of my computers"
              checked={convenience}
              onChange={(e) => setConvenience(e.target.checked)}
            />
            <p className="settings-note">
              A recovery copy means you cannot lose your data if you lose both your passphrase and
              your printed kit. It is weaker if a laptop without disk encryption is stolen.
            </p>
            <Checkbox
              label="If I lose my passphrase, my recovery kit and every recovery copy, my data cannot be recovered."
              checked={acknowledged}
              onChange={(e) => setAcknowledged(e.target.checked)}
            />
          </>
        )}
        {step === 5 && (
          <div role="status">
            <Spinner label="Encrypting your book…" />
            <p>Encrypting your book. Keep fin-app open until this finishes.</p>
          </div>
        )}
        {step === 6 && result !== null && (
          <>
            <InlineAlert tone="success">Your book is now encrypted.</InlineAlert>
            <p>
              The unencrypted copy was kept at <code>{result.plaintextKeptAt}</code>. It and your
              older backups stay unencrypted until a later version offers to remove them.
            </p>
          </>
        )}
        {error ? (
          <p className="security-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="security-actions">
          {step === 1 && (
            <>
              <Button onClick={onClose}>Cancel</Button>
              <Button
                variant="primary"
                disabled={shared && !otherConfirmed}
                onClick={() => setStep(2)}
              >
                Next
              </Button>
            </>
          )}
          {step === 2 && (
            <>
              <Button onClick={() => setStep(1)}>Back</Button>
              <Button
                variant="primary"
                loading={busy}
                disabled={!passphraseReady(check, passphrase, confirm)}
                onClick={() => void goToKit()}
              >
                Next
              </Button>
            </>
          )}
          {step === 3 && (
            <>
              <Button onClick={() => setStep(2)}>Back</Button>
              <Button variant="primary" disabled={!saved} onClick={() => setStep(4)}>
                Next
              </Button>
            </>
          )}
          {step === 4 && (
            <>
              <Button onClick={() => setStep(3)}>Back</Button>
              <Button
                variant="primary"
                disabled={!typedOk || !acknowledged}
                onClick={() => void encrypt()}
              >
                Encrypt this book
              </Button>
            </>
          )}
          {step === 6 && (
            <Button variant="primary" onClick={onClose}>
              Close
            </Button>
          )}
        </div>
      </div>
    </Card>
  );
}
