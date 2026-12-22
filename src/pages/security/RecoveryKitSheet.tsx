/**
 * Print-only recovery kit: title, key, book id, date and short instructions. Hidden on screen,
 * the only thing shown when printing. It holds no financial data.
 */
import "../../styles/pages/security.css";

export interface RecoveryKitSheetProps {
  recoveryKey: string;
  bookId: string;
  /** Unix seconds the kit was prepared. */
  createdUnix: number;
}

function formatKitDate(createdUnix: number): string {
  return new Date(createdUnix * 1000).toISOString().slice(0, 10);
}

export function RecoveryKitSheet({ recoveryKey, bookId, createdUnix }: RecoveryKitSheetProps) {
  return (
    <section className="recovery-kit-sheet" aria-hidden="true" data-testid="recovery-kit-sheet">
      <h1>fin-app Recovery Kit</h1>
      <p className="recovery-kit-sheet__key">{recoveryKey}</p>
      <dl>
        <dt>Book id</dt>
        <dd>{bookId}</dd>
        <dt>Created</dt>
        <dd>{formatKitDate(createdUnix)}</dd>
      </dl>
      <h2>What this is</h2>
      <p>
        This key unlocks your fin-app book if you forget your passphrase. Anyone who has it and a
        copy of your book can read your book, so keep it somewhere private and safe, away from the
        computer.
      </p>
      <h2>How to use it</h2>
      <ol>
        <li>Open fin-app and choose Use recovery key on the unlock screen.</li>
        <li>Type the key above. Spaces and dashes do not matter.</li>
        <li>Choose a new passphrase when asked.</li>
      </ol>
    </section>
  );
}
