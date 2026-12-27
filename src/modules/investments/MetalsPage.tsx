/**
 * Metals page: spot prices, totals by metal, holdings by location with their lots and premiums,
 * products and locations. Melt value is pieces x fine ounces x spot; fin-app gives no advice.
 */
import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, EmptyState, InlineAlert, Money, PageHeader } from "../../components";
import {
  DEALER_PRICE_STALE_DAYS,
  formatFineness,
  formatOunces,
  isPriceOutOfDate,
  localToday,
  metalsOverview,
  priceAgeText,
  type Commodity,
  type Metal,
  type MetalLocation,
  type MetalProduct,
  type MetalsOverview,
  type MetalTotals,
  type Price,
  type PriceFreshness,
} from "../../core";
import { useBookReadOnly } from "../../book-access";
import type { ModulePageProps } from "../types";
import { CurrentPricesStrip } from "./CurrentPricesStrip";
import { errorText } from "./data";
import { formatScaled, formatScaledDollars, hasSubCent, scaledToCents } from "./decimal";
import {
  READ_ONLY_NOTE,
  freshnessById,
  priceSourceLabel,
  runLiveRefresh,
  useLivePrices,
  type RefreshView,
} from "./live-prices";
import { MetalBuyDialog } from "./MetalBuyDialog";
import {
  FORM_LABELS,
  METAL_LABELS,
  NO_ADVICE_TEXT,
  VALUE_BY_LABELS,
  formatPieces,
  formatWeight,
} from "./metal-labels";
import { MetalPriceDialog } from "./MetalPriceDialog";
import { MetalLocationDialog, type MetalLocationMode } from "./MetalLocationDialog";
import { MetalLotsTable } from "./MetalLotsTable";
import { MetalProductDialog, type MetalProductMode } from "./MetalProductDialog";

/** A price in dollars: whole cents through <Money>, a price finer than a cent as its exact text. */
function PriceMoney({ price, scale }: { price: number; scale: number }) {
  return hasSubCent(price, scale) ? (
    <span className="ui-money">{formatScaledDollars(price, scale)}</span>
  ) : (
    <Money cents={scaledToCents(price, scale)} tone="none" />
  );
}

/** "APMEX, 3 days ago" or "today": where a typed price came from and how old it is. */
function ownPriceNote(price: Price, today: string): string {
  const age = priceAgeText(price, today);
  return price.dealer ? `${price.dealer}, ${age}` : age;
}
import { MoveMetalDialog } from "./MoveMetalDialog";
import { SellDialog } from "./SellDialog";
import { SpotPriceDialog } from "./SpotPriceDialog";

type DialogState =
  | { kind: "product"; mode: MetalProductMode }
  | { kind: "buy"; holdingId: number | null; commodityId?: number }
  | { kind: "move"; holdingId: number }
  | { kind: "sell"; holdingId: number }
  | { kind: "spot"; metal: Metal }
  | { kind: "price"; commodity: Commodity; product: MetalProduct | null }
  | { kind: "location"; mode: MetalLocationMode }
  | null;

interface ProductRow {
  commodity: Commodity;
  product: MetalProduct;
  /** The product's latest own price on or before today, or null. */
  price: Price | null;
}

const QUICK_LOCATIONS = ["Home safe", "Bank box", "Depository"] as const;

