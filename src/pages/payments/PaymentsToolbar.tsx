import { ArrowLeft, ChevronLeft, ChevronRight } from "lucide-react";
import { Button, DateInput, Field, IconButton, Select, TextInput } from "../../components";
import { formatMonthYear } from "../../components/date-utils";
import { shiftMonth } from "../../core";

export type PaymentsPeriod =
  { kind: "month"; year: number; month: number } | { kind: "range"; from: string; to: string };

export interface PaymentFilterState {
  search: string;
  accountId: string;
  categoryId: string;
  status: string;
  minText: string;
  maxText: string;
}

export interface PaymentsToolbarProps {
  period: PaymentsPeriod;
  /** The current calendar month, used by "This month" and when entering a custom range. */
  today: { year: number; month: number };
  onPeriodChange: (period: PaymentsPeriod) => void;
  filters: PaymentFilterState;
  onFiltersChange: (filters: PaymentFilterState) => void;
  accountOptions: Array<{ id: number; name: string }>;
  categoryOptions: Array<{ id: number; name: string }>;
  onCustomRange: () => void;
  onClear: () => void;
  minError: string | null;
  maxError: string | null;
}

export function PaymentsToolbar({
  period,
  today,
  onPeriodChange,
  filters,
  onFiltersChange,
  accountOptions,
  categoryOptions,
  onCustomRange,
  onClear,
  minError,
  maxError,
}: PaymentsToolbarProps) {
  const set = (patch: Partial<PaymentFilterState>) => onFiltersChange({ ...filters, ...patch });
  const isCurrentMonth =
    period.kind === "month" && period.year === today.year && period.month === today.month;
  const rangeError =
    period.kind !== "range"
      ? null
      : period.from === "" || period.to === ""
        ? "Enter both dates."
        : period.from > period.to
          ? "From date must not be after To date."
          : null;

  const step = (delta: number) => {
    if (period.kind !== "month") return;
    const next = shiftMonth(period.year, period.month, delta);
    onPeriodChange({ kind: "month", ...next });
  };

  return (
    <div className="payments-toolbar" role="group" aria-label="Payment filters">
      <div className="payments-toolbar__row">
        {period.kind === "month" ? (
          <div className="payments-toolbar__period">
            <IconButton
              label="Previous month"
              icon={<ChevronLeft size={16} />}
              onClick={() => step(-1)}
            />
            <span className="payments-toolbar__month" aria-live="polite">
              {formatMonthYear(period.year, period.month)}
            </span>
            <IconButton
              label="Next month"
              icon={<ChevronRight size={16} />}
              onClick={() => step(1)}
            />
            <Button
              size="sm"
              disabled={isCurrentMonth}
              onClick={() => onPeriodChange({ kind: "month", ...today })}
            >
              This month
            </Button>
            <Button size="sm" onClick={onCustomRange}>
              Custom range
            </Button>
          </div>
        ) : (
          <div className="payments-toolbar__period">
            <Field label="From" error={rangeError}>
              <DateInput
                value={period.from}
                onChange={(from) => onPeriodChange({ ...period, from })}
              />
            </Field>
            <Field label="To">
              <DateInput value={period.to} onChange={(to) => onPeriodChange({ ...period, to })} />
            </Field>
            <Button
              size="sm"
              icon={<ArrowLeft size={16} />}
              onClick={() => onPeriodChange({ kind: "month", ...today })}
            >
              Back to months
            </Button>
          </div>
        )}
      </div>

      <div className="payments-toolbar__row payments-toolbar__filters">
        <Field label="Search payments">
          <TextInput
            type="search"
            name="payment-search"
            autoComplete="off"
            placeholder="Payee or memo…"
            value={filters.search}
            onChange={(event) => set({ search: event.currentTarget.value })}
          />
        </Field>
        <Field label="Account filter">
          <Select
            value={filters.accountId}
            onChange={(event) => set({ accountId: event.currentTarget.value })}
          >
            <option value="">All</option>
            {accountOptions.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Category filter">
          <Select
            value={filters.categoryId}
            onChange={(event) => set({ categoryId: event.currentTarget.value })}
          >
            <option value="">All</option>
            {categoryOptions.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Status filter">
          <Select
            value={filters.status}
            onChange={(event) => set({ status: event.currentTarget.value })}
          >
            <option value="">All</option>
            <option value="n">Unreconciled</option>
            <option value="c">Cleared</option>
            <option value="y">Reconciled</option>
          </Select>
        </Field>
        <Field label="Min amount" error={minError}>
          <TextInput
            name="payment-min-amount"
            autoComplete="off"
            inputMode="decimal"
            placeholder="0.00"
            value={filters.minText}
            onChange={(event) => set({ minText: event.currentTarget.value })}
          />
        </Field>
        <Field label="Max amount" error={maxError}>
          <TextInput
            name="payment-max-amount"
            autoComplete="off"
            inputMode="decimal"
            placeholder="0.00"
            value={filters.maxText}
            onChange={(event) => set({ maxText: event.currentTarget.value })}
          />
        </Field>
        <Button size="sm" onClick={onClear}>
          Clear filters
        </Button>
      </div>
    </div>
  );
}
