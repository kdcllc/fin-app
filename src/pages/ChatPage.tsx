/**
 * "Ask" page: a chat list and a streaming chat with the local primary model through the core agent
 * loop. This file keeps the turn logic; the list, welcome, transcript and composer are in
 * `./chat/`. Model-authored text is untrusted and rendered through `renderChatText` (React
 * elements only). All data access goes through the core repositories.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { RotateCcw } from "lucide-react";
import { BUILT_IN_MODULES } from "../modules/built-in";
import { assistantForTool, assistants, installedOnly } from "../modules/registry";
import { useInstalledModules } from "../modules/use-installed-modules";
import { usePageAvailable } from "../modules/use-page-available";
import { isCorePageId } from "../shell/pages";
import type { AppModule, ModuleAssistant, OpenPage } from "../modules/types";
import {
  cancelAgentTurn,
  clarifyQuestion,
  createAgentToolCatalog,
  formatLocalIsoDate,
  isToolCapableLocalModel,
  recommendModel,
  runAgentTurn,
  isLedgerWriteRequest,
  LEDGER_TOOL_PREFIX,
  STATEMENT_SEARCH_PROMPT,
  createStatementSearchTools,
  type AgentEvent,
  type AgentLoopDeps,
  type AskAttachment,
  type ChatConversation,
  type ClarifyResult,
  type Repositories,
} from "../core";
import {
  createOllamaProvider,
  createReadonlySqlPort,
  hardwareProfile,
  llmListModels,
  llmStatus,
  createOllamaEmbedPort,
} from "../llm-bridge";
import {
  DEFAULT_AI_SETTINGS,
  loadAiSettings,
  resolveAskModel,
  resolveClarifyModel,
  resolveEmbedModel,
  type AiSettings,
} from "../ai-settings";
import { StatementCitationContext } from "./import-hub/statement-citation-context";
import { ASK_MAX_FILES, askFileName, pickAskFiles, readAskFile } from "../ask-files";
import { Button, ConfirmDialog, InlineAlert, PageHeader } from "../components";
import {
  HELP_PROMPT,
  HELP_TOOL_NAME,
  HelpLink,
  HelpTopicDialog,
  createHelpTools,
  type HelpTopicId,
} from "../help";
import type { ChatFile } from "./chat/AttachmentBar";
import { ChatComposer } from "./chat/ChatComposer";
import { ChatMessages, type ActionHandlers } from "./chat/ChatMessages";
import { ChatWelcome } from "./chat/ChatWelcome";
import { ClarifyCard } from "./chat/ClarifyCard";
import { ConversationList } from "./chat/ConversationList";
import {
  beforeLastQuestion,
  buildHistory,
  errorText,
  hasContent,
  hostOf,
  joinDraft,
  oneLine,
  toMessageViews,
  toolCallFromResult,
  toolCallFromRecord,
  userContent,
  withNotes,
  type ActionStatus,
  type AnswerNotes,
  type MessageView,
  type PendingTurn,
  type Question,
  type Readiness,
  type ToolCallView,
} from "./chat/chat-view";
import { forgetChat, nextTurnId, recallChat, rememberChat } from "./chat-session";

const SETUP_NOTICE =
  "The assistant needs a local Ollama model. Open Settings → AI assistant to set it up.";
const INTERRUPTED_NOTICE = "The previous request was interrupted — ask again.";
const READONLY_NOTICE = "This chat isn't being saved (book is read-only).";
const READING_REASON = "You can send when the attached files have been read.";
const VISION_REASON =
  "The current model cannot read images. Remove the marked files, or choose a model that reads images in Settings.";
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

/** Replaces the card of a module that is not installed by a short note; tools stay for history. */
function withRemovedNotes(
  modules: readonly AppModule[],
  installedIds: ReadonlySet<string>,
): AppModule[] {
  return modules.map((m) => {
    if (m.assistant === undefined || m.install === undefined || installedIds.has(m.id)) return m;
    const name = m.install.name;
    const NotInstalledCard = () => (
      <p className="chat-muted" role="status">
        {name} is not installed.
      </p>
    );
    return { ...m, assistant: { ...m.assistant, ActionCard: NotInstalledCard } };
  });
}

