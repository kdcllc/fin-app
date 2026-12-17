/** `From help:` under an answer that used the help tool; each topic opens in the help dialog. */
import { Button } from "../../components";
import { helpTopic, type HelpTopicId } from "../../help";

export function HelpSources({
  topics,
  onOpen,
}: {
  topics: readonly HelpTopicId[];
  onOpen: (topic: HelpTopicId) => void;
}) {
  if (topics.length === 0) return null;
  return (
    <div className="chat-help-sources" role="group" aria-label="From help">
      <span className="chat-help-sources-label" aria-hidden="true">
        From help:
      </span>
      {topics.map((id) => (
        <Button key={id} size="sm" onClick={() => onOpen(id)}>
          {helpTopic(id).title}
        </Button>
      ))}
    </div>
  );
}
