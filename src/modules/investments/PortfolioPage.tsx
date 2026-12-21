/** Portfolio page: brokerage accounts, their holdings and values, Buy / Sell / holding detail. */
import { useEffect, useState } from "react";
import {
  Button,
  Card,
  EmptyState,
  InlineAlert,
  Money,
  OverflowMenu,
  PageHeader,
} from "../../components";
import { holdings, localToday, type HoldingPosition } from "../../core";
import type { ModulePageProps } from "../types";
import { ActivityDialog } from "./ActivityDialog";
import { ACTIVITY_TITLES, ALL_ACTIVITIES, type ActivityKind } from "./activities";
import { AddBrokerageDialog } from "./AddBrokerageDialog";
import { BuyDialog } from "./BuyDialog";
import { HoldingDetail } from "./HoldingDetail";
import { InvestmentEditDialog } from "./InvestmentEditDialog";
import { SellDialog } from "./SellDialog";
import { KIND_LABELS, errorText, gainPercent, listBrokerages, type Brokerage } from "./data";
import { formatScaled } from "./decimal";

type DialogState =
  | { kind: "add" }
  | { kind: "buy"; holdingId: number | null }
  | { kind: "sell"; holdingId: number | null }
  | { kind: "activity"; activity: ActivityKind; holdingId: number | null }
  | { kind: "edit"; transactionId: number }
  | null;

interface Totals {
  valueCents: number;
  basisCents: number;
  gainCents: number;
  unpriced: number;
}

function totalsOf(positions: readonly HoldingPosition[]): Totals {
  const t: Totals = { valueCents: 0, basisCents: 0, gainCents: 0, unpriced: 0 };
  for (const p of positions) {
    if (p.marketValueCents === null) {
      if (p.quantity !== 0) t.unpriced += 1;
      continue;
    }
    t.valueCents += p.marketValueCents;
    t.basisCents += p.costBasisCents;
    t.gainCents += p.unrealizedGainCents ?? 0;
  }
  return t;
}

function TotalsLine({ label, totals }: { label: string; totals: Totals }) {
  const pct = gainPercent(totals.gainCents, totals.basisCents);
  return (
    <p className="investments-totals" aria-label={label}>
      <span>
        Market value <Money cents={totals.valueCents} tone="none" />
      </span>
      <span>
        Unrealized gain <Money cents={totals.gainCents} />
        {pct === null ? "" : ` (${pct})`}
      </span>
      {totals.unpriced > 0 && (
        <span className="investments-note">
          {totals.unpriced} holding{totals.unpriced === 1 ? "" : "s"} without a price
        </span>
      )}
    </p>
  );
}

