/**
 * Settings card: the yearly contribution limits (editable), the assumed tax rate, the birth year
 * used for catch-up and the HSA coverage per year. fin-app keeps records; it gives no tax advice.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Card, Field, InlineAlert, Select, TextInput } from "../../components";
import {
  LIMIT_KINDS,
  formatBp,
  loadRetirementSettings,
  localToday,
  parseTaxRateBp,
  saveRetirementSettings,
  type ContributionLimit,
  type HsaCoverage,
  type LimitKind,
  type RetirementSettings,
} from "../../core";
import type { ModuleSlotProps } from "../types";
import { errorText } from "./data";
import { formatScaled, parseScaled } from "./decimal";
import { LIMIT_KIND_LABELS, NO_ADVICE_NOTE } from "./retirement-labels";

const moneyText = (cents: number) => formatScaled(cents, 100, 2).replace(/,/g, "");

export function RetirementSettingsCard({ repos }: ModuleSlotProps) {
  const [years, setYears] = useState<number[]>([]);
  const [year, setYear] = useState<number | null>(null);
  const [rows, setRows] = useState<Map<LimitKind, ContributionLimit>>(new Map());
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [newYear, setNewYear] = useState("");
  const [settings, setSettings] = useState<RetirementSettings | null>(null);
  const [rate, setRate] = useState("");
  const [birth, setBirth] = useState("");
  const [coverage, setCoverage] = useState<"" | HsaCoverage>("");
  const [limitError, setLimitError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  // Rate and birth year do not depend on the year: only the first load fills them, so a year
  // change keeps unsaved edits.
  // A different book (new `repos`) loads them again.
  const personalLoaded = useRef<typeof repos>(undefined);

  useEffect(() => {
    if (repos === undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await repos.contributionLimits.years();
        const current = Number(localToday().slice(0, 4));
        const chosen =
          year ?? (list.includes(current) ? current : (list[list.length - 1] ?? current));
        const limits = await repos.contributionLimits.list(chosen);
        const loaded = await loadRetirementSettings(repos);
        if (cancelled) return;
        setYears(list);
        setYear(chosen);
        setRows(new Map(limits.map((l) => [l.limit_kind, l])));
        setDrafts(Object.fromEntries(limits.map((l) => [l.limit_kind, moneyText(l.amount_cents)])));
        setSettings(loaded);
        if (personalLoaded.current !== repos) {
          personalLoaded.current = repos;
          setRate(
            loaded.assumedTaxRateBp === null
              ? ""
              : formatBp(loaded.assumedTaxRateBp).replace("%", ""),
          );
          setBirth(loaded.birthYear === null ? "" : String(loaded.birthYear));
        }
        setCoverage(loaded.hsaCoverage[String(chosen)] ?? "");
      } catch (e) {
        if (!cancelled) setLimitError(errorText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [repos, year, reload]);

  const saveRow = useCallback(
    async (kind: LimitKind) => {
      if (repos === undefined || year === null) return;
      setLimitError(null);
      setStatus(null);
      try {
        await repos.contributionLimits.set(year, kind, parseScaled(drafts[kind] ?? "", 100));
        setStatus(`${LIMIT_KIND_LABELS[kind]} saved for ${year}.`);
        setReload((n) => n + 1);
      } catch (e) {
        setLimitError(errorText(e));
      }
    },
    [repos, year, drafts],
  );

  async function removeRow(kind: LimitKind) {
    if (repos === undefined || year === null) return;
    setLimitError(null);
    setStatus(null);
    try {
      await repos.contributionLimits.remove(year, kind);
      setStatus(`${LIMIT_KIND_LABELS[kind]} removed for ${year}.`);
      setReload((n) => n + 1);
    } catch (e) {
      setLimitError(errorText(e));
    }
  }

  async function addYear() {
    if (repos === undefined) return;
    setLimitError(null);
    setStatus(null);
    try {
      const target = Number(newYear.trim());
      const source = years[years.length - 1];
      if (!Number.isInteger(target)) throw new Error("Enter the new year as four digits.");
      if (source === undefined) throw new Error("There are no limits to copy.");
      const count = await repos.contributionLimits.copyYear(source, target);
      setNewYear("");
      setStatus(
        `Copied ${count} limits from ${source} into ${target}. Edit them to the new values.`,
      );
      setYear(target);
      setReload((n) => n + 1);
    } catch (e) {
      setLimitError(errorText(e));
    }
  }

  async function saveSettings() {
    if (repos === undefined || settings === null || year === null) return;
    setSettingsError(null);
    setStatus(null);
    try {
      const hsaCoverage = { ...settings.hsaCoverage };
      if (coverage === "") delete hsaCoverage[String(year)];
      else hsaCoverage[String(year)] = coverage;
      await saveRetirementSettings(repos, {
        assumedTaxRateBp: rate.trim() === "" ? null : parseTaxRateBp(rate),
        birthYear: birth.trim() === "" ? null : Number(birth.trim()),
        hsaCoverage,
      });
      setStatus("Retirement settings saved.");
      setReload((n) => n + 1);
    } catch (e) {
      setSettingsError(errorText(e));
    }
  }

  if (repos === undefined) {
    return (
      <Card title="Retirement">
        <p className="settings-note">Open a book to edit the retirement settings.</p>
      </Card>
    );
  }

  return (
    <Card title="Retirement">
      <div className="settings-stack retirement-settings">
        <h3 className="retirement-subtitle">Contribution limits</h3>
        <p className="settings-note">
          Seeded from IRS figures for 2025-2027. Check irs.gov each fall and edit the new
          year&apos;s values. {NO_ADVICE_NOTE}
        </p>
        <div className="retirement-year-row">
          <Field label="Tax year">
            <Select
              value={year ?? ""}
              onChange={(e) => {
                setYear(Number(e.target.value));
                setStatus(null);
              }}
            >
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="New year">
            <TextInput
              autoComplete="off"
              inputMode="numeric"
              value={newYear}
              onChange={(e) => setNewYear(e.target.value)}
            />
          </Field>
          <Button variant="secondary" onClick={() => void addYear()}>
            Add year
          </Button>
        </div>
        {limitError !== null && <InlineAlert tone="error">{limitError}</InlineAlert>}
        <table className="investments-table" aria-label="Contribution limits">
          <thead>
            <tr>
              <th scope="col">Limit</th>
              <th scope="col">Amount</th>
              <th scope="col">Source</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {LIMIT_KINDS.map((kind) => {
              const row = rows.get(kind);
              return (
                <tr key={kind}>
                  <td>{LIMIT_KIND_LABELS[kind]}</td>
                  <td>
                    <TextInput
                      autoComplete="off"
                      aria-label={`${LIMIT_KIND_LABELS[kind]} amount`}
                      inputMode="decimal"
                      value={drafts[kind] ?? ""}
                      onChange={(e) => setDrafts({ ...drafts, [kind]: e.target.value })}
                    />
                  </td>
                  <td>
                    {row === undefined ? "Not set" : row.edited ? "Edited" : (row.source_url ?? "")}
                  </td>
                  <td className="investments-actions">
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={`Save ${LIMIT_KIND_LABELS[kind]}`}
                      onClick={() => void saveRow(kind)}
                    >
                      Save
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Remove ${LIMIT_KIND_LABELS[kind]}`}
                      disabled={row === undefined}
                      onClick={() => void removeRow(kind)}
                    >
                      Remove
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <h3 className="retirement-subtitle">Estimate and catch-up</h3>
        <Field label="Assumed tax rate (%)" hint="Used only for the after-tax estimate.">
          <TextInput
            autoComplete="off"
            inputMode="decimal"
            value={rate}
            onChange={(e) => setRate(e.target.value)}
          />
        </Field>
        <Field label="Birth year" hint="Optional; used only to apply catch-up limits.">
          <TextInput
            autoComplete="off"
            inputMode="numeric"
            value={birth}
            onChange={(e) => setBirth(e.target.value)}
          />
        </Field>
        <Field label={`HSA coverage for ${year ?? ""}`}>
          <Select
            value={coverage}
            onChange={(e) => setCoverage(e.target.value as "" | HsaCoverage)}
          >
            <option value="">Not set</option>
            <option value="self">Self-only</option>
            <option value="family">Family</option>
          </Select>
        </Field>
        {settingsError !== null && <InlineAlert tone="error">{settingsError}</InlineAlert>}
        <div className="settings-actions">
          <Button variant="primary" onClick={() => void saveSettings()}>
            Save retirement settings
          </Button>
        </div>
        {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      </div>
    </Card>
  );
}
