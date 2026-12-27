/**
 * Sightings page: where consenting adults are listed on broker sites. A pass runs only when
 * "Search now" is pressed. Listings show as text; a link opens only after a confirmation.
 * "Not this person" marks a wrong match: it moves to the person's "Marked not this person" list
 * (Restore puts it back) and later searches skip it.
 */
import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useState } from "react";
import { Button, Card, ConfirmDialog, EmptyState, InlineAlert, PageHeader } from "../../components";
import {
  activeCatalog,
  UNLISTED_PREFIX,
  runSightings,
  type DismissedSighting,
  type PrivacyMember,
  type PrivacySearch,
  type PrivacySighting,
  type SightingsReport,
} from "../../core";
import { tavilyKeyStatus, tavilySearch } from "./ipc";
import type { ModulePageProps } from "../types";
import {
  CONSENT_LABELS,
  SIGHTING_LABEL_TEXT,
  SIGHTING_STATUS_TEXT,
  dateText,
  errorText,
  searchErrorText,
  useActiveCatalog,
} from "./labels";

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "an unknown site";
  }
}

/** A catalog broker's name; a site not in the catalog is named by its host. */
const brokerName = (id: string) =>
  id.startsWith(UNLISTED_PREFIX)
    ? `Unlisted site (possible data broker): ${id.slice(UNLISTED_PREFIX.length)}`
    : (activeCatalog().find((b) => b.id === id)?.name ?? id);

const NOT_SEARCHED: Readonly<Record<string, string>> = {
  none: "Not searched: skipped, no consent.",
};

/** Stable keys for the report rows: the search itself, numbered when the same search repeats. */
function sentRowKeys(
  sent: readonly { member_id: number; text: string; domains: number }[],
): string[] {
  const seen = new Map<string, number>();
  return sent.map((q) => {
    const base = `${q.member_id}:${q.domains}:${q.text}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}#${n}`;
  });
}

