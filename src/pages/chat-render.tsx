/**
 * Safe renderer for model-authored chat text. Produces React elements only: paragraphs,
 * `-`/`*` bullet lists and `**bold**`. Everything else (HTML, links, images, markdown) stays
 * literal text, so untrusted output can never inject markup or create an anchor.
 */
import { Fragment, type ReactNode } from "react";

const BULLET = /^\s*[-*]\s+(.*)$/;
const BOLD = /\*\*([^*\n]+?)\*\*/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(BOLD)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    nodes.push(<strong key={`${keyPrefix}-b${index}`}>{match[1]}</strong>);
    index += 1;
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderLines(lines: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push(<br key={`${keyPrefix}-br${i}`} />);
    out.push(
      <Fragment key={`${keyPrefix}-l${i}`}>{renderInline(line, `${keyPrefix}-${i}`)}</Fragment>,
    );
  });
  return out;
}

export function renderChatText(text: string): ReactNode {
  const blocks = text.replace(/\r\n?/g, "\n").split(/\n{2,}/);
  const elements: ReactNode[] = [];
  blocks.forEach((block, bi) => {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (lines.length === 0) return;
    // Group consecutive bullet lines into lists; other runs become paragraphs.
    let run: string[] = [];
    let runIsList = false;
    let part = 0;
    const flush = (): void => {
      if (run.length === 0) return;
      const key = `${bi}-${part}`;
      part += 1;
      if (runIsList) {
        elements.push(
          <ul key={key}>
            {run.map((item, ii) => (
              <li key={`${key}-${ii}`}>{renderInline(item, `${key}-${ii}`)}</li>
            ))}
          </ul>,
        );
      } else {
        elements.push(<p key={key}>{renderLines(run, key)}</p>);
      }
      run = [];
    };
    for (const line of lines) {
      const m = BULLET.exec(line);
      const isBullet = m !== null;
      if (run.length > 0 && isBullet !== runIsList) flush();
      runIsList = isBullet;
      run.push(isBullet ? m[1] : line);
    }
    flush();
  });
  return <>{elements}</>;
}
