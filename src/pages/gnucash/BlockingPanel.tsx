import { Button, InlineAlert } from "../../components";

export function BlockingPanel({ reason, onRelink }: { reason: string; onRelink: () => void }) {
  return (
    <div className="gnucash-stack">
      <InlineAlert tone="warning">{reason}</InlineAlert>
      <div className="gnucash-actions">
        <Button variant="primary" onClick={onRelink}>
          Re-link book
        </Button>
      </div>
    </div>
  );
}
