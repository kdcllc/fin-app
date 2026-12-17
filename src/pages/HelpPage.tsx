/** The Help page: search, topics by section, and the chosen topic. */
import { useEffect, useMemo, useRef, useState } from "react";
import type { Repositories } from "../core";
import { EmptyState, Field, PageHeader, TextInput, Button } from "../components";
import {
  HELP_SECTIONS,
  HelpTopicView,
  helpTopic,
  isHelpTopicId,
  searchHelp,
  type HelpTopicId,
} from "../help";
import type { OpenPage } from "../modules/types";
import { usePageAvailable } from "../modules/use-page-available";
import { isCorePageId } from "../shell/pages";

export interface HelpPageProps {
  repos: Repositories;
  params?: { topic?: unknown } | null;
  onOpenPage?: OpenPage;
}

function topicFromParams(params: HelpPageProps["params"]): HelpTopicId | null {
  const topic = params?.topic;
  return isHelpTopicId(topic) ? topic : null;
}

export function HelpPage({ repos, params = null, onOpenPage }: HelpPageProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<HelpTopicId | null>(() => topicFromParams(params));
  // Bumped whenever a topic is chosen, so choosing the shown topic again still moves focus.
  const [focusTick, setFocusTick] = useState(() => (topicFromParams(params) ? 1 : 0));
  const [seenParams, setSeenParams] = useState(params);
  if (params !== seenParams) {
    setSeenParams(params);
    const next = topicFromParams(params);
    if (next !== null) {
      setSelected(next);
      setFocusTick((n) => n + 1);
      setQuery("");
    }
  }

  const isPageAvailable = usePageAvailable(repos, isCorePageId);

  const results = useMemo(() => searchHelp(query), [query]);
  const detailRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusTick > 0) detailRef.current?.focus();
  }, [focusTick]);
  const choose = (id: HelpTopicId) => {
    setSelected(id);
    setFocusTick((n) => n + 1);
  };

  const count = results.length;
  return (
    <div className="help-page">
      <PageHeader title="Help" subtitle="How to use fin-app. It works offline." />
      <div className="help-search">
        <Field label="Search help">
          <TextInput
            ref={searchRef}
            type="search"
            value={query}
            placeholder="For example: import a statement"
            onChange={(e) => setQuery(e.target.value)}
          />
        </Field>
        <p className="help-search__count" role="status">
          {count === 1 ? "1 topic" : `${count} topics`}
        </p>
      </div>
      {count === 0 ? (
        <EmptyState
          title="No topic matches"
          description="Try other words."
          action={
            <Button
              variant="secondary"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              Clear search
            </Button>
          }
        />
      ) : (
        <div className="help-layout">
          <nav className="help-list" aria-label="Help topics">
            {HELP_SECTIONS.map((section) => {
              const topics = results.filter((t) => t.section === section);
              if (topics.length === 0) return null;
              return (
                <section key={section} className="help-list__section">
                  <h2 className="help-list__title">{section}</h2>
                  <ul>
                    {topics.map((t) => (
                      <li key={t.id}>
                        <button
                          type="button"
                          className="help-list__item"
                          aria-current={t.id === selected ? "true" : undefined}
                          onClick={() => choose(t.id)}
                        >
                          {t.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
          </nav>
          <div
            ref={detailRef}
            className="help-detail"
            tabIndex={-1}
            role="region"
            aria-label="Help topic"
          >
            {selected === null ? (
              <p className="help-detail__empty">Choose a topic from the list.</p>
            ) : (
              <HelpTopicView
                topic={helpTopic(selected)}
                onSelectTopic={choose}
                onOpenPage={onOpenPage ? (id) => onOpenPage(id) : undefined}
                isPageAvailable={isPageAvailable}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
