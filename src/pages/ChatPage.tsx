/**
 * "Ask" page: conversation list plus a streaming chat with the local primary model through
 * the core agent loop. Model-authored text is untrusted and rendered through `renderChatText`
 * (React elements only). All data access goes through the core repositories.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { BusinessPageProps } from "../shell/pages";
import {
  cancelAgentTurn,
  createAgentToolCatalog,
  formatLocalIsoDate,
  isToolCapableLocalModel,
  listBusinesses,
  naturalBalance,
  recommendModel,
  runAgentTurn,
  toolResultMessage,
  type AgentEvent,
  type AgentLoopDeps,
  type ChatConversation,
  type ChatMessageRecord,
  type LlmMessage,
  type PreparedBusinessAction,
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
  type AiSettings,
} from "../ai-settings";
import {
  Button,
  ConfirmDialog,
  EmptyState,
  InlineAlert,
  Money,
  PageHeader,
  Spinner,
} from "../components";
import { renderChatText } from "./chat-render";
import { nextTurnId, recallChat, rememberChat } from "./chat-session";
import { ProposalCard } from "./proposals/ProposalCard";
import { parseProposalResult, parseToolError } from "./proposals/parse-result";
import { BusinessActionCard, type ActionStatus } from "./chat/BusinessActionCard";

const SETUP_NOTICE =
  "The assistant needs a local Ollama model. Open Settings → AI assistant to set it up.";
const INTERRUPTED_NOTICE = "The previous request was interrupted — ask again.";
const READONLY_NOTICE = "This chat isn't being saved (book is read-only).";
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

interface MessageView {
  key: string;
  role: "user" | "assistant";
  content: string;
  /** Persisted record id (assistant messages loaded from or reloaded after persistence). */
  recordId: number | null;
  figureCheckOk: boolean | null;
  unmatched: string[];
  toolCalls: ToolCallView[];
}

type Readiness =
  | { kind: "loading" }
  | { kind: "needs-setup" }
  | { kind: "ready"; settings: AiSettings; model: string };

interface PendingTurn {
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

/** The prepared action inside a successful `prepare_*` tool result JSON, or null. */
function parsePreparedAction(resultJson: string): PreparedBusinessAction | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) return null;
  const { action, summary } = parsed.data;
  if (!isRecord(action) || typeof action.kind !== "string" || !isRecord(summary)) return null;
  if (typeof summary.title !== "string" || !Array.isArray(summary.lines)) return null;
  return parsed.data as unknown as PreparedBusinessAction;
}

/** The persisted outcome message, or null when absent or malformed. */
function outcomeMessage(json: string | null): string | null {
  if (json === null) return null;
  const v = parseJson(json);
  return isRecord(v) && typeof v.message === "string" ? v.message : null;
}

/** The sentence appended to the model-visible tool result for a prepare call. */
function actionHistoryLine(prepared: PreparedBusinessAction, call: ToolCallView): string {
  const kind = prepared.action.kind;
  switch (call.actionStatus) {
    case "confirmed":
    case "failed": {
      const message = outcomeMessage(call.actionResultJson) ?? "outcome not recorded";
      return `[action ${kind}: ${call.actionStatus}; ${message}]`;
    }
    case "cancelled":
      return `[action ${kind}: cancelled; cancelled by the user]`;
    default:
      return `[action ${kind}: awaiting user confirmation]`;
  }
}

/** History as user → (tool messages) → assistant so earlier figures stay verifiable. */
function buildHistory(messages: MessageView[]): LlmMessage[] {
  const out: LlmMessage[] = [];
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.toolCalls) {
        const prepared =
          c.ok && c.name.startsWith("prepare_") ? parsePreparedAction(c.resultJson) : null;
        const resultJson =
          prepared === null ? c.resultJson : `${c.resultJson}\n${actionHistoryLine(prepared, c)}`;
        out.push(toolResultMessage(c.name, resultJson));
      }
    }
    out.push({ role: m.role, content: m.content });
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
    const primary = resolveAskModel(settings);
    if (primary !== null) {
      return capable.some((m) => m.name === primary)
        ? { kind: "ready", settings, model: primary }
        : { kind: "needs-setup" };
    }
    const recommended = recommendModel(await hardwareProfile(), installed).installedChoice;
    return recommended === null
      ? { kind: "needs-setup" }
      : { kind: "ready", settings, model: recommended };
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
  onOpenPage?: BusinessPageProps["onOpenPage"];
  onChange: (id: number, status: ActionStatus, resultJson: string | null) => void;
  onReload: () => Promise<void>;
}