export function ChatPage({
  repos,
  onOpenProposals,
  active = true,
  onOpenPage,
  modules = BUILT_IN_MODULES,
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
  const [listOpen, setListOpen] = useState(false);
  // Changes only when the reader opens another chat or starts a new one: the transcript then
  // starts at its end. A first answer that gets a stored id does not move a reader who scrolled up.
  const [viewKey, setViewKey] = useState(0);
  // Counts sent questions; sending brings your own question into view.
  const [sendTick, setSendTick] = useState(0);
  const [helpTopicId, setHelpTopicId] = useState<HelpTopicId | null>(null);
  const listId = useId();
  const isPageAvailable = usePageAvailable(repos, isCorePageId, modules);
  // Tools, prompts and live cards come from installed modules only. Saved history of a module
  // that is not installed still renders: its text stays and its action card becomes a note.
  const { installedIds } = useInstalledModules(repos, modules);
  const citationLookup = useMemo(
    () => ({ get: (id: number) => repos.statementLibrary.get(id) }),
    [repos],
  );
  const installedModules = useMemo(
    () => installedOnly(modules, installedIds),
    [modules, installedIds],
  );
  const displayModules = useMemo(
    () => withRemovedNotes(modules, installedIds),
    [modules, installedIds],
  );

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
  const logRef = useRef<HTMLDivElement | null>(null);
  const newChatRef = useRef<HTMLButtonElement | null>(null);
  const chatsButtonRef = useRef<HTMLButtonElement | null>(null);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const wantFocusRef = useRef<string | null>(null);
  const [focusTick, setFocusTick] = useState(0);

  /** Ask for focus once the page has rendered: the control may only exist or be enabled then. */
  function requestFocus(want: string): void {
    wantFocusRef.current = want;
    setFocusTick((n) => n + 1);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // A closed Ask page stops its turn: nobody is watching it, and it must not keep running
      // beside the turn of a page opened later.
      clarifyAbortRef.current?.abort();
      const id = activeRequestRef.current;
      const deps = depsRef.current;
      if (id !== null && deps !== null) void cancelAgentTurn(deps, id);
    };
  }, []);

  // The remembered draft and chat belong to one book: when the page is handed another book's
  // repositories, what it holds is dropped instead of being filed under the new book.
  const memoryReposRef = useRef(repos);

  // Remember the conversation, draft and whether a turn is running (read when the tab reopens).
  useEffect(() => {
    if (memoryReposRef.current !== repos) {
      memoryReposRef.current = repos;
      forgetChat();
      return;
    }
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
    const all = assistants(installedModules);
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
  }, [repos, installedModules]);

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
    setViewKey((k) => k + 1);
    if (listOpen) {
      setListOpen(false);
      requestFocus("composer");
    }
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
    setListOpen(false);
    requestFocus("composer");
    loadTokenRef.current += 1;
    dropFiles();
    closeCard();
    setRetry(null);
    setActiveId(null);
    setViewKey((k) => k + 1);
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
    else requestFocus("newChat");
    await refreshConversations();
  }

  /** Save a new title; false (or a throw) keeps the old one. */
  async function renameChat(id: number, title: string): Promise<boolean> {
    const saved = await repos.chat.renameConversation(id, title);
    if (saved) await refreshConversations();
    return saved;
  }

  function fillExample(text: string): void {
    setInput(text);
    requestFocus("composer");
  }

  function openHelpTopic(topic: HelpTopicId): void {
    setHelpTopicId(topic);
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
    setSendTick((n) => n + 1);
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
    setInput(""); // a choice answers the card: text typed beside it is not part of the question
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

    // The ledger write tools use much of the context window: offer them only to a write request.
    const embedModel = resolveEmbedModel(settings);
    const offerLedgerTools = isLedgerWriteRequest(question.text, before);
    const deps: AgentLoopDeps = {
      provider: createOllamaProvider(settings.baseUrl),
      tools: createAgentToolCatalog({
        sqlToolEnabled: settings.sqlToolEnabled,
        proposalsEnabled: true,
        moduleTools: [
          ...available
            .filter((a) => offerLedgerTools || a.toolPrefix !== LEDGER_TOOL_PREFIX)
            .flatMap((a) => a.createTools()),
          ...createHelpTools(),
          ...(embedModel !== null
            ? createStatementSearchTools({
                embed: createOllamaEmbedPort(settings.baseUrl),
                model: embedModel,
              })
            : []),
        ],
      }),
      toolContext: {
        repos,
        today: formatLocalIsoDate(new Date()),
        sqlTool: settings.sqlToolEnabled ? createReadonlySqlPort() : null,
        conversationId: question.conversationId,
      },
      chat: repos.chat,
      actionTools: available.map((a) => ({ prefix: a.toolPrefix, prompt: a.prompt })),
      toolPrompts: [
        { tool: HELP_TOOL_NAME, prompt: HELP_PROMPT },
        ...(embedModel !== null
          ? [{ tool: "search_statements", prompt: STATEMENT_SEARCH_PROMPT }]
          : []),
      ],
      newRequestId: () => {
        const id = crypto.randomUUID();
        activeRequestRef.current = id;
        // The page closed before this request started: cancel it at once.
        if (!mountedRef.current) void cancelAgentTurn(deps, id);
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
          if (view.ok && assistantForTool(installedModules, view.name) !== null) {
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
        buildHistory(before, displayModules),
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

  // Hand the focus to a control once the page has rendered it (never leave it on `body`).
  useEffect(() => {
    const want = wantFocusRef.current;
    if (want === null || !active) return;
    wantFocusRef.current = null;
    const composer = inputRef.current;
    const fallback = composer !== null && !composer.disabled ? composer : logRef.current;
    let target: HTMLElement | null | undefined = fallback;
    if (want === "newChat") target = newChatRef.current?.disabled ? fallback : newChatRef.current;
    else if (want === "chats") target = chatsButtonRef.current;
    else if (want === "composer-if-lost") {
      const here = document.activeElement;
      if (here !== null && here !== document.body) return;
    } else if (want.startsWith("menu:")) {
      target =
        sidebarRef.current?.querySelector<HTMLElement>(
          `[data-conversation-id="${want.slice(5)}"] .ui-overflow__trigger`,
        ) ?? newChatRef.current;
    }
    (target ?? fallback)?.focus();
  }, [focusTick, active]);

  // A click outside the open chat list closes it.
  useEffect(() => {
    if (!listOpen) return;
    function onPointerDown(e: MouseEvent): void {
      const target = e.target as Element;
      if (target.closest("dialog")) return;
      if (sidebarRef.current?.contains(target) || chatsButtonRef.current?.contains(target)) return;
      setListOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [listOpen]);

  function closeHelp(): void {
    setHelpTopicId(null);
    // The dialog gives focus back to what opened it; when that is gone, use the composer.
    requestFocus("composer-if-lost");
  }

  const showWelcome = messages.length === 0 && pending === null;
  const welcome = (
    <ChatWelcome
      state={readiness.kind}
      available={available}
      onExample={fillExample}
      onHelpTopic={openHelpTopic}
      onAllTopics={onOpenPage ? () => onOpenPage("help") : undefined}
      onOpenSettings={onOpenPage ? () => onOpenPage("settings", { settingsTab: "ai" }) : undefined}
      setupNotice={SETUP_NOTICE}
    />
  );

  return (
    <StatementCitationContext.Provider value={citationLookup}>
      <section className="page chat-page">
        <PageHeader
          title="Ask"
          actions={
            <>
              <span className="chat-badge" title="Questions are answered on this computer only">
                Local · {badgeModel} · {badgeHost}
              </span>
              <Button
                ref={chatsButtonRef}
                className="chat-chats-toggle"
                aria-expanded={listOpen}
                aria-controls={listId}
                onClick={() => setListOpen((o) => !o)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && listOpen) setListOpen(false);
                }}
              >
                Chats
              </Button>
              <HelpLink
                topic="ask"
                onOpenPage={onOpenPage ? (id) => onOpenPage(id) : undefined}
                isPageAvailable={isPageAvailable}
              />
            </>
          }
        />
        <div className="chat-layout">
          <aside
            id={listId}
            ref={sidebarRef}
            className={listOpen ? "chat-sidebar chat-sidebar-open" : "chat-sidebar"}
            aria-label="Conversations"
            onKeyDown={(e) => {
              if (e.key === "Escape" && listOpen) {
                e.preventDefault();
                setListOpen(false);
                requestFocus("chats");
              }
            }}
          >
            <ConversationList
              conversations={conversations}
              activeId={activeId}
              busy={busy}
              notice={listNotice}
              newChatRef={newChatRef}
              onNew={newChat}
              onOpen={(id) => void openConversation(id)}
              onRename={renameChat}
              onDelete={setConfirmDeleteId}
            />
          </aside>
          <div className="chat-main">
            <div className="chat-notices">
              <div className="chat-inner">
                {readiness.kind === "needs-setup" && !showWelcome && (
                  <InlineAlert tone="info">{SETUP_NOTICE}</InlineAlert>
                )}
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
              </div>
            </div>
            <ChatMessages
              repos={repos}
              modules={displayModules}
              messages={messages}
              pending={pending}
              welcome={showWelcome ? welcome : null}
              chatKey={String(viewKey)}
              resumeKey={sendTick}
              handlers={handlers}
              onOpenProposals={onOpenProposals}
              onOpenHelp={openHelpTopic}
              logRef={logRef}
              footer={
                canRetry && (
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
                )
              }
            />
            <div className="chat-dock">
              <div className="chat-inner">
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
                <ChatComposer
                  value={input}
                  onChange={setInput}
                  inputRef={inputRef}
                  ready={ready}
                  busy={busy}
                  held={held}
                  heldReason={heldReason}
                  reasonId={sendReasonId}
                  cardOpen={cardOpen}
                  files={files}
                  unreadable={unreadable}
                  fileNotice={fileNotice}
                  onAttach={() => {
                    if (readiness.kind === "ready") {
                      void attachFiles(readiness.capabilities.includes("vision"));
                    }
                  }}
                  onRemoveFile={(id) => updateFiles((list) => list.filter((f) => f.id !== id))}
                  onSend={(e) => void send(e)}
                  onStop={stop}
                />
              </div>
            </div>
          </div>
        </div>
        {helpTopicId !== null && (
          <HelpTopicDialog
            topic={helpTopicId}
            onClose={closeHelp}
            onOpenPage={onOpenPage ? (id) => onOpenPage(id) : undefined}
            isPageAvailable={isPageAvailable}
          />
        )}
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
          onCancel={() => {
            if (deleteTarget !== null) requestFocus(`menu:${deleteTarget.id}`);
            setConfirmDeleteId(null);
          }}
        />
      </section>
    </StatementCitationContext.Provider>
  );
}
