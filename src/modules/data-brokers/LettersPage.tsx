/** Letters page: a preview of the letters the next send would make. Sending is added later. */
import { useEffect, useState } from "react";
import { Button, Card, EmptyState, InlineAlert, PageHeader } from "../../components";
import { BROKER_CATALOG, nextLetters, type NextLetters, type PrivacyMember } from "../../core";
import type { ModulePageProps } from "../types";
import { errorText } from "./labels";

const BASIS_LABELS = {
  ccpa: "California law (CCPA)",
  state_privacy_law: "State privacy law",
  voluntary: "Voluntary request",
} as const;

export function LettersPage({ repos, onOpenPage }: ModulePageProps) {
  const [queue, setQueue] = useState<NextLetters | null>(null);
  const [members, setMembers] = useState<PrivacyMember[]>([]);
  const [remaining, setRemaining] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const now = new Date();
        const [q, m, s] = await Promise.all([
          nextLetters(repos, now),
          repos.privacyMembers.list(),
          repos.privacySettings.get(),
        ]);
        const sent = await repos.privacyLetters.sentCountOn(localDayOf(now));
        setQueue(q);
        setMembers(m);
        setRemaining(Math.max(0, s.daily_cap - sent));
      } catch (e) {
        setError(errorText(e));
      }
    })();
  }, [repos]);

  const brokerName = (id: string) => BROKER_CATALOG.find((b) => b.id === id)?.name ?? id;
  const memberName = (id: number) => members.find((m) => m.id === id)?.full_name ?? "Member";

  return (
    <section className="page data-brokers-page">
      <PageHeader
        title="Letters"
        subtitle={remaining === null ? undefined : `${remaining} letters left to send today.`}
        // The Send action is added here by the sending task.
      />
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {queue?.needsResidenceState === true && (
        <InlineAlert tone="warning">
          Set your state of residence before letters can be written.{" "}
          <Button onClick={() => onOpenPage("settings", { settingsTab: "settings-data-brokers" })}>
            Open Data brokers settings
          </Button>
        </InlineAlert>
      )}
      {queue !== null && !queue.needsResidenceState && queue.letters.length === 0 && (
        <EmptyState title="No letters to send" description="Every person and broker is covered." />
      )}
      {queue?.letters.map((l) => (
        <Card
          key={`${l.member_id}:${l.broker_id}`}
          title={`${memberName(l.member_id)} to ${brokerName(l.broker_id)}`}
        >
          <dl className="data-brokers-letter">
            <dt>Recipient</dt>
            <dd>{l.recipient}</dd>
            <dt>Legal basis</dt>
            <dd>{BASIS_LABELS[l.legal_basis]}</dd>
            <dt>Subject</dt>
            <dd>{l.subject}</dd>
          </dl>
          <pre className="data-brokers-body">{l.body}</pre>
        </Card>
      ))}
    </section>
  );
}

function localDayOf(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}
