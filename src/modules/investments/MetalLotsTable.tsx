/** The lots of one metal holding with their premium over melt on the purchase day. */
import { useEffect, useState } from "react";
import { Money } from "../../components";
import { metalLots, type MetalLotRow, type Repositories } from "../../core";
import { errorText } from "./data";
import { formatScaled } from "./decimal";
import { DEFAULT_SPOT_SCALE, premiumPercentText } from "./metal-labels";

export interface MetalLotsTableProps {
  repos: Repositories;
  holdingAccountId: number;
  name: string;
  quantityScale: number;
  /** Price scale of the metal's spot commodity. */
  spotScale: number | null;
  /** Changes when the page reloads, so the lots are read again. */
  refreshKey: number;
}

export function MetalLotsTable({
  repos,
  holdingAccountId,
  name,
  quantityScale,
  spotScale,
  refreshKey,
}: MetalLotsTableProps) {
  const [rows, setRows] = useState<MetalLotRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void metalLots(repos, holdingAccountId)
      .then((list) => {
        if (!cancelled) setRows(list);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, holdingAccountId, refreshKey]);

  if (error !== null) {
    return (
      <p className="investments-error" role="alert">
        {error}
      </p>
    );
  }
  if (rows === null) return <p className="investments-note">Loading lots…</p>;
  return (
    <table className="investments-table metals-lots" aria-label={`Lots of ${name}`}>
      <thead>
        <tr>
          <th scope="col">Date bought</th>
          <th scope="col" className="investments-num">
            Pieces bought
          </th>
          <th scope="col" className="investments-num">
            Held
          </th>
          <th scope="col" className="investments-num">
            Cost
          </th>
          <th scope="col" className="investments-num">
            Spot that day
          </th>
          <th scope="col" className="investments-num">
            Melt then
          </th>
          <th scope="col" className="investments-num">
            Premium
          </th>
          <th scope="col" className="investments-num">
            Premium %
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.lot.id} data-lot-id={r.lot.id}>
            <td>{r.lot.open_date}</td>
            <td className="investments-num">{formatScaled(r.piecesBought, quantityScale)}</td>
            <td className="investments-num">{formatScaled(r.piecesOpen, quantityScale)}</td>
            <td className="investments-num">
              <Money cents={r.lot.cost_cents} tone="none" />
            </td>
            <td className="investments-num">
              {r.spotPrice === null
                ? "No spot price for that day"
                : `$${formatScaled(r.spotPrice.price, spotScale ?? DEFAULT_SPOT_SCALE, 2)}`}
            </td>
            <td className="investments-num">
              {r.meltAtPurchaseCents === null ? (
                "—"
              ) : (
                <Money cents={r.meltAtPurchaseCents} tone="none" />
              )}
            </td>
            <td className="investments-num">
              {r.premiumCents === null ? "—" : <Money cents={r.premiumCents} />}
            </td>
            <td className="investments-num">{premiumPercentText(r.premiumBp)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
