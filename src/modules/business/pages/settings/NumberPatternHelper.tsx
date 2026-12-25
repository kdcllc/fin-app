/**
 * Help for the invoice number pattern: build it from one existing number (the counter carries
 * on from it) and a reference of the tokens with examples. Pure core logic in
 * `suggestNumberPattern`; this only collects the example and shows the result.
 */
import { useId, useState } from "react";
import { Button, DateInput, Field, TextInput } from "../../../../components";
import { localToday, suggestNumberPattern } from "../../../../core";

const TOKENS: ReadonlyArray<[token: string, meaning: string, example: string]> = [
  ["{YYYY}", "Year of the invoice date", "2026"],
  ["{YY}", "Last two digits of that year", "26"],
  ["{MM}", "Month of the invoice date", "07"],
  ["{CUST}", "The customer's code (set on the customer)", "ACME"],
  ["{SEQ:4}", "The counter, at least 4 digits with leading zeros", "0042"],
  ["{SEQ}", "The counter with no padding", "42"],
];

export interface NumberPatternHelperProps {
  disabled?: boolean;
  /** Apply the pattern; `nextSeq` is the counter to continue from (null: keep the current one). */
  onUse: (pattern: string, nextSeq: number | null) => void;
  /** Whether the next counter can be set here (not with a separate sequence per customer). */
  canSetNext: boolean;
}

export function NumberPatternHelper({
  disabled = false,
  onUse,
  canSetNext,
}: NumberPatternHelperProps) {
  const [example, setExample] = useState("");
  const [date, setDate] = useState(() => localToday());
  const resultId = useId();
  const result = example.trim() === "" ? null : suggestNumberPattern(example, date);

  return (
    <div className="number-pattern-help">
      <details className="number-pattern-help__match">
        <summary>Match my existing invoice numbers</summary>
        <p className="number-pattern-help__intro">
          Type your most recent invoice number and its date. fin-app works out the pattern and
          carries on counting from it.
        </p>
        <div className="number-pattern-help__inputs">
          <Field label="Most recent invoice number">
            <TextInput
              value={example}
              placeholder="e.g. INV-2026-0042…"
              spellCheck={false}
              autoComplete="off"
              aria-describedby={resultId}
              disabled={disabled}
              onChange={(e) => setExample(e.target.value)}
            />
          </Field>
          <Field label="Its date">
            {(props) => (
              <DateInput {...props} value={date} disabled={disabled} onChange={setDate} />
            )}
          </Field>
        </div>
        <div id={resultId} aria-live="polite" className="number-pattern-help__result">
          {result === null ? null : "error" in result ? (
            <p className="number-pattern-help__error">{result.error}</p>
          ) : (
            <>
              <p>
                Pattern <code>{result.pattern}</code>. The next invoice would be{" "}
                <strong>{result.next_number}</strong>.
              </p>
              {result.notes.length > 0 && (
                <ul className="number-pattern-help__notes">
                  {result.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              <Button
                size="sm"
                disabled={disabled}
                onClick={() => onUse(result.pattern, canSetNext ? result.next_seq : null)}
              >
                {canSetNext
                  ? `Use this pattern and continue from ${result.next_seq}`
                  : "Use this pattern"}
              </Button>
            </>
          )}
        </div>
      </details>
      <details className="number-pattern-help__tokens">
        <summary>What the tokens mean</summary>
        <table className="ui-table number-pattern-help__table">
          <thead>
            <tr>
              <th scope="col">Token</th>
              <th scope="col">Becomes</th>
              <th scope="col">Example</th>
            </tr>
          </thead>
          <tbody>
            {TOKENS.map(([token, meaning, sample]) => (
              <tr key={token}>
                <td>
                  <code>{token}</code>
                </td>
                <td>{meaning}</td>
                <td>
                  <code>{sample}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="number-pattern-help__intro">
          Anything else is kept as typed:{" "}
          <code>
            INV-{"{YYYY}"}-{"{SEQ:4}"}
          </code>{" "}
          gives INV-2026-0042. A pattern needs exactly one counter.
        </p>
      </details>
    </div>
  );
}
