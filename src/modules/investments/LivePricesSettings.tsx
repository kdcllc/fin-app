/**
 * Settings → Investments → Live prices: this computer's on/off switch, each provider's key
 * (saved in the password store, never read back) and the free-tier usage.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Checkbox, Field, InlineAlert, TextInput } from "../../components";
import { QUOTE_PROVIDERS, type KeyStatus, type ProviderUsage } from "../../core";
import {
  priceQuotesClearKey,
  priceQuotesKeyStatus,
  priceQuotesSetKey,
  priceQuotesUsage,
  toPriceQuotesError,
} from "../../price-quotes";
import {
  PROVIDER_HINTS,
  PROVIDER_LABELS,
  formatLocalDateTime,
  usageLine,
  useLivePrices,
} from "./live-prices";

const NO_STORE =
  "This computer has no password store, so keys can't be saved. Prices still work without a key.";

/** The providers that take an optional key (Yahoo Finance and CNBC take none). */
const KEYED_PROVIDERS = ["tiingo", "goldprice"] as const;

interface KeyRowProps {
  provider: (typeof KEYED_PROVIDERS)[number];
  saved: boolean;
  storeAvailable: boolean;
  onChanged: () => Promise<void>;
}

function ProviderKeyRow({ provider, saved, storeAvailable, onChanged }: KeyRowProps) {
  // The key stays in the input element only; state holds whether it is empty.
  const inputRef = useRef<HTMLInputElement>(null);
  const [hasText, setHasText] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = PROVIDER_LABELS[provider];
  const hint = PROVIDER_HINTS[provider];
  const disabled = !storeAvailable || busy;

  async function save() {
    const input = inputRef.current;
    if (input === null || input.value === "") return;
    setBusy(true);
    setError(null);
    try {
      await priceQuotesSetKey(provider, input.value);
      input.value = "";
      setHasText(false);
      await onChanged();
    } catch (e) {
      setError(toPriceQuotesError(e).message);
    } finally {
      setBusy(false);
    }
  }

  async function clear() {
    setBusy(true);
    setError(null);
    try {
      await priceQuotesClearKey(provider);
      await onChanged();
    } catch (e) {
      setError(toPriceQuotesError(e).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="investments-key" data-provider={provider}>
      <p className="investments-key-title">
        <strong>{label}</strong>
        {hint === null ? "" : ` (${hint})`}
        <span className="investments-key-status">{saved ? "Key saved" : "No key"}</span>
      </p>
      <div className="investments-key-row">
        <Field label={`${label} key`} error={error ?? undefined}>
          <TextInput
            ref={inputRef}
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            onChange={(e) => setHasText(e.target.value !== "")}
          />
        </Field>
        <div className="investments-buttons">
          <Button
            variant="secondary"
            disabled={disabled || !hasText}
            aria-label={`Save key for ${label}`}
            onClick={() => void save()}
          >
            Save key
          </Button>
          {saved && (
            <Button
              variant="secondary"
              disabled={disabled}
              aria-label={`Clear key for ${label}`}
              onClick={() => void clear()}
            >
              Clear key
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Usage rows in `QUOTE_PROVIDERS` order. */
function orderedUsage(usage: readonly ProviderUsage[]): ProviderUsage[] {
  return QUOTE_PROVIDERS.flatMap((p) => usage.filter((u) => u.provider === p));
}

function UsageList({ providers }: { providers: readonly ProviderUsage[] }) {
  return (
    <ul className="investments-usage" aria-label="Free-tier usage">
      {providers.map((u) => (
        <li key={u.provider}>
          <strong>{PROVIDER_LABELS[u.provider] ?? u.provider}</strong>:{" "}
          {u.windows.map(usageLine).join(", ")}
          {u.blockedUntil === null
            ? ""
            : `. Paused until ${formatLocalDateTime(u.blockedUntil) || u.blockedUntil}`}
        </li>
      ))}
    </ul>
  );
}

export function LivePricesSettings() {
  const { enabled, setEnabled } = useLivePrices();
  const [status, setStatus] = useState<KeyStatus | null>(null);
  const [usage, setUsage] = useState<ProviderUsage[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const readStatus = useCallback(async () => {
    try {
      setStatus(await priceQuotesKeyStatus());
    } catch (e) {
      setError(toPriceQuotesError(e).message);
    }
  }, []);

  const readUsage = useCallback(async () => {
    try {
      setUsage((await priceQuotesUsage()).providers);
    } catch (e) {
      setError(toPriceQuotesError(e).message);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void priceQuotesKeyStatus()
      .then((s) => {
        if (!cancelled) setStatus(s);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(toPriceQuotesError(e).message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (enabled !== true) return;
    let cancelled = false;
    void priceQuotesUsage()
      .then((u) => {
        if (!cancelled) setUsage(u.providers);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(toPriceQuotesError(e).message);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  const onKeyChanged = useCallback(async () => {
    await readStatus();
    if (enabled === true) await readUsage();
  }, [enabled, readStatus, readUsage]);

  const storeAvailable = status?.storeAvailable ?? true;

  return (
    <section className="investments-live" aria-labelledby="investments-live-title">
      <h3 id="investments-live-title">Live prices</h3>
      <Checkbox
        role="switch"
        label="Get live prices on this computer"
        checked={enabled === true}
        disabled={enabled === null}
        onChange={(e) => {
          const on = e.target.checked;
          void setEnabled(on).catch((err: unknown) => setError(toPriceQuotesError(err).message));
        }}
      />
      <p className="settings-note">
        The default sources need no key. They are free public quote services that may change or stop
        working; if that happens, typing a price still works. Only the ticker or metal symbol is
        sent. Optional keys stay in this computer's password store.
      </p>
      {status !== null && !status.storeAvailable && (
        <InlineAlert tone="warning">{NO_STORE}</InlineAlert>
      )}
      {status !== null &&
        KEYED_PROVIDERS.map((p) => (
          <ProviderKeyRow
            key={p}
            provider={p}
            saved={status.storeAvailable && status.keys[p] === true}
            storeAvailable={storeAvailable}
            onChanged={onKeyChanged}
          />
        ))}
      {enabled === true && usage !== null && <UsageList providers={orderedUsage(usage)} />}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
    </section>
  );
}
