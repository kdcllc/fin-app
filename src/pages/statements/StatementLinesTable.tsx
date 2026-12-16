/**
 * The statement's lines. Preview mode (no plan) is a read-only Date / Payee / Amount table; plan
 * mode adds the per-line choices (payee, direction, action, category) and status. Pure
 * presentation: payees and memos come from files and render as plain text; money is integer cents.
 */
import { memo, useId, useMemo, useState } from "react";
import {
  statementNameKey,
  type LedgerAccount,
  type Payee,
  type PlanLineStatus,
  type StatementImportPlan,
  type StatementLine,
} from "../../core";
import {
  Button,
  Combobox,
  DataTable,
  Money,
  Select,
  type ComboboxOption,
  type DataTableColumn,
} from "../../components";
import { accountOptions } from "../account-options";
import { accountPath } from "../register/helpers";
import {
  isImportable,
  lineDirection,
  payeeNameKey,
  similarLines,
  type LineAction,
  type LineChoice,
  type LineDirection,
  type NamedLine,
} from "./line-choices";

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

const DIRECTION_LABELS: Record<LineDirection, string> = { in: "Money in", out: "Money out" };

/** Edits of one line; stable functions keep untouched rows from rendering again. */
export interface LineHandlers {
  onPayee: (key: string, text: string) => void;
  onCategory: (key: string, accountId: number) => void;
  onAction: (key: string, action: LineAction) => void;
  onDirection: (key: string, direction: LineDirection) => void;
  onApplySimilar: (key: string) => void;
}

export interface StatementLinesTableProps extends LineHandlers {
  statementLines: StatementLine[];
  /** null: preview mode. */
  plan: StatementImportPlan | null;
  choices: Record<string, LineChoice>;
  /** Directions the user set, by line key. */
  directions: Record<string, LineDirection>;
  /** Every account (parents included, for the category paths). */
  accounts: LedgerAccount[];
  /** Open payees; null while they load. */
  payees: Payee[] | null;
  disabled: boolean;
}

export function StatementLinesTable({ plan, ...rest }: StatementLinesTableProps) {
  return plan === null ? (
    <PreviewTable lines={rest.statementLines} directions={rest.directions} />
  ) : (
    <PlanTable plan={plan} {...rest} />
  );
}

function CheckDirection() {
  return <span className="statements-flag">Check direction</span>;
}

function PreviewTable({
  lines,
  directions,
}: {
  lines: StatementLine[];
  directions: Record<string, LineDirection>;
}) {
  const columns: Array<DataTableColumn<StatementLine>> = [
    { id: "date", header: "Date", width: "sm", cell: (l) => l.date },
    { id: "payee", header: "Payee", width: "fill", cell: (l) => l.payee ?? "" },
    {
      id: "amount",
      header: "Amount",
      width: "sm",
      align: "end",
      cell: (l) => (
        <>
          <Money cents={l.amount_cents} />
          {l.direction_uncertain === true && directions[l.line_key] === undefined && (
            <span className="statements-direction">
              <CheckDirection />
            </span>
          )}
        </>
      ),
    },
  ];
  return (
    <DataTable
      aria-label="Statement lines"
      className="statements-lines"
      columns={columns}
      rows={lines}
      getRowId={(l) => String(lines.indexOf(l))}
    />
  );
}

/** How the payee in the field was found; null when there is nothing to say. */
function payeeLabel(
  line: PlannedLine,
  choice: LineChoice,
  payeeKeys: ReadonlySet<string> | null,
): string | null {
  const key = payeeNameKey(choice.payee);
  if (key === "") return null;
  const match = line.payee_match;
  if (choice.set?.payee !== true && match.name !== null && key === payeeNameKey(match.name)) {
    if (match.kind === "strong") return "Matched";
    if (match.kind === "remembered") return "Remembered";
    return null;
  }
  return payeeKeys !== null && !payeeKeys.has(key) ? "New payee" : null;
}

interface PayeeCellProps {
  number: number;
  line: PlannedLine;
  choice: LineChoice;
  /** Shared by every row. */
  options: ComboboxOption[];
  payeeKeys: ReadonlySet<string> | null;
  similarCount: number;
  disabled: boolean;
  onPayee: LineHandlers["onPayee"];
  onApplySimilar: LineHandlers["onApplySimilar"];
}

