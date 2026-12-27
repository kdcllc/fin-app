/**
 * Securities and prices page: add, edit and archive securities (with their live price source
 * and quote symbol); manual prices, price status and history.
 */
import { useEffect, useState } from "react";
import {
  Button,
  Card,
  DateInput,
  EmptyState,
  Field,
  InlineAlert,
  PageHeader,
  Select,
  TextInput,
} from "../../components";
import {
  COMMODITY_KINDS,
  DEFAULT_PRICE_SCALE,
  DEFAULT_QUANTITY_SCALE,
  defaultQuoteSource,
  isLivePriceSource,
  localToday,
  quoteSettingProblem,
  type Commodity,
  type CommodityKind,
  type Price,
  type PriceFreshness,
  type QuoteSource,
} from "../../core";
import type { ModulePageProps } from "../types";
import { KIND_LABELS, errorText } from "./data";
import { formatScaled, parseScaled, scaleDigits } from "./decimal";
import {
  METAL_QUOTE_SYMBOLS,
  defaultMetalQuote,
  formatLocalDateTime,
  freshnessById,
  priceSourceLabel,
  quoteSourceLabel,
  quoteStatusLabel,
  quoteSourceChoices,
  useLivePrices,
} from "./live-prices";

/** Fetched time for a live price, the price date otherwise; blank without a price. */
function asOfText(price: Price | null): string {
  if (price === null) return "";
  if (isLivePriceSource(price.source) && price.fetched_at !== null) {
    const at = formatLocalDateTime(price.fetched_at);
    if (at !== "") return at;
  }
  return price.date;
}

const DIGIT_CHOICES = Array.from({ length: 13 }, (_, i) => i);

/**
 * The quote symbol to store: upper-cased text, or null when empty or when Live price is Off (so
 * an Off metal never keeps the XAU suggestion; choosing a source suggests it again).
 */
function storedQuoteSymbol(source: QuoteSource, text: string): string | null {
  if (source === "none") return null;
  const t = text.trim().toUpperCase();
  return t === "" ? null : t;
}

/** Why a metal product offers no live price source. */
export const METAL_PRODUCT_PRICE_NOTE =
  "Metal products are valued from the spot price; set it on the Metals page.";

interface QuoteFieldsProps {
  kind: CommodityKind;
  /** A metal product is priced by hand only (D3): no live source is offered. */
  manualOnly?: boolean;
  source: QuoteSource;
  quote: string;
  problem: string | null;
  onSource: (source: QuoteSource) => void;
  onQuote: (quote: string) => void;
}

