/**
 * Retirement page: plan accounts and values, contribution progress for a tax year, withdrawals,
 * untagged money to mark, totals by tax treatment and a labelled after-tax estimate.
 * Limits come from the Retirement settings; fin-app keeps records and gives no tax advice.
 */
import { useEffect, useState } from "react";
import {
  Button,
  Card,
  EmptyState,
  Field,
  InlineAlert,
  Money,
  PageHeader,
  Select,
  StatCard,
} from "../../components";
import {
  afterTaxEstimate,
  contributionProgress,
  distributionSummary,
  formatBp,
  listRetirementAccounts,
  loadRetirementSettings,
  localToday,
  removeContributionTag,
  removeDistributionTag,
  taxTreatmentTotals,
  untaggedActivity,
  type AfterTaxEstimate,
  type ContributionKind,
  type ContributionProgress,
  type DistributionKind,
  type DistributionSummaryRow,
  type Repositories,
  type RetirementAccountValue,
  type TaggedAmount,
  type TaxTreatmentTotals,
  type UntaggedActivity,
} from "../../core";
import type { ModulePageProps } from "../types";
import { AddBrokerageDialog } from "./AddBrokerageDialog";
import {
  ContributionDialog,
  type ContributionDialogMode,
  type PlanAccountChoice,
} from "./ContributionDialog";
import { errorText } from "./data";
import {
  WithdrawalDialog,
  type WithdrawalDialogMode,
  type WithdrawalPlanChoice,
} from "./WithdrawalDialog";
import {
  CONTRIBUTION_KIND_LABELS,
  DISTRIBUTION_KIND_LABELS,
  NO_ADVICE_NOTE,
  PLAN_TYPE_LABELS,
  TREATMENT_LABELS,
  barWidth,
  wholePercent,
} from "./retirement-labels";

type DialogState =
  | { kind: "add" }
  | { kind: "contribution"; target: ContributionDialogMode }
  | { kind: "withdrawal"; target: WithdrawalDialogMode }
  | null;

interface UntaggedGroup {
  accountId: number;
  name: string;
  rows: UntaggedActivity[];
}

interface Loaded {
  accounts: RetirementAccountValue[];
  totals: TaxTreatmentTotals;
  estimate: AfterTaxEstimate | null;
  progress: ContributionProgress;
  contributions: TaggedAmount<ContributionKind>[];
  distributions: DistributionSummaryRow[];
  untagged: UntaggedGroup[];
  years: number[];
}

async function load(repos: Repositories, year: number): Promise<Loaded> {
  const today = localToday();
  const accounts = await listRetirementAccounts(repos, today);
  const totals = await taxTreatmentTotals(repos, today);
  const settings = await loadRetirementSettings(repos);
  const progress = await contributionProgress(repos, year);
  const contributions = await repos.retirementTags.listContributions({ taxYear: year });
  const distributions = await distributionSummary(repos, year);
  const untagged: UntaggedGroup[] = [];
  for (const a of accounts) {
    const rows = await untaggedActivity(repos, a.account.id, year);
    if (rows.length > 0) untagged.push({ accountId: a.account.id, name: a.account.name, rows });
  }
  const yearSet = new Set<number>([Number(today.slice(0, 4)), year]);
  for (const y of await repos.contributionLimits.years()) yearSet.add(y);
  for (const t of await repos.retirementTags.listContributions()) yearSet.add(t.tax_year);
  for (const t of await repos.retirementTags.listDistributions()) yearSet.add(t.tax_year);
  return {
    accounts,
    totals,
    estimate:
      settings.assumedTaxRateBp === null
        ? null
        : afterTaxEstimate(totals, settings.assumedTaxRateBp),
    progress,
    contributions,
    distributions,
    untagged,
    years: [...yearSet].sort((a, b) => b - a),
  };
}

function Bar({ label, percentBp }: { label: string; percentBp: bigint }) {
  // A native progress element: the value is capped at 100, aria-valuenow keeps the whole percent.
  return (
    <progress
      className="retirement-bar"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={wholePercent(percentBp)}
      max={100}
      value={barWidth(percentBp)}
    />
  );
}

const STATUS_TEXT = { under: "Under", at: "At limit", over: "Over limit", no_limit: "" } as const;