const PayeeCell = memo(function PayeeCell({
  number,
  line,
  choice,
  options,
  payeeKeys,
  similarCount,
  disabled,
  onPayee,
  onApplySimilar,
}: PayeeCellProps) {
  const noteId = useId();
  // The line's candidates join the shared list only while its field has the focus.
  const [focused, setFocused] = useState(false);
  const { candidates } = line.payee_match;
  const shown = useMemo(() => {
    if (!focused || candidates.length === 0) return options;
    const ids = new Set(candidates.map((c) => c.payee_id));
    return [
      ...candidates.map((c) => ({ id: c.payee_id, label: c.name, group: "Suggested" })),
      ...options.filter((o) => !ids.has(o.id)),
    ];
  }, [focused, candidates, options]);
  const label = payeeLabel(line, choice, payeeKeys);
  const original = line.payee !== null && line.payee !== choice.payee ? line.payee : null;
  const onText = (text: string) => onPayee(line.line_key, text);
  return (
    <div onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <Combobox
        label={`Payee for line ${number}`}
        mode="free"
        value={choice.payee}
        title={choice.payee}
        options={shown}
        searchGroups={false}
        onChange={onText}
        onCreate={onText}
        disabled={disabled}
        describedBy={label !== null || original !== null ? noteId : undefined}
      />
      {(label !== null || original !== null) && (
        <span id={noteId} className="statements-line-note">
          {label !== null && <span className="statements-line-note__label">{label}</span>}
          {original !== null && (
            <span>
              Statement: <span title={original}>{original}</span>
            </span>
          )}
        </span>
      )}
      {similarCount > 0 && (
        <Button
          size="sm"
          disabled={disabled}
          className="statements-similar"
          title={`Copies what you set on line ${number}`}
          onClick={() => onApplySimilar(line.line_key)}
        >
          {`Apply to ${similarCount} similar ${similarCount === 1 ? "line" : "lines"}`}
        </Button>
      )}
    </div>
  );
});

interface CategoryInfo {
  name: string;
  path: string;
  /** Where the account sits, when another account has the same name. */
  parentPath: string | null;
}

interface CategoryCellProps {
  number: number;
  line: PlannedLine;
  choice: LineChoice;
  /** Shared by every row. */
  options: ComboboxOption[];
  selected: CategoryInfo | undefined;
  disabled: boolean;
  onCategory: LineHandlers["onCategory"];
}

const CategoryCell = memo(function CategoryCell({
  number,
  line,
  choice,
  options,
  selected,
  disabled,
  onCategory,
}: CategoryCellProps) {
  const noteId = useId();
  const name = selected?.name ?? "";
  // Text being typed to filter the list; null = the chosen account's name.
  const [typed, setTyped] = useState<string | null>(null);
  const suggestion = choice.suggestion ?? line.suggestion;
  const showHint =
    choice.counterpart === String(suggestion.account_id) &&
    !(suggestion.source === "uncategorized" && name.toLowerCase().startsWith("uncategorized"));
  const parentPath = selected?.parentPath ?? null;
  const hasNote = showHint || parentPath !== null;
  return (
    <>
      <Combobox
        label={`Category for line ${number}`}
        mode="select"
        value={typed ?? name}
        title={selected?.path}
        options={options}
        selectedId={Number(choice.counterpart)}
        onChange={(text) => setTyped(text === name ? null : text)}
        onSelect={(option) => {
          setTyped(null);
          onCategory(line.line_key, option.id);
        }}
        disabled={disabled}
        describedBy={hasNote ? noteId : undefined}
      />
      {hasNote && (
        <span id={noteId} className="statements-line-note">
          {parentPath !== null && <span>{parentPath}</span>}
          {showHint && <span>{HINTS[suggestion.source]}</span>}
        </span>
      )}
    </>
  );
});

