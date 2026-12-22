/** Securities and prices page: add, edit and archive securities; manual prices and history. */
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
  localToday,
  type Commodity,
  type CommodityKind,
  type Price,
} from "../../core";
import type { ModulePageProps } from "../types";
import { KIND_LABELS, errorText } from "./data";
import { formatScaled, parseScaled, scaleDigits } from "./decimal";

const DIGIT_CHOICES = Array.from({ length: 13 }, (_, i) => i);

export function SecuritiesPage({ repos }: ModulePageProps) {
  const [list, setList] = useState<Commodity[] | null>(null);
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

  // Edit and price forms for the selected security
  const [editName, setEditName] = useState("");
  const [editSymbol, setEditSymbol] = useState("");
  const [priceDate, setPriceDate] = useState(localToday());
  const [priceText, setPriceText] = useState("");

  useEffect(() => {
    let cancelled = false;
    void repos.commodities
      .list({ includeArchived: true })
      .then((rows) => {
        if (!cancelled) setList(rows);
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

  function select(c: Commodity) {
    setSelectedId(c.id);
    setEditName(c.name);
    setEditSymbol(c.symbol ?? "");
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
      });
      setSymbol("");
      setName("");
      select(created);
      return `Added ${created.symbol ?? created.name}.`;
    });

  const saveEdit = () =>
    run(async () => {
      if (selected === null) throw new Error("Choose a security.");
      const updated = await repos.commodities.update(selected.id, {
        name: editName,
        symbol: editSymbol.trim() === "" ? null : editSymbol.trim().toUpperCase(),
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
                        {c.symbol ?? "—"}
                      </Button>
                    </td>
                    <td>
                      {c.name}
                      {c.archived ? " (archived)" : ""}
                    </td>
                    <td>{KIND_LABELS[c.kind] ?? c.kind}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3>Add a security</h3>
          <div className="investments-form">
            <Field label="Kind">
              <Select value={kind} onChange={(e) => setKind(e.target.value as CommodityKind)}>
                {COMMODITY_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABELS[k] ?? k}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Symbol">
              <TextInput value={symbol} onChange={(e) => setSymbol(e.target.value)} />
            </Field>
            <Field label="Name" required>
              <TextInput value={name} onChange={(e) => setName(e.target.value)} />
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
            <Button variant="primary" onClick={() => void addSecurity()}>
              Add security
            </Button>
          </div>
        </Card>
        {selected !== null && (
          <Card title={selected.symbol ?? selected.name}>
            <div className="investments-form">
              <Field label="Edit name">
                <TextInput value={editName} onChange={(e) => setEditName(e.target.value)} />
              </Field>
              <Field label="Edit symbol">
                <TextInput value={editSymbol} onChange={(e) => setEditSymbol(e.target.value)} />
              </Field>
              <div className="investments-buttons">
                <Button variant="secondary" onClick={() => void saveEdit()}>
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
            <div className="investments-form">
              <Field label="Price date" required>
                <DateInput value={priceDate} onChange={setPriceDate} />
              </Field>
              <Field label="Price" required>
                <TextInput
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
                </tr>
              </thead>
              <tbody>
                {history.length === 0 && (
                  <tr>
                    <td colSpan={3}>No prices yet.</td>
                  </tr>
                )}
                {history.map((p) => (
                  <tr key={p.id}>
                    <td>{p.date}</td>
                    <td className="investments-num">
                      {formatScaled(p.price, selected.price_scale, 2)}
                    </td>
                    <td>{p.source}</td>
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
