/** Chat card for a staged change set. All text is plain React text (never HTML). */
import { Button } from "../../components";

export interface ProposalCardItem {
  label: string;
  before: string;
  after: string;
}

export interface ProposalCardProps {
  title: string;
  changeSetId: number;
  itemCount: number;
  items: ProposalCardItem[];
  onReview?: (changeSetId: number) => void;
}

const MAX_ITEMS = 5;

export function ProposalCard({
  title,
  changeSetId,
  itemCount,
  items,
  onReview,
}: ProposalCardProps) {
  const shown = items.slice(0, MAX_ITEMS);
  return (
    <section className="proposal-card" aria-label={`Proposal: ${title}`}>
      <h3 className="proposal-card__title">{title}</h3>
      <p className="proposal-card__status">
        {itemCount} {itemCount === 1 ? "change" : "changes"} staged — not applied yet
      </p>
      <ul className="proposal-card__items">
        {shown.map((item, i) => (
          <li key={i}>
            <span className="proposal-card__label">{item.label}</span>: {item.before} → {item.after}
          </li>
        ))}
      </ul>
      {itemCount > shown.length && (
        <p className="proposal-card__more">and {itemCount - shown.length} more</p>
      )}
      {onReview !== undefined && (
        <Button
          size="sm"
          variant="primary"
          aria-label={`Review ${title}`}
          onClick={() => onReview(changeSetId)}
        >
          Review
        </Button>
      )}
    </section>
  );
}
