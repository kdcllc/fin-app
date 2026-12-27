/**
 * Letters page: the next letters grouped by person (a person with nothing queued today gets a
 * sample letter, marked as a preview), Send through Outlook, and what went out.
 */
import { useCallback, useEffect, useState } from "react";
import { useBookReadOnly } from "../../book-access";
import {
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  InlineAlert,
  PageHeader,
  TestSendControl,
  testSendErrorText,
} from "../../components";
import {
  activeCatalog,
  composeReminder,
  dueFollowups,
  emailBrokersOn,
  isLikelyCloudSyncedPath,
  isSending,
  localDay,
  nextLetters,
  previewLetters,
  retryableLetters,
  sendFollowups,
  sendLetterAgain,
  sendNextLetters,
  sendTestLetter,
  type DueFollowup,
  type LetterPreview,
  type NextLetters,
  type PrivacyLetter,
  type PrivacyMember,
  type RetryableLetter,
  type RetryableLetters,
  type Repositories,
  type SendLetter,
} from "../../core";
import { outlookSend } from "../../outlook";
import { loadSettings } from "../../settings";
import type { ModulePageProps } from "../types";
import { DataBrokersOutlook } from "./DataBrokersOutlook";
import { reconnectModuleOutlook, type ModuleOutlookState } from "./module-outlook";
import { codeText, dateText, errorText, useActiveCatalog } from "./labels";

const BASIS_LABELS = {
  ccpa: "California law (CCPA)",
  state_privacy_law: "State privacy law",
  voluntary: "Voluntary request",
} as const;

/** The subject and body of a "Not sent" row as they would be written now; null when it cannot be. */
async function rewrite(
  repos: Repositories,
  row: PrivacyLetter,
): Promise<{ subject: string; body: string } | null> {
  if (row.kind === "reminder") {
    const direct = (await repos.privacyLetters.list()).find(
      (r) => r.kind === "direct" && r.member_id === row.member_id && r.broker_id === row.broker_id,
    );
    return direct === undefined ? null : composeReminder(repos, direct, new Date());
  }
  const [preview] = await previewLetters(repos, {
    memberId: row.member_id,
    brokerId: row.broker_id,
    now: new Date(),
  });
  return preview?.subject != null && preview.body != null
    ? { subject: preview.subject, body: preview.body }
    : null;
}

const LETTER_GONE_TEXT = "That letter can no longer be written from the book.";

/** A "Not sent" row whose letter cannot be written again (the person or broker is off or gone). */
class LetterGoneError extends Error {}

type Confirm = { kind: "batch" } | { kind: "followups" } | { kind: "again"; row: RetryableLetter };

