/**
 * "Current prices": the latest saved price, change since the previous price, source and "as of"
 * for held securities and the four metal spots. Shared by Portfolio, Metals and the Dashboard
 * card. With live prices off it shows the saved prices and a link to turn them on in Investments settings.
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../components";
import {
  currentPrices,
  ensureMetalSpot,
  localToday,
  type CurrentPriceRow,
  type CurrentPrices,
  type Repositories,
} from "../../core";
import { useBookReadOnly } from "../../book-access";
import { errorText } from "./data";
import { formatScaled } from "./decimal";
import { formatLocalDateTime, priceSourceLabel, useLivePrices } from "./live-prices";

export interface CurrentPricesStripProps {
  repos: Repositories;
  section: "all" | "securities" | "metals";
  /** Compact (Dashboard card): no Source column. */
  compact?: boolean;
  /** Reload when this changes (after a refresh). */
  refreshKey?: number;
  /** Opens Investments settings; the live-off note links there when given. */
  onOpenSettings?: () => void;
}

const LIVE_OFF_NOTE = "Live prices are off on this computer.";

function scaledText(value: bigint, scale: number): string {
  return formatScaled(value, scale, 2);
}

/** "+1.25" / "-0.40" / "0.00": sign is text, so the change never relies on color alone. */
function signedAmount(amount: bigint, scale: number): string {
  const sign = amount > 0n ? "+" : amount < 0n ? "-" : "";
  return `${sign}${scaledText(amount < 0n ? -amount : amount, scale)}`;
}

/** Basis points as "+0.60%" (two decimals, exact integer math). */
function signedPercent(bp: bigint): string {
  const sign = bp > 0n ? "+" : bp < 0n ? "-" : "";
  const abs = bp < 0n ? -bp : bp;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}%`;
}

function priceAsOf(row: CurrentPriceRow): string {
  if (row.latest === null) return "";
  if (row.isLive) {
    const at = formatLocalDateTime(row.latest.fetchedAt);
    if (at !== "") return at;
  }
  return row.latest.date;
}

function ChangeCell({ row }: { row: CurrentPriceRow }) {
  if (row.change === null) return <>—</>;
  const dir = row.change.amount > 0n ? "up" : row.change.amount < 0n ? "down" : "flat";
  return (
    <span className={`investments-change investments-change--${dir}`} data-change={dir}>
      {signedAmount(row.change.amount, row.priceScale)} ({signedPercent(row.change.bp)})
    </span>
  );
}

export function CurrentPricesStrip({
  repos,
  section,
  compact = false,
  refreshKey = 0,
  onOpenSettings,
}: CurrentPricesStripProps) {
  const liveSetting = useLivePrices().enabled;
  const readOnly = useBookReadOnly();
  const [data, setData] = useState<CurrentPrices | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void currentPrices(repos, { date: localToday() })
      .then((d) => {
        if (!cancelled) {
          setData(d);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, refreshKey, reload]);

  const track = useCallback(
    async (row: CurrentPriceRow) => {
      if (row.metal === null) return;
      try {
        await ensureMetalSpot(repos, row.metal);
        setReload((n) => n + 1);
      } catch (e) {
        setError(errorText(e));
      }
    },
    [repos],
  );

  const rows: CurrentPriceRow[] = [
    ...(section === "metals" || data === null ? [] : data.securities),
    ...(section === "securities" || data === null ? [] : data.metals),
  ];
  const cols = compact ? 5 : 6;

  return (
    <div className="investments-current-prices">
      {liveSetting === false && (
        <p className="investments-note" role="status">
          {LIVE_OFF_NOTE}{" "}
          {onOpenSettings !== undefined && (
            <Button size="sm" variant="ghost" onClick={onOpenSettings}>
              Turn on in Investments settings
            </Button>
          )}
        </p>
      )}
      {error !== null && (
        <p className="investments-error" role="alert">
          {error}
        </p>
      )}
      {data !== null && rows.length === 0 && (
        <p className="investments-note">No held securities yet.</p>
      )}
      {rows.length > 0 && (
        <div className="metals-table-scroll">
          <table className="investments-table" aria-label="Current prices">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col" className="investments-num">
                  Price
                </th>
                <th scope="col">Change</th>
                {!compact && <th scope="col">Source</th>}
                <th scope="col">As of</th>
                <th scope="col">
                  <span className="metals-sr">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} data-price-key={row.key}>
                  <td>
                    {row.name}
                    {row.symbol !== null && row.symbol !== row.name && (
                      <span className="investments-symbol"> {row.symbol}</span>
                    )}
                  </td>
                  {row.commodityId === null ? (
                    <td colSpan={cols - 2}>Not tracked yet</td>
                  ) : row.latest === null ? (
                    <td colSpan={cols - 2}>No price yet</td>
                  ) : (
                    <>
                      <td className="investments-num">
                        ${scaledText(row.latest.price, row.priceScale)}
                      </td>
                      <td>
                        <ChangeCell row={row} />
                      </td>
                      {!compact && <td>{priceSourceLabel(row.latest.source, row.kind)}</td>}
                      <td>{priceAsOf(row)}</td>
                    </>
                  )}
                  <td>
                    {row.commodityId === null && !readOnly && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={`Track ${row.name}`}
                        onClick={() => void track(row)}
                      >
                        Track
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