export function SightingsPage({ repos, onOpenPage }: ModulePageProps) {
  useActiveCatalog(repos);
  const [members, setMembers] = useState<PrivacyMember[]>([]);
  const [sightings, setSightings] = useState<PrivacySighting[]>([]);
  const [searches, setSearches] = useState<PrivacySearch[]>([]);
  const [ready, setReady] = useState<{ on: boolean; key: boolean } | null>(null);
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState<SightingsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkToOpen, setLinkToOpen] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<DismissedSighting[]>([]);
  // The last listing marked "Not this person", for the Undo in the notice.
  const [removed, setRemoved] = useState<DismissedSighting | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, s, l, sw, d] = await Promise.all([
        repos.privacyMembers.list(),
        repos.privacySightings.list(),
        repos.privacySightings.lastSearches(),
        repos.privacySettings.sightings(),
        repos.privacySightings.listDismissed(),
      ]);
      setMembers(m);
      setSightings(s);
      setDismissed(d);
      setSearches(l);
      let key = false;
      try {
        key = (await tavilyKeyStatus()).stored;
      } catch {
        key = false;
      }
      setReady({ on: sw.enabled && sw.notice_at !== null, key });
    } catch (e) {
      setError(errorText(e));
    }
  }, [repos]);

  useEffect(() => {
    void Promise.resolve().then(load);
  }, [load]);

  async function searchNow() {
    setRunning(true);
    setError(null);
    setReport(null);
    try {
      const r = await runSightings(repos, (q, d, m) => tavilySearch(q, [...d], m), new Date());
      setReport(r);
    } catch (e) {
      setError(searchErrorText(e));
    } finally {
      setRunning(false);
      await load();
    }
  }

  async function notThisPerson(s: PrivacySighting) {
    setError(null);
    try {
      const row = await repos.privacySightings.dismiss(s.id, new Date().toISOString());
      setRemoved(row);
    } catch (e) {
      setError(errorText(e));
    }
    await load();
  }

  async function restore(row: DismissedSighting) {
    setRemoved(null);
    setError(null);
    try {
      await repos.privacySightings.restore(row.member_id, row.url);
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

  const canSearch = ready !== null && ready.on && ready.key;
  const searched = members.filter((m) => m.consent === "self" || m.consent === "agreed");
  const notSearched = members.filter((m) => m.consent === "none");

  const person = (m: PrivacyMember) => {
    const last = searches.find((s) => s.member_id === m.id);
    const mine = sightings.filter((s) => s.member_id === m.id);
    const brokers = [...new Set(mine.map((s) => s.broker_id))];
    const marked = dismissed.filter((d) => d.member_id === m.id);
    return (
      <Card key={m.id} title={m.full_name}>
        <p>
          {last === undefined
            ? "Not searched yet."
            : `Last searched ${dateText(last.searched_at)}.`}
          {last?.error_code ? ` ${searchErrorText(last.error_code)}` : ""}
        </p>
        {brokers.length === 0 && last !== undefined && last.error_code === null && (
          <p>No listings found.</p>
        )}
        {brokers.map((b) => (
          <div key={b}>
            <strong>{brokerName(b)}</strong>
            <ul className="data-brokers-list">
              {mine
                .filter((s) => s.broker_id === b)
                .map((s) => (
                  <li key={s.id} className="data-brokers-row">
                    <div>
                      <span className={`data-brokers-status data-brokers-status--${s.status}`}>
                        {SIGHTING_STATUS_TEXT[s.status]}
                      </span>{" "}
                      · {SIGHTING_LABEL_TEXT[s.label]} · {hostOf(s.url)}
                    </div>
                    <div className="data-brokers-row__actions">
                      <Button
                        variant="secondary"
                        aria-label={`Open listing on ${hostOf(s.url)}`}
                        onClick={() => setLinkToOpen(s.url)}
                      >
                        Open listing
                      </Button>
                      <Button
                        variant="ghost"
                        aria-label={`Not this person: remove the listing on ${hostOf(s.url)} for ${m.full_name}`}
                        onClick={() => void notThisPerson(s)}
                      >
                        Not this person
                      </Button>
                    </div>
                  </li>
                ))}
            </ul>
          </div>
        ))}
        {marked.length > 0 && (
          <details className="data-brokers-marked">
            <summary>{`Marked not this person (${marked.length})`}</summary>
            <ul
              className="data-brokers-list"
              aria-label={`Marked not this person for ${m.full_name}`}
            >
              {marked.map((d) => (
                <li key={d.url} className="data-brokers-row">
                  <div>
                    {brokerName(d.broker_id)} · {hostOf(d.url)} · marked {dateText(d.dismissed_at)}
                  </div>
                  <Button
                    variant="ghost"
                    aria-label={`Restore the listing on ${hostOf(d.url)} for ${m.full_name}`}
                    onClick={() => void restore(d)}
                  >
                    Restore
                  </Button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>
    );
  };

  const sentKeys = report === null ? [] : sentRowKeys(report.sent);
  return (
    <section className="page data-brokers-page">
      <PageHeader
        title="Sightings"
        subtitle="Where consenting adults in your family are listed on data broker sites."
        actions={
          <Button
            variant="primary"
            disabled={running || !canSearch}
            onClick={() => void searchNow()}
          >
            {running ? "Searching…" : "Search now"}
          </Button>
        }
      />
      {ready !== null && !canSearch && (
        <InlineAlert tone="info">
          {ready.on
            ? "No Tavily key is stored, so nothing can be searched."
            : "Sightings are off, so nothing is searched."}{" "}
          <Button
            onClick={() =>
              onOpenPage("data-brokers-settings", { section: "data-brokers-settings-sightings" })
            }
          >
            Open Privacy settings
          </Button>
        </InlineAlert>
      )}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {removed !== null && (
        <InlineAlert tone="info">
          {`Marked the listing on ${hostOf(removed.url)} as not this person. Later searches skip it.`}{" "}
          <Button size="sm" onClick={() => void restore(removed)}>
            Undo
          </Button>
        </InlineAlert>
      )}
      {report !== null && (
        <InlineAlert tone={report.errorCode === null ? "success" : "warning"}>
          {`${report.people} searched, ${report.newSeen} new, ${report.gone} gone, ${report.back} back.`}
          {report.errorCode === null ? "" : ` ${searchErrorText(report.errorCode)}`}
        </InlineAlert>
      )}
      {report !== null && report.sent.length > 0 && (
        <details className="data-brokers-sent" open>
          <summary>{`Searches sent to Tavily (${report.sent.length})`}</summary>
          <p className="data-brokers-sent__note">
            Returned is what Tavily sent back (up to 10 per search). Only results on a known data
            broker&apos;s site count. Of those, a page is kept when it names the person (or shows
            their street and city), unless the age on it is more than two years off or you marked it
            Not this person. The same page found by several searches is listed once.
          </p>
          <table className="ui-table" aria-label="Searches sent">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Search</th>
                <th scope="col">Where</th>
                <th scope="col" className="data-brokers-sent__num">
                  Returned
                </th>
                <th scope="col" className="data-brokers-sent__num">
                  On broker sites
                </th>
                <th scope="col" className="data-brokers-sent__num">
                  Kept
                </th>
              </tr>
            </thead>
            <tbody>
              {report.sent.map((q, i) => (
                <tr key={sentKeys[i]}>
                  <td>{q.member_name}</td>
                  <td>
                    <code>{q.text}</code>
                  </td>
                  <td>{q.domains === 0 ? "Whole web" : `${q.domains} people-search sites`}</td>
                  <td className="data-brokers-sent__num">
                    {q.results === null ? "Failed" : q.results}
                  </td>
                  <td className="data-brokers-sent__num">
                    {q.results === null ? "" : q.on_broker}
                  </td>
                  <td className="data-brokers-sent__num">{q.results === null ? "" : q.kept}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}
      {members.length === 0 && (
        <EmptyState title="No one added yet" description="Add a family member first." />
      )}
      {searched.map(person)}
      {notSearched.length > 0 && (
        <Card title="Never searched">
          <ul className="data-brokers-list">
            {notSearched.map((m) => (
              <li key={m.id} className="data-brokers-row">
                <div>
                  <strong>{m.full_name}</strong> · {CONSENT_LABELS[m.consent]}
                  <div>{NOT_SEARCHED[m.consent]}</div>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <ConfirmDialog
        open={linkToOpen !== null}
        title="Open listing"
        message={`This opens ${linkToOpen === null ? "" : hostOf(linkToOpen)} in your browser. Only continue if you expect this site.`}
        confirmLabel="Open link"
        onConfirm={() => void openLink()}
        onCancel={() => setLinkToOpen(null)}
      />
    </section>
  );
}
