/** Renders one help topic: heading, blocks, related topics and an optional `Open` button. */
import { Fragment, type ReactNode } from "react";
import { Button } from "../components";
import type { HelpBlock, HelpTopic, HelpTopicId } from "./types";
import { helpTopic } from "./topics";

export interface HelpTopicViewProps {
  topic: HelpTopic;
  /** Level of the topic title; the blocks' headings sit one level lower. Default 2. */
  headingLevel?: 2 | 3 | 4;
  onSelectTopic?: (id: HelpTopicId) => void;
  onOpenPage?: (pageId: string) => void;
  /** The `Open` button shows only when this is given and returns true. */
  isPageAvailable?: (pageId: string) => boolean;
}

const BOLD = /\*\*([^*\n]+?)\*\*/g;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(BOLD)) {
    const start = m.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    out.push(<strong key={start}>{m[1]}</strong>);
    last = start + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Heading({
  level,
  children,
  sub = false,
}: {
  level: number;
  children: ReactNode;
  sub?: boolean;
}) {
  const Tag = `h${Math.min(level, 6)}` as "h2";
  return (
    <Tag className={sub ? "help-topic__heading help-topic__heading--sub" : "help-topic__heading"}>
      {children}
    </Tag>
  );
}

function Block({ block, level }: { block: HelpBlock; level: number }) {
  switch (block.kind) {
    case "text":
      return <p>{inline(block.text)}</p>;
    case "heading":
      return (
        <Heading level={level} sub>
          {inline(block.text)}
        </Heading>
      );
    case "steps":
      return (
        <ol>
          {block.items.map((item, i) => (
            <li key={i}>{inline(item)}</li>
          ))}
        </ol>
      );
    case "list":
      return (
        <ul>
          {block.items.map((item, i) => (
            <li key={i}>{inline(item)}</li>
          ))}
        </ul>
      );
    case "note":
      return <p className="help-topic__note">{inline(block.text)}</p>;
  }
}

export function HelpTopicView({
  topic,
  headingLevel = 2,
  onSelectTopic,
  onOpenPage,
  isPageAvailable,
}: HelpTopicViewProps) {
  const openable =
    onOpenPage === undefined
      ? []
      : [...(topic.page === undefined ? [] : [topic.page]), ...(topic.pages ?? [])].filter(
          (p, i, all) =>
            all.findIndex((q) => q.id === p.id) === i && isPageAvailable?.(p.id) === true,
        );
  return (
    <article className="help-topic">
      <Heading level={headingLevel}>{topic.title}</Heading>
      <p className="help-topic__summary">{topic.summary}</p>
      {topic.body.map((block, i) => (
        <Fragment key={i}>
          <Block block={block} level={headingLevel + 1} />
        </Fragment>
      ))}
      {onOpenPage !== undefined && openable.length > 0 ? (
        <p>
          {openable.map((p) => (
            <Button key={p.id} variant="primary" onClick={() => onOpenPage(p.id)}>
              {`Open ${p.label}`}
            </Button>
          ))}
        </p>
      ) : null}
      {topic.related.length > 0 && onSelectTopic ? (
        <nav className="help-topic__related" aria-label="Related topics">
          <Heading level={headingLevel + 1} sub>
            Related
          </Heading>
          <ul>
            {topic.related.map((id) => (
              <li key={id}>
                <Button variant="ghost" size="sm" onClick={() => onSelectTopic(id)}>
                  {helpTopic(id).title}
                </Button>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
    </article>
  );
}
