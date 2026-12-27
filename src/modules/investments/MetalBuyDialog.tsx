/** Dialog: buy pieces of a metal product into a location, paid from an account, with that day's spot. */
import { useEffect, useMemo, useState } from "react";
import { Button, DateInput, Dialog, Field, Money, Select, TextInput } from "../../components";
import {
  BROKERAGE_CASH_NAME,
  listMetalLocations,
  localToday,
  meltValueCents,
  premiumOf,
  recordMetalBuy,
  spotCommodity,
  type Commodity,
  type LedgerAccount,
  type MetalProduct,
  type Price,
  type Repositories,
} from "../../core";
import { errorText, listBrokerages } from "./data";
import { formatScaled, parseScaled } from "./decimal";
import { DEFAULT_SPOT_SCALE, METAL_LABELS, formatPremiumBp } from "./metal-labels";

export interface MetalBuyDialogProps {
  repos: Repositories;
  /** Preselects the location and product of a holding account. */
  holdingAccountId?: number | null;
  /** Preselects a location. */
  locationId?: number | null;
  /** Preselects a product (from its row in Products). */
  commodityId?: number | null;
  onClose: () => void;
  onSaved: (message: string) => void;
}

interface ProductChoice {
  commodity: Commodity;
  product: MetalProduct;
}

interface PlaceChoice {
  id: number;
  name: string;
  vault: boolean;
}

interface Loaded {
  products: ProductChoice[];
  places: PlaceChoice[];
  accounts: LedgerAccount[];
}

const PAY_SUBTYPES = ["bank", "cash", "savings", "credit_card"];