export function PortfolioPage({ repos, params, onModuleChanged }: ModulePageProps) {
  const [brokerages, setBrokerages] = useState<Brokerage[] | null>(null);
  const [positions, setPositions] = useState<HoldingPosition[]>([]);
  const [dialog, setDialog] = useState<DialogState>(
    params?.setup === true ? { kind: "add" } : null,
  );
  const [detailId, setDetailId] = useState<number | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await listBrokerages(repos);
        const all = list.length === 0 ? [] : await holdings(repos, { asOf: localToday() });
        if (cancelled) return;
        setBrokerages(list);
        setPositions(all);
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, refresh]);

  function done(message: string) {
    setDialog(null);
    setStatus(message);
    setError(null);
    setRefresh((n) => n + 1);
  }

  const detail = positions.find((p) => p.accountId === detailId) ?? null;
  const none = brokerages !== null && brokerages.length === 0;

  return (
    <section className="page investments-page">
      <PageHeader
        title="Portfolio"
        subtitle="Brokerage accounts, holdings and their value at the latest price."
        actions={
          <>
            <Button
              variant={none ? "primary" : "secondary"}
              onClick={() => setDialog({ kind: "add" })}
            >
              Add brokerage account
            </Button>
            <Button
              variant="secondary"
              disabled={none}
              onClick={() => setDialog({ kind: "buy", holdingId: null })}
            >
              Buy
            </Button>
            <Button
              variant="secondary"
              disabled={none || positions.length === 0}
              onClick={() => setDialog({ kind: "sell", holdingId: null })}
            >
              Sell
            </Button>
            <OverflowMenu
              label="More"
              items={ALL_ACTIVITIES.map((activity) => ({
                label: ACTIVITY_TITLES[activity],
                disabled:
                  none ||
                  (positions.length === 0 &&
                    !["dividend", "interest", "fee", "capital_gain_distribution"].includes(
                      activity,
                    )),
                onSelect: () => setDialog({ kind: "activity", activity, holdingId: null }),
              }))}
            />
          </>
        }
      />
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {none && (
        <EmptyState
          title="No brokerage accounts yet"
          description="Add a brokerage account, then add securities and record buys."
        />
      )}
      {brokerages !== null && brokerages.length > 0 && (
        <TotalsLine label="Portfolio totals" totals={totalsOf(positions)} />
      )}
      {brokerages?.map(({ account, details }) => {
        const own = positions.filter((p) => p.brokerageId === account.id);
        return (
          <Card key={account.id} title={account.name}>
            <p className="investments-meta">
              {KIND_LABELS[details.kind] ?? details.kind} ·{" "}
              {KIND_LABELS[details.tax_treatment] ?? details.tax_treatment}
              {details.institution === null ? "" : ` · ${details.institution}`}
            </p>
            {own.length === 0 ? (
              <p className="investments-note">No holdings yet.</p>
            ) : (
              <table className="investments-table" aria-label={`Holdings in ${account.name}`}>
                <thead>
                  <tr>
                    <th scope="col">Security</th>
                    <th scope="col" className="investments-num">
                      Quantity
                    </th>
                    <th scope="col" className="investments-num">
                      Cost basis
                    </th>
                    <th scope="col">Last price</th>
                    <th scope="col" className="investments-num">
                      Market value
                    </th>
                    <th scope="col" className="investments-num">
                      Unrealized gain
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {own.map((p) => {
                    const label = p.commodity.symbol ?? p.commodity.name;
                    const pct =
                      p.unrealizedGainCents === null
                        ? null
                        : gainPercent(p.unrealizedGainCents, p.costBasisCents);
                    return (
                      <tr key={p.accountId} data-holding-id={p.accountId}>
                        <td>
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Open ${label} details`}
                            onClick={() => setDetailId(p.accountId)}
                          >
                            {label}
                          </Button>
                        </td>
                        <td className="investments-num">
                          {formatScaled(p.quantity, p.commodity.quantity_scale)}
                        </td>
                        <td className="investments-num">
                          <Money cents={p.costBasisCents} tone="none" />
                        </td>
                        <td>
                          {p.price === null
                            ? "No price"
                            : `${formatScaled(p.price.price, p.commodity.price_scale, 2)} on ${p.price.date} (${p.price.source})`}
                        </td>
                        <td className="investments-num">
                          {p.marketValueCents === null ? (
                            "—"
                          ) : (
                            <Money cents={p.marketValueCents} tone="none" />
                          )}
                        </td>
                        <td className="investments-num">
                          {p.unrealizedGainCents === null ? (
                            "—"
                          ) : (
                            <>
                              <Money cents={p.unrealizedGainCents} />
                              {pct === null ? "" : ` (${pct})`}
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <TotalsLine label={`${account.name} totals`} totals={totalsOf(own)} />
          </Card>
        );
      })}
      {detail !== null && (
        <HoldingDetail
          repos={repos}
          holdingAccountId={detail.accountId}
          commodity={detail.commodity}
          name={detail.commodity.symbol ?? detail.accountName}
          refreshKey={refresh}
          onEdit={(transactionId) => setDialog({ kind: "edit", transactionId })}
          onRecord={(kind) =>
            setDialog(
              kind === "buy" || kind === "sell"
                ? { kind, holdingId: detail.accountId }
                : { kind: "activity", activity: kind, holdingId: detail.accountId },
            )
          }
          onChanged={done}
          onClose={() => setDetailId(null)}
        />
      )}
      {dialog?.kind === "add" && (
        <AddBrokerageDialog
          repos={repos}
          onClose={() => setDialog(null)}
          onSaved={() => {
            done("Brokerage account added.");
            onModuleChanged();
          }}
        />
      )}
      {dialog?.kind === "buy" && (
        <BuyDialog
          repos={repos}
          holdingAccountId={dialog.holdingId}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "sell" && (
        <SellDialog
          repos={repos}
          holdingAccountId={dialog.holdingId}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "activity" && (
        <ActivityDialog
          repos={repos}
          kind={dialog.activity}
          holdingAccountId={dialog.holdingId}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "edit" && (
        <InvestmentEditDialog
          repos={repos}
          transactionId={dialog.transactionId}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
    </section>
  );
}