function ActionCards({
  repos,
  calls,
  streaming,
  handlers,
}: {
  repos: Repositories;
  calls: ToolCallView[];
  streaming: boolean;
  handlers: ActionHandlers;
}) {
  return (
    <>
      {calls
        .filter((c) => c.name.startsWith("prepare_"))
        .map((call, i) => {
          const prepared = call.ok ? parsePreparedAction(call.resultJson) : null;
          if (prepared !== null) {
            return (
              <BusinessActionCard
                key={call.id ?? `live-${i}`}
                repos={repos}
                prepared={prepared}
                call={call}
                streaming={streaming}
                {...handlers}
              />
            );
          }
          const message = call.ok ? null : parseToolError(call.resultJson);
          return message === null ? null : (
            <InlineAlert key={i} tone="error">
              {message}
            </InlineAlert>
          );
        })}
    </>
  );
}

function AssistantMessage({
  repos,
  message,
  onOpenProposals,
  handlers,
}: {
  repos: Repositories;
  message: MessageView;
  onOpenProposals?: (changeSetId: number) => void;
  handlers: ActionHandlers;
}) {
  const ids = [...new Set(message.toolCalls.flatMap((c) => c.transactionIds))].sort(
    (a, b) => a - b,
  );
  const figureBad = message.figureCheckOk === false;
  return (
    <>
      <div className="chat-text">{renderChatText(message.content)}</div>
      {figureBad && (
        <InlineAlert tone="warning" className="chat-figure-warning">
          Some amounts in this answer did not come from your records
          {message.unmatched.length > 0 ? `: ${message.unmatched.join(", ")}` : "."}
        </InlineAlert>
      )}
      <ProposalCards calls={message.toolCalls} onOpenProposals={onOpenProposals} />
      <ActionCards repos={repos} calls={message.toolCalls} streaming={false} handlers={handlers} />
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
}: {
  repos: Repositories;
  onOpenProposals?: (changeSetId: number) => void;
  /** False while the page is kept alive but hidden: it must not grab focus. */
  active?: boolean;
  /** Navigate to another page (consumed by the chat action cards). */
  onOpenPage?: BusinessPageProps["onOpenPage"];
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
  const [businessEnabled, setBusinessEnabled] = useState(false);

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
      draft: input,
      inFlight: busy,
      turn: busy && turnRef.current !== null ? turnRef.current : undefined,
    });
  }, [repos, activeId, input, busy]);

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

  // Business tools are offered only while the book has at least one non-archived business.
  useEffect(() => {
    let cancelled = false;
    Promise.resolve()
      .then(() => listBusinesses(repos))
      .then((list) => {
        if (!cancelled) setBusinessEnabled(list.length > 0);
      })
      .catch(() => {
        if (!cancelled) setBusinessEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repos]);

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

  useEffect(() => {
    let cancelled = false;
    void loadAiSettings()
      .then((settings) => {
        if (!cancelled) setBaseUrl(settings.baseUrl);
        return resolveReadiness(settings);
      })
      .then((r) => {
        if (!cancelled) setReadiness(r);
      });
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

  async function openConversation(id: number): Promise<void> {
    const token = ++loadTokenRef.current;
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

  async function send(e?: FormEvent): Promise<void> {
    e?.preventDefault();
    const text = input.trim();
    if (readiness.kind !== "ready" || busy) return;
    if (text === "") {
      inputRef.current?.focus(); // empty submit: send stays enabled, so point at the field
      return;
    }
    const { settings, model } = readiness;
    const history = buildHistory(messages);
    const userView: MessageView = {
      key: `local-user-${Date.now()}`,
      role: "user",
      content: text,
      recordId: null,
      figureCheckOk: null,
      unmatched: [],
      toolCalls: [],
    };
    setMessages((m) => [...m, userView]);
    setInput("");
    const turn = nextTurnId();
    turnRef.current = turn;
    setBusy(true);
    setPending({ text: "", progress: [], actions: [] });
    setWarning(null);
    setError(null);
    setNotice(null);
    setStopped(false);
    activeRequestRef.current = null;

    const deps: AgentLoopDeps = {
      provider: createOllamaProvider(settings.baseUrl),
      tools: createAgentToolCatalog({
        sqlToolEnabled: settings.sqlToolEnabled,
        proposalsEnabled: true,
        businessEnabled,
      }),
      toolContext: {
        repos,
        today: formatLocalIsoDate(new Date()),
        sqlTool: settings.sqlToolEnabled ? createReadonlySqlPort() : null,
        conversationId: activeId,
      },
      chat: repos.chat,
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
          if (view.ok && view.name.startsWith("prepare_")) {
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
          conversationId: activeId,
          userText: text,
          model,
          numCtx: settings.numCtx,
          persist: true,
        },
        deps,
        onEvent,
        history,
      );
    } catch (err) {
      errorSeen = true;
      if (mountedRef.current) setError(errorText(err, "The assistant could not answer."));
    }
    const answer = finalAnswer as Extract<AgentEvent, { kind: "final" }>["answer"] | null;
    const conversationId = answer?.conversationId ?? activeId;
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
    if (conversationId !== null && (answer?.persisted ?? false)) {
      // Persisted: reload so the rows (and their tool calls) are the stored ones.
      const token = ++loadTokenRef.current;
      setActiveId(conversationId);
      try {
        const views = await toMessageViews(repos, await repos.chat.getMessages(conversationId));
        if (answer !== null && !answer.cancelled && !errorSeen) {
          const last = views[views.length - 1];
          if (last && last.role === "assistant") last.unmatched = answer.figureCheck.unmatched;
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
      };
      setMessages((m) => [...m, assistant]);
      if (conversationId !== null) setActiveId(conversationId);
    }
    if (answer?.cancelled) setStopped(true);
    setPending(null);
    setBusy(false);
    activeRequestRef.current = null;
    depsRef.current = null;
    await refreshConversations();
  }

  function stop(): void {
    const id = activeRequestRef.current;
    const deps = depsRef.current;
    if (id === null || deps === null) return;
    void cancelAgentTurn(deps, id);
  }

  const ready = readiness.kind === "ready";

  // The composer is disabled while a turn runs, which drops focus; hand it back when the turn ends.
  useEffect(() => {
    if (wasBusyRef.current && !busy && ready && active) inputRef.current?.focus();
    wasBusyRef.current = busy;
  }, [busy, ready, active]);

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
                  variant="ghost"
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
          {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
          {notice !== null && <InlineAlert tone="info">{notice}</InlineAlert>}
          <p className="ui-visually-hidden" role="status" aria-live="polite">
            {busy ? "The assistant is answering…" : ""}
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
                  businessEnabled
                    ? "For example “How much did I spend on groceries last year?”, “Create an invoice for Acme for Dec 1–15, 32 hours of API work”, or “Mark INV-2026-014 as paid today”."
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
                  calls={pending.actions}
                  streaming={true}
                  handlers={handlers}
                />
                {pending.text === "" && pending.progress.length === 0 && (
                  <p className="chat-muted">Thinking…</p>
                )}
              </article>
            )}
          </div>
          <form className="chat-form" onSubmit={(e) => void send(e)}>
            <textarea
              ref={inputRef}
              className="chat-input"
              aria-label="Your question"
              aria-describedby="chat-input-hint"
              placeholder={
                ready
                  ? "e.g. How much did I spend on groceries last year…"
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
              <Button type="submit" variant="primary" aria-label="Send" disabled={!ready}>
                Send
              </Button>
            )}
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
