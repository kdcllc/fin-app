import { useEffect, useRef, useState, type JSX } from "react";
import { Button } from "../../components";

export const COPY_FAILED_MESSAGE = "Couldn't copy. Select the number and copy it yourself.";
const COPIED_MS = 2000;

export interface CopyButtonProps {
  /** What is being copied, e.g. "routing number"; names the button "Copy routing number". */
  label: string;
  /** The full value to copy (never masked). */
  value: string;
  /** Called after a successful copy; the caller announces it through the shared live region. */
  onCopied: () => void;
  /** Called with the failure text; the caller shows it visibly (one alert announces it). */
  onFailed: (message: string) => void;
}

export function CopyButton({ label, value, onCopied, onFailed }: CopyButtonProps): JSX.Element {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  async function copy() {
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard) throw new Error("no clipboard");
      await navigator.clipboard.writeText(value);
    } catch {
      setCopied(false);
      onFailed(COPY_FAILED_MESSAGE);
      return;
    }
    if (!mounted.current) return;
    setCopied(true);
    onCopied();
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setCopied(false);
    }, COPIED_MS);
  }

  return (
    <Button size="sm" aria-label={`Copy ${label}`} onClick={() => void copy()}>
      {copied ? "Copied" : "Copy"}
    </Button>
  );
}
