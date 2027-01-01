/** Replies page: check the mailbox for broker replies, read them sorted, open a safe link. */
import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useRef, useState } from "react";
import { loadAiSettings, resolveAskModel } from "../../ai-settings";
import { Button, Card, ConfirmDialog, EmptyState, InlineAlert, PageHeader } from "../../components";
import {
  activeCatalog,
  checkReplies,
  MAX_MODEL_REPLIES,
  type CheckReport,
  type PrivacyMember,
  type PrivacyReply,
  type ReplyModel,
} from "../../core";
import { createOllamaProvider, llmStatus } from "../../llm-bridge";
import { outlookListMessages, toOutlookError } from "../../outlook";
import type { ModulePageProps } from "../types";
import { DataBrokersOutlook } from "./DataBrokersOutlook";
import type { ModuleOutlookState } from "./module-outlook";
import {
  CATEGORY_LABELS,
  DECIDED_BY_LABELS,
  dateText,
  errorText,
  useActiveCatalog,
} from "./labels";

/** Why replies are sorted without a model: none is set, or one is set but Ollama is not there. */
type ModelState = "ready" | "none" | "unreachable";

/**
 * The sorting model from AI settings; null (rules only) when none is set or Ollama cannot be
 * reached. The reachability check keeps a dead server from costing a 30 s timeout per reply.
 */
