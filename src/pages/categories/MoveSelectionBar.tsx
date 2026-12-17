/** The bar above a table with ticked rows. It always occupies its slot, so the table never shifts. */
import { Button, Money } from "../../components";

export interface MoveSelectionBarProps {
  count: number;
  /** Integer cents; omit where rows go both ways and a sum would mislead (a register). */
  totalCents?: number;
  onMove: () => void;
  onClear: () => void;
}

export function MoveSelectionBar({ count, totalCents, onMove, onClear }: MoveSelectionBarProps) {
  return (
    <div className="category-move-slot" role="region" aria-label="Selection">
      {count === 0 ? (
        <span className="category-move-bar__hint">
          Tick transactions to move them to another category.
        </span>
      ) : (
        <div className="category-move-bar">
          <span className="category-move-bar__count" aria-live="polite">
            {count} selected
          </span>
          {totalCents !== undefined && <Money cents={totalCents} />}
          <Button variant="primary" size="sm" onClick={onMove}>
            Move to category…
          </Button>
          <Button size="sm" onClick={onClear}>
            Clear
          </Button>
        </div>
      )}
    </div>
  );
}