function PlanTable({
  plan,
  statementLines,
  choices,
  directions,
  accounts,
  payees,
  disabled,
  onPayee,
  onCategory,
  onAction,
  onDirection,
  onApplySimilar,
}: StatementLinesTableProps & { plan: StatementImportPlan }) {
  const categoryOptions = useMemo(
    () => accountOptions(accounts, { excludeId: plan.account_id }),
    [accounts, plan.account_id],
  );
  const categories = useMemo(() => {
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const uses = new Map<string, number>();
    for (const o of categoryOptions) uses.set(o.label, (uses.get(o.label) ?? 0) + 1);
    const infos = new Map<string, CategoryInfo>();
    for (const account of accounts) {
      const parent = account.parent_id === null ? undefined : byId.get(account.parent_id);
      const shared = (uses.get(account.name) ?? 0) > 1;
      infos.set(String(account.id), {
        name: account.name,
        path: accountPath(account, byId),
        parentPath: shared && parent !== undefined ? accountPath(parent, byId) : null,
      });
    }
    return infos;
  }, [accounts, categoryOptions]);
  const payeeOptions = useMemo<ComboboxOption[]>(
    () => (payees ?? []).map((p) => ({ id: p.id, label: p.name, group: "All payees" })),
    [payees],
  );
  const payeeKeys = useMemo(
    () => (payees === null ? null : new Set(payees.map((p) => payeeNameKey(p.name)))),
    [payees],
  );
  const numbers = useMemo(
    () => new Map(plan.lines.map((l, i) => [l.line_key, i + 1])),
    [plan.lines],
  );
  const named = useMemo<NamedLine[]>(
    () =>
      plan.lines.map((l) => ({
        line_key: l.line_key,
        status: l.status,
        nameKey: statementNameKey(l.payee),
      })),
    [plan.lines],
  );
  // A switched line shows its new amount at once, while the plan is made again.
  // With a repeated key the plan keeps the first line.
  const amounts = useMemo(() => {
    const byKey = new Map<string, number>();
    for (const l of statementLines) {
      if (!byKey.has(l.line_key)) byKey.set(l.line_key, l.amount_cents);
    }
    return byKey;
  }, [statementLines]);

  const hasCheck = plan.lines.some((l) => l.check_number !== null && l.check_number !== "");
  const hasMemo = plan.lines.some((l) => l.memo !== null && l.memo !== "");
  const hasStatus = plan.lines.some((l) => l.status !== "new");
  const numberOf = (line: PlannedLine) => numbers.get(line.line_key) ?? 0;

  function directionControl(line: PlannedLine, cents: number) {
    const current = lineDirection({ amount_cents: cents });
    const other: LineDirection = current === "in" ? "out" : "in";
    return (
      <span className="statements-direction">
        {line.direction_uncertain === true && directions[line.line_key] === undefined && (
          <CheckDirection />
        )}
        <span>{DIRECTION_LABELS[current]}</span>
        <Button
          size="sm"
          disabled={disabled}
          title={`Switch to ${DIRECTION_LABELS[other].toLowerCase()}`}
          aria-label={`Switch line ${numberOf(line)} to ${DIRECTION_LABELS[other].toLowerCase()}`}
          onClick={() => onDirection(line.line_key, other)}
        >
          Switch
        </Button>
      </span>
    );
  }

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
        if (!isImportable(line) || choice?.action !== "import") return line.payee ?? "";
        return (
          <PayeeCell
            number={numberOf(line)}
            line={line}
            choice={choice}
            options={payeeOptions}
            payeeKeys={payeeKeys}
            similarCount={
              choice.set === undefined ? 0 : similarLines(named, choices, line.line_key).length
            }
            disabled={disabled}
            onPayee={onPayee}
            onApplySimilar={onApplySimilar}
          />
        );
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
      cell: (line) => {
        const cents = amounts.get(line.line_key) ?? line.amount_cents;
        return (
          <>
            <Money cents={cents} />
            {isImportable(line) && directionControl(line, cents)}
          </>
        );
      },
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
        if (!isImportable(line) || choice === undefined) return null;
        return (
          <Select
            aria-label={`Action for line ${numberOf(line)}`}
            value={choice.action}
            disabled={disabled}
            onChange={(e) => onAction(line.line_key, e.target.value as LineAction)}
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
        if (!isImportable(line) || choice?.action !== "import") return null;
        return (
          <CategoryCell
            number={numberOf(line)}
            line={line}
            choice={choice}
            options={categoryOptions}
            selected={categories.get(choice.counterpart)}
            disabled={disabled}
            onCategory={onCategory}
          />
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
