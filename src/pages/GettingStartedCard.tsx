/** Shown on the Dashboard while the book has no transactions: where to start. */
import { Button, Card } from "../components";
import type { OpenPage } from "../modules/types";

interface StartChoice {
  page: string;
  label: string;
  when: string;
}

// Labels differ from the sidebar page names on purpose.
const CHOICES: readonly StartChoice[] = [
  {
    page: "import",
    label: "Import a file",
    when: "Use this when you have a bank statement, an Excel workbook, QuickBooks exports or a GnuCash book.",
  },
  {
    page: "accounts",
    label: "Set up your accounts",
    when: "Use this to start fresh and add your own accounts.",
  },
];

export interface GettingStartedCardProps {
  onOpenPage: OpenPage;
}

export function GettingStartedCard({ onOpenPage }: GettingStartedCardProps) {
  return (
    <Card className="getting-started-card">
      <h2 className="getting-started-card__title">Start here</h2>
      <p>Your book is empty. Pick the way that fits you best to add your first transactions.</p>
      <ul className="getting-started-card__choices">
        {CHOICES.map((choice) => (
          <li key={choice.page} className="getting-started-card__choice">
            <Button onClick={() => onOpenPage(choice.page)}>{choice.label}</Button>
            <span className="muted">{choice.when}</span>
          </li>
        ))}
      </ul>
      <div className="getting-started-card__guide">
        <Button
          variant="secondary"
          onClick={() => onOpenPage("help", { topic: "getting-started" })}
        >
          Read the getting started guide
        </Button>
      </div>
    </Card>
  );
}