/** Live price select and Quote symbol (text, or the four metals for a metal). */
function QuoteFields({
  kind,
  manualOnly = false,
  source,
  quote,
  problem,
  onSource,
  onQuote,
}: QuoteFieldsProps) {
  const choices = manualOnly ? (["none"] as QuoteSource[]) : quoteSourceChoices(kind);
  // A stored source the kind no longer offers still shows, with its problem sentence.
  const options = choices.includes(source) ? choices : [...choices, source];
  return (
    <>
      <Field label="Live price" hint={manualOnly ? METAL_PRODUCT_PRICE_NOTE : undefined}>
        <Select value={source} onChange={(e) => onSource(e.target.value as QuoteSource)}>
          {options.map((q) => (
            <option key={q} value={q}>
              {quoteSourceLabel(q, kind)}
            </option>
          ))}
        </Select>
      </Field>
      {!manualOnly && (
        <Field label="Quote symbol" error={problem ?? undefined}>
          {kind === "metal" ? (
            <Select value={quote} onChange={(e) => onQuote(e.target.value)}>
              {METAL_QUOTE_SYMBOLS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </Select>
          ) : (
            <TextInput
              autoComplete="off"
              spellCheck={false}
              value={quote}
              onChange={(e) => onQuote(e.target.value)}
            />
          )}
        </Field>
      )}
    </>
  );
}

export function SecuritiesPage({ repos }: ModulePageProps) {
  const live = useLivePrices().enabled === true;
  const [list, setList] = useState<Commodity[] | null>(null);
  const [latest, setLatest] = useState<ReadonlyMap<number, Price | null>>(new Map());
  const [productIds, setProductIds] = useState<ReadonlySet<number>>(new Set());
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [history, setHistory] = useState<Price[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Add form
  const [kind, setKind] = useState<CommodityKind>("stock");
  const [symbol, setSymbol] = useState("");
  const [name, setName] = useState("");
  const [qDigits, setQDigits] = useState(scaleDigits(DEFAULT_QUANTITY_SCALE));
  const [pDigits, setPDigits] = useState(scaleDigits(DEFAULT_PRICE_SCALE));
  // null = the default: the kind's provider with live prices on, otherwise Off.
  const [sourceChoice, setSourceChoice] = useState<QuoteSource | null>(null);
  // null = defaults to the symbol.
  const [quoteChoice, setQuoteChoice] = useState<string | null>(null);

  // Edit and price forms for the selected security
  const [editName, setEditName] = useState("");
  const [editSymbol, setEditSymbol] = useState("");
  const [editSource, setEditSource] = useState<QuoteSource>("none");
  const [editQuote, setEditQuote] = useState("");
  const [freshness, setFreshness] = useState<PriceFreshness | null>(null);
  const [priceDate, setPriceDate] = useState(localToday());
  const [priceText, setPriceText] = useState("");

  useEffect(() => {
    let cancelled = false;
    void repos.commodities
      .list({ includeArchived: true })
      .then(async (rows) => {
        const today = localToday();
        const prices = new Map<number, Price | null>();
        for (const c of rows) prices.set(c.id, await repos.prices.latest(c.id, today));
        const products = new Set((await repos.metalProducts.list()).map((p) => p.commodity_id));
        if (cancelled) return;
        setLatest(prices);
        setProductIds(products);
        setList(rows);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, refresh]);

  const selected = list?.find((c) => c.id === selectedId) ?? null;

  useEffect(() => {
    if (selectedId === null) return;
    let cancelled = false;
    void repos.prices
      .listByCommodity(selectedId)
      .then((rows) => {
        if (!cancelled) setHistory(rows);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, selectedId, refresh]);

  useEffect(() => {
    if (!live || selected === null) return;
    let cancelled = false;
    void freshnessById(repos, [selected], new Date())
      .then((m) => {
        if (!cancelled) setFreshness(m.get(selected.id) ?? null);
      })
      .catch(() => {
        if (!cancelled) setFreshness(null);
      });
    return () => {
      cancelled = true;
    };
  }, [repos, selected, live, refresh]);

  // Add form: the effective live source and quote symbol.
  const addSource = sourceChoice ?? (live ? defaultQuoteSource(kind) : "none");
  const addQuote = quoteChoice ?? (kind === "metal" ? defaultMetalQuote(symbol) : symbol);
  const addProblem = quoteSettingProblem(kind, addSource, addQuote);
  const editProblem =
    selected === null ? null : quoteSettingProblem(selected.kind, editSource, editQuote);

  function select(c: Commodity) {
    setSelectedId(c.id);
    setEditName(c.name);
    setEditSymbol(c.symbol ?? "");
    setEditSource(c.quote_source);
    setEditQuote(
      c.kind === "metal"
        ? defaultMetalQuote(c.quote_symbol ?? c.symbol)
        : (c.quote_symbol ?? c.symbol ?? ""),
    );
    setFreshness(null);
    setPriceText("");
    setHistory([]);
  }

  async function run(action: () => Promise<string>) {
    setError(null);
    setStatus(null);
    try {
      setStatus(await action());
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(errorText(e));
    }
  }

  const addSecurity = () =>
    run(async () => {
      const created = await repos.commodities.create({
        kind,
        name,
        symbol: symbol.trim() === "" ? null : symbol.trim().toUpperCase(),
        quantity_scale: 10 ** qDigits,
        price_scale: 10 ** pDigits,
        quote_source: addSource,
        quote_symbol: storedQuoteSymbol(addSource, addQuote),
      });
      setSymbol("");
      setName("");
      setSourceChoice(null);
      setQuoteChoice(null);
      select(created);
      return `Added ${created.symbol ?? created.name}.`;
    });

  const saveEdit = () =>
    run(async () => {
      if (selected === null) throw new Error("Choose a security.");
      const updated = await repos.commodities.update(selected.id, {
        name: editName,
        symbol: editSymbol.trim() === "" ? null : editSymbol.trim().toUpperCase(),
        quote_source: editSource,
        quote_symbol: storedQuoteSymbol(editSource, editQuote),
      });
      return `Saved ${updated.symbol ?? updated.name}.`;
    });

  const archive = () =>
    run(async () => {
      if (selected === null) throw new Error("Choose a security.");
      await repos.commodities.archive(selected.id);
      return `Archived ${selected.symbol ?? selected.name}.`;
    });

  const addPrice = () =>
    run(async () => {
      if (selected === null) throw new Error("Choose a security.");
      const price = parseScaled(priceText, selected.price_scale);
      if (price <= 0) throw new Error("A price must be above zero.");
      await repos.prices.upsert({
        commodity_id: selected.id,
        date: priceDate,
        price,
        source: "manual",
      });
      setPriceText("");
      return `Price saved for ${priceDate}.`;
    });

  return (
    <section className="page investments-page">
      <PageHeader
        title="Securities and prices"
        subtitle="Stocks, funds and other securities, with the prices you enter."
      />
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      <div className="investments-columns">
        <Card title="Securities">
          {list !== null && list.length === 0 ? (
            <EmptyState title="No securities yet" description="Add one with the form below." />
          ) : (
            <table className="investments-table" aria-label="Securities">
              <thead>
                <tr>
                  <th scope="col">Symbol</th>
                  <th scope="col">Name</th>
                  <th scope="col">Kind</th>
                  <th scope="col" className="investments-num">
                    Latest price
                  </th>
                  <th scope="col" className="investments-asof">
                    As of
                  </th>
                </tr>
              </thead>
              <tbody>
                {list?.map((c) => (
                  <tr
                    key={c.id}
                    className={c.id === selectedId ? "investments-row--selected" : undefined}
                  >
                    <td>
                      <Button size="sm" variant="ghost" onClick={() => select(c)}>
                        {c.symbol ?? (productIds.has(c.id) ? c.name : "—")}
                      </Button>
                    </td>
                    <td>
                      {c.name}
                      {c.archived ? " (archived)" : ""}
                    </td>
                    <td>{KIND_LABELS[c.kind] ?? c.kind}</td>
                    <td className="investments-num">
                      {latest.get(c.id)
                        ? formatScaled(latest.get(c.id)!.price, c.price_scale, 2)
                        : "—"}
                    </td>
                    <td className="investments-asof">{asOfText(latest.get(c.id) ?? null)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3>Add a security</h3>
          <div className="investments-form">
            <Field label="Kind">
              <Select
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as CommodityKind);
                  setSourceChoice(null);
                  setQuoteChoice(null);
                }}
              >
                {COMMODITY_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABELS[k] ?? k}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Symbol">
              <TextInput
                autoComplete="off"
                value={symbol}
                spellCheck={false}
                onChange={(e) => setSymbol(e.target.value)}
              />
            </Field>
            <Field label="Name" required>
              <TextInput
                autoComplete="off"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field label="Quantity decimals">
              <Select value={qDigits} onChange={(e) => setQDigits(Number(e.target.value))}>
                {DIGIT_CHOICES.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Price decimals">
              <Select value={pDigits} onChange={(e) => setPDigits(Number(e.target.value))}>
                {DIGIT_CHOICES.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </Select>
            </Field>
            <QuoteFields
              kind={kind}
              source={addSource}
              quote={addQuote}
              problem={addProblem}
              onSource={setSourceChoice}
              onQuote={setQuoteChoice}
            />
            <Button
              variant="primary"
              disabled={addProblem !== null}
              onClick={() => void addSecurity()}
            >
              Add security
            </Button>
          </div>
        </Card>
        {selected !== null && (
          <Card title={selected.symbol ?? selected.name}>
            {live && (
              <p className="investments-price-status">
                {quoteStatusLabel(selected.quote_source, selected.kind)}
                {freshness === "stale" && <span className="investments-badge">Stale</span>}
              </p>
            )}
            <div className="investments-form">
              <Field label="Edit name">
                <TextInput
                  autoComplete="off"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                />
              </Field>
              <Field label="Edit symbol">
                <TextInput
                  autoComplete="off"
                  value={editSymbol}
                  spellCheck={false}
                  onChange={(e) => setEditSymbol(e.target.value)}
                />
              </Field>
              <QuoteFields
                kind={selected.kind}
                manualOnly={productIds.has(selected.id)}
                source={editSource}
                quote={editQuote}
                problem={editProblem}
                onSource={setEditSource}
                onQuote={setEditQuote}
              />
              <div className="investments-buttons">
                <Button
                  variant="secondary"
                  disabled={editProblem !== null}
                  onClick={() => void saveEdit()}
                >
                  Save changes
                </Button>
                <Button
                  variant="danger"
                  disabled={selected.archived === 1}
                  onClick={() => void archive()}
                >
                  Archive
                </Button>
              </div>
            </div>
            <h3>Enter a price</h3>
            <p className="investments-note">
              Manual prices always win over live prices for the same date.
            </p>
            <div className="investments-form">
              <Field label="Price date" required>
                <DateInput value={priceDate} onChange={setPriceDate} />
              </Field>
              <Field label="Price" required>
                <TextInput
                  autoComplete="off"
                  inputMode="decimal"
                  value={priceText}
                  onChange={(e) => setPriceText(e.target.value)}
                />
              </Field>
              <Button variant="primary" onClick={() => void addPrice()}>
                Save price
              </Button>
            </div>
            <h3>Price history</h3>
            <table className="investments-table" aria-label="Price history">
              <thead>
                <tr>
                  <th scope="col">Date</th>
                  <th scope="col" className="investments-num">
                    Price
                  </th>
                  <th scope="col">Source</th>
                  {live && <th scope="col">Fetched</th>}
                </tr>
              </thead>
              <tbody>
                {history.length === 0 && (
                  <tr>
                    <td colSpan={live ? 4 : 3}>No prices yet.</td>
                  </tr>
                )}
                {history.map((p) => (
                  <tr key={p.id}>
                    <td>{p.date}</td>
                    <td className="investments-num">
                      {formatScaled(p.price, selected.price_scale, 2)}
                    </td>
                    <td>{live ? priceSourceLabel(p.source, selected.kind) : p.source}</td>
                    {live && <td>{formatLocalDateTime(p.fetched_at)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </div>
    </section>
  );
}
