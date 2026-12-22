/** The Ask composer: one box with file chips, the question, Attach and Send or Stop. */
import { useId, useLayoutEffect, useRef, type FormEvent, type RefObject } from "react";
import { isImeEnter } from "./chat-view";
import { ActionReason, Button } from "../../components";
import { ATTACH_HINT, AttachButton, AttachmentChips, type ChatFile } from "./AttachmentBar";

export interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  ready: boolean;
  busy: boolean;
  /** True while Send is held (files reading or unreadable). */
  held: boolean;
  heldReason: string | null;
  /** Id of the element that says why Send or Try again is held; shared with the page. */
  reasonId: string;
  cardOpen: boolean;
  files: readonly ChatFile[];
  unreadable: readonly ChatFile[];
  fileNotice: string | null;
  onAttach: () => void;
  onRemoveFile: (id: string) => void;
  onSend: (e?: FormEvent) => void;
  onStop: () => void;
}

export function ChatComposer({
  value,
  onChange,
  inputRef,
  ready,
  busy,
  held,
  heldReason,
  reasonId,
  cardOpen,
  files,
  unreadable,
  fileNotice,
  onAttach,
  onRemoveFile,
  onSend,
  onStop,
}: ChatComposerProps) {
  const attachRef = useRef<HTMLButtonElement>(null);
  const attachHintId = useId();
  const inputHintId = useId();
  // Grows with the text; the stylesheet caps it at about eight lines, then it scrolls.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [value, inputRef]);
  return (
    <form className="chat-form" onSubmit={(e) => onSend(e)}>
      <div className="chat-box">
        <AttachmentChips
          files={files}
          unreadable={unreadable}
          notice={fileNotice}
          disabled={!ready || busy}
          onRemove={(id) => {
            onRemoveFile(id);
            attachRef.current?.focus(); // the pressed button goes away with its chip
          }}
        />
        <textarea
          ref={inputRef}
          className="chat-input"
          name="question"
          aria-label="Your question"
          aria-describedby={inputHintId}
          placeholder={
            ready
              ? cardOpen
                ? "Choose an answer above or type your own…"
                : "e.g. How much did I spend on groceries last year…"
              : "Set up the assistant to ask questions…"
          }
          autoComplete="off"
          value={value}
          rows={2}
          disabled={!ready || busy}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !isImeEnter(e)) {
              e.preventDefault();
              onSend();
            }
          }}
        />
        <div className="chat-box-actions">
          <div className="chat-attach-group">
            <AttachButton
              ref={attachRef}
              hintId={attachHintId}
              disabled={!ready || busy}
              onAttach={onAttach}
            />
            <span id={attachHintId} className="chat-attach-note chat-attach-hint">
              {ATTACH_HINT}
            </span>
          </div>
          {busy ? (
            <Button aria-label="Stop" onClick={onStop}>
              Stop
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              aria-label="Send"
              aria-describedby={reasonId}
              disabled={!ready || held}
            >
              Send
            </Button>
          )}
        </div>
      </div>
      <span id={inputHintId} className="chat-hint">
        {ready
          ? "Enter sends, Shift+Enter adds a line."
          : "Set up a local model in Settings to enable questions."}
      </span>
      <ActionReason id={reasonId} className="chat-send-reason">
        {heldReason}
      </ActionReason>
    </form>
  );
}
