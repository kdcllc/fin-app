/**
 * "Ask" page: conversation list plus a streaming chat with the local primary model through
 * the core agent loop. Model-authored text is untrusted and rendered through `renderChatText`
 * (React elements only). All data access goes through the core repositories.
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { RotateCcw } from "lucide-react";
import { INSTALLED_MODULES } from "../modules/installed";
import { assistantForTool, assistants } from "../modules/registry";
import type { AppModule, ModuleAssistant, OpenPage } from "../modules/types";
import {
  attachedLine,
  cancelAgentTurn,
  clarifyQuestion,
  createAgentToolCatalog,
  formatLocalIsoDate,
  isNoAnswerText,
  isToolCapableLocalModel,
  naturalBalance,
  recommendModel,
  runAgentTurn,
  toolResultMessage,
  type AgentEvent,
  type AgentLoopDeps,
  type AskAttachment,
  type ChatConversation,
  type ChatMessageRecord,
  type ClarifyResult,
  type LlmMessage,
  type Repositories,
  type SplitDetailRow,
  type ToolResult,
} from "../core";
import {
  createOllamaProvider,
  createReadonlySqlPort,
  hardwareProfile,
  llmListModels,
  llmStatus,
} from "../llm-bridge";
import {
  DEFAULT_AI_SETTINGS,
  loadAiSettings,
  resolveAskModel,
  resolveClarifyModel,
  type AiSettings,
} from "../ai-settings";
import { ASK_MAX_FILES, askFileName, pickAskFiles, readAskFile } from "../ask-files";
import {
  ActionReason,
  Button,
  ConfirmDialog,
  EmptyState,
  InlineAlert,
  Money,
  PageHeader,
  Spinner,
} from "../components";
import { AttachmentBar, type ChatFile } from "./chat/AttachmentBar";
import { ClarifyCard } from "./chat/ClarifyCard";
import { renderChatText } from "./chat-render";
import { nextTurnId, recallChat, rememberChat } from "./chat-session";
import { ProposalCard } from "./proposals/ProposalCard";
import { parseProposalResult, parseToolError } from "./proposals/parse-result";

type ActionStatus = "pending" | "confirmed" | "cancelled" | "failed";

const SETUP_NOTICE =
  "The assistant needs a local Ollama model. Open Settings → AI assistant to set it up.";
const INTERRUPTED_NOTICE = "The previous request was interrupted — ask again.";
const READONLY_NOTICE = "This chat isn't being saved (book is read-only).";
const READING_REASON = "You can send when the attached files have been read.";
const VISION_REASON =
  "The current model cannot read images. Remove the marked files, or choose a model that reads images in Settings.";
const MAX_SOURCES = 50;
const MAX_SQL_ROWS = 50;

interface ToolCallView {
  /** Persisted tool-call id; null for live (not yet stored) and unsaved calls. */
  id: number | null;
  actionStatus: ActionStatus | null;
  actionResultJson: string | null;
  name: string;
  args: unknown;
  ok: boolean;
  resultJson: string;
  transactionIds: number[];
}

/** What this session knows about how an answer was made; not stored with the chat. */
interface AnswerNotes {
  interpretation: string | null;
  partial: boolean;
  /** Names of attached files that were cut to fit. */
  truncated: string[];
  hasImages: boolean;
}

interface MessageView {
  key: string;
  role: "user" | "assistant";
  content: string;
  /** Persisted record id (assistant messages loaded from or reloaded after persistence). */
  recordId: number | null;
  figureCheckOk: boolean | null;
  unmatched: string[];
  toolCalls: ToolCallView[];
  notes?: AnswerNotes;
}

type Readiness =
  | { kind: "loading" }
  | { kind: "needs-setup" }
  | {
      kind: "ready";
      settings: AiSettings;
      model: string;
      capabilities: string[];
      /** The optional clarify step; null = off. Capabilities are unknown when not installed. */
      clarify: { model: string; capabilities: string[] | undefined } | null;
    };

/** One question on its way to the Ask model. */
interface Question {
  text: string;
  attachments: AskAttachment[];
  interpretation: string | null;
  conversationId: number | null;
  /** True when the chat already holds the user message (only after a first try). */
  stored: boolean;
}

interface PendingTurn {
  clarifying: boolean;
  interpretation: string | null;
  text: string;
  progress: string[];
  /** Successful prepare calls seen so far (cards stay disabled until the turn is stored). */
  actions: ToolCallView[];
}