export function MetalsPage({ repos, onOpenPage }: ModulePageProps) {
  const [overview, setOverview] = useState<MetalsOverview | null>(null);
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [openLots, setOpenLots] = useState<ReadonlySet<number>>(new Set());
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const live = useLivePrices().enabled === true;
  const [freshness, setFreshness] = useState<Map<number, PriceFreshness>>(new Map());
  const readOnly = useBookReadOnly();
  const [refreshing, setRefreshing] = useState(false);
  const [view, setView] = useState<RefreshView | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The same single-flight refresh as Portfolio; on a writable book it tracks the four spots.
  const refreshLive = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await runLiveRefresh(repos, !readOnly);
      if (mounted.current) setView(next);
    } catch (e) {
      if (mounted.current) setError(errorText(e));
    } finally {
      if (mounted.current) {
        setRefreshing(false);
        setRefresh((n) => n + 1);
      }
    }
  }, [repos, readOnly]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const data = await metalsOverview(repos, { today: localToday() });
        const commodities = await repos.commodities.list({ includeArchived: true });
        const today = localToday();
        const rows = await Promise.all(
          (await repos.metalProducts.list()).flatMap((product) => {
            const commodity = commodities.find((c) => c.id === product.commodity_id);
            return commodity === undefined
              ? []
              : [
                  repos.prices
                    .latest(commodity.id, today)
                    .then((price) => ({ commodity, product, price })),
                ];
          }),
        );
        if (cancelled) return;
        setOverview(data);
        setProducts(rows);
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, refresh]);

  useEffect(() => {
    if (!live || overview === null) return;
    const spots = overview.spots.flatMap((s) => (s.commodity === null ? [] : [s.commodity]));
    if (spots.length === 0) return;
    let cancelled = false;
    void freshnessById(repos, spots, new Date())
      .then((m) => {
        if (!cancelled) setFreshness(m);
      })
      .catch(() => {
        if (!cancelled) setFreshness(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [repos, overview, live]);

  function done(message: string) {
    setDialog(null);
    setStatus(message);
    setError(null);
    setRefresh((n) => n + 1);
  }

  function toggleLots(accountId: number) {
    setOpenLots((cur) => {
      const next = new Set(cur);
      if (next.has(accountId)) next.delete(accountId);
      else next.add(accountId);
      return next;
    });
  }

  const spotScales: Partial<Record<Metal, number>> = {};
  for (const s of overview?.spots ?? []) {
    if (s.commodity !== null) spotScales[s.metal] = s.commodity.price_scale;
  }
  const locationOf = (id: number | null): MetalLocation | undefined =>
    overview?.locations.find((l) => l.account.id === id);
  const sum = (pick: (m: MetalTotals) => number) =>
    (overview?.byMetal ?? []).reduce((n, m) => n + pick(m), 0);
  const noLocations = overview !== null && overview.locations.length === 0;
  const productOf = (commodityId: number) => products.find((p) => p.commodity.id === commodityId);
  const today = localToday();

  return (
    <section className="page investments-page metals-page">
      <PageHeader
        title="Metals"
        subtitle="Gold, silver, platinum and palladium you keep, valued at melt or at your own prices."
        actions={
          <>
            {live && !readOnly && (
              <Button variant="secondary" disabled={refreshing} onClick={() => void refreshLive()}>
                {refreshing ? "Refreshing…" : "Refresh prices"}
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={() => setDialog({ kind: "product", mode: { kind: "add" } })}
            >
              Add product
            </Button>
            <Button variant="secondary" onClick={() => setDialog({ kind: "buy", holdingId: null })}>
              Record purchase
            </Button>
            <Button
              variant="secondary"
              onClick={() => setDialog({ kind: "location", mode: { kind: "add" } })}
            >
              Add location
            </Button>
          </>
        }
      />
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {overview === null && error === null && (
        <p className="investments-note" role="status">
          Loading metals…
        </p>
      )}
      <Card title="Current spot prices">
        <CurrentPricesStrip
          repos={repos}
          section="metals"
          refreshKey={refresh}
          onOpenSettings={() => onOpenPage("investments-settings")}
        />
        {live && readOnly && <p className="investments-note">{READ_ONLY_NOTE}</p>}
        {view !== null && !view.readOnly && (
          <p className="investments-refresh-summary" role="status" aria-label="Price refresh">
            {view.stopMessage ?? view.lines.join(" ")}
          </p>
        )}
      </Card>
      <p className="investments-note">
        Melt value is pieces × fine ounces × spot price. Premium needs a spot price for the purchase
        day. {NO_ADVICE_TEXT}
      </p>

      <Card title="Spot prices">
        <div className="metals-table-scroll">
          <table className="investments-table" aria-label="Spot prices">
            <thead>
              <tr>
                <th scope="col">Metal</th>
                <th scope="col" className="investments-num">
                  Price per troy oz
                </th>
                <th scope="col">Date</th>
                <th scope="col">Source</th>
                <th scope="col">
                  <span className="metals-sr">Action</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {overview?.spots.map((s) => (
                <tr key={s.metal} data-metal={s.metal}>
                  <td>{METAL_LABELS[s.metal]}</td>
                  {s.price === null || s.commodity === null ? (
                    <td colSpan={3}>No spot price</td>
                  ) : (
                    <>
                      <td className="investments-num">
                        <PriceMoney price={s.price.price} scale={s.commodity.price_scale} />
                      </td>
                      <td>{s.price.date}</td>
                      <td>
                        {priceSourceLabel(s.price.source, "metal")}
                        {live && freshness.get(s.commodity.id) === "stale" && (
                          <span className="investments-badge">Stale</span>
                        )}
                      </td>
                    </>
                  )}
                  <td>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Set spot for ${METAL_LABELS[s.metal]}`}
                      onClick={() => setDialog({ kind: "spot", metal: s.metal })}
                    >
                      Set spot
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {overview !== null && overview.byMetal.length > 0 && (
        <Card title="By metal">
          <div className="metals-table-scroll">
            <table className="investments-table" aria-label="By metal">
              <thead>
                <tr>
                  <th scope="col">Metal</th>
                  <th scope="col" className="investments-num">
                    Pieces
                  </th>
                  <th scope="col" className="investments-num">
                    Fine oz
                  </th>
                  <th scope="col" className="investments-num">
                    Melt value
                  </th>
                  <th scope="col" className="investments-num">
                    Value
                  </th>
                  <th scope="col" className="investments-num">
                    Cost
                  </th>
                  <th scope="col" className="investments-num">
                    Premium paid
                  </th>
                </tr>
              </thead>
              <tbody>
                {overview.byMetal.map((m) => (
                  <tr key={m.metal} data-metal={m.metal}>
                    <td>{METAL_LABELS[m.metal]}</td>
                    <td className="investments-num">{formatPieces(m.pieces)}</td>
                    <td className="investments-num">{formatOunces(m.fineOunces)}</td>
                    {m.noMeltCount === m.positionCount ? (
                      <td className="investments-num">
                        No spot price —{" "}
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Set spot for ${METAL_LABELS[m.metal]} here`}
                          onClick={() => setDialog({ kind: "spot", metal: m.metal })}
                        >
                          Set spot
                        </Button>
                      </td>
                    ) : (
                      <td className="investments-num">
                        <Money cents={m.meltCents} tone="none" />
                      </td>
                    )}
                    <td className="investments-num">
                      <Money cents={m.valueCents} tone="none" />
                    </td>
                    <td className="investments-num">
                      <Money cents={m.costBasisCents} tone="none" />
                    </td>
                    <td className="investments-num">
                      {m.premiumCents === null ? "—" : <Money cents={m.premiumCents} />}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row">Total</th>
                  <td />
                  <td />
                  <td className="investments-num">
                    <Money cents={sum((m) => m.meltCents)} tone="none" />
                  </td>
                  <td className="investments-num">
                    <Money cents={sum((m) => m.valueCents)} tone="none" />
                  </td>
                  <td className="investments-num">
                    <Money cents={sum((m) => m.costBasisCents)} tone="none" />
                  </td>
                  <td className="investments-num">
                    {overview.byMetal.every((m) => m.premiumCents === null) ? (
                      "—"
                    ) : (
                      <Money cents={sum((m) => m.premiumCents ?? 0)} />
                    )}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        </Card>
      )}

      {overview?.byLocation.map((loc) => {
        const place = locationOf(loc.locationId);
        const rows = overview.positions.filter((p) => p.locationId === loc.locationId);
        const heading =
          place?.account.name ?? (loc.locationName === "" ? "Other" : loc.locationName);
        return (
          <Card key={loc.locationId ?? "none"} title={heading}>
            {place?.details.institution != null && (
              <p className="investments-meta">{place.details.institution}</p>
            )}
            <div className="metals-table-scroll">
              <table className="investments-table" aria-label={`Holdings at ${heading}`}>
                <thead>
                  <tr>
                    <th scope="col">Product</th>
                    <th scope="col" className="investments-num">
                      Pieces
                    </th>
                    <th scope="col" className="investments-num">
                      Fine oz
                    </th>
                    <th scope="col" className="investments-num">
                      Melt value
                    </th>
                    <th scope="col" className="investments-num">
                      Your price
                    </th>
                    <th scope="col" className="investments-num">
                      Value
                    </th>
                    <th scope="col" className="investments-num">
                      Cost
                    </th>
                    <th scope="col" className="investments-num">
                      Premium paid
                    </th>
                    <th scope="col">
                      <span className="metals-sr">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((p) => {
                    const name = p.commodity.name;
                    const spotScale = spotScales[p.metal] ?? null;
                    return (
                      <Fragment key={p.accountId}>
                        <tr data-holding-id={p.accountId}>
                          <td>{name}</td>
                          <td className="investments-num">
                            {formatScaled(p.quantity, p.commodity.quantity_scale)}
                          </td>
                          <td className="investments-num">{formatOunces(p.fineOunces)}</td>
                          <td className="investments-num">
                            {p.meltCents === null ? (
                              "No spot price"
                            ) : (
                              <Money cents={p.meltCents} tone="none" />
                            )}
                          </td>
                          <td className="investments-num">
                            {p.ownPrice === null ? (
                              "—"
                            ) : (
                              <>
                                <PriceMoney
                                  price={p.ownPrice.price}
                                  scale={p.commodity.price_scale}
                                />
                                <span className="investments-note metals-price-age">
                                  {ownPriceNote(p.ownPrice, today)}
                                </span>
                                {isPriceOutOfDate(p.ownPrice, today) && (
                                  <span
                                    className="investments-badge"
                                    title={`Older than ${DEALER_PRICE_STALE_DAYS} days: use Check price to update it.`}
                                  >
                                    Old
                                  </span>
                                )}
                              </>
                            )}
                          </td>
                          <td className="investments-num">
                            {p.valueCents === null ? (
                              "—"
                            ) : (
                              <>
                                <Money cents={p.valueCents} tone="none" />{" "}
                                <span className="investments-note">
                                  {p.valuation === "price"
                                    ? "at your price"
                                    : p.valuation === "premium"
                                      ? "at spot + premium"
                                      : "at melt"}
                                </span>
                              </>
                            )}
                          </td>
                          <td className="investments-num">
                            <Money cents={p.costBasisCents} tone="none" />
                          </td>
                          <td className="investments-num">
                            {p.premiumCents === null ? "—" : <Money cents={p.premiumCents} />}
                          </td>
                          <td className="metals-actions">
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Lots of ${name}`}
                              aria-expanded={openLots.has(p.accountId)}
                              onClick={() => toggleLots(p.accountId)}
                            >
                              Lots
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Move ${name}`}
                              onClick={() => setDialog({ kind: "move", holdingId: p.accountId })}
                            >
                              Move
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Sell ${name}`}
                              onClick={() => setDialog({ kind: "sell", holdingId: p.accountId })}
                            >
                              Sell
                            </Button>
                            {p.product !== null && (
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`Check price for ${name}`}
                                onClick={() =>
                                  setDialog({
                                    kind: "price",
                                    commodity: p.commodity,
                                    product: p.product,
                                  })
                                }
                              >
                                Check price
                              </Button>
                            )}
                            {p.product !== null && (
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`Edit product ${name}`}
                                onClick={() => {
                                  const row = productOf(p.commodity.id);
                                  if (row !== undefined) {
                                    setDialog({ kind: "product", mode: { kind: "edit", ...row } });
                                  }
                                }}
                              >
                                Edit product
                              </Button>
                            )}
                          </td>
                        </tr>
                        {openLots.has(p.accountId) && (
                          <tr className="metals-lots-row">
                            <td colSpan={9}>
                              <MetalLotsTable
                                repos={repos}
                                holdingAccountId={p.accountId}
                                name={name}
                                quantityScale={p.commodity.quantity_scale}
                                spotScale={spotScale}
                                refreshKey={refresh}
                              />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="investments-totals" aria-label={`${heading} totals`}>
              <span>
                Melt <Money cents={loc.meltCents} tone="none" />
              </span>
              <span>
                Value <Money cents={loc.valueCents} tone="none" />
              </span>
              <span>
                Cost <Money cents={loc.costBasisCents} tone="none" />
              </span>
              <span>
                Premium paid {loc.premiumCents === null ? "—" : <Money cents={loc.premiumCents} />}
              </span>
            </p>
          </Card>
        );
      })}

      <Card title="Products">
        {products.length > 0 && (
          <p className="investments-note">
            To enter a product's own price, open it under{" "}
            <Button
              size="sm"
              variant="ghost"
              aria-label="Open Securities and prices"
              onClick={() => onOpenPage("investments-securities")}
            >
              Securities and prices
            </Button>
            .
          </p>
        )}
        {products.length === 0 ? (
          <p className="investments-note">
            No metal products yet. Add one to start recording pieces.
          </p>
        ) : (
          <div className="metals-table-scroll">
            <table className="investments-table" aria-label="Metal products">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Type</th>
                  <th scope="col" className="investments-num">
                    Fineness
                  </th>
                  <th scope="col" className="investments-num">
                    Fine weight
                  </th>
                  <th scope="col" className="investments-num">
                    Held
                  </th>
                  <th scope="col" className="investments-num">
                    Your price
                  </th>
                  <th scope="col">Value by</th>
                  <th scope="col">
                    <span className="metals-sr">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {products.map(({ commodity, product, price }) => {
                  const held = (overview?.positions ?? [])
                    .filter((p) => p.commodity.id === commodity.id)
                    .reduce((sum, p) => sum + p.quantity, 0);
                  const origin = [
                    product.series,
                    product.mint,
                    product.country,
                    product.year === null ? null : String(product.year),
                  ].filter((v): v is string => v !== null && v !== "");
                  return (
                    <tr key={commodity.id} data-commodity-id={commodity.id}>
                      <td>
                        {commodity.name}
                        {commodity.collectible !== 0 && (
                          <span className="investments-badge">Collectible</span>
                        )}
                        {origin.length > 0 && (
                          <span className="metals-origin">{origin.join(" · ")}</span>
                        )}
                      </td>
                      <td>{`${METAL_LABELS[product.metal]} ${FORM_LABELS[product.form].toLowerCase()}`}</td>
                      <td className="investments-num">{formatFineness(product.fineness_ppm)}</td>
                      <td className="investments-num">
                        {formatWeight(product.fine_weight, product.weight_unit)}
                      </td>
                      <td className="investments-num">
                        {held === 0 ? (
                          <span className="investments-note">None recorded</span>
                        ) : (
                          formatScaled(held, commodity.quantity_scale)
                        )}
                      </td>
                      <td className="investments-num">
                        {price === null ? (
                          <span className="investments-note">No own price</span>
                        ) : (
                          <>
                            <PriceMoney price={price.price} scale={commodity.price_scale} />
                            <span className="investments-note metals-price-age">
                              {ownPriceNote(price, today)}
                            </span>
                          </>
                        )}
                      </td>
                      <td>{VALUE_BY_LABELS[product.value_by]}</td>
                      <td className="metals-actions">
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Record purchase of ${commodity.name}`}
                          onClick={() =>
                            setDialog({ kind: "buy", holdingId: null, commodityId: commodity.id })
                          }
                        >
                          Record purchase
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Check price for ${commodity.name} (product)`}
                          onClick={() => setDialog({ kind: "price", commodity, product })}
                        >
                          Check price
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Edit ${commodity.name}`}
                          onClick={() =>
                            setDialog({
                              kind: "product",
                              mode: { kind: "edit", commodity, product },
                            })
                          }
                        >
                          Edit
                        </Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {overview !== null && overview.needsDetails.length > 0 && (
        <Card title="Needs details">
          <p className="investments-note">
            These metal commodities have no weight or fineness yet, so they cannot be valued at
            melt.
          </p>
          <ul className="metals-list">
            {overview.needsDetails.map((c) => (
              <li key={c.id}>
                {c.name}{" "}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Add details for ${c.name}`}
                  onClick={() =>
                    setDialog({ kind: "product", mode: { kind: "details", commodity: c } })
                  }
                >
                  Add details
                </Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="Locations">
        {noLocations ? (
          <EmptyState
            title="Add a place where you keep metal"
            description="A home safe, a bank box or a depository."
            action={
              <div className="metals-quick">
                {QUICK_LOCATIONS.map((n) => (
                  <Button
                    key={n}
                    variant="secondary"
                    onClick={() => setDialog({ kind: "location", mode: { kind: "add", name: n } })}
                  >
                    {n}
                  </Button>
                ))}
              </div>
            }
          />
        ) : (
          <ul className="metals-list">
            {overview?.locations.map((l) => (
              <li key={l.account.id} data-location-id={l.account.id}>
                <strong>{l.account.name}</strong>
                {l.details.institution === null ? "" : ` · ${l.details.institution}`}{" "}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Rename ${l.account.name}`}
                  onClick={() =>
                    setDialog({ kind: "location", mode: { kind: "edit", location: l } })
                  }
                >
                  Rename
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Archive ${l.account.name}`}
                  onClick={() =>
                    setDialog({ kind: "location", mode: { kind: "archive", location: l } })
                  }
                >
                  Archive
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {dialog?.kind === "product" && (
        <MetalProductDialog
          repos={repos}
          mode={dialog.mode}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "buy" && (
        <MetalBuyDialog
          repos={repos}
          holdingAccountId={dialog.holdingId}
          commodityId={dialog.commodityId ?? null}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "move" && (
        <MoveMetalDialog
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
      {dialog?.kind === "spot" && (
        <SpotPriceDialog
          repos={repos}
          metal={dialog.metal}
          scales={spotScales}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "price" && (
        <MetalPriceDialog
          repos={repos}
          commodity={dialog.commodity}
          product={dialog.product}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
      {dialog?.kind === "location" && (
        <MetalLocationDialog
          repos={repos}
          mode={dialog.mode}
          onClose={() => setDialog(null)}
          onSaved={done}
        />
      )}
    </section>
  );
}
