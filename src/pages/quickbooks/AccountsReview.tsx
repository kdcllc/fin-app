import type { AccountType, QuickbooksAccountPlan } from "../../core";
import { DataTable, InlineAlert, Money, Select } from "../../components";
import type { DataTableColumn } from "../../components";
import { SUBTYPES_BY_TYPE, TYPE_LABELS } from "../accounts/account-utils";
import { isDecidable, validSubtype, type QuickbooksImportState } from "./use-quickbooks-import";

const ACCOUNT_TYPES: AccountType[] = ["ASSET", "LIABILITY", "INCOME", "EXPENSE", "EQUITY"];

const SUBTYPE_LABELS: Record<string, string> = {
  bank: "Bank",
  cash: "Cash",
  savings: "Savings",
  credit_card: "Credit card",
  loan: "Loan",
};

const MAX_DEPTH = 6;

function depthOf(fullName: string): number {
  return Math.min(fullName.split(":").length - 1, MAX_DEPTH);
}

function leafName(fullName: string): string {
  const parts = fullName.split(":");
  return (parts[parts.length - 1] ?? fullName).trim();
}

function sameName(a: string, b: string): boolean {
  return a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
}

interface AccountsReviewProps {
  qb: QuickbooksImportState;
  accounts: QuickbooksAccountPlan[];
}

export function AccountsReview({ qb, accounts }: AccountsReviewProps) {
  const busy = qb.busy !== null;

  function actionCell(account: QuickbooksAccountPlan) {
    if (!isDecidable(account)) {
      return (
        <div className="quickbooks-stack quickbooks-stack--tight">
          <span>{account.action === "skip" ? "Skipped" : "Already imported"}</span>
          {account.reason !== null && <span className="quickbooks-note">{account.reason}</span>}
        </div>
      );
    }
    const choice = qb.choiceFor(account);
    const untypedCandidates = account.ledger_type === null;
    const selectValue = choice.kind === "match" ? String(choice.account_id) : "create";
    const createType = choice.kind === "create" ? choice.ledger_type : null;
    const archivedLookalike =
      choice.kind === "create" && createType !== null
        ? account.match_candidates.find(
            (candidate) =>
              candidate.archived &&
              candidate.type === createType &&
              sameName(candidate.name, leafName(account.full_name)),
          )
        : undefined;

    return (
      <div className="quickbooks-stack quickbooks-stack--tight">
        <Select
          aria-label={`fin-app account for ${account.full_name}`}
          disabled={busy}
          value={selectValue}
          onChange={(event) => {
            const value = event.currentTarget.value;
            if (value === "create") {
              const type = account.ledger_type;
              qb.setAccountChoice(account.key, {
                kind: "create",
                ledger_type: type,
                subtype: validSubtype(type, account.subtype),
              });
            } else {
              qb.setAccountChoice(account.key, {
                kind: "match",
                account_id: Number.parseInt(value, 10),
              });
            }
          }}
        >
          <option value="create">Create new</option>
          {account.match_candidates.map((candidate) => {
            const typeSuffix = untypedCandidates ? ` — ${TYPE_LABELS[candidate.type]}` : "";
            const archived = candidate.archived ? " (archived)" : "";
            return (
              <option key={candidate.account_id} value={String(candidate.account_id)}>
                {`${candidate.name}${typeSuffix}${archived}`}
              </option>
            );
          })}
        </Select>
        {choice.kind === "create" && (
          <div className="quickbooks-type-row">
            <Select
              aria-label={`Type for ${account.full_name}`}
              disabled={busy}
              value={createType ?? ""}
              onChange={(event) => {
                const value = event.currentTarget.value;
                const type = value === "" ? null : (value as AccountType);
                qb.setAccountChoice(account.key, {
                  kind: "create",
                  ledger_type: type,
                  subtype: validSubtype(type, choice.subtype),
                });
              }}
            >
              {createType === null && <option value="">Choose a type</option>}
              {ACCOUNT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {TYPE_LABELS[type]}
                </option>
              ))}
            </Select>
            <Select
              aria-label={`Subtype for ${account.full_name}`}
              disabled={busy || createType === null}
              value={choice.subtype ?? ""}
              onChange={(event) => {
                const value = event.currentTarget.value;
                qb.setAccountChoice(account.key, {
                  kind: "create",
                  ledger_type: createType,
                  subtype: validSubtype(
                    createType,
                    value === "" ? null : (value as typeof choice.subtype),
                  ),
                });
              }}
            >
              <option value="">No subtype</option>
              {(createType === null ? [] : (SUBTYPES_BY_TYPE[createType] ?? [])).map((subtype) => (
                <option key={subtype} value={subtype}>
                  {SUBTYPE_LABELS[subtype] ?? subtype}
                </option>
              ))}
            </Select>
          </div>
        )}
        {choice.kind === "create" && createType === null && (
          <InlineAlert tone="warning">
            {`Choose a type — QuickBooks did not give a usable type for ${account.full_name}.`}
          </InlineAlert>
        )}
        {archivedLookalike !== undefined && (
          <InlineAlert tone="info">
            {`An archived fin-app account “${archivedLookalike.name}” has the same name and type — Create new adds a second one. Choose it above to use it instead.`}
          </InlineAlert>
        )}
        {choice.kind === "create" && account.archived && (
          <span className="quickbooks-note">
            Will be created archived (inactive in QuickBooks).
          </span>
        )}
        {account.reason !== null && choice.kind === "match" && (
          <span className="quickbooks-note">{account.reason}</span>
        )}
      </div>
    );
  }

  function balanceCell(account: QuickbooksAccountPlan) {
    const qbBalance = account.qb_balance_cents;
    const computed = account.computed_balance_cents;
    if (qbBalance === null && computed === null) return null;
    const differs = qbBalance !== null && computed !== null && qbBalance !== computed;
    return (
      <div className="quickbooks-stack quickbooks-stack--tight">
        {qbBalance !== null && (
          <span>
            <span className="quickbooks-note">QuickBooks </span>
            <Money cents={qbBalance} />
          </span>
        )}
        {differs && (
          <>
            <span>
              <span className="quickbooks-note">From transactions </span>
              <Money cents={computed} />
            </span>
            <InlineAlert tone="warning">
              The QuickBooks balance differs from the imported transactions.
            </InlineAlert>
          </>
        )}
      </div>
    );
  }

  const columns: Array<DataTableColumn<QuickbooksAccountPlan>> = [
    {
      id: "account",
      header: "QuickBooks account",
      cell: (account) => (
        <span className="quickbooks-account-name" data-depth={depthOf(account.full_name)}>
          {account.full_name}
        </span>
      ),
    },
    { id: "type", header: "QuickBooks type", width: "md", cell: (a) => a.qb_type_label },
    { id: "balance", header: "Balance", align: "end", width: "md", cell: balanceCell },
    { id: "action", header: "fin-app account", width: "lg", cell: actionCell },
  ];

  return (
    <DataTable
      aria-label="QuickBooks accounts"
      columns={columns}
      rows={accounts}
      getRowId={(account) => `qb-account-${account.key}`}
    />
  );
}
