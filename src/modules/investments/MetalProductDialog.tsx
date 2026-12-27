/**
 * Dialog: add a metal product, edit one, or add details to a metal commodity that has none.
 * Starts optionally from the built-in common products; the Name follows the fields until edited.
 */
import { useMemo, useState } from "react";
import { Button, Checkbox, Dialog, Field, Select, TextInput } from "../../components";
import {
  METALS,
  METAL_CATALOG,
  METAL_FORMS,
  METAL_VALUE_BY,
  WEIGHT_SCALE,
  WEIGHT_UNITS,
  addMetalDetails,
  createMetalProduct,
  defaultProductName,
  fineFromGross,
  formatFineness,
  parseFineness,
  updateMetalProduct,
  type Commodity,
  type Metal,
  type MetalDetailsInput,
  type MetalForm,
  type MetalPremiumKind,
  type MetalProduct,
  type MetalValueBy,
  type Repositories,
  type WeightUnit,
} from "../../core";
import { errorText } from "./data";
import { formatScaled, parseScaled } from "./decimal";
import {
  FORM_LABELS,
  METAL_LABELS,
  UNIT_LABELS,
  VALUE_BY_LABELS,
  formatWeight,
  parseWeight,
} from "./metal-labels";

export type MetalProductMode =
  | { kind: "add" }
  | { kind: "edit"; commodity: Commodity; product: MetalProduct }
  | { kind: "details"; commodity: Commodity };

export interface MetalProductDialogProps {
  repos: Repositories;
  mode: MetalProductMode;
  onClose: () => void;
  onSaved: (message: string) => void;
}

function plain(value: number): string {
  return formatScaled(value, WEIGHT_SCALE).replace(/,/g, "");
}

/** Cents or basis points as plain decimal text with two places ("85.00", "-4.50"). */
function hundredths(value: number): string {
  return formatScaled(value, 100, 2).replace(/,/g, "");
}

/** Premium text to hundredths (cents per piece, or basis points); blank is no premium. */
function parsePremium(text: string): { amount: number | null; error: string | null } {
  if (text.trim() === "") return { amount: null, error: null };
  try {
    return { amount: parseScaled(text.replace(/[$%\s]/g, ""), 100), error: null };
  } catch (e) {
    return { amount: null, error: errorText(e) };
  }
}

interface WeightResult {
  fine: number | null;
  gross: number | null;
  rounded: boolean;
  error: string | null;
}

function textOrNull(text: string): string | null {
  return text.trim() === "" ? null : text.trim();
}

/** A blank year is null; otherwise a whole year from 1000 to 9999, or an error message. */
function parseYear(text: string): { year: number | null; error: string | null } {
  const t = text.trim();
  if (t === "") return { year: null, error: null };
  if (!/^\d{4}$/.test(t) || Number(t) < 1000) {
    return { year: null, error: "Year must be a whole number from 1000 to 9999, or blank." };
  }
  return { year: Number(t), error: null };
}

