/** What the Ask page shows before the first message: example questions, or what is missing. */
import { Button } from "../../components";
import { EXAMPLE_QUESTIONS } from "./chat-view";
import { combineExampleHints } from "./example-hints";
import { helpTopic, type HelpTopicId } from "../../help";
import type { ModuleAssistant } from "../../modules/types";

const WELCOME_TOPICS: readonly HelpTopicId[] = ["import-overview", "import-statement", "ask"];

export type WelcomeState = "loading" | "ready" | "needs-setup";

export function ChatWelcome({
  state,
  available,
  onExample,
  onHelpTopic,
  onAllTopics,
  onOpenSettings,
  setupNotice,
}: {
  state: WelcomeState;
  available: readonly ModuleAssistant[];
  onExample: (text: string) => void;
  onHelpTopic: (topic: HelpTopicId) => void;
  onAllTopics?: () => void;
  onOpenSettings?: () => void;
  /** The sentence that says the assistant needs setting up; shown once, here. */
  setupNotice: string;
}) {
  const hintText = combineExampleHints(
    available.map((a) => a.exampleHint),
    EXAMPLE_QUESTIONS,
  );
  const topicButton = (id: HelpTopicId, label = helpTopic(id).title, quiet = false) => (
    <Button
      key={id}
      size="sm"
      variant={quiet ? "ghost" : "secondary"}
      onClick={() => onHelpTopic(id)}
    >
      {label}
    </Button>
  );
  return (
    <div className="chat-welcome">
      {state === "needs-setup" ? (
        <>
          <h2 className="chat-welcome-title">Set up Ask</h2>
          <p className="chat-welcome-lead">{setupNotice}</p>
          <ol className="chat-welcome-steps">
            <li>Install Ollama on this computer.</li>
            <li>Get a model that can use tools.</li>
            <li>Choose it in Settings, on the AI assistant tab.</li>
          </ol>
          <div className="chat-welcome-actions">
            {onOpenSettings && (
              <Button variant="primary" onClick={onOpenSettings}>
                Open Settings
              </Button>
            )}
            {topicButton("ask-setup", "How to set up Ask")}
          </div>
        </>
      ) : (
        <>
          <h2 className="chat-welcome-title">Ask a question about your books</h2>
          <p className="chat-welcome-lead">
            {state === "loading"
              ? "Checking the assistant…"
              : "Answers come from this computer and can be wrong. Check the figures that matter."}
          </p>
          {state === "ready" && (
            <>
              <div
                className="chat-welcome-actions chat-examples"
                role="group"
                aria-label="Example questions"
              >
                {EXAMPLE_QUESTIONS.map((q) => (
                  <Button key={q} className="chat-example" onClick={() => onExample(q)}>
                    {q}
                  </Button>
                ))}
              </div>
              {hintText !== "" && <p className="chat-muted">{hintText}</p>}
            </>
          )}
        </>
      )}
      <div className="chat-welcome-help" role="group" aria-label="Help topics">
        <span className="chat-welcome-help-label">Need help?</span>
        {WELCOME_TOPICS.map((id) => topicButton(id, undefined, true))}
        {onAllTopics && (
          <Button size="sm" variant="ghost" onClick={onAllTopics}>
            All help topics
          </Button>
        )}
      </div>
    </div>
  );
}
