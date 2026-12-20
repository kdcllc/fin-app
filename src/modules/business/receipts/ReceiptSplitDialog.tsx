/**
 * Split a scanned PDF that holds several receipts: one card per page, ticked where a new
 * receipt starts (page 1 always does), and on a page holding several receipts, one box per
 * receipt. Each receipt is saved as its own PDF; the scan itself is not changed.
 */
import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  extractReceiptFields,
  MIN_REGION_SIDE,
  receiptRangesFromStarts,
  receiptRangeText,
  roundRegion,
  suggestPageRegions,
  suggestReceiptStarts,
  type PageRegion,
  type ReceiptPageRange,
  type ReceiptScanPage,
} from "../../../core";
import { Button, Checkbox, Dialog, Money } from "../../../components";
import { scanPagePicture, type ReceiptScan } from "../../../receipt-library";
/** US Letter, for a page whose size is unknown. */
const DEFAULT_ASPECT = 11 / 8.5;

interface Props {
  scan: ReceiptScan;
  /** Save these receipts (page ranges and page areas). */
  onSave: (ranges: ReceiptPageRange[]) => void;
  /** Skip this file (or, when splitting a saved receipt, leave it as it is). */
  onCancel: () => void;
  /** "add": a file being added (it can be kept whole); "split": a saved receipt. */
  mode?: "add" | "split";
}

