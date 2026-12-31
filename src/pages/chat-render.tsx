/**
 * Safe renderer for model-authored chat text. Produces React elements only: paragraphs,
 * `-`/`*` bullet lists, pipe tables and `**bold**`. Everything else (HTML, links, images, markdown) stays
 * literal text, so untrusted output can never inject markup or create an anchor.
 */
import { Fragment, type ReactNode } from "react";
import { StatementCitation } from "./import-hub/StatementCitation";

const CITATION = /\[statement:(\d+)#p(\d+)\]/g;

function withCitations(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(CITATION)) {
    const start = m.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    out.push(
      <StatementCitation
        key={`${keyPrefix}-c${n}`}
        fileId={Number(m[1])}
        page={Math.max(1, Number(m[2]))}
        token={m[0]}
      />,
    );
    n += 1;
    last = start + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const BULLET = /^\s*[-*]\s+(.*)$/;
const BOLD = /\*\*([^*\n]+?)\*\*/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(BOLD)) {
    const start = match.index ?? 0;
    if (start > last)
      nodes.push(...withCitations(text.slice(last, start), `${keyPrefix}-p${index}`));
    nodes.push(<strong key={`${keyPrefix}-b${index}`}>{match[1]}</strong>);
    index += 1;
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(...withCitations(text.slice(last), `${keyPrefix}-pe`));
  return nodes;
}

/** Cells of one table line: outer pipes are optional, `\|` is a literal pipe. */
function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  const text = line.trim();
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\\" && text[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (text[i] === "|") {
      cells.push(cell);
      cell = "";
    } else {
      cell += text[i];
    }
  }
  cells.push(cell);
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && !text.endsWith("\\|")) cells.pop();
  return cells.map((c) => c.trim());
}

const SEPARATOR_CELL = /^:?-+:?$/;
type Align = "right" | "center" | undefined;

/** The column alignments when `line` is a table separator row of `columns` cells, else null. */
function separatorAligns(line: string, columns: number): Align[] | null {
  if (!line.includes("|")) return null;
  const cells = tableCells(line);
  if (cells.length !== columns || !cells.every((c) => SEPARATOR_CELL.test(c))) return null;
  return cells.map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "center" : "right") : undefined));
}

function renderTable(header: string[], aligns: Align[], rows: string[][], key: string): ReactNode {
  // A row with more cells than the header widens the table so no cell is lost.
  const width = Math.max(header.length, ...rows.map((r) => r.length));
  const cols = Array.from({ length: width }, (_, ci) => ci);
  const cls = (a: Align): string | undefined =>
    a === "right" ? "chat-amount" : a === "center" ? "chat-center" : undefined;
  return (
    <div key={key} className="chat-table-wrap" tabIndex={0} role="region" aria-label="Table">
      <table className="chat-table">
        <thead>
          <tr>
            {cols.map((ci) => (
              <th key={ci} scope="col" className={cls(aligns[ci])}>
                {renderInline(header[ci] ?? "", `${key}-h${ci}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri}>
              {cols.map((ci) => (
                <td key={ci} className={cls(aligns[ci])}>
                  {renderInline(row[ci] ?? "", `${key}-${ri}-${ci}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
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
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      // A header row plus its separator row starts a table; a header alone stays text.
      const aligns =
        line.includes("|") && li + 1 < lines.length
          ? separatorAligns(lines[li + 1], tableCells(line).length)
          : null;
      if (aligns !== null) {
        flush();
        const header = tableCells(line);
        const rows: string[][] = [];
        li += 2;
        while (li < lines.length && lines[li].includes("|")) {
          rows.push(tableCells(lines[li]));
          li += 1;
        }
        li -= 1;
        elements.push(renderTable(header, aligns, rows, `${bi}-${part}`));
        part += 1;
        continue;
      }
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