function errorText(e: unknown, fallback: string): string {
  if (e instanceof Error && e.message !== "") return e.message;
  if (typeof e === "object" && e !== null) {
    const m = (e as { message?: unknown }).message;
    if (typeof m === "string" && m !== "") return m;
  }
  if (typeof e === "string" && e !== "") return e;
  return fallback;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The arguments to show: the resolved query from provenance when present, else the raw args. */
function resolvedArguments(call: ToolCallView): Record<string, unknown> {
  const result = parseJson(call.resultJson);
  if (isRecord(result) && isRecord(result.provenance) && isRecord(result.provenance.query)) {
    const query = result.provenance.query;
    if (Object.keys(query).length > 0) return query;
  }
  return isRecord(call.args) ? call.args : {};
}

function formatArgValue(v: unknown): string {
  return typeof v === "string" ? v : (JSON.stringify(v) ?? "");
}

function toolCallFromRecord(r: {
  id: number;
  actionStatus: ActionStatus | null;
  actionResultJson: string | null;
  toolName: string;
  argsJson: string;
  resultJson: string;
  ok: boolean;
  transactionIds: number[];
}): ToolCallView {
  return {
    id: r.id,
    actionStatus: r.actionStatus,
    actionResultJson: r.actionResultJson,
    name: r.toolName,
    args: parseJson(r.argsJson),
    ok: r.ok,
    resultJson: r.resultJson,
    transactionIds: r.transactionIds,
  };
}

function toolCallFromResult(name: string, args: unknown, result: ToolResult): ToolCallView {
  return {
    id: null,
    actionStatus: null,
    actionResultJson: null,
    name,
    args,
    ok: result.ok,
    resultJson: JSON.stringify(result) ?? "null",
    transactionIds: result.ok ? result.provenance.transactionIds : [],
  };
}

/** One line of plain text: model text may hold newlines and control characters. */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\s]+/gu, " ").trim();
}

/** The user message as the chat stores it: the question plus the attached file names. */
function userContent(text: string, attachments: readonly AskAttachment[]): string {
  return attachments.length === 0 ? text : `${text}\n${attachedLine(attachments)}`;
}

/** The messages before the last question. */
function beforeLastQuestion(messages: MessageView[]): MessageView[] {
  const i = messages.map((m) => m.role).lastIndexOf("user");
  return i < 0 ? messages : messages.slice(0, i);
}

/** An open card's question followed by what was typed since: what goes back to the composer. */
function joinDraft(question: string, typed: string): string {
  return [question, typed].filter((t) => t.trim() !== "").join("\n");
}

/** Reloaded rows keep the notes this session has for them. */
function withNotes(views: MessageView[], shown: readonly MessageView[]): MessageView[] {
  const notes = new Map(shown.map((m) => [m.recordId, m.notes]));
  return views.map((v) => ({ ...v, notes: notes.get(v.recordId) }));
}

/** False for an assistant message that only says there was no answer; models never see those. */
function hasContent(m: MessageView): boolean {
  return m.role === "user" || !isNoAnswerText(m.content);
}

/** History as user → (tool messages) → assistant so earlier figures stay verifiable. */
function buildHistory(messages: MessageView[], modules: readonly AppModule[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.toolCalls) {
        const line = c.ok ? (assistantForTool(modules, c.name)?.historyLine(c) ?? null) : null;
        const resultJson = line === null ? c.resultJson : `${c.resultJson}\n${line}`;
        out.push(toolResultMessage(c.name, resultJson));
      }
    }
    if (hasContent(m)) out.push({ role: m.role, content: m.content });
  }
  return out;
}

async function toMessageViews(
  repos: Repositories,
  records: ChatMessageRecord[],
): Promise<MessageView[]> {
  return Promise.all(
    records.map(async (r) => {
      const calls = r.role === "assistant" ? await repos.chat.listToolCalls(r.id) : [];
      return {
        key: `rec-${r.id}`,
        role: r.role,
        content: r.content,
        recordId: r.id,
        figureCheckOk: r.figureCheckOk,
        unmatched: [],
        toolCalls: calls.map(toolCallFromRecord),
      };
    }),
  );
}

