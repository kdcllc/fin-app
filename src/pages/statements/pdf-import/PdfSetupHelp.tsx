/**
 * Setup guidance shown when a PDF needs an AI model and none is ready: why, the exact command
 * to run (with Copy), Open AI settings and Check again. Pure presentation; every value renders
 * as plain text.
 */
import { useEffect, useRef, useState } from "react";
import type { PdfSetupMessage } from "../../../core";
import { Button, InlineAlert } from "../../../components";

/** How long "Copied" / "Copy failed" stays visible. */
const COPY_FEEDBACK_MS = 2000;

export interface PdfSetupHelpProps {
  message: PdfSetupMessage;
  /** Re-probes the AI setup (and continues the read when a model is now ready). */
  onCheckAgain: () => void;
  /** Opens Settings → AI assistant; the button shows only when `message.open_settings`. */
  onOpenSettings?: () => void;
  /** A probe is running: Check again is disabled. */
  checking: boolean;
}

type CopyState = "idle" | "copied" | "failed";

export function PdfSetupHelp({
  message,
  onCheckAgain,
  onOpenSettings,
  checking,
}: PdfSetupHelpProps) {
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  function show(state: CopyState) {
    if (timer.current !== null) clearTimeout(timer.current);
    setCopyState(state);
    timer.current = setTimeout(() => {
      timer.current = null;
      setCopyState("idle");
    }, COPY_FEEDBACK_MS);
  }

  async function copy(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      show("copied");
    } catch {
      show("failed");
    }
  }

  const command = message.command;

  return (
    <InlineAlert tone="warning" title={message.title} className="statements-pdf-setup">
      <p className="statements-pdf-setup__body">{message.body}</p>
      {command !== null && (
        <div className="statements-pdf-setup__command">
          <code>{command}</code>
          <Button size="sm" onClick={() => void copy(command)}>
            Copy
          </Button>
          <span className="statements-pdf-setup__copied" aria-live="polite">
            {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : ""}
          </span>
        </div>
      )}
      <div className="statements-pdf-setup__actions">
        {message.open_settings && onOpenSettings !== undefined && (
          <Button onClick={onOpenSettings}>Open AI settings</Button>
        )}
        <Button disabled={checking} onClick={onCheckAgain}>
          Check again
        </Button>
      </div>
    </InlineAlert>
  );
}
