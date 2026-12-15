/**
 * The statement's lines. Preview mode (no plan) is a read-only Date / Payee / Amount table; plan
 * mode adds the per-line choices (payee, action, account) and status. Pure presentation:
 * payees and memos come from files and render as plain text; money is integer cents.
 */
import type { LedgerAccount, PlanLineStatus, StatementImportPlan, StatementLine } from "../../core";
import { DataTable, Money, Select, TextInput, type DataTableColumn } from "../../components";

export interface LineChoice {
  action: "import" | "link" | "ignore";
  counterpart: string;
  payee: string;
}

type PlannedLine = StatementImportPlan["lines"][number];

const STATUS_LABELS: Record<PlanLineStatus, string> = {
  new: "New",
  match: "Matches existing",
  already_imported: "Already imported",
  ignored_before: "Skipped before",
};

const HINTS = {
  payee_default: "(payee default)",
  payee_history: "(last used)",
  uncategorized: "(uncategorized)",
} as const;

export interface StatementLinesTableProps {
  statementLines: StatementLine[];
  /** null: preview mode. */
  plan: StatementImportPlan | null;
  choices: Record<string, LineChoice>;
  onChoice: (key: string, patch: Partial<LineChoice>) => void;
  /** Open accounts only: no placeholder or archived accounts. */
  accounts: LedgerAccount[];
  disabled: boolean;
}

function lineNumber(plan: StatementImportPlan, line: PlannedLine): number {
  return plan.lines.indexOf(line) + 1;
}

export function StatementLinesTable({
  statementLines,
  plan,
  choices,
  onChoice,
  accounts,
  disabled,
}: StatementLinesTableProps) {
  if (plan === null) {
    const columns: Array<DataTableColumn<StatementLine>> = [
      { id: "date", header: "Date", width: "sm", cell: (l) => l.date },
      { id: "payee", header: "Payee", width: "fill", cell: (l) => l.payee ?? "" },
      {
        id: "amount",
        header: "Amount",
        width: "sm",
        align: "end",
        cell: (l) => <Money cents={l.amount_cents} />,
      },
    ];
    return (
      <DataTable
        aria-label="Statement lines"
        className="statements-lines"
        columns={columns}
        rows={statementLines}
        getRowId={(l) => String(statementLines.indexOf(l))}
      />
    );
  }

  const hasCheck = plan.lines.some((l) => l.check_number !== null && l.check_number !== "");
  const hasMemo = plan.lines.some((l) => l.memo !== null && l.memo !== "");
  const hasStatus = plan.lines.some((l) => l.status !== "new");
  const isReadOnly = (line: PlannedLine) =>
    line.status === "already_imported" || line.status === "ignored_before";

  const columns: Array<DataTableColumn<PlannedLine>> = [
    { id: "date", header: "Date", width: "sm", cell: (line) => line.date },
    ...(hasCheck
      ? [
          {
            id: "check",
            header: "Check",
            width: "xs" as const,
            cell: (line: PlannedLine) => line.check_number ?? "",
          },
        ]
      : []),
    {
      id: "payee",
      header: "Payee",
      width: "fill",
      cell: (line) => {
        const choice = choices[line.line_key];
        if (!isReadOnly(line) && choice?.action === "import") {
          return (
            <TextInput
              aria-label={`Payee for line ${lineNumber(plan, line)}`}
              value={choice.payee}
              title={choice.payee}
              disabled={disabled}
              onChange={(e) => onChoice(line.line_key, { payee: e.target.value })}
            />
          );
        }
        return line.payee ?? "";
      },
    },
    ...(hasMemo
      ? [
          {
            id: "memo",
            header: "Memo",
            width: "md" as const,
            cell: (line: PlannedLine) => line.memo ?? "",
          },
        ]
      : []),
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      cell: (line) => <Money cents={line.amount_cents} />,
    },
    ...(hasStatus
      ? [
          {
            id: "status",
            header: "Status",
            width: "md" as const,
            cell: (line: PlannedLine) => (
              <>
                {STATUS_LABELS[line.status]}
                {line.status === "match" && line.match !== null && (
                  <span className="statements-match">
                    {` ${line.match.date} ${line.match.payee_name ?? ""}`}
                  </span>
                )}
              </>
            ),
          },
        ]
      : []),
    {
      id: "action",
      header: "Action",
      width: "sm",
      cell: (line) => {
        const choice = choices[line.line_key];
        if (isReadOnly(line) || choice === undefined) return null;
        return (
          <Select
            aria-label={`Action for line ${lineNumber(plan, line)}`}
            value={choice.action}
            disabled={disabled}
            onChange={(e) =>
              onChoice(line.line_key, { action: e.target.value as LineChoice["action"] })
            }
          >
            <option value="import">Import</option>
            {line.status === "match" && <option value="link">Link to existing</option>}
            <option value="ignore">Skip</option>
          </Select>
        );
      },
    },
    {
      id: "account",
      header: "Category",
      width: "lg",
      cell: (line) => {
        const choice = choices[line.line_key];
        if (isReadOnly(line) || choice?.action !== "import") return null;
        const selected = accounts.find((a) => String(a.id) === choice.counterpart);
        const showHint =
          choice.counterpart === String(line.suggestion.account_id) &&
          !(
            line.suggestion.source === "uncategorized" &&
            (selected?.name ?? "").toLowerCase().startsWith("uncategorized")
          );
        return (
          <>
            <Select
              aria-label={`Counterpart for line ${lineNumber(plan, line)}`}
              value={choice.counterpart}
              title={selected?.name}
              disabled={disabled}
              onChange={(e) => onChoice(line.line_key, { counterpart: e.target.value })}
            >
              {accounts
                .filter((a) => a.id !== plan.account_id)
                .map((a) => (
                  <option key={a.id} value={String(a.id)}>
                    {a.name}
                  </option>
                ))}
            </Select>
            {showHint && (
              <span className="statements-hint">{` ${HINTS[line.suggestion.source]}`}</span>
            )}
          </>
        );
      },
    },
  ];

  return (
    <DataTable
      aria-label="Statement lines"
      className={
        hasCheck || hasMemo || hasStatus
          ? "statements-lines statements-lines--wide"
          : "statements-lines"
      }
      zebra
      columns={columns}
      rows={plan.lines}
      getRowId={(line) => line.line_key}
    />
  );
}