/** Object URLs of each page's picture, rendered one page at a time; missing while loading. */
function usePageThumbs(scan: ReceiptScan): (string | undefined)[] {
  const { path, pageCount } = scan;
  const [urls, setUrls] = useState<(string | undefined)[]>([]);
  useEffect(() => {
    if (typeof URL.createObjectURL !== "function") return;
    let cancelled = false;
    const made: string[] = [];
    void (async () => {
      for (let i = 0; i < pageCount && !cancelled; i += 1) {
        try {
          const png = await scanPagePicture(scan, i);
          if (cancelled) break;
          const url = URL.createObjectURL(new Blob([png as BlobPart], { type: "image/png" }));
          made.push(url);
          setUrls((prev) => {
            const next = [...prev];
            next[i] = url;
            return next;
          });
        } catch {
          // No picture for this page; its text summary still shows.
        }
      }
    })();
    return () => {
      cancelled = true;
      for (const url of made) URL.revokeObjectURL(url);
    };
    // The scan is read once per file; its path and page count identify it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, pageCount]);
  return urls;
}

const pct = (v: number) => `${(v * 100).toFixed(2)}%`;

/**
 * A ref that sets CSS custom properties on its element (positions and sizes worked out at run
 * time; the design system keeps inline `style` props out of components).
 */
function cssVars(vars: Record<string, string>) {
  return (el: HTMLElement | null): void => {
    if (el === null) return;
    for (const [name, value] of Object.entries(vars)) el.style.setProperty(name, value);
  };
}

function regionVars(r: PageRegion) {
  return cssVars({
    "--area-x": pct(r.x),
    "--area-y": pct(r.y),
    "--area-w": pct(r.width),
    "--area-h": pct(r.height),
  });
}

const aspectVars = (page: ReceiptScanPage | undefined) =>
  cssVars({ "--page-aspect": `1 / ${aspectOf(page)}` });

function aspectOf(page: ReceiptScanPage | undefined): number {
  return page?.width && page.height ? page.height / page.width : DEFAULT_ASPECT;
}

/** The page picture with its receipt boxes drawn on it (numbered). */
function PagePicture({
  url,
  page,
  pageNo,
  regions,
  className,
}: {
  url: string | undefined;
  page: ReceiptScanPage | undefined;
  pageNo: number;
  regions: readonly PageRegion[];
  className: string;
}) {
  return (
    <div className={className} ref={aspectVars(page)}>
      {url !== undefined ? (
        <img src={url} alt={`Page ${pageNo}`} draggable={false} />
      ) : (
        <span className="receipts-muted">{`Page ${pageNo}`}</span>
      )}
      {regions.map((r, i) => (
        <span key={i} className="receipt-areas__box" ref={regionVars(r)} aria-hidden="true">
          <span className="receipt-areas__label">{i + 1}</span>
        </span>
      ))}
    </div>
  );
}

interface EditorProps {
  url: string | undefined;
  page: ReceiptScanPage | undefined;
  pageNo: number;
  regions: PageRegion[];
  suggested: PageRegion[];
  onChange: (regions: PageRegion[]) => void;
  onDone: () => void;
}

/** Draw, add and remove the boxes around each receipt on one page. */
function AreaEditor({ url, page, pageNo, regions, suggested, onChange, onDone }: EditorProps) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(
    null,
  );

  function point(e: PointerEvent<HTMLDivElement>): { x: number; y: number } | null {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const clamp = (v: number) => Math.min(1, Math.max(0, v));
    return {
      x: clamp((e.clientX - rect.left) / rect.width),
      y: clamp((e.clientY - rect.top) / rect.height),
    };
  }

  function draftRegion(d: NonNullable<typeof draft>): PageRegion {
    return roundRegion({
      x: Math.min(d.x0, d.x1),
      y: Math.min(d.y0, d.y1),
      width: Math.abs(d.x1 - d.x0),
      height: Math.abs(d.y1 - d.y0),
    });
  }

  const halves = (axis: "x" | "y"): PageRegion[] =>
    axis === "x"
      ? [
          { x: 0, y: 0, width: 0.5, height: 1 },
          { x: 0.5, y: 0, width: 0.5, height: 1 },
        ]
      : [
          { x: 0, y: 0, width: 1, height: 0.5 },
          { x: 0, y: 0.5, width: 1, height: 0.5 },
        ];

  return (
    <div className="receipt-areas" role="group" aria-label={`Receipts on page ${pageNo}`}>
      <p className="receipts-hint">
        Drag on the page to draw a box around each receipt. Each box is saved as its own receipt.
      </p>
      <div className="receipt-areas__tools">
        <Button
          size="sm"
          disabled={suggested.length === 0}
          onClick={() => onChange(suggested)}
          title={suggested.length === 0 ? "No separate receipts were found in the text" : ""}
        >
          Suggest boxes
        </Button>
        <Button size="sm" onClick={() => onChange(halves("x"))}>
          Side by side
        </Button>
        <Button size="sm" onClick={() => onChange(halves("y"))}>
          Top and bottom
        </Button>
        <Button size="sm" variant="ghost" onClick={() => onChange([])}>
          One receipt on this page
        </Button>
        <Button size="sm" variant="primary" onClick={onDone}>
          Done
        </Button>
      </div>
      <div
        ref={(el) => {
          canvasRef.current = el;
          aspectVars(page)(el);
        }}
        className="receipt-areas__canvas"
        onPointerDown={(e) => {
          const p = point(e);
          if (p === null) return;
          e.currentTarget.setPointerCapture?.(e.pointerId);
          setDraft({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
        }}
        onPointerMove={(e) => {
          if (draft === null) return;
          const p = point(e);
          if (p !== null) setDraft({ ...draft, x1: p.x, y1: p.y });
        }}
        onPointerUp={() => {
          if (draft === null) return;
          const r = draftRegion(draft);
          setDraft(null);
          if (r.width >= MIN_REGION_SIDE * 1.5 && r.height >= MIN_REGION_SIDE * 1.5) {
            onChange([...regions, r]);
          }
        }}
      >
        {url !== undefined ? (
          <img src={url} alt={`Page ${pageNo}`} draggable={false} />
        ) : (
          <span className="receipts-muted">{`Page ${pageNo}`}</span>
        )}
        {regions.map((r, i) => (
          <span key={i} className="receipt-areas__box" ref={regionVars(r)} aria-hidden="true">
            <span className="receipt-areas__label">{i + 1}</span>
          </span>
        ))}
        {draft !== null && (
          <span
            className="receipt-areas__box receipt-areas__box--draft"
            ref={regionVars(draftRegion(draft))}
            aria-hidden="true"
          />
        )}
      </div>
      {regions.length > 0 && (
        <ul className="receipt-areas__list">
          {regions.map((_, i) => (
            <li key={i}>
              {`Box ${i + 1}`}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove box ${i + 1}`}
                onClick={() => onChange(regions.filter((_r, j) => j !== i))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Summary({
  scan,
  range,
  receiptNo,
  testId,
}: {
  scan: ReceiptScan;
  range: ReceiptPageRange;
  receiptNo: number;
  testId: string;
}) {
  const fields = extractReceiptFields(receiptRangeText(scan.pages, range));
  return (
    <span className="receipt-split__summary" data-testid={testId}>
      {`Receipt ${receiptNo}`}
      {range.last > range.first ? ` (pages ${range.first}-${range.last})` : ""}
      {": "}
      {fields.merchant ?? "Merchant not found"}
      {" · "}
      {fields.date ?? "no date"}
      {" · "}
      {fields.totalCents === null ? "no total" : <Money cents={fields.totalCents} />}
    </span>
  );
}

export function ReceiptSplitDialog({ scan, onSave, onCancel, mode = "add" }: Props) {
  const pageOf = useMemo(() => new Map(scan.pages.map((p) => [p.page_no, p])), [scan.pages]);
  const suggestedRegions = useMemo(() => {
    const out: Record<number, PageRegion[]> = {};
    for (const p of scan.pages) out[p.page_no] = suggestPageRegions(p);
    return out;
  }, [scan.pages]);
  const [starts, setStarts] = useState<Set<number>>(
    () => new Set(suggestReceiptStarts(scan.pageCount, scan.pages)),
  );
  const [regions, setRegions] = useState<Record<number, PageRegion[]>>(() => {
    const out: Record<number, PageRegion[]> = {};
    for (const [page, list] of Object.entries(suggestedRegions)) {
      if (list.length > 1) out[Number(page)] = list;
    }
    return out;
  });
  // A one-page scan or photo is only opened to draw boxes: start in the box editor.
  const [editing, setEditing] = useState<number | null>(scan.pageCount === 1 ? 1 : null);
  const thumbs = usePageThumbs(scan);
  const ranges = useMemo(
    () => receiptRangesFromStarts(scan.pageCount, [...starts], regions),
    [scan.pageCount, starts, regions],
  );
  const pages = Array.from({ length: scan.pageCount }, (_, i) => i + 1);
  const hasAreas = (page: number) => (regions[page]?.length ?? 0) > 0;

  function toggle(page: number, on: boolean): void {
    setStarts((prev) => {
      const next = new Set(prev);
      if (on) next.add(page);
      else next.delete(page);
      return next;
    });
  }

  function setPageRegions(page: number, list: PageRegion[]): void {
    setRegions((prev) => {
      const next = { ...prev };
      if (list.length === 0) delete next[page];
      else next[page] = list;
      return next;
    });
  }

  const count = ranges.length;
  return (
    <Dialog
      open
      title={`Split ${scan.name} into receipts`}
      onClose={onCancel}
      className="receipt-split"
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {mode === "add" ? "Skip this file" : "Cancel"}
          </Button>
          {mode === "add" && (
            <Button onClick={() => onSave([{ first: 1, last: scan.pageCount }])}>
              Keep as one receipt
            </Button>
          )}
          <Button
            variant="primary"
            disabled={mode === "split" && count < 2}
            onClick={() => onSave(ranges)}
          >
            {`Save ${count} ${count === 1 ? "receipt" : "receipts"}`}
          </Button>
        </>
      }
    >
      <p className="receipts-hint">
        {scan.pageCount > 1
          ? `This PDF has ${scan.pageCount} pages. Tick each page where a new receipt starts. `
          : scan.kind === "image"
            ? "Draw a box around each receipt in the photo. "
            : "Draw a box around each receipt on the page. "}
        {scan.pageCount > 1 && (
          <>
            If a page holds several receipts, click <strong>Several receipts on this page</strong>{" "}
            and draw a box around each one.{" "}
          </>
        )}
        {scan.kind === "image"
          ? "Each receipt is saved as its own picture; the photo is not changed."
          : "Each receipt is saved as its own PDF; the scanned file is not changed."}
      </p>
      {scan.problem !== undefined && <p className="receipts-hint">{scan.problem}</p>}
      <ol className="receipt-split__pages" aria-label="Pages">
        {pages.map((page) => {
          const forced = hasAreas(page) || hasAreas(page - 1);
          const own = ranges
            .map((range, index) => ({ range, index }))
            .filter(({ range }) => range.first === page);
          const read = pageOf.has(page);
          return (
            <li
              key={page}
              className={`receipt-split__page${own.length > 0 ? " receipt-split__page--start" : ""}`}
            >
              <div className="receipt-split__row">
                <PagePicture
                  url={thumbs[page - 1]}
                  page={pageOf.get(page)}
                  pageNo={page}
                  regions={regions[page] ?? []}
                  className="receipt-split__thumb"
                />
                <div className="receipt-split__info">
                  <strong>{`Page ${page}`}</strong>
                  {!read && <span className="receipts-muted">Text not read</span>}
                  {scan.pageCount > 1 && (
                    <Checkbox
                      label="Starts a new receipt"
                      checked={page === 1 || forced || starts.has(page)}
                      disabled={page === 1 || forced}
                      onChange={(e) => toggle(page, e.target.checked)}
                    />
                  )}
                  {editing !== page && (
                    <Button size="sm" onClick={() => setEditing(page)}>
                      {hasAreas(page)
                        ? `Change receipts on this page (${regions[page].length})`
                        : "Several receipts on this page"}
                    </Button>
                  )}
                  {own.map(({ range, index }) => (
                    <Summary
                      key={index}
                      scan={scan}
                      range={range}
                      receiptNo={index + 1}
                      testId={`receipt-summary-${index + 1}`}
                    />
                  ))}
                </div>
              </div>
              {editing === page && (
                <AreaEditor
                  url={thumbs[page - 1]}
                  page={pageOf.get(page)}
                  pageNo={page}
                  regions={regions[page] ?? []}
                  suggested={suggestedRegions[page] ?? []}
                  onChange={(list) => setPageRegions(page, list)}
                  onDone={() => setEditing(null)}
                />
              )}
            </li>
          );
        })}
      </ol>
    </Dialog>
  );
}