async function replyModel(): Promise<{ model: ReplyModel; state: ModelState }> {
  let settings;
  let name;
  try {
    settings = await loadAiSettings();
    name = resolveAskModel(settings);
  } catch {
    return { model: null, state: "none" };
  }
  if (name === null) return { model: null, state: "none" };
  try {
    if (!(await llmStatus(settings.baseUrl)).reachable)
      return { model: null, state: "unreachable" };
  } catch {
    return { model: null, state: "unreachable" };
  }
  return {
    model: { provider: createOllamaProvider(settings.baseUrl), model: name },
    state: "ready",
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function RepliesPage({ repos, onOpenPage }: ModulePageProps) {
  useActiveCatalog(repos);
  const [replies, setReplies] = useState<PrivacyReply[]>([]);
  const [members, setMembers] = useState<PrivacyMember[]>([]);
  const [letterOwner, setLetterOwner] = useState<Map<number, { member: number; broker: string }>>(
    new Map(),
  );
  const [outlook, setOutlook] = useState<ModuleOutlookState | null>(null);
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<CheckReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsReadSignIn, setNeedsReadSignIn] = useState(false);
  const [modelState, setModelState] = useState<ModelState>("ready");
  const [linkToOpen, setLinkToOpen] = useState<string | null>(null);
  const startedRef = useRef(false);
  const connectionRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [r, m, letters] = await Promise.all([
        repos.privacyReplies.list(),
        repos.privacyMembers.list(),
        repos.privacyLetters.list(),
      ]);
      setReplies(r);
      setMembers(m);
      setLetterOwner(
        new Map(letters.map((l) => [l.id, { member: l.member_id, broker: l.broker_id }])),
      );
    } catch (e) {
      setError(errorText(e));
    }
  }, [repos]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  /** Business settings on its Email tab (where the client ID is set), for the default business. */
  async function openBusinessEmailSettings() {
    const businessId = await repos.businesses
      .getDefaultBusiness()
      .then((business) => business?.id ?? null)
      .catch(() => null);
    if (businessId === null) onOpenPage("business-settings");
    else onOpenPage("business-settings", { businessId, businessTab: "email" });
  }

  const connection = outlook?.connection ?? null;
  const clientId = outlook?.clientId ?? null;

  const runCheck = useCallback(
    async (id: string, conn: string) => {
      setChecking(true);
      setError(null);
      try {
        const { model, state } = await replyModel();
        setModelState(state);
        const r = await checkReplies(
          repos,
          (opts) => outlookListMessages(id, conn, opts),
          model,
          new Date(),
        );
        setReport(r);
        setNeedsReadSignIn(false);
      } catch (e) {
        if (e instanceof Error && e.message === "already_checking") {
          setError(errorText(e));
        } else {
          const err = toOutlookError(e);
          if (err.code === "needs_read_permission") setNeedsReadSignIn(true);
          else setError(errorText(e instanceof Error && !("code" in e) ? e : err));
        }
      } finally {
        setChecking(false);
        await load();
      }
    },
    [repos, load],
  );

  // One check when the page opens and the account is known; nothing runs afterwards.
  useEffect(() => {
    if (startedRef.current || outlook === null) return;
    if (clientId === null || connection === null) return;
    startedRef.current = true;
    const conn = connection.connectionId;
    void Promise.resolve().then(() => runCheck(clientId, conn));
  }, [outlook, clientId, connection, runCheck]);

  function onOutlookState(next: ModuleOutlookState) {
    const id = next.connection?.connectionId ?? null;
    if (connectionRef.current !== null && id !== connectionRef.current) setNeedsReadSignIn(false);
    connectionRef.current = id;
    setOutlook(next);
  }

  async function markHandled(id: number) {
    try {
      await repos.privacyReplies.markHandled(id, new Date().toISOString());
    } catch (e) {
      setError(errorText(e));
    }
    await load();
  }

  async function confirmDone(r: PrivacyReply) {
    setError(null);
    try {
      const now = new Date().toISOString();
      // One transaction: the letter closes and the reply is handled together, or neither.
      await repos.withTransaction(async (tx) => {
        if (r.letter_id !== null) await tx.privacyLetters.close(r.letter_id, now);
        await tx.privacyReplies.markHandled(r.id, now);
      });
    } catch (e) {
      setError(errorText(e));
    }
    await load();
  }

  async function openLink() {
    const url = linkToOpen;
    setLinkToOpen(null);
    if (url === null) return;
    try {
      await openUrl(url);
    } catch (e) {
      setError(errorText(e));
    }
  }

  const brokerName = (id: string | null) =>
    id === null ? "Unknown broker" : (activeCatalog().find((b) => b.id === id)?.name ?? id);
  const memberName = (id: number) => members.find((m) => m.id === id)?.full_name ?? "Member";
  const labelFor = (r: PrivacyReply) => {
    const owner = r.letter_id === null ? undefined : letterOwner.get(r.letter_id);
    return owner === undefined
      ? brokerName(r.broker_id)
      : `${memberName(owner.member)} / ${brokerName(owner.broker)}`;
  };

  const modelFailed =
    report !== null && report.modelCalls > 0 && report.modelFailed === report.modelCalls;
  const open = replies.filter((r) => r.handled_at === null);
  const handled = replies.filter((r) => r.handled_at !== null);
  const matched = open.filter((r) => r.letter_id !== null);
  const unmatched = open.filter((r) => r.letter_id === null);

  const row = (r: PrivacyReply, canHandle: boolean) => {
    // Any open reply matched to a letter can be confirmed by the owner. Only the rules close a
    // letter by themselves; a model verdict is just a hint.
    const canConfirm = canHandle && r.letter_id !== null;
    const modelDone = r.decided_by === "model" && r.category === "done" && canConfirm;
    return (
      <li key={r.id} className="data-brokers-reply">
        <div>
          <strong>{CATEGORY_LABELS[r.category]}</strong> · {labelFor(r)} · {dateText(r.received_at)}
        </div>
        <div>
          From {r.sender} · {DECIDED_BY_LABELS[r.decided_by]}
          {r.folder === "junk" ? " · Found in Junk" : ""}
          {modelDone ? " · Model suggests done" : ""}
        </div>
        <div>{r.subject}</div>
        {r.excerpt !== "" && <pre className="data-brokers-body">{r.excerpt}</pre>}
        <div className="data-brokers-actions">
          {r.link_url !== null && (
            <Button variant="secondary" onClick={() => setLinkToOpen(r.link_url)}>
              {`Open confirmation link (${hostOf(r.link_url)})`}
            </Button>
          )}
          {canConfirm && (
            <Button
              variant="secondary"
              aria-label={`Confirm done: ${labelFor(r)}, ${dateText(r.received_at)}`}
              onClick={() => void confirmDone(r)}
            >
              Confirm done
            </Button>
          )}
          {canHandle && (
            <Button
              variant="secondary"
              aria-label={`Mark handled: ${labelFor(r)}, ${dateText(r.received_at)}`}
              onClick={() => void markHandled(r.id)}
            >
              Mark handled
            </Button>
          )}
        </div>
      </li>
    );
  };

  return (
    <section className="page data-brokers-page">
      <PageHeader
        title="Replies"
        subtitle="Replies from data brokers, read from your Outlook account."
        actions={
          <Button
            onClick={() => {
              if (clientId !== null && connection !== null) {
                void runCheck(clientId, connection.connectionId);
              }
            }}
            disabled={checking || clientId === null || connection === null}
          >
            {checking ? "Checking…" : "Check replies"}
          </Button>
        }
      />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {/* One message, one action: with no client ID the banner carries both and the card stays
          out of the way; with a client ID but no account the card below has the Connect button. */}
      {outlook !== null && clientId === null && (
        <InlineAlert tone="warning">
          No Outlook account is connected, so replies cannot be checked. Set the application
          (client) ID in Business settings, Email tab, then connect.{" "}
          <Button onClick={() => void openBusinessEmailSettings()}>Open Business settings</Button>
        </InlineAlert>
      )}
      {modelState === "unreachable" && (
        <InlineAlert tone="info">
          Sorting with rules only — the local model is not reachable. Unsorted replies are marked
          “Needs review”. Check that Ollama is running, or choose another model in Settings → AI
          assistant → Ask model.
        </InlineAlert>
      )}
      {(modelState === "none" || (modelState === "ready" && modelFailed)) && (
        <InlineAlert tone="info">
          {modelState === "none"
            ? "No local model is set, so replies are sorted by rules only."
            : "The local model did not answer, so replies are sorted by rules only."}{" "}
          Unsorted replies are marked “Needs review”. Choose a model in Settings → AI assistant →
          Ask model.
        </InlineAlert>
      )}
      {report !== null && report.modelBudgetSpent && (
        <InlineAlert tone="info">
          The local model&apos;s time ran out during this check, so the rest of the replies were
          sorted by rules only. Unsorted replies are marked “Needs review”.
        </InlineAlert>
      )}
      {report !== null && report.modelCapped > 0 && (
        <InlineAlert tone="info">
          {`The local model sorted the first ${MAX_MODEL_REPLIES} replies. ${report.modelCapped} ${
            report.modelCapped === 1 ? "was" : "were"
          } left as “Needs review”.`}
        </InlineAlert>
      )}
      {report !== null && (
        <InlineAlert tone="success">
          {`${report.added} new, ${report.needsReview} need review.`}
          {report.truncated > 0 ? " Some mail was too long to read fully." : ""}
          {report.more ? " More mail is waiting; check again to read it." : ""}
        </InlineAlert>
      )}
      <DataBrokersOutlook
        onState={onOutlookState}
        needsReadSignIn={needsReadSignIn}
        setupInBanner
      />
      {replies.length === 0 && (
        <EmptyState title="No replies yet" description="Replies from brokers appear here." />
      )}
      {matched.length > 0 && (
        <Card title="Replies">
          <ul className="data-brokers-list">{matched.map((r) => row(r, true))}</ul>
        </Card>
      )}
      {unmatched.length > 0 && (
        <Card title="Not matched to a letter">
          <ul className="data-brokers-list">{unmatched.map((r) => row(r, true))}</ul>
        </Card>
      )}
      {handled.length > 0 && (
        <details>
          <summary>{`Handled (${handled.length})`}</summary>
          <ul className="data-brokers-list">{handled.map((r) => row(r, false))}</ul>
        </details>
      )}
      <ConfirmDialog
        open={linkToOpen !== null}
        title="Open confirmation link"
        message={`This opens ${linkToOpen === null ? "" : hostOf(linkToOpen)} in your browser. Only continue if you expect this message.`}
        confirmLabel="Open link"
        onConfirm={() => void openLink()}
        onCancel={() => setLinkToOpen(null)}
      />
    </section>
  );
}
