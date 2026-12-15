/**
 * Lines of a statement file that were not read as transactions. Lines that need attention get a
 * visible warning block; everything else sits in a closed `<details>`. Pure presentation; raw
 * text and reasons come from files or models and render as plain text.
 */
import type { UnparsedLine } from "../../core";

export interface UnreadLinesProps {
  attention: UnparsedLine[];
  other: UnparsedLine[];
  attentionTitle: string;
  showReason: boolean;
}

export function UnreadLines({ attention, other, attentionTitle, showReason }: UnreadLinesProps) {
  if (attention.length === 0 && other.length === 0) return null;
  return (
    <div className="statements-unread">
      {attention.length > 0 && (
        <section className="statements-unread__attention">
          <h3 className="statements-unread__title">{attentionTitle}</h3>
          <ul className="statements-unread__list">
            {attention.map((u, i) => (
              <li key={i}>
                <span className="statements-unread__location">{u.location}</span>
                <span className="statements-unread__raw">{u.raw}</span>
                {showReason && <span className="statements-unread__reason">{u.reason}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {other.length > 0 && (
        <details className="statements-unread__other">
          <summary>{`Other text in this file (${other.length})`}</summary>
          <p>These lines are not transactions. Nothing here will be imported.</p>
          <ul className="statements-unread__list">
            {other.map((u, i) => (
              <li key={i}>
                <span className="statements-unread__location">{u.location}</span>
                <span className="statements-unread__raw">{u.raw}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