/** Choose the model: the saved primary when installed and tool-capable, else the recommendation. */
async function resolveReadiness(settings: AiSettings): Promise<Readiness> {
  try {
    const status = await llmStatus(settings.baseUrl);
    if (!status.reachable) return { kind: "needs-setup" };
    const installed = await llmListModels(settings.baseUrl);
    const capable = installed.filter(isToolCapableLocalModel);
    const clarifyName = resolveClarifyModel(settings);
    const clarifyInfo = installed.find((m) => m.name === clarifyName);
    const ready = (model: string): Readiness => ({
      kind: "ready",
      settings,
      model,
      capabilities: installed.find((m) => m.name === model)?.capabilities ?? [],
      // Questions stay on this computer, so a cloud model is never asked.
      clarify:
        clarifyName === null || clarifyInfo?.remote === true
          ? null
          : { model: clarifyName, capabilities: clarifyInfo?.capabilities },
    });
    const primary = resolveAskModel(settings);
    if (primary !== null) {
      return capable.some((m) => m.name === primary) ? ready(primary) : { kind: "needs-setup" };
    }
    const recommended = recommendModel(await hardwareProfile(), installed).installedChoice;
    return recommended === null ? { kind: "needs-setup" } : ready(recommended);
  } catch {
    return { kind: "needs-setup" };
  }
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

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
      <Button size="sm" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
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

function proposalTitle(call: ToolCallView): string {
  return isRecord(call.args) && typeof call.args.title === "string" && call.args.title.trim() !== ""
    ? call.args.title
    : "Proposed changes";
}

function ProposalCards({
  calls,
  onOpenProposals,
}: {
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
              <ProposalCard
                key={i}
                title={proposalTitle(call)}
                {...parsed}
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

interface ActionHandlers {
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
  handlers,
}: {
  repos: Repositories;
  modules: readonly AppModule[];
  message: MessageView;
  onOpenProposals?: (changeSetId: number) => void;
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
      <ProposalCards calls={message.toolCalls} onOpenProposals={onOpenProposals} />
      <ActionCards
        repos={repos}
        modules={modules}
        calls={message.toolCalls}
        streaming={false}
        handlers={handlers}
      />
      {message.toolCalls.length > 0 && <Provenance calls={message.toolCalls} />}
      <Sources repos={repos} ids={ids} />
    </>
  );
}

export function ChatPage({
  repos,
  onOpenProposals,
  active = true,
  onOpenPage,
  modules = INSTALLED_MODULES,
}: {
  repos: Repositories;
  onOpenProposals?: (changeSetId: number) => void;
  /** False while the page is kept alive but hidden: it must not grab focus. */
  active?: boolean;
  /** Navigate to another page (consumed by the chat action cards). */
  onOpenPage?: OpenPage;
  /** Installed modules whose assistants the page offers; defaults to the compiled-in list. */
  modules?: readonly AppModule[];
}) {
  // Read once per mount: the last conversation and draft remembered for this book.
  const [restored] = useState(() => recallChat(repos));
  const [readiness, setReadiness] = useState<Readiness>({ kind: "loading" });
  // The configured endpoint, known as soon as settings load (shown in the badge in every state).
  const [baseUrl, setBaseUrl] = useState(DEFAULT_AI_SETTINGS.baseUrl);
  const [conversations, setConversations] = useState<ChatConversation[]>([]);
  const [listNotice, setListNotice] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<number | null>(restored?.conversationId ?? null);
  const [messages, setMessages] = useState<MessageView[]>([]);
  const [input, setInput] = useState(restored?.draft ?? "");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingTurn | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(
    restored?.inFlight === true && restored.conversationId === null ? INTERRUPTED_NOTICE : null,
  );
  const [stopped, setStopped] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [files, setFiles] = useState<ChatFile[]>([]);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  // The question waiting for an answer on the clarify card, and the one `Try again` resends.
  const [asking, setAsking] = useState<{ text: string; prompt: string; choices: string[] } | null>(
    null,
  );
  const [retry, setRetry] = useState<Question | null>(null);
  const sendReasonId = useId();
  const [available, setAvailable] = useState<readonly ModuleAssistant[]>([]);

  const messagesRef = useRef<MessageView[]>([]);
  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  const activeRequestRef = useRef<string | null>(null);
  const depsRef = useRef<AgentLoopDeps | null>(null);
  const loadTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const wasBusyRef = useRef(false);
  const turnRef = useRef<number | null>(null);
  const clarifyAbortRef = useRef<AbortController | null>(null);
  const filesRef = useRef<ChatFile[]>([]);
  /** Changes when the open chat changes, so a file dialog from before adds nothing. */
  const filesTokenRef = useRef(0);
  const pickingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Remember the conversation, draft and whether a turn is running (read when the tab reopens).
  useEffect(() => {
    rememberChat(repos, {
      conversationId: activeId,
      draft: asking === null ? input : joinDraft(asking.text, input), // an open card's question is not stored yet
      inFlight: busy,
      turn: busy && turnRef.current !== null ? turnRef.current : undefined,
    });
  }, [repos, activeId, input, busy, asking]);

  // Reopen the remembered conversation from SQLite; flag it when its last turn never got an answer.
  useEffect(() => {
    const id = restored?.conversationId ?? null;
    if (id === null) return;
    let cancelled = false;
    const token = ++loadTokenRef.current;
    repos.chat
      .getMessages(id)
      .then(async (records) => {
        const views = await toMessageViews(repos, records);
        if (cancelled || token !== loadTokenRef.current) return;
        setMessages(views);
        const last = views[views.length - 1];
        if (restored?.inFlight === true && (last === undefined || last.role === "user")) {
          setNotice(INTERRUPTED_NOTICE);
        }
      })
      .catch(() => {
        if (!cancelled) setError("Could not load this conversation.");
      });
    return () => {
      cancelled = true;
    };
  }, [repos, restored]);

  // An assistant contributes tools, prompt and hint only while its availability check passes.
  useEffect(() => {
    let cancelled = false;
    const all = assistants(modules);
    Promise.all(
      all.map((a) =>
        Promise.resolve()
          .then(() => a.isAvailable(repos))
          .catch(() => false),
      ),
    ).then((flags) => {
      if (!cancelled) setAvailable(all.filter((_, i) => flags[i]));
    });
    return () => {
      cancelled = true;
    };
  }, [repos, modules]);

  const refreshConversations = useCallback(async (): Promise<void> => {
    try {
      const list = await repos.chat.listConversations();
      if (!mountedRef.current) return;
      setConversations(list);
      setListNotice(null);
    } catch {
      if (!mountedRef.current) return;
      setConversations([]);
      setListNotice("Could not load your conversations.");
    }
  }, [repos]);

  // Settings may change in another tab while this page is hidden, so read them on every return.
  // A running turn keeps the settings it started with.
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void loadAiSettings()
      .then((settings) => {
        if (!cancelled) setBaseUrl(settings.baseUrl);
        return resolveReadiness(settings);
      })
      .then((r) => {
        if (!cancelled) setReadiness(r);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  useEffect(() => {
    let cancelled = false;
    repos.chat
      .listConversations()
      .then((list) => {
        if (cancelled) return;
        setConversations(list);
        setListNotice(null);
      })
      .catch(() => {
        if (cancelled) return;
        setConversations([]);
        setListNotice("Could not load your conversations.");
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

  function updateFiles(change: (list: ChatFile[]) => ChatFile[]): void {
    filesRef.current = change(filesRef.current);
    setFiles(filesRef.current);
  }

  function dropFiles(): void {
    filesTokenRef.current += 1;
    updateFiles(() => []);
    setFileNotice(null);
  }

  async function attachFiles(visionAvailable: boolean): Promise<void> {
    if (pickingRef.current) return;
    pickingRef.current = true;
    const token = filesTokenRef.current;
    const stale = (): boolean => !mountedRef.current || token !== filesTokenRef.current;
    setFileNotice(null);
    let paths: string[];
    try {
      paths = [...new Set(await pickAskFiles())];
    } catch {
      if (!stale()) setFileNotice("The file picker could not be opened.");
      return;
    } finally {
      pickingRef.current = false;
    }
    if (stale()) return;
    // Choosing a failed file again reads it again.
    const kept = filesRef.current.filter((f) => f.state !== "failed" || !paths.includes(f.path));
    const fresh = paths.filter((path) => !kept.some((f) => f.path === path));
    const room = ASK_MAX_FILES - kept.filter((f) => f.state !== "failed").length;
    const added = fresh.slice(0, room).map((path): ChatFile => ({
      id: crypto.randomUUID(),
      path,
      name: askFileName(path),
      state: "reading",
    }));
    if (fresh.length > added.length) {
      setFileNotice(
        `Up to ${ASK_MAX_FILES} files can be attached. Not added: ${fresh.length - added.length}.`,
      );
    }
    updateFiles(() => [...kept, ...added]);
    for (const { id, path, name } of added) {
      void readAskFile(path, { visionAvailable }).then((result) => {
        if (!mountedRef.current) return;
        // A file removed or dropped meanwhile is no longer in the list.
        updateFiles((list) =>
          list.map((f) =>
            f.id !== id
              ? f
              : result.ok
                ? { id, path, name, state: "ready", attachment: result.attachment }
                : { id, path, name, state: "failed", message: result.message },
          ),
        );
      });
    }
  }

  /** Close an open clarify card; its question goes back before any text typed since. */
  function closeCard(): void {
    if (asking === null) return;
    setInput((typed) => joinDraft(asking.text, typed));
    setAsking(null);
  }

  async function openConversation(id: number): Promise<void> {
    const token = ++loadTokenRef.current;
    if (id !== activeId) dropFiles();
    closeCard();
    setRetry(null);
    setActiveId(id);
    setNotice(null);
    setWarning(null);
    setError(null);
    try {
      const views = await toMessageViews(repos, await repos.chat.getMessages(id));
      if (token === loadTokenRef.current && mountedRef.current) setMessages(views);
    } catch {
      if (token === loadTokenRef.current && mountedRef.current) {
        setMessages([]);
        setError("Could not load this conversation.");
      }
    }
  }

  /** Patch one stored tool call after a card decision. */
  function updateAction(id: number, status: ActionStatus, resultJson: string | null): void {
    setMessages((list) =>
      list.map((m) => ({
        ...m,
        toolCalls: m.toolCalls.map((c) =>
          c.id === id ? { ...c, actionStatus: status, actionResultJson: resultJson } : c,
        ),
      })),
    );
  }

  /** Re-read the stored tool calls (a claim lost to an earlier decision, or a failed write). */
  async function reloadActions(): Promise<void> {
    const current = messagesRef.current;
    const fresh = new Map<number, ToolCallView[]>();
    for (const m of current) {
      if (m.recordId !== null && m.toolCalls.some((c) => c.id !== null)) {
        fresh.set(m.recordId, (await repos.chat.listToolCalls(m.recordId)).map(toolCallFromRecord));
      }
    }
    if (!mountedRef.current) return;
    setMessages((list) =>
      list.map((m) =>
        m.recordId !== null && fresh.has(m.recordId)
          ? { ...m, toolCalls: fresh.get(m.recordId) as ToolCallView[] }
          : m,
      ),
    );
  }

  function newChat(): void {
    loadTokenRef.current += 1;
    dropFiles();
    closeCard();
    setRetry(null);
    setActiveId(null);
    setMessages([]);
    setNotice(null);
    setWarning(null);
    setError(null);
  }

  async function confirmDelete(id: number): Promise<void> {
    setConfirmDeleteId(null);
    try {
      await repos.chat.deleteConversation(id);
    } catch {
      setError("Could not delete the conversation.");
    }
    if (id === activeId) newChat();
    await refreshConversations();
  }

  /** Switch the page to "a turn is running". */
  function beginTurn(clarifying: boolean): void {
    turnRef.current = nextTurnId();
    setBusy(true);
    setPending({ clarifying, interpretation: null, text: "", progress: [], actions: [] });
    setWarning(null);
    setError(null);
    setNotice(null);
    setStopped(false);
    setAsking(null);
    setRetry(null);
    activeRequestRef.current = null;
  }

  function readyAttachments(): AskAttachment[] {
    return files.flatMap((f) => (f.state === "ready" ? [f.attachment] : []));
  }

  async function send(e?: FormEvent): Promise<void> {
    e?.preventDefault();
    const text = input.trim();
    if (readiness.kind !== "ready" || busy || held) return;
    if (text === "") {
      inputRef.current?.focus(); // empty submit: send stays enabled, so point at the field
      return;
    }
    setInput("");
    if (asking !== null) {
      await answerCard(text);
      return;
    }
    const before = messages;
    const attachments = readyAttachments();
    const key = `local-user-${Date.now()}`;
    const userView: MessageView = {
      key,
      role: "user",
      content: userContent(text, attachments),
      recordId: null,
      figureCheckOk: null,
      unmatched: [],
      toolCalls: [],
    };
    setMessages((m) => [...m, userView]);
    beginTurn(readiness.clarify !== null);

    let interpretation: string | null = null;
    if (readiness.clarify !== null) {
      const abort = new AbortController();
      clarifyAbortRef.current = abort;
      const result: ClarifyResult = await clarifyQuestion(
        createOllamaProvider(readiness.settings.baseUrl),
        {
          model: readiness.clarify.model,
          capabilities: readiness.clarify.capabilities,
          question: text,
          today: formatLocalIsoDate(new Date()),
          numCtx: readiness.settings.numCtx,
          requestId: crypto.randomUUID(),
          recent: before.filter(hasContent).map((m) => ({ role: m.role, text: m.content })),
          attachmentNames: attachments.map((a) => a.name),
          signal: abort.signal,
        },
      );
      clarifyAbortRef.current = null;
      if (abort.signal.aborted) {
        // Stopped before anything was asked or stored: give the question back.
        setMessages((list) => list.filter((m) => m.key !== key));
        setInput(text);
        setStopped(true);
        setPending(null);
        setBusy(false);
        return;
      }
      // With the page closed nobody can answer a card, so the question goes out as written.
      if (result.kind === "ask" && mountedRef.current) {
        setAsking({ text, prompt: result.prompt, choices: result.choices });
        setPending(null);
        setBusy(false);
        return;
      }
      if (result.kind === "proceed") interpretation = result.interpretation;
    }
    await runTurn(
      { text, attachments, interpretation, conversationId: activeId, stored: false },
      before,
    );
  }

  /** Go on with the question on the clarify card; null = exactly as the user wrote it. */
  async function answerCard(interpretation: string | null): Promise<void> {
    if (asking === null || !ready || busy || held) return;
    const { text } = asking;
    const attachments = readyAttachments(); // files may have changed while the card was open
    const before = beforeLastQuestion(messages);
    setMessages((list) =>
      list.map((m, i) =>
        i === before.length ? { ...m, content: userContent(text, attachments) } : m,
      ),
    );
    beginTurn(false);
    await runTurn(
      { text, attachments, interpretation, conversationId: activeId, stored: false },
      before,
    );
  }

  async function tryAgain(question: Question): Promise<void> {
    if (!ready || busy || retryHeld) return;
    beginTurn(false);
    await runTurn(question, beforeLastQuestion(messages));
  }

  /** Whether the chat holds the question although the turn could not be stored completely. */
  async function isQuestionStored(
    conversationId: number | null,
    before: MessageView[],
  ): Promise<boolean> {
    if (conversationId === null) return false;
    const lastId = Math.max(0, ...before.map((m) => m.recordId ?? 0));
    try {
      const records = await repos.chat.getMessages(conversationId);
      return records.some((r) => r.role === "user" && r.id > lastId);
    } catch {
      return false;
    }
  }

  /** Run one question after `beginTurn`; `before` holds the messages that came before it. */
  async function runTurn(question: Question, before: MessageView[]): Promise<void> {
    if (readiness.kind !== "ready") return;
    const { settings, model, capabilities } = readiness;
    const { attachments } = question;
    const interpretation = oneLine(question.interpretation ?? "") || null;
    const turn = turnRef.current;
    setPending((p) => (p ? { ...p, clarifying: false, interpretation } : p));

    const deps: AgentLoopDeps = {
      provider: createOllamaProvider(settings.baseUrl),
      tools: createAgentToolCatalog({
        sqlToolEnabled: settings.sqlToolEnabled,
        proposalsEnabled: true,
        moduleTools: available.flatMap((a) => a.createTools()),
      }),
      toolContext: {
        repos,
        today: formatLocalIsoDate(new Date()),
        sqlTool: settings.sqlToolEnabled ? createReadonlySqlPort() : null,
        conversationId: question.conversationId,
      },
      chat: repos.chat,
      actionTools: available.map((a) => ({ prefix: a.toolPrefix, prompt: a.prompt })),
      newRequestId: () => {
        const id = crypto.randomUUID();
        activeRequestRef.current = id;
        return id;
      },
    };
    depsRef.current = deps;

    const liveCalls: ToolCallView[] = [];
    const startArgs = new Map<string, unknown>();
    let errorSeen = false;
    let finalAnswer: Extract<AgentEvent, { kind: "final" }>["answer"] | null = null;
    const onEvent = (ev: AgentEvent): void => {
      if (ev.kind === "final") finalAnswer = ev.answer; // kept even after unmount (see below)
      if (!mountedRef.current) return;
      switch (ev.kind) {
        case "token":
          setPending((p) => (p ? { ...p, text: p.text + ev.text } : p));
          break;
        case "toolStart":
          startArgs.set(ev.call.id, ev.call.arguments);
          setPending((p) =>
            p ? { ...p, progress: [...p.progress, `Looking up: ${ev.call.name}`] } : p,
          );
          break;
        case "toolResult": {
          const view = toolCallFromResult(ev.name, startArgs.get(ev.callId) ?? {}, ev.result);
          liveCalls.push(view);
          if (view.ok && assistantForTool(modules, view.name) !== null) {
            setPending((p) => (p ? { ...p, actions: [...p.actions, view] } : p));
          }
          break;
        }
        case "warning":
          setWarning(READONLY_NOTICE);
          break;
        case "error":
          errorSeen = true;
          setError(errorText(ev.message, "The assistant could not answer."));
          break;
        case "final":
          break; // captured above
      }
    };

    try {
      await runAgentTurn(
        {
          conversationId: question.conversationId,
          userText: question.text,
          model,
          numCtx: settings.numCtx,
          persist: true,
          capabilities,
          attachments,
          userMessageStored: question.stored,
          interpretation,
        },
        deps,
        onEvent,
        buildHistory(before, modules),
      );
    } catch (err) {
      errorSeen = true;
      if (mountedRef.current) setError(errorText(err, "The assistant could not answer."));
    }
    const answer = finalAnswer as Extract<AgentEvent, { kind: "final" }>["answer"] | null;
    const conversationId = answer?.conversationId ?? question.conversationId;
    if (!mountedRef.current) {
      // Closed mid-turn: point the remembered entry at the stored conversation, unless a newer
      // mount has already replaced it.
      const mem = recallChat(repos);
      if (mem !== null && mem.turn === turn) {
        rememberChat(repos, {
          conversationId,
          draft: mem.draft,
          inFlight: !(answer?.persisted ?? false),
        });
      }
      return;
    }
    const notes: AnswerNotes = {
      interpretation,
      partial: answer?.outcome === "partial",
      truncated: answer?.attachmentsTruncated ?? [],
      hasImages: attachments.some((a) => a.images.length > 0),
    };
    if (conversationId !== null && (answer?.persisted ?? false)) {
      // Persisted: reload so the rows (and their tool calls) are the stored ones.
      const token = ++loadTokenRef.current;
      setActiveId(conversationId);
      try {
        const views = withNotes(
          await toMessageViews(repos, await repos.chat.getMessages(conversationId)),
          messagesRef.current,
        );
        if (answer !== null && !answer.cancelled && !errorSeen) {
          const last = views[views.length - 1];
          if (last && last.role === "assistant") {
            last.unmatched = answer.figureCheck.unmatched;
            last.notes = notes;
          }
        }
        if (token === loadTokenRef.current && mountedRef.current) setMessages(views);
      } catch {
        setError("Could not reload the conversation.");
      }
    } else if (answer !== null && !answer.cancelled && !errorSeen) {
      // Not persisted (read-only book): keep the turn in memory only.
      const assistant: MessageView = {
        key: `local-assistant-${Date.now()}`,
        role: "assistant",
        content: answer.text,
        recordId: null,
        figureCheckOk: answer.figureCheck.ok,
        unmatched: answer.figureCheck.unmatched,
        toolCalls: liveCalls,
        notes,
      };
      setMessages((m) => [...m, assistant]);
      if (conversationId !== null) setActiveId(conversationId);
    }
    if (answer === null || answer.outcome === "empty" || answer.outcome === "failed") {
      const stored =
        question.stored ||
        answer?.persisted === true ||
        (await isQuestionStored(conversationId, before));
      if (!mountedRef.current) return;
      setRetry({ ...question, conversationId, stored });
    }
    if (answer?.cancelled) setStopped(true);
    setPending(null);
    setBusy(false);
    activeRequestRef.current = null;
    depsRef.current = null;
    await refreshConversations();
  }

  function stop(): void {
    if (clarifyAbortRef.current !== null) {
      clarifyAbortRef.current.abort();
      return;
    }
    const id = activeRequestRef.current;
    const deps = depsRef.current;
    if (id === null || deps === null) return;
    void cancelAgentTurn(deps, id);
  }

  const ready = readiness.kind === "ready";
  const reading = files.some((f) => f.state === "reading");
  // The model may have changed since a file was read as images (a picture or a scanned PDF).
  const imagesUnreadable = readiness.kind === "ready" && !readiness.capabilities.includes("vision");
  const unreadable = imagesUnreadable
    ? files.filter((f) => f.state === "ready" && f.attachment.images.length > 0)
    : [];
  const held = reading || unreadable.length > 0;
  const heldReason = unreadable.length > 0 ? VISION_REASON : reading ? READING_REASON : null;
  const cardOpen = asking !== null;
  // Try again resends the question's own files, so not once the user took one of them away.
  const canRetry =
    retry !== null &&
    !busy &&
    retry.attachments.every((a) => files.some((f) => f.state === "ready" && f.attachment === a));
  const retryHeld = imagesUnreadable && !!retry?.attachments.some((a) => a.images.length > 0);

  // The composer is disabled while a turn runs, which drops focus; hand it back when the turn ends
  // (an open clarify card takes the focus itself).
  useEffect(() => {
    if (wasBusyRef.current && !busy && ready && active && !cardOpen) inputRef.current?.focus();
    wasBusyRef.current = busy;
  }, [busy, ready, active, cardOpen]);

  const badgeModel = readiness.kind === "ready" ? readiness.model : "no model";
  const badgeHost = hostOf(baseUrl);

  const handlers: ActionHandlers = {
    today: formatLocalIsoDate(new Date()),
    onOpenPage,
    onChange: updateAction,
    onReload: reloadActions,
  };
  const deleteTarget = conversations.find((c) => c.id === confirmDeleteId) ?? null;

  return (
    <section className="page chat-page">
      <PageHeader
        title="Ask"
        actions={
          <span className="chat-badge" title="Questions are answered on this computer only">
            Local · {badgeModel} · {badgeHost}
          </span>
        }
      />
      {readiness.kind === "needs-setup" && <InlineAlert tone="info">{SETUP_NOTICE}</InlineAlert>}
      <div className="chat-layout">
        <aside className="chat-sidebar" aria-label="Conversations">
          <Button variant="primary" onClick={newChat} disabled={busy}>
            New chat
          </Button>
          {listNotice !== null && <InlineAlert tone="warning">{listNotice}</InlineAlert>}
          <ul className="chat-conversations">
            {conversations.map((c) => (
              <li
                key={c.id}
                className={c.id === activeId ? "chat-conversation active" : "chat-conversation"}
              >
                <button
                  type="button"
                  className="chat-conversation-open"
                  aria-current={c.id === activeId ? "true" : undefined}
                  disabled={busy}
                  onClick={() => void openConversation(c.id)}
                >
                  {c.title}
                </button>
                <Button
                  variant="danger"
                  size="sm"
                  aria-label={`Delete ${c.title}`}
                  disabled={busy}
                  onClick={() => setConfirmDeleteId(c.id)}
                >
                  Delete
                </Button>
              </li>
            ))}
          </ul>
        </aside>
        <div className="chat-main">
          {warning !== null && (
            <InlineAlert tone="warning">
              {warning}{" "}
              <Button size="sm" onClick={() => setWarning(null)}>
                Dismiss
              </Button>
            </InlineAlert>
          )}
          {error !== null && (
            <InlineAlert tone="error" onDismiss={() => setError(null)}>
              {error}
            </InlineAlert>
          )}
          {notice !== null && <InlineAlert tone="info">{notice}</InlineAlert>}
          <p className="ui-visually-hidden" role="status" aria-live="polite">
            {busy
              ? pending?.clarifying
                ? "The assistant is reading your question…"
                : "The assistant is answering…"
              : cardOpen
                ? "The assistant has a question for you."
                : ""}
          </p>
          {stopped && (
            <p className="chat-muted" role="status">
              Stopped.
            </p>
          )}
          <div
            className="chat-messages"
            role="log"
            aria-label="Conversation"
            aria-live="polite"
            aria-busy={pending !== null}
            tabIndex={0}
          >
            {messages.length === 0 && pending === null && (
              <EmptyState
                title="Ask a question about your books"
                description={
                  available.length > 0
                    ? available.map((a) => a.exampleHint).join(" ")
                    : "For example “How much did I spend on groceries last year?”"
                }
              />
            )}
            {messages.map((m) => (
              <article key={m.key} className={`chat-message chat-message-${m.role}`}>
                <h2 className="chat-role">{m.role === "user" ? "You" : "Assistant"}</h2>
                {m.role === "user" ? (
                  <p className="chat-user-text">{m.content}</p>
                ) : (
                  <AssistantMessage
                    repos={repos}
                    modules={modules}
                    message={m}
                    onOpenProposals={onOpenProposals}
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
                  <p key={i} className="chat-progress chat-muted">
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
                  <p className="chat-muted">
                    {pending.clarifying ? "Understanding your question…" : "Thinking…"}
                  </p>
                )}
              </article>
            )}
            {canRetry && (
              <div>
                <Button
                  icon={<RotateCcw size={16} />}
                  aria-describedby={retryHeld ? sendReasonId : undefined}
                  disabled={!ready || retryHeld}
                  onClick={() => void tryAgain(retry)}
                >
                  Try again
                </Button>
              </div>
            )}
          </div>
          {asking !== null && (
            <ClarifyCard
              prompt={asking.prompt}
              choices={asking.choices}
              active={active}
              disabled={!ready || held}
              reasonId={sendReasonId}
              onChoose={(choice) => void answerCard(choice)}
              onAsWritten={() => void answerCard(null)}
            />
          )}
          <form className="chat-form" onSubmit={(e) => void send(e)}>
            <AttachmentBar
              files={files}
              unreadable={unreadable}
              notice={fileNotice}
              disabled={!ready || busy}
              onAttach={() => {
                if (readiness.kind === "ready") {
                  void attachFiles(readiness.capabilities.includes("vision"));
                }
              }}
              onRemove={(id) => updateFiles((list) => list.filter((f) => f.id !== id))}
            />
            <textarea
              ref={inputRef}
              className="chat-input"
              aria-label="Your question"
              aria-describedby="chat-input-hint"
              placeholder={
                ready
                  ? cardOpen
                    ? "Choose an answer above or type your own…"
                    : "e.g. How much did I spend on groceries last year…"
                  : "Set up the assistant to ask questions…"
              }
              autoComplete="off"
              value={input}
              rows={2}
              disabled={!ready || busy}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <span id="chat-input-hint" className="chat-hint">
              {ready
                ? "Enter sends, Shift+Enter adds a line."
                : "Set up a local model in Settings to enable questions."}
            </span>
            {busy ? (
              <Button aria-label="Stop" onClick={stop}>
                Stop
              </Button>
            ) : (
              <Button
                type="submit"
                variant="primary"
                aria-label="Send"
                aria-describedby={sendReasonId}
                disabled={!ready || held}
              >
                Send
              </Button>
            )}
            <ActionReason id={sendReasonId} className="chat-send-reason">
              {heldReason}
            </ActionReason>
          </form>
        </div>
      </div>
      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete this chat?"
        message={deleteTarget !== null ? `“${deleteTarget.title}” will be removed.` : ""}
        confirmLabel="Confirm delete"
        cancelLabel="Keep"
        tone="danger"
        onConfirm={() => {
          if (deleteTarget !== null) void confirmDelete(deleteTarget.id);
        }}
        onCancel={() => setConfirmDeleteId(null)}
      />
    </section>
  );
}
