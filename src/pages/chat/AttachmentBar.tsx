/** Composer row of the Ask page: the `Attach files` button and one chip per chosen file. */
import { useId, useRef } from "react";
import { AlertTriangle, FileText, Paperclip, X } from "lucide-react";
import type { AskAttachment } from "../../core";
import { Button, IconButton } from "../../components";

/** A chosen file. It lives in page state only: never in chat memory or the database. */
export type ChatFile = { id: string; path: string; name: string } & (
  | { state: "reading" }
  | { state: "ready"; attachment: AskAttachment }
  | { state: "failed"; message: string }
);

export function AttachmentBar({
  files,
  unreadable,
  notice,
  disabled,
  onAttach,
  onRemove,
}: {
  files: readonly ChatFile[];
  /** Those of `files` that hold images the current model cannot read. */
  unreadable: readonly ChatFile[];
  /** Why some or all chosen files were not added. */
  notice: string | null;
  disabled: boolean;
  onAttach: () => void;
  onRemove: (id: string) => void;
}) {
  const hintId = useId();
  const attachRef = useRef<HTMLButtonElement>(null);
  return (
    <div className="chat-attach">
      <div className="chat-attach-row">
        <Button
          ref={attachRef}
          icon={<Paperclip size={16} />}
          aria-describedby={hintId}
          disabled={disabled}
          onClick={onAttach}
        >
          Attach files
        </Button>
        <span id={hintId} className="chat-attach-note">
          Files are read on this computer. Only their names are saved with the chat.
        </span>
      </div>
      {/* Stays mounted so reading states, failures and the limit are announced. */}
      <div aria-live="polite">
        {notice !== null && <p className="chat-attach-note">{notice}</p>}
        {files.length > 0 && (
          <ul className="chat-files" aria-label="Attached files">
            {files.map((f) => (
              <li
                key={f.id}
                className={`chat-file chat-file-${unreadable.includes(f) ? "failed" : f.state}`}
              >
                {f.state === "failed" ? (
                  <>
                    <AlertTriangle size={16} aria-hidden="true" className="chat-file-icon" />
                    <span className="chat-file-message">{f.message}</span>
                  </>
                ) : (
                  <>
                    {unreadable.includes(f) ? (
                      <AlertTriangle size={16} aria-hidden="true" className="chat-file-icon" />
                    ) : (
                      <FileText size={16} aria-hidden="true" className="chat-file-icon" />
                    )}
                    <span className="chat-file-name" title={f.name}>
                      {f.name}
                    </span>
                    <span className="chat-attach-note">
                      {f.state === "reading"
                        ? "Reading…"
                        : unreadable.includes(f)
                          ? "The current model cannot read images."
                          : (f.attachment.note ?? "Ready")}
                    </span>
                  </>
                )}
                <IconButton
                  label={`Remove ${f.name}`}
                  icon={<X size={16} />}
                  disabled={disabled}
                  onClick={() => {
                    onRemove(f.id);
                    attachRef.current?.focus(); // the pressed button goes away with its chip
                  }}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