export function MetalProductDialog({ repos, mode, onClose, onSaved }: MetalProductDialogProps) {
  const product = mode.kind === "edit" ? mode.product : null;
  const commodity = mode.kind === "add" ? null : mode.commodity;
  const [catalogId, setCatalogId] = useState("");
  const [name, setName] = useState(commodity?.name ?? "");
  const [nameEdited, setNameEdited] = useState(commodity !== null);
  const [symbol, setSymbol] = useState(commodity?.symbol ?? "");
  const [metal, setMetal] = useState<Metal>(product?.metal ?? "gold");
  const [form, setForm] = useState<MetalForm>(product?.form ?? "coin");
  const [fineness, setFineness] = useState(
    product === null ? "" : formatFineness(product.fineness_ppm),
  );
  const [unit, setUnit] = useState<WeightUnit>(product?.weight_unit ?? "troy_oz");
  const [byGross, setByGross] = useState(false);
  const [fineText, setFineText] = useState(product === null ? "" : plain(product.fine_weight));
  const [grossText, setGrossText] = useState(
    product?.gross_weight == null ? "" : plain(product.gross_weight),
  );
  const [series, setSeries] = useState(product?.series ?? "");
  const [mint, setMint] = useState(product?.mint ?? "");
  const [country, setCountry] = useState(product?.country ?? "");
  const [yearText, setYearText] = useState(product?.year == null ? "" : String(product.year));
  const [valueBy, setValueBy] = useState<MetalValueBy>(product?.value_by ?? "melt");
  const [premiumKind, setPremiumKind] = useState<MetalPremiumKind>(
    product?.premium_kind ?? "per_piece",
  );
  const [premiumText, setPremiumText] = useState(
    product?.premium_amount == null ? "" : hundredths(product.premium_amount),
  );
  const [priceUrl, setPriceUrl] = useState(product?.price_url ?? "");
  const [collectible, setCollectible] = useState(
    commodity === null ? true : commodity.collectible !== 0,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const parsedFineness = useMemo(() => {
    if (fineness.trim() === "") return { ppm: null as number | null, error: null as string | null };
    try {
      return { ppm: parseFineness(fineness), error: null };
    } catch (e) {
      return { ppm: null, error: errorText(e) };
    }
  }, [fineness]);

  // The fine weight per piece: typed directly, or worked out from gross weight x fineness.
  const weight = useMemo((): WeightResult => {
    const none = { fine: null, gross: null, rounded: false };
    try {
      if (byGross) {
        if (grossText.trim() === "" || parsedFineness.ppm === null) return { ...none, error: null };
        const gross = parseWeight(grossText);
        if (gross <= 0) return { ...none, error: "Gross weight must be above zero." };
        const r = fineFromGross(gross, parsedFineness.ppm);
        return { fine: r.fine, gross, rounded: r.rounded, error: null };
      }
      if (fineText.trim() === "") return { ...none, error: null };
      const fine = parseWeight(fineText);
      if (fine <= 0) return { ...none, error: "Fine weight must be above zero." };
      let gross: number | null = null;
      if (grossText.trim() !== "") {
        gross = parseWeight(grossText);
        if (gross <= 0) return { ...none, error: "Gross weight must be above zero." };
      }
      return { fine, gross, rounded: false, error: null };
    } catch (e) {
      return { ...none, error: errorText(e) };
    }
  }, [byGross, grossText, fineText, parsedFineness.ppm]);

  const parsedYear = parseYear(yearText);
  const parsedPremium = parsePremium(premiumText);
  const defaultName =
    weight.fine === null
      ? ""
      : defaultProductName({
          year: parsedYear.year,
          series: textOrNull(series),
          fine_weight: weight.fine,
          weight_unit: unit,
          form,
        });
  const shownName = nameEdited ? name : defaultName;

  function pickCatalog(id: string) {
    setCatalogId(id);
    const entry = METAL_CATALOG.find((c) => c.id === id);
    if (entry === undefined) return;
    setMetal(entry.metal);
    setForm(entry.form);
    setFineness(formatFineness(entry.fineness_ppm));
    setUnit(entry.weight_unit);
    setByGross(false);
    setFineText(plain(entry.fine_weight));
    setGrossText(entry.gross_weight === null ? "" : plain(entry.gross_weight));
    setSeries(entry.series ?? "");
    setMint(entry.mint ?? "");
    setCountry(entry.country ?? "");
    setNameEdited(false);
  }

  async function save() {
    setError(null);
    setBusy(true);
    try {
      if (parsedFineness.error !== null) throw new Error(parsedFineness.error);
      if (parsedFineness.ppm === null) throw new Error("Enter the fineness.");
      if (weight.error !== null) throw new Error(weight.error);
      if (weight.fine === null) throw new Error("Enter the fine weight.");
      if (parsedYear.error !== null) throw new Error(parsedYear.error);
      if (valueBy === "premium") {
        if (parsedPremium.error !== null) throw new Error(parsedPremium.error);
        if (parsedPremium.amount === null) throw new Error("Enter the premium.");
      }
      // A premium stays saved when another valuation is chosen, so switching back keeps it.
      const keepPremium = parsedPremium.error === null && parsedPremium.amount !== null;
      const details: MetalDetailsInput = {
        metal,
        form,
        finenessPpm: parsedFineness.ppm,
        weightUnit: unit,
        fineWeight: weight.fine,
        grossWeight: weight.gross,
        valueBy,
        series: textOrNull(series),
        mint: textOrNull(mint),
        country: textOrNull(country),
        year: parsedYear.year,
        premiumKind: keepPremium ? premiumKind : null,
        premiumAmount: keepPremium ? parsedPremium.amount : null,
        priceUrl: textOrNull(priceUrl),
      };
      if (mode.kind === "details") {
        await addMetalDetails(repos, mode.commodity.id, details);
        onSaved(`Details added to ${mode.commodity.name}.`);
      } else if (mode.kind === "edit") {
        await updateMetalProduct(repos, mode.commodity.id, {
          ...details,
          name: shownName,
          symbol: textOrNull(symbol),
          collectible,
        });
        onSaved(`${shownName.trim()} updated.`);
      } else {
        await createMetalProduct(repos, {
          ...details,
          name: shownName,
          symbol: textOrNull(symbol),
          collectible,
        });
        onSaved(
          `${shownName.trim()} added. Click Record purchase on its row to enter what you paid.`,
        );
      }
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const title =
    mode.kind === "add"
      ? "Add product"
      : mode.kind === "edit"
        ? "Edit product"
        : "Add product details";
  return (
    <Dialog
      open
      title={title}
      className="metals-product-dialog"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="investments-form metals-form">
        {mode.kind !== "details" && (
          <Field label="Start from a common product" hint="Optional; every field stays editable.">
            <Select value={catalogId} onChange={(e) => pickCatalog(e.target.value)}>
              <option value="">Choose…</option>
              {METALS.map((m) => (
                <optgroup key={m} label={METAL_LABELS[m]}>
                  {METAL_CATALOG.filter((c) => c.metal === m).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </Select>
          </Field>
        )}
        <Field label="Name" required>
          <TextInput
            autoComplete="off"
            value={shownName}
            disabled={mode.kind === "details"}
            onChange={(e) => {
              setName(e.target.value);
              setNameEdited(true);
            }}
          />
        </Field>
        <Field label="Symbol">
          <TextInput
            autoComplete="off"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
          />
        </Field>
        <Field label="Metal">
          <Select value={metal} onChange={(e) => setMetal(e.target.value as Metal)}>
            {METALS.map((m) => (
              <option key={m} value={m}>
                {METAL_LABELS[m]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Form">
          <Select value={form} onChange={(e) => setForm(e.target.value as MetalForm)}>
            {METAL_FORMS.map((f) => (
              <option key={f} value={f}>
                {FORM_LABELS[f]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Series">
          <TextInput
            autoComplete="off"
            value={series}
            onChange={(e) => setSeries(e.target.value)}
          />
        </Field>
        <Field label="Mint">
          <TextInput autoComplete="off" value={mint} onChange={(e) => setMint(e.target.value)} />
        </Field>
        <Field label="Country">
          <TextInput
            autoComplete="off"
            value={country}
            onChange={(e) => setCountry(e.target.value)}
          />
        </Field>
        <Field
          label="Year"
          hint="Optional; leave blank for a random year."
          error={parsedYear.error ?? undefined}
        >
          <TextInput
            autoComplete="off"
            inputMode="numeric"
            value={yearText}
            onChange={(e) => setYearText(e.target.value)}
          />
        </Field>
        <Field
          label="Fineness"
          hint="For example 0.9999 or 999.9"
          error={parsedFineness.error ?? undefined}
        >
          <TextInput
            autoComplete="off"
            value={fineness}
            onChange={(e) => setFineness(e.target.value)}
          />
        </Field>
        {parsedFineness.ppm !== null && (
          <p className="investments-note">Fineness: {formatFineness(parsedFineness.ppm)}</p>
        )}
        <Field label="Unit">
          <Select value={unit} onChange={(e) => setUnit(e.target.value as WeightUnit)}>
            {WEIGHT_UNITS.map((u) => (
              <option key={u} value={u}>
                {UNIT_LABELS[u]}
              </option>
            ))}
          </Select>
        </Field>
        <fieldset className="investments-lots">
          <legend>Weight per piece</legend>
          <label>
            <input
              type="radio"
              name="weight-mode"
              checked={!byGross}
              onChange={() => setByGross(false)}
            />{" "}
            Fine weight
          </label>
          <label>
            <input
              type="radio"
              name="weight-mode"
              checked={byGross}
              onChange={() => setByGross(true)}
            />{" "}
            Gross weight and fineness
          </label>
        </fieldset>
        {!byGross && (
          <Field label="Fine weight" required>
            <TextInput
              autoComplete="off"
              inputMode="decimal"
              value={fineText}
              onChange={(e) => setFineText(e.target.value)}
            />
          </Field>
        )}
        <Field
          label={byGross ? "Gross weight" : "Gross weight (optional)"}
          error={weight.error ?? undefined}
        >
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={grossText}
            onChange={(e) => setGrossText(e.target.value)}
          />
        </Field>
        {byGross && weight.fine !== null && (
          <p className="investments-note">
            Fine weight: {formatWeight(weight.fine, unit)}
            {weight.rounded ? " (rounded to 6 decimals)" : ""}
          </p>
        )}
        <Field label="Value by">
          <Select value={valueBy} onChange={(e) => setValueBy(e.target.value as MetalValueBy)}>
            {METAL_VALUE_BY.map((v) => (
              <option key={v} value={v}>
                {VALUE_BY_LABELS[v]}
              </option>
            ))}
          </Select>
        </Field>
        {valueBy === "premium" && (
          <fieldset className="investments-lots">
            <legend>Premium over melt</legend>
            <Field label="Premium as">
              <Select
                value={premiumKind}
                onChange={(e) => setPremiumKind(e.target.value as MetalPremiumKind)}
              >
                <option value="per_piece">Dollars per piece</option>
                <option value="percent">Percent of melt</option>
              </Select>
            </Field>
            <Field
              label={premiumKind === "per_piece" ? "Premium per piece (dollars)" : "Premium (%)"}
              hint="What a dealer charges over spot, for example from APMEX. Use a negative number for what a dealer would pay you."
              error={parsedPremium.error ?? undefined}
            >
              <TextInput
                inputMode="decimal"
                autoComplete="off"
                placeholder={premiumKind === "per_piece" ? "85.00…" : "4.5…"}
                value={premiumText}
                onChange={(e) => setPremiumText(e.target.value)}
              />
            </Field>
            <p className="investments-note">
              The value follows the live spot price: melt value plus this premium.
            </p>
          </fieldset>
        )}
        {mode.kind !== "details" && (
          <Field
            label="Dealer link (optional)"
            hint="An https:// page for this product at your dealer; Check price opens it."
          >
            <TextInput
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://…"
              value={priceUrl}
              onChange={(e) => setPriceUrl(e.target.value)}
            />
          </Field>
        )}
        {mode.kind !== "details" && (
          <>
            <Checkbox
              label="Collectible"
              checked={collectible}
              onChange={(e) => setCollectible(e.target.checked)}
            />
            <p className="investments-note">
              Physical precious metals are generally collectibles for US capital gains. fin-app only
              keeps this for a later capital gains report.
            </p>
          </>
        )}
        {error !== null && (
          <p className="investments-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
