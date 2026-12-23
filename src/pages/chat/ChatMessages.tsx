/** The transcript of the Ask page: messages, the running turn, and the answer parts under each. */
import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { ArrowDown, ChevronDown, ChevronRight } from "lucide-react";
import { assistantForTool } from "../../modules/registry";
import type { AppModule, OpenPage } from "../../modules/types";
import { naturalBalance, type Repositories, type SplitDetailRow } from "../../core";
import type { HelpTopicId } from "../../help";
import { Button, InlineAlert, Money, Spinner } from "../../components";
import { renderChatText } from "../chat-render";
import { ProposalCard } from "../proposals/ProposalCard";
import { parseProposalResult, parseToolError } from "../proposals/parse-result";
import {
  formatArgValue,
  helpTopicsOf,
  isRecord,
  parseJson,
  resolvedArguments,
  type ActionStatus,
  type MessageView,
  type PendingTurn,
  type ToolCallView,
} from "./chat-view";
import { HelpSources } from "./HelpSources";
import { useFollowLatest } from "./use-follow-latest";

const MAX_SOURCES = 50;
const MAX_SQL_ROWS = 50;

function SqlDetails({ call }: { call: ToolCallView }) {
  const result = parseJson(call.resultJson);
  const argSql = isRecord(call.args) && typeof call.args.sql === "string" ? call.args.sql : null;
  let sql = argSql;
  let columns: string[] = [];
  let rows: unknown[][] = [];
  if (isRecord(result) && result.ok === true && isRecord(result.data)) {
    const data = result.data;
    if (typeof data.sql === "string") sql = data.sql;
    if (Array.isArray(data.columns)) columns = data.columns.map((c) => String(c));
    if (Array.isArray(data.rows)) rows = data.rows.filter(Array.isArray) as unknown[][];
  }
  return (
    <div className="chat-sql">
      {sql !== null && (
        <pre className="chat-sql-text" tabIndex={0} aria-label="SQL query">
          {sql}
        </pre>
      )}
      {columns.length > 0 && (
        <>
          <div className="chat-table-wrap" tabIndex={0} role="region" aria-label="Query results">
            <table className="chat-table">
              <thead>
                <tr>
                  {columns.map((c, i) => (
                    <th key={i} scope="col">
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, MAX_SQL_ROWS).map((row, ri) => (
                  <tr key={ri}>
                    {columns.map((_, ci) => (
                      <td key={ci}>
                        {row[ci] === null || row[ci] === undefined ? "" : String(row[ci])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {rows.length > MAX_SQL_ROWS && (
            <p className="chat-muted">and {rows.length - MAX_SQL_ROWS} more rows</p>
          )}
        </>
      )}
    </div>
  );
}

function Provenance({ calls }: { calls: ToolCallView[] }) {
  return (
    <details className="chat-how">
      <summary>How I got this</summary>
      <ul>
        {calls.map((call, i) => {
          const args = Object.entries(resolvedArguments(call));
          const isSql = call.name === "run_readonly_sql";
          return (
            <li key={i}>
              <span className="chat-how-tool">{call.name}</span>{" "}
              <span className={call.ok ? "chat-how-ok" : "chat-how-error"}>
                {call.ok ? "ok" : "error"}
              </span>
              {!isSql && args.length > 0 && (
                <ul className="chat-how-args">
                  {args.map(([k, v]) => (
                    <li key={k}>
                      {k}: {formatArgValue(v)}
                    </li>
                  ))}
                </ul>
              )}
              {isSql && <SqlDetails call={call} />}
            </li>
          );
        })}
      </ul>
    </details>
  );
}

interface SourceTx {
  id: number;
  splits: SplitDetailRow[];
}

function Sources({ repos, ids }: { repos: Repositories; ids: number[] }) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<SourceTx[] | null>(null);
  const [failed, setFailed] = useState(false);
  const idsKey = ids.join(",");

  useEffect(() => {
    if (!open || loaded !== null) return;
    let cancelled = false;
    const shown = idsKey === "" ? [] : idsKey.split(",").map(Number).slice(0, MAX_SOURCES);
    Promise.all(
      shown.map(async (id) => ({ id, splits: await repos.agentQueries.transactionSplits(id) })),
    )
      .then((txs) => {
        if (!cancelled) setLoaded(txs);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open, loaded, repos, idsKey]);

  if (ids.length === 0) return null;
  return (
    <div className="chat-sources">
      <Button
        size="sm"
        variant="ghost"
        className="chat-sources-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        Sources ({ids.length})
      </Button>
      {open && (
        <div className="chat-sources-panel" role="region" aria-label="Sources">
          {failed ? (
            <InlineAlert tone="error">Could not load the cited transactions.</InlineAlert>
          ) : loaded === null ? (
            <Spinner label="Loading…" />
          ) : (
            <div
              className="chat-table-wrap"
              tabIndex={0}
              role="region"
              aria-label="Cited transactions"
            >
              <table className="chat-table">
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Payee</th>
                    <th scope="col">Account</th>
                    <th scope="col" className="chat-amount">
                      Amount
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {loaded.flatMap((tx) =>
                    tx.splits.map((s) => (
                      <tr key={`${tx.id}-${s.splitId}`}>
                        <td>{s.date}</td>
                        <td>{s.payeeName ?? ""}</td>
                        <td>{s.accountPath}</td>
                        <td className="chat-amount">
                          <Money cents={naturalBalance(s.accountType, s.amountCents)} />
                        </td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          )}
          {ids.length > MAX_SOURCES && (
            <p className="chat-muted">and {ids.length - MAX_SOURCES} more</p>
          )}
        </div>
      )}
    </div>
  );
}

const DEFAULT_PROPOSAL_TITLE = "Proposed changes";

/**
 * The card for one staged set. Its title is the one stored with the set (already cleaned), not the
 * text the model sent; until it is read, or when it cannot be, the card says "Proposed changes".
 */
function StoredProposalCard({
  repos,
  parsed,
  onReview,
}: {
  repos: Repositories;
  parsed: NonNullable<ReturnType<typeof parseProposalResult>>;
  onReview?: (changeSetId: number) => void;
}) {
  const [stored, setStored] = useState<{ id: number; title: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    repos.changeSets.get(parsed.changeSetId).then(
      (set) => {
        if (!cancelled && set !== null && set.title.trim() !== "") {
          setStored({ id: set.id, title: set.title });
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [repos, parsed.changeSetId]);
  const title = stored?.id === parsed.changeSetId ? stored.title : DEFAULT_PROPOSAL_TITLE;
  return <ProposalCard title={title} {...parsed} onReview={onReview} />;
}

function ProposalCards({
  repos,
  calls,
  onOpenProposals,
}: {
  repos: Repositories;
  calls: ToolCallView[];
  onOpenProposals?: (changeSetId: number) => void;
}) {
  return (
    <>
      {calls
        .filter((c) => c.name.startsWith("propose_"))
        .map((call, i) => {
          const parsed = call.ok ? parseProposalResult(call.resultJson) : null;
          if (parsed !== null) {
            return (
              <StoredProposalCard
                key={i}
                repos={repos}
                parsed={parsed}
                onReview={onOpenProposals}
              />
            );
          }
          const message = parseToolError(call.resultJson);
          return message === null ? null : (
            <InlineAlert key={i} tone="error">
              {message}
            </InlineAlert>
          );
        })}
    </>
  );
}

export interface ActionHandlers {
  today: string;
  onOpenPage?: OpenPage;
  onChange: (id: number, status: ActionStatus, resultJson: string | null) => void;
  onReload: () => Promise<void>;
}

function ActionCards({
  repos,
  modules,
  calls,
  streaming,
  handlers,
}: {
  repos: Repositories;
  modules: readonly AppModule[];
  calls: ToolCallView[];
  streaming: boolean;
  handlers: ActionHandlers;
}) {
  return (
    <>
      {calls.map((call, i) => {
        const assistant = assistantForTool(modules, call.name);
        if (assistant === null) return null;
        if (call.ok) {
          if (!assistant.isAction(call.resultJson)) return null;
          return (
            <assistant.ActionCard
              key={call.id ?? `live-${i}`}
              repos={repos}
              call={call}
              streaming={streaming}
              {...handlers}
            />
          );
        }
        const message = parseToolError(call.resultJson);
        return message === null ? null : (
          <InlineAlert key={`failed-${i}`} tone="error">
            {message}
          </InlineAlert>
        );
      })}
    </>
  );
}

function Understood({ text }: { text: string | null | undefined }) {
  return text ? <p className="chat-muted">{`Understood as: ${text}`}</p> : null;
}

function AssistantMessage({
  repos,
  modules,
  message,
  onOpenProposals,
  onOpenHelp,
  handlers,
}: {
  repos: Repositories;
  modules: readonly AppModule[];
  message: MessageView;
  onOpenProposals?: (changeSetId: number) => void;
  onOpenHelp: (topic: HelpTopicId) => void;
  handlers: ActionHandlers;
}) {
  const ids = [...new Set(message.toolCalls.flatMap((c) => c.transactionIds))].sort(
    (a, b) => a - b,
  );
  const figureBad = message.figureCheckOk === false;
  const { notes } = message;
  return (
    <>
      <Understood text={notes?.interpretation} />
      <div className="chat-text">{renderChatText(message.content)}</div>
      {figureBad && (
        <InlineAlert tone="warning" className="chat-figure-warning">
          {notes?.hasImages
            ? "Amounts read from an image cannot be checked against your books"
            : "Some amounts in this answer did not come from your records"}
          {message.unmatched.length > 0 ? `: ${message.unmatched.join(", ")}` : "."}
        </InlineAlert>
      )}
      {notes?.partial && <p className="chat-muted">This answer may be incomplete.</p>}
      {notes !== undefined && notes.truncated.length > 0 && (
        <p className="chat-muted">
          {`Only the start of these files was used: ${notes.truncated.join(", ")}`}
        </p>
      )}
      <ProposalCards repos={repos} calls={message.toolCalls} onOpenProposals={onOpenProposals} />
      <ActionCards
        repos={repos}
        modules={modules}
        calls={message.toolCalls}
        streaming={false}
        handlers={handlers}
      />
      <HelpSources topics={helpTopicsOf(message.toolCalls)} onOpen={onOpenHelp} />
      <div className="chat-answer-extras">
        {message.toolCalls.length > 0 && <Provenance calls={message.toolCalls} />}
        <Sources repos={repos} ids={ids} />
      </div>
    </>
  );
}

export interface ChatMessagesProps {
  repos: Repositories;
  modules: readonly AppModule[];
  messages: readonly MessageView[];
  pending: PendingTurn | null;
  /** Shown while there is nothing to read yet. */
  welcome: ReactNode;
  /** Changes when another chat is shown, so the transcript starts at its end. */
  chatKey: string;
  /** Changes when a question is sent, so your question is brought into view. */
  resumeKey: number;
  handlers: ActionHandlers;
  onOpenProposals?: (changeSetId: number) => void;
  onOpenHelp: (topic: HelpTopicId) => void;
  /** Follows the transcript (the page focuses it). */
  logRef: RefObject<HTMLDivElement | null>;
  /** Under the last message, inside the log (Try again). */
  footer?: ReactNode;
}

export function ChatMessages({
  repos,
  modules,
  messages,
  pending,
  welcome,
  chatKey,
  resumeKey,
  handlers,
  onOpenProposals,
  onOpenHelp,
  logRef,
  footer,
}: ChatMessagesProps) {
  const last = messages[messages.length - 1];
  const contentKey = [
    messages.length,
    last?.key ?? "",
    last?.content.length ?? 0,
    pending?.text.length ?? -1,
    pending?.progress.length ?? 0,
    pending?.actions.length ?? 0,
  ].join(":");
  const empty = messages.length === 0 && pending === null;
  const follow = useFollowLatest(logRef, contentKey, chatKey, resumeKey, empty);
  return (
    <div className="chat-transcript">
      <div
        ref={logRef}
        className="chat-messages"
        role="log"
        aria-label="Conversation"
        aria-live="polite"
        aria-busy={pending !== null}
        tabIndex={0}
        onScroll={follow.onScroll}
      >
        <div className="chat-column">
          {empty && welcome}
          {messages.map((m) => (
            <article key={m.key} className={`chat-message chat-message-${m.role}`}>
              <h2 className={m.role === "user" ? "chat-role ui-visually-hidden" : "chat-role"}>
                {m.role === "user" ? "You" : "Assistant"}
              </h2>
              {m.role === "user" ? (
                <p className="chat-user-text">{m.content}</p>
              ) : (
                <AssistantMessage
                  repos={repos}
                  modules={modules}
                  message={m}
                  onOpenProposals={onOpenProposals}
                  onOpenHelp={onOpenHelp}
                  handlers={handlers}
                />
              )}
            </article>
          ))}
          {pending !== null && (
            <article className="chat-message chat-message-assistant chat-pending">
              <h2 className="chat-role">Assistant</h2>
              <Understood text={pending.interpretation} />
              {pending.progress.map((line, i) => (
                <p
                  key={i}
                  className={
                    i === pending.progress.length - 1 && pending.text === ""
                      ? "chat-progress chat-muted chat-status-line"
                      : "chat-progress chat-muted"
                  }
                >
                  {i === pending.progress.length - 1 && pending.text === "" && (
                    <span className="chat-motion" aria-hidden="true" />
                  )}
                  {line}
                </p>
              ))}
              {pending.text !== "" && (
                <div className="chat-text">{renderChatText(pending.text)}</div>
              )}
              <ActionCards
                repos={repos}
                modules={modules}
                calls={pending.actions}
                streaming={true}
                handlers={handlers}
              />
              {pending.text === "" && pending.progress.length === 0 && (
                <p className="chat-muted chat-status-line">
                  <span className="chat-motion" aria-hidden="true" />
                  {pending.clarifying ? "Understanding your question…" : "Thinking…"}
                </p>
              )}
            </article>
          )}
          {footer}
        </div>
      </div>
      {follow.away && !empty && (
        <Button
          size="sm"
          className="chat-jump"
          icon={<ArrowDown size={16} />}
          onClick={follow.jump}
        >
          Jump to latest
        </Button>
      )}
    </div>
  );
}