export function MetalBuyDialog({
  repos,
  holdingAccountId,
  locationId,
  commodityId = null,
  onClose,
  onSaved,
}: MetalBuyDialogProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [date, setDate] = useState(localToday());
  const [productId, setProductId] = useState("");
  const [placeId, setPlaceId] = useState(locationId == null ? "" : String(locationId));
  const [pieces, setPieces] = useState("");
  const [total, setTotal] = useState("");
  const [fee, setFee] = useState("");
  const [paidFrom, setPaidFrom] = useState("cash");
  const [spotText, setSpotText] = useState("");
  const [dated, setDated] = useState<{
    metal: string | null;
    date: string;
    price: Price | null;
    scale: number;
  }>({
    metal: null,
    date: "",
    price: null,
    scale: DEFAULT_SPOT_SCALE,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const metalProducts = await repos.metalProducts.list();
        const commodities = await repos.commodities.list();
        const products = metalProducts.flatMap((product) => {
          const commodity = commodities.find((c) => c.id === product.commodity_id);
          return commodity === undefined ? [] : [{ commodity, product }];
        });
        const vaults = await listMetalLocations(repos);
        const vaultIds = new Set(vaults.map((v) => v.account.id));
        const places: PlaceChoice[] = [
          ...vaults.map((v) => ({ id: v.account.id, name: v.account.name, vault: true })),
          ...(await listBrokerages(repos))
            .filter((b) => !vaultIds.has(b.account.id))
            .map((b) => ({ id: b.account.id, name: b.account.name, vault: false })),
        ];
        const accounts = await repos.ledger.listAccounts();
        if (cancelled) return;
        setLoaded({ products, places, accounts });
        const holding =
          holdingAccountId == null ? undefined : accounts.find((a) => a.id === holdingAccountId);
        setProductId((cur) =>
          cur !== ""
            ? cur
            : holding?.commodity_id != null
              ? String(holding.commodity_id)
              : commodityId !== null && products.some((p) => p.commodity.id === commodityId)
                ? String(commodityId)
                : products.length > 0
                  ? String(products[0].commodity.id)
                  : "",
        );
        setPlaceId((cur) =>
          cur !== ""
            ? cur
            : holding?.parent_id != null
              ? String(holding.parent_id)
              : places.length > 0
                ? String(places[0].id)
                : "",
        );
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, holdingAccountId, commodityId]);

  const choice = loaded?.products.find((p) => String(p.commodity.id) === productId);
  const metal = choice?.product.metal;

  // The spot price recorded exactly on the chosen date, if any.
  useEffect(() => {
    if (metal === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const spot = await spotCommodity(repos, metal);
        const latest = spot === null ? null : await repos.prices.latest(spot.id, date);
        if (cancelled) return;
        setDated({
          metal,
          date,
          price: latest !== null && latest.date === date ? latest : null,
          scale: spot?.price_scale ?? DEFAULT_SPOT_SCALE,
        });
      } catch (e) {
        if (!cancelled) setError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, metal, date]);

  const payAccounts = (loaded?.accounts ?? []).filter(
    (a) =>
      !a.archived &&
      !a.placeholder &&
      (a.commodity_id === undefined || a.commodity_id === null) &&
      a.subtype !== null &&
      PAY_SUBTYPES.includes(a.subtype),
  );

  const preview = useMemo(() => {
    if (choice === undefined) return null;
    // Wait for the spot of the chosen metal and date: never price with a stale scale or spot.
    if (dated.metal !== metal || dated.date !== date) return null;
    try {
      const quantity = parseScaled(pieces, choice.commodity.quantity_scale);
      const cost = parseScaled(total, 100);
      const feeCents = fee.trim() === "" ? 0 : parseScaled(fee, 100);
      const spot =
        dated.price !== null
          ? dated.price.price
          : spotText.trim() === ""
            ? null
            : parseScaled(spotText, dated.scale);
      if (spot === null || quantity <= 0 || spot <= 0) return null;
      const melt = meltValueCents(
        quantity,
        choice.commodity.quantity_scale,
        choice.product,
        spot,
        dated.scale,
      );
      return { melt, ...premiumOf(cost + feeCents, melt) };
    } catch {
      return null;
    }
  }, [choice, metal, date, pieces, total, fee, spotText, dated]);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      if (choice === undefined) throw new Error("Choose a product.");
      const location = Number(placeId);
      if (!Number.isSafeInteger(location) || location <= 0)
        throw new Error("Choose where it is kept.");
      const quantity = parseScaled(pieces, choice.commodity.quantity_scale);
      const costCents = parseScaled(total, 100);
      const feeCents = fee.trim() === "" ? 0 : parseScaled(fee, 100);
      const typedSpot =
        dated.price === null && spotText.trim() !== ""
          ? parseScaled(spotText, dated.scale)
          : undefined;
      await recordMetalBuy(repos, {
        date,
        locationId: location,
        commodityId: choice.commodity.id,
        quantity,
        costCents,
        feeCents,
        paidFromAccountId: paidFrom === "cash" ? undefined : Number(paidFrom),
        spotPrice: typedSpot,
      });
      onSaved(`Bought ${pieces.trim()} ${choice.commodity.name}.`);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const cashOf = (id: string) => {
    const place = loaded?.places.find((p) => String(p.id) === id);
    return place === undefined ? "Cash" : `${place.name} ${BROKERAGE_CASH_NAME}`;
  };
  const vaults = loaded?.places.filter((p) => p.vault) ?? [];
  const others = loaded?.places.filter((p) => !p.vault) ?? [];
  return (
    <Dialog
      open
      title="Buy metal"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || loaded === null} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="investments-form">
        {loaded !== null && loaded.places.length === 0 && (
          <p className="investments-error" role="alert">
            Add a location first: close this, click Add location on Metals (a home safe, a bank box
            or a depository), then record the purchase.
          </p>
        )}
        {loaded !== null && loaded.products.length === 0 && (
          <p className="investments-error" role="alert">
            Add a product first: close this and click Add product on Metals.
          </p>
        )}
        <Field label="Date" required>
          <DateInput value={date} onChange={setDate} />
        </Field>
        <Field label="Product">
          <Select value={productId} onChange={(e) => setProductId(e.target.value)}>
            {loaded?.products.map((p) => (
              <option key={p.commodity.id} value={p.commodity.id}>
                {p.commodity.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Kept at">
          <Select value={placeId} onChange={(e) => setPlaceId(e.target.value)}>
            {vaults.length > 0 && (
              <optgroup label="Metals locations">
                {vaults.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
            {others.length > 0 && (
              <optgroup label="Other investment accounts">
                {others.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        </Field>
        <Field label="Pieces" required>
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={pieces}
            onChange={(e) => setPieces(e.target.value)}
          />
        </Field>
        <Field label="Total price" required>
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={total}
            onChange={(e) => setTotal(e.target.value)}
          />
        </Field>
        <Field label="Fee">
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={fee}
            onChange={(e) => setFee(e.target.value)}
          />
        </Field>
        <Field label="Paid from">
          <Select value={paidFrom} onChange={(e) => setPaidFrom(e.target.value)}>
            <option value="cash">{cashOf(placeId)}</option>
            {payAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </Select>
        </Field>
        {metal !== undefined &&
          (dated.price !== null ? (
            <p className="investments-note">
              Spot on {date}: ${formatScaled(dated.price.price, dated.scale, 2)}/oz (
              {METAL_LABELS[metal]})
            </p>
          ) : (
            <Field
              label="Spot that day"
              hint="Optional; per troy oz. Needed to work out the premium."
            >
              <TextInput
                autoComplete="off"
                inputMode="decimal"
                value={spotText}
                onChange={(e) => setSpotText(e.target.value)}
              />
            </Field>
          ))}
        <p className="investments-total">
          {preview === null ? (
            "Enter a spot price to see the premium over melt."
          ) : (
            <>
              Melt at that spot: <Money cents={preview.melt} tone="none" /> · Premium:{" "}
              <Money cents={preview.premiumCents} />
              {preview.premiumBp === null ? "" : ` (${formatPremiumBp(preview.premiumBp)})`}
            </>
          )}
        </p>
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