export function RetirementPage({ repos, onOpenPage }: ModulePageProps) {
  const [year, setYear] = useState(() => Number(localToday().slice(0, 4)));
  const [data, setData] = useState<Loaded | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void load(repos, year)
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [repos, year, refresh]);

  function saved(message: string, list: string[]) {
    setDialog(null);
    setStatus(message);
    setWarnings(list);
    setError(null);
    setRefresh((n) => n + 1);
  }

  async function unmark(run: () => Promise<boolean>, message: string) {
    try {
      await run();
      setStatus(message);
      setWarnings([]);
      setError(null);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(errorText(e));
    }
  }

  const accounts = data?.accounts ?? [];
  const planChoices: WithdrawalPlanChoice[] = accounts.flatMap((a) =>
    a.planType === null
      ? []
      : [
          {
            id: a.account.id,
            name: a.account.name,
            planType: a.planType,
            treatment: a.details.tax_treatment,
          },
        ],
  );
  const contributionChoices: PlanAccountChoice[] = planChoices;
  const none = data !== null && accounts.length === 0;
  const totals = data?.totals;
  const accountName = (id: number) => accounts.find((a) => a.account.id === id)?.account.name ?? "";
  const unpricedTotal = accounts.reduce((n, a) => n + a.unpricedHoldings, 0);

  return (
    <section className="page investments-page retirement-page">
      <PageHeader
        title="Retirement"
        subtitle="Retirement and HSA accounts, contributions against their limits, and withdrawals."
        actions={
          <>
            <Button
              variant="secondary"
              disabled={none || data === null}
              onClick={() => setDialog({ kind: "contribution", target: { mode: "record" } })}
            >
              Record contribution
            </Button>
            <Button
              variant="secondary"
              disabled={none || data === null}
              onClick={() => setDialog({ kind: "withdrawal", target: { mode: "record" } })}
            >
              Record withdrawal
            </Button>
            <Button
              variant="secondary"
              disabled={planChoices.length < 2}
              onClick={() => setDialog({ kind: "withdrawal", target: { mode: "rollover" } })}
            >
              Rollover
            </Button>
          </>
        }
      />
      {status !== null && <InlineAlert tone="success">{status}</InlineAlert>}
      {warnings.map((w) => (
        <InlineAlert key={w} tone="warning">
          {w}
        </InlineAlert>
      ))}
      {error !== null && <InlineAlert tone="error">{error}</InlineAlert>}
      {none && (
        <EmptyState
          title="No retirement accounts yet."
          description="Add a retirement or HSA account to track contributions and limits."
          action={
            <Button variant="primary" onClick={() => setDialog({ kind: "add" })}>
              Add retirement account
            </Button>
          }
        />
      )}
      {data !== null && !none && (
        <>
          <div className="retirement-toolbar">
            <Field label="Tax year">
              <Select
                value={year}
                onChange={(e) => {
                  setStatus(null);
                  setWarnings([]);
                  setYear(Number(e.target.value));
                }}
              >
                {data.years.map((y) => (
                  <option key={y} value={y}>
                    {y}
                  </option>
                ))}
              </Select>
            </Field>
          </div>

          <Card
            title="Accounts"
            actions={
              <Button size="sm" variant="secondary" onClick={() => setDialog({ kind: "add" })}>
                Add retirement account
              </Button>
            }
          >
            <table className="investments-table" aria-label="Retirement accounts">
              <thead>
                <tr>
                  <th scope="col">Account</th>
                  <th scope="col">Plan type</th>
                  <th scope="col">Tax treatment</th>
                  <th scope="col" className="investments-num">
                    Value (incl. cash)
                  </th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.account.id}>
                    <td>
                      {a.account.name}
                      {a.unpricedHoldings > 0 && (
                        <span className="investments-note">
                          {" "}
                          {a.unpricedHoldings}{" "}
                          {a.unpricedHoldings === 1
                            ? "holding has no price"
                            : "holdings have no price"}
                        </span>
                      )}
                    </td>
                    <td>{a.planType === null ? "" : PLAN_TYPE_LABELS[a.planType]}</td>
                    <td>{TREATMENT_LABELS[a.details.tax_treatment]}</td>
                    <td className="investments-num">
                      <Money cents={a.valueCents} tone="none" />
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={3}>
                    Total
                  </th>
                  <td className="investments-num">
                    <Money cents={accounts.reduce((n, a) => n + a.valueCents, 0)} tone="none" />
                  </td>
                </tr>
              </tfoot>
            </table>
          </Card>

          <Card title={`Contributions for ${year}`}>
            {data.progress.groups.length === 0 ? (
              <p className="investments-note">No contribution limits apply to these accounts.</p>
            ) : (
              <table className="investments-table" aria-label={`Contribution progress ${year}`}>
                <thead>
                  <tr>
                    <th scope="col">Group</th>
                    <th scope="col" className="investments-num">
                      Contributed
                    </th>
                    <th scope="col">Limit</th>
                    <th scope="col" className="investments-num">
                      Remaining
                    </th>
                    <th scope="col">Progress</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.progress.groups.map((g) => {
                    const ifAge = g.id === "hsa" ? 55 : 50;
                    return (
                      <tr key={g.id} data-group={g.id}>
                        <td>
                          {g.label}
                          <div className="investments-note">{g.message}</div>
                        </td>
                        <td className="investments-num">
                          <Money cents={g.contributedCents} tone="none" />
                        </td>
                        <td>
                          {g.limitCents === null ? "—" : <Money cents={g.limitCents} tone="none" />}
                          {g.catchUpCents !== null && g.catchUpCents > 0 && (
                            <div className="investments-note">includes catch-up</div>
                          )}
                          {g.catchUpCents === null &&
                            g.catchUpIfEligibleCents !== null &&
                            g.limitCents !== null && (
                              <div className="investments-note">
                                Catch-up if {ifAge} or older:{" "}
                                <Money cents={g.catchUpIfEligibleCents} tone="none" />
                              </div>
                            )}
                        </td>
                        <td className="investments-num">
                          {g.remainingCents === null ? (
                            "—"
                          ) : (
                            <Money cents={g.remainingCents} tone="none" />
                          )}
                        </td>
                        <td>
                          {g.percentBp !== null && <Bar label={g.label} percentBp={g.percentBp} />}
                        </td>
                        <td className={g.status === "over" ? "retirement-over" : undefined}>
                          {g.status === "no_limit" ? (
                            <>
                              No limit entered{" "}
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() =>
                                  onOpenPage("investments-settings", {
                                    section: "investments-settings-retirement",
                                  })
                                }
                              >
                                Retirement settings
                              </Button>
                            </>
                          ) : (
                            STATUS_TEXT[g.status]
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {data.progress.tagWarnings.map((w) => (
              <p key={w} className="investments-note">
                {w}
              </p>
            ))}
            <p className="investments-note">
              Limits come from your Retirement settings. {NO_ADVICE_NOTE}
            </p>
            {data.contributions.length > 0 && (
              <table className="investments-table" aria-label={`Contributions ${year}`}>
                <thead>
                  <tr>
                    <th scope="col">Date</th>
                    <th scope="col">Account</th>
                    <th scope="col">Kind</th>
                    <th scope="col">Tax year</th>
                    <th scope="col" className="investments-num">
                      Amount
                    </th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {data.contributions.map((t) => (
                    <tr key={t.id}>
                      <td>{t.date}</td>
                      <td>{accountName(t.account_id)}</td>
                      <td>{CONTRIBUTION_KIND_LABELS[t.kind]}</td>
                      <td>{t.tax_year}</td>
                      <td className="investments-num">
                        <Money cents={t.amount_cents} tone="none" />
                      </td>
                      <td className="investments-actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-label={`Edit contribution ${t.date}`}
                          onClick={() =>
                            setDialog({
                              kind: "contribution",
                              target: {
                                mode: "edit",
                                tagId: t.id,
                                accountId: t.account_id,
                                date: t.date,
                                kind: t.kind,
                                taxYear: t.tax_year,
                              },
                            })
                          }
                        >
                          Edit
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Unmark contribution ${t.date}`}
                          onClick={() =>
                            void unmark(
                              () => removeContributionTag(repos, t.id),
                              "Contribution mark removed.",
                            )
                          }
                        >
                          Unmark
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <Card title={`Withdrawals in ${year}`}>
            {data.distributions.length === 0 ? (
              <p className="investments-note">No withdrawals marked for {year}.</p>
            ) : (
              <>
                <ul className="retirement-list">
                  {data.distributions.map((d) => (
                    <li key={`${d.accountId}:${d.kind}`}>
                      {d.accountName}: {DISTRIBUTION_KIND_LABELS[d.kind]}{" "}
                      <Money cents={d.totalCents} tone="none" />
                    </li>
                  ))}
                </ul>
                <table className="investments-table" aria-label={`Withdrawals ${year}`}>
                  <thead>
                    <tr>
                      <th scope="col">Date</th>
                      <th scope="col">Account</th>
                      <th scope="col">Type</th>
                      <th scope="col" className="investments-num">
                        Amount
                      </th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.distributions.flatMap((d) =>
                      d.tags.map((t) => (
                        <tr key={t.id}>
                          <td>{t.date}</td>
                          <td>{d.accountName}</td>
                          <td>{DISTRIBUTION_KIND_LABELS[t.kind]}</td>
                          <td className="investments-num">
                            <Money cents={t.amount_cents} tone="none" />
                          </td>
                          <td className="investments-actions">
                            <Button
                              size="sm"
                              variant="secondary"
                              aria-label={`Edit withdrawal ${t.date}`}
                              onClick={() =>
                                setDialog({
                                  kind: "withdrawal",
                                  target: {
                                    mode: "edit",
                                    tagId: t.id,
                                    accountId: t.account_id,
                                    date: t.date,
                                    kind: t.kind as DistributionKind,
                                  },
                                })
                              }
                            >
                              Edit
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              aria-label={`Unmark withdrawal ${t.date}`}
                              onClick={() =>
                                void unmark(
                                  () => removeDistributionTag(repos, t.id),
                                  "Withdrawal mark removed.",
                                )
                              }
                            >
                              Unmark
                            </Button>
                          </td>
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </>
            )}
          </Card>

          {data.untagged.length > 0 && (
            <Card title="Not marked yet">
              {data.untagged.map((g) => (
                <div key={g.accountId} className="retirement-untagged">
                  <h3 className="retirement-subtitle">{g.name}</h3>
                  <table className="investments-table" aria-label={`Not marked in ${g.name}`}>
                    <thead>
                      <tr>
                        <th scope="col">Date</th>
                        <th scope="col">Memo</th>
                        <th scope="col" className="investments-num">
                          Amount
                        </th>
                        <th scope="col">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.rows.map((r) => (
                        <tr key={r.transaction_id}>
                          <td>{r.date}</td>
                          <td>{r.memo ?? ""}</td>
                          <td className="investments-num">
                            <Money cents={r.net_cents} />
                          </td>
                          <td>
                            {r.net_cents > 0 ? (
                              <Button
                                size="sm"
                                variant="secondary"
                                aria-label={`Mark ${r.date} ${r.memo ?? ""} as contribution`}
                                onClick={() =>
                                  setDialog({
                                    kind: "contribution",
                                    target: {
                                      mode: "mark",
                                      transactionId: r.transaction_id,
                                      accountId: g.accountId,
                                      date: r.date,
                                      memo: r.memo,
                                      amountCents: r.net_cents,
                                    },
                                  })
                                }
                              >
                                Mark as contribution
                              </Button>
                            ) : (
                              <Button
                                size="sm"
                                variant="secondary"
                                aria-label={`Mark ${r.date} ${r.memo ?? ""} as withdrawal`}
                                onClick={() =>
                                  setDialog({
                                    kind: "withdrawal",
                                    target: {
                                      mode: "mark",
                                      transactionId: r.transaction_id,
                                      accountId: g.accountId,
                                      date: r.date,
                                      memo: r.memo,
                                      amountCents: -r.net_cents,
                                    },
                                  })
                                }
                              >
                                Mark as withdrawal
                              </Button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </Card>
          )}

          {totals !== undefined && (
            <Card title="By tax treatment">
              <div className="retirement-stats">
                {(["taxable", "tax_deferred", "tax_free"] as const).map((t) => (
                  <StatCard
                    key={t}
                    label={TREATMENT_LABELS[t]}
                    value={<Money cents={totals[t]} tone="none" />}
                    delta={`${totals.accountCount[t]} account${totals.accountCount[t] === 1 ? "" : "s"}`}
                  />
                ))}
                <StatCard
                  label="Total"
                  value={
                    <Money
                      cents={totals.taxable + totals.tax_deferred + totals.tax_free}
                      tone="none"
                    />
                  }
                />
              </div>
              {unpricedTotal > 0 && (
                <p className="investments-note">
                  {unpricedTotal} {unpricedTotal === 1 ? "holding has" : "holdings have"} no price
                  and
                  {unpricedTotal === 1 ? " is" : " are"} left out of the values.
                </p>
              )}
            </Card>
          )}

          <Card title="Estimate: value after tax">
            {data.estimate === null ? (
              <p className="investments-note">
                Enter an assumed tax rate in Investments settings (Retirement section) to see an
                estimate.
              </p>
            ) : (
              <div className="retirement-estimate">
                <h3 className="retirement-subtitle">
                  Estimate at {formatBp(data.estimate.rateBp)} assumed tax on tax-deferred money
                </h3>
                <p>
                  Tax-deferred before tax{" "}
                  <Money cents={data.estimate.taxDeferredBefore} tone="none" />, after tax{" "}
                  <Money cents={data.estimate.taxDeferredAfter} tone="none" />.
                </p>
                <p>
                  Estimated total <Money cents={data.estimate.total} tone="none" />
                </p>
                <p className="investments-note">
                  Taxable accounts are shown before any tax on gains. This is an estimate, not tax
                  advice.
                </p>
              </div>
            )}
          </Card>
        </>
      )}
      {dialog?.kind === "add" && (
        <AddBrokerageDialog
          repos={repos}
          initialKind="retirement"
          onClose={() => setDialog(null)}
          onSaved={() => saved("Retirement account added.", [])}
        />
      )}
      {dialog?.kind === "contribution" && (
        <ContributionDialog
          repos={repos}
          accounts={contributionChoices}
          target={dialog.target}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      )}
      {dialog?.kind === "withdrawal" && (
        <WithdrawalDialog
          repos={repos}
          accounts={planChoices}
          target={dialog.target}
          onClose={() => setDialog(null)}
          onSaved={saved}
        />
      )}
    </section>
  );
}
