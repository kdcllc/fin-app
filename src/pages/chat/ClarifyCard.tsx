/** One short question the clarify model asks before the Ask model answers. Plain text only. */
import { useEffect, useId, useRef } from "react";
import { Button } from "../../components";

export function ClarifyCard({
  prompt,
  choices,
  active,
  disabled,
  reasonId,
  onChoose,
  onAsWritten,
}: {
  prompt: string;
  choices: readonly string[];
  /** False while the page is hidden: focus waits until it is shown (and the choices can be used). */
  active: boolean;
  disabled: boolean;
  /** Id of the text that says why the choices are held. */
  reasonId: string;
  onChoose: (choice: string) => void;
  onAsWritten: () => void;
}) {
  const promptId = useId();
  const firstRef = useRef<HTMLButtonElement>(null);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!active || disabled || focusedRef.current) return;
    focusedRef.current = true;
    firstRef.current?.focus();
  }, [active, disabled]);
  return (
    <div className="chat-clarify" role="group" aria-labelledby={promptId}>
      <p id={promptId} className="chat-clarify-prompt">
        {prompt}
      </p>
      <div className="chat-clarify-choices">
        {choices.map((choice, i) => (
          <Button
            key={choice}
            ref={i === 0 ? firstRef : undefined}
            disabled={disabled}
            aria-describedby={disabled ? reasonId : undefined}
            onClick={() => onChoose(choice)}
          >
            {choice}
          </Button>
        ))}
        <Button
          disabled={disabled}
          aria-describedby={disabled ? reasonId : undefined}
          onClick={onAsWritten}
        >
          Use my question as written
        </Button>
      </div>
    </div>
  );
}