export function LettersPage({ repos, onOpenPage }: ModulePageProps) {
  useActiveCatalog(repos);
  const readOnly = useBookReadOnly();
  const [queue, setQueue] = useState<NextLetters | null>(null);
  const [members, setMembers] = useState<PrivacyMember[]>([]);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [retry, setRetry] = useState<RetryableLetters>({ failed: [], staleQueued: [] });
  const [due, setDue] = useState<DueFollowup[]>([]);
  const [sentRows, setSentRows] = useState<PrivacyLetter[]>([]);
  const [samples, setSamples] = useState<LetterPreview[]>([]);
  const [outlook, setOutlook] = useState<ModuleOutlookState>({ clientId: null, connection: null });
  const [outlookRev, setOutlookRev] = useState(0);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cloudSynced, setCloudSynced] = useState(false);

  useEffect(() => {
    let live = true;
    void loadSettings()
      .then((app) => {
        if (live) setCloudSynced(app.bookPath ? isLikelyCloudSyncedPath(app.bookPath) : false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const reload = useCallback(async () => {
    try {
      const now = new Date();
      const [q, m, s, r, all, d] = await Promise.all([
        nextLetters(repos, now),
        repos.privacyMembers.list(),
        repos.privacySettings.get(),
        retryableLetters(repos, isSending()),
        repos.privacyLetters.list(),
        dueFollowups(repos, now),
      ]);
      const sent = await repos.privacyLetters.sentCountOn(localDay(now));
      const firstBroker = emailBrokersOn(s)[0];
      const previews =
        firstBroker === undefined || s.residence_state === null
          ? []
          : await previewLetters(repos, { now, brokerId: firstBroker.id });
      setQueue(q);
      setMembers(m);
      setRemaining(Math.max(0, s.daily_cap - sent));
      setRetry(r);
      setDue(d);
      setSentRows(all.filter((l) => l.state === "sent"));
      setSamples(previews);
    } catch (e) {
      setError(errorText(e));
    }
  }, [repos]);

  useEffect(() => {
    void Promise.resolve().then(reload);
  }, [reload]);

  const brokerName = (id: string) => activeCatalog().find((b) => b.id === id)?.name ?? id;
  const memberName = (id: number) => members.find((m) => m.id === id)?.full_name ?? "Member";

  const connection = outlook.connection;
  const canSend = connection !== null && outlook.clientId !== null && !readOnly && !sending;
  const mailer = (): SendLetter | null => {
    if (connection === null || outlook.clientId === null) return null;
    const clientId = outlook.clientId;
    return (message) => outlookSend(clientId, connection.connectionId, message);
  };

  /** "Connect again" for a test send whose sign-in expired; the page then uses the new account. */
  const connectAgain = async () => {
    setOutlook(await reconnectModuleOutlook());
    // The account card reloads its own copy of the connection too.
    setOutlookRev((n) => n + 1);
  };

  /**
   * "Send to me" for a "Not sent" row: the letter is written again from the book when the button
   * is pressed (the row keeps no text), then sent as a test. The row and the queue stay as they are.
   */
  const notSentTestControl = (row: RetryableLetter, context: string) => {
    const send = mailer();
    return (
      <TestSendControl
        defaultAddress={connection === null ? "" : (connection.sendAs ?? connection.address)}
        send={async (to) => {
          if (send === null) throw new Error("No Outlook account is connected.");
          const letter = await rewrite(repos, row.letter);
          if (letter === null) throw new LetterGoneError();
          await sendTestLetter(send, letter, to);
        }}
        errorText={(e) => (e instanceof LetterGoneError ? LETTER_GONE_TEXT : testSendErrorText(e))}
        onConnectAgain={connectAgain}
        disabled={sending}
        disabledReason={send === null ? "Connect an Outlook account above to send a test." : null}
        context={context}
      />
    );
  };

  /** "Send to me" for one letter: a test copy to the chosen address; the queue and the counts stay as they are. */
  const testControl = (letter: { subject: string; body: string }, context: string) => {
    const send = mailer();
    return (
      <TestSendControl
        defaultAddress={connection === null ? "" : (connection.sendAs ?? connection.address)}
        send={(to) =>
          send === null
            ? Promise.reject(new Error("No Outlook account is connected."))
            : sendTestLetter(send, letter, to)
        }
        errorText={testSendErrorText}
        onConnectAgain={connectAgain}
        disabled={sending}
        disabledReason={send === null ? "Connect an Outlook account above to send a test." : null}
        context={context}
      />
    );
  };

  async function doConfirmed() {
    const what = confirm;
    const send = mailer();
    setConfirm(null);
    if (what === null || send === null || sending) return;
    setSending(true);
    setError(null);
    setNotice(null);
    try {
      if (what.kind === "batch" || what.kind === "followups") {
        const follow = what.kind === "followups";
        const r = follow ? await sendFollowups(repos, send) : await sendNextLetters(repos, send);
        const noun = follow ? "follow-up" : "letter";
        const reasons = [...new Set(r.codes.map((c) => codeText(c)))].join(" ");
        setNotice(
          `Sent ${r.sent} ${noun}${r.sent === 1 ? "" : "s"}` +
            (r.failed > 0 ? `; ${r.failed} failed. ${reasons}` : "") +
            (r.stoppedAtCap ? "; stopped at today's limit." : "."),
        );
      } else {
        const r = await sendLetterAgain(repos, what.row.letter, send);
        setNotice(
          r.outcome === "sent"
            ? "The letter was sent."
            : r.outcome === "failed"
              ? `The letter failed again. ${codeText(r.code)}`
              : r.outcome === "cap"
                ? "Today's limit is reached."
                : "That letter can no longer be sent.",
        );
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
      await reload();
    }
  }

  const recipients = [...new Set((queue?.letters ?? []).map((l) => l.recipient))];
  const room = remaining ?? 0;
  const dueNow = due.slice(0, room);
  const waiting = due.length - dueNow.length;
  const followRecipients = [...new Set(dueNow.map((d) => d.reminder.recipient))];
  const again = confirm?.kind === "again" ? confirm.row : null;

  return (
    <section className="page data-brokers-page">
      <PageHeader
        title="Letters"
        subtitle={remaining === null ? undefined : `${remaining} letters left to send today.`}
        actions={
          <Button
            onClick={() => setConfirm({ kind: "batch" })}
            disabled={!canSend || (queue?.letters.length ?? 0) === 0}
          >
            {sending ? "Sending…" : "Send"}
          </Button>
        }
      />
      {cloudSynced && (
        <InlineAlert tone="warning">
          This book is in a folder that looks cloud-synced. If another synced copy of this book is
          open on another computer, it may also send letters, and a broker could get the same letter
          twice. Send from one copy only.
        </InlineAlert>
      )}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {notice !== null && <InlineAlert tone="success">{notice}</InlineAlert>}
      <DataBrokersOutlook key={outlookRev} readOnly={readOnly} onState={setOutlook} />
      {queue?.needsResidenceState === true && (
        <InlineAlert tone="warning">
          Set your state of residence before letters can be written.{" "}
          <Button onClick={() => onOpenPage("data-brokers-settings")}>Open Privacy settings</Button>
        </InlineAlert>
      )}
      {queue !== null && !queue.needsResidenceState && queue.letters.length === 0 && (
        <EmptyState title="No letters to send" description="Every person and broker is covered." />
      )}
      {queue !== null &&
        !queue.needsResidenceState &&
        members
          .filter((m) => m.consent !== "none")
          .map((m) => {
            const mine = queue.letters.filter((l) => l.member_id === m.id);
            const sample = samples.find((p) => p.member_id === m.id);
            return (
              <Card key={m.id} title={m.full_name}>
                <section aria-label={`Letters for ${m.full_name}`}>
                  {mine.map((l) => (
                    <div key={`${l.member_id}:${l.broker_id}`} className="data-brokers-letter-item">
                      <h3>{`${m.full_name} to ${brokerName(l.broker_id)}`}</h3>
                      <dl className="data-brokers-letter">
                        <dt>Recipient</dt>
                        <dd>{l.recipient}</dd>
                        <dt>Legal basis</dt>
                        <dd>{BASIS_LABELS[l.legal_basis]}</dd>
                        <dt>Subject</dt>
                        <dd>{l.subject}</dd>
                      </dl>
                      <pre className="data-brokers-body">{l.body}</pre>
                      {testControl(l, `${m.full_name} to ${brokerName(l.broker_id)}`)}
                    </div>
                  ))}
                  {mine.length === 0 && (
                    <div className="data-brokers-letter-item data-brokers-letter-item--sample">
                      <p className="data-brokers-sample-note">
                        {sample?.broker_name != null
                          ? `Preview only, not queued today: a sample letter to ${sample.broker_name}.`
                          : "Preview only, not queued today."}
                      </p>
                      {sample?.reason != null && sample.status !== "letter" && (
                        <p className="ui-field__hint">{sample.reason}</p>
                      )}
                      {sample?.subject != null && (
                        <dl className="data-brokers-letter">
                          <dt>Subject</dt>
                          <dd>{sample.subject}</dd>
                        </dl>
                      )}
                      {sample?.body != null && (
                        <pre className="data-brokers-body">{sample.body}</pre>
                      )}
                      {sample?.subject != null &&
                        sample.body != null &&
                        testControl(
                          { subject: sample.subject, body: sample.body },
                          `sample letter for ${m.full_name}`,
                        )}
                    </div>
                  )}
                </section>
              </Card>
            );
          })}
      {due.length > 0 && (
        <Card title="Follow-ups due">
          <p>
            These letters are past their answer date with no closing reply. A follow-up is sent only
            after you confirm.{" "}
            {waiting > 0
              ? `${dueNow.length} can go today; ${waiting} wait${waiting === 1 ? "s" : ""} for tomorrow.`
              : `${dueNow.length} can go today.`}
          </p>
          <Button
            onClick={() => setConfirm({ kind: "followups" })}
            disabled={!canSend || dueNow.length === 0}
          >
            Send follow-ups
          </Button>
          {due.map((d) => (
            <div key={d.direct.id}>
              <h3>
                {memberName(d.reminder.member_id)} to {brokerName(d.reminder.broker_id)}
              </h3>
              <dl className="data-brokers-letter">
                <dt>Recipient</dt>
                <dd>{d.reminder.recipient}</dd>
                <dt>Subject</dt>
                <dd>{d.reminder.subject}</dd>
              </dl>
              <pre className="data-brokers-body">{d.reminder.body}</pre>
              {testControl(
                d.reminder,
                `follow-up from ${memberName(d.reminder.member_id)} to ${brokerName(d.reminder.broker_id)}`,
              )}
            </div>
          ))}
        </Card>
      )}
      {[...retry.failed, ...retry.staleQueued].length > 0 && (
        <Card title="Not sent">
          <p>
            These letters were not sent by Send. Each one is sent again only when you choose it.
          </p>
          <ul className="data-brokers-list">
            {[...retry.failed, ...retry.staleQueued].map((r) => (
              <li key={`${r.kind}-${r.letter.id}`} className="data-brokers-notsent">
                <strong>{r.kind === "reminder" ? "Follow-up" : "Letter"}</strong>:{" "}
                {memberName(r.letter.member_id)} to {brokerName(r.letter.broker_id)}:{" "}
                {r.letter.state === "queued" ? "interrupted" : `failed. ${codeText(r.error_code)}`}{" "}
                <Button
                  variant="secondary"
                  onClick={() => setConfirm({ kind: "again", row: r })}
                  disabled={!canSend}
                >
                  {`Send again: ${memberName(r.letter.member_id)} to ${brokerName(r.letter.broker_id)}`}
                </Button>
                {notSentTestControl(
                  r,
                  `${r.kind === "reminder" ? "follow-up" : "letter"} from ${memberName(r.letter.member_id)} to ${brokerName(r.letter.broker_id)}`,
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {sentRows.length > 0 && (
        <Card title="Sent">
          <ul>
            {sentRows.map((l) => (
              <li key={l.id}>
                <strong>{l.kind === "reminder" ? "Follow-up" : "Letter"}</strong>:{" "}
                {memberName(l.member_id)} to {brokerName(l.broker_id)}, sent {dateText(l.sent_at)},
                answer due {dateText(l.due_at)}
              </li>
            ))}
          </ul>
        </Card>
      )}
      <ConfirmDialog
        open={confirm?.kind === "batch"}
        title="Send letters"
        message={
          <>
            <p>
              Send {queue?.letters.length ?? 0} letter{queue?.letters.length === 1 ? "" : "s"} from{" "}
              {connection?.address ?? "your account"} to:
            </p>
            <ul>
              {recipients.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          </>
        }
        confirmLabel="Send letters"
        onConfirm={() => void doConfirmed()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={confirm?.kind === "followups"}
        title="Send follow-ups"
        message={
          <>
            Send {dueNow.length} follow-up{dueNow.length === 1 ? "" : "s"} from{" "}
            {connection?.address ?? "your account"} to: {followRecipients.join(", ")}
          </>
        }
        confirmLabel="Send follow-ups"
        onConfirm={() => void doConfirmed()}
        onCancel={() => setConfirm(null)}
      />
      <ConfirmDialog
        open={again !== null}
        title="Send this letter again"
        message={
          again === null ? null : (
            <p>
              Send the letter to {brokerName(again.letter.broker_id)} again?
              {again.mayAlreadyBeSent || again.letter.state === "queued"
                ? " It may already have been sent, so the broker could get it twice."
                : ""}
            </p>
          )
        }
        confirmLabel="Send again"
        onConfirm={() => void doConfirmed()}
        onCancel={() => setConfirm(null)}
      />
    </section>
  );
}
