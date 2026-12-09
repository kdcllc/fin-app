import { ArrowDown, ArrowUp } from "lucide-react";
import { Button, Checkbox, Field, IconButton, Select, TextInput } from "../../components";
import {
  ACCOUNT_VIEW_PRESETS,
  type AccountViewCriteria,
  type AccountViewRef,
  type AccountViewRow,
  type AccountViewSort,
  type AccountViewSortKey,
  type SavedAccountView,
} from "../../core";
import {
  parseRefValue,
  refValue,
  SORT_OPTIONS,
  SUBTYPE_FILTERS,
  toggled,
  TYPE_FILTERS,
} from "./account-utils";

export interface ViewsBarProps {
  asOf: string;
  onAsOf: (value: string) => void;
  viewRef: AccountViewRef;
  savedViews: SavedAccountView[];
  hasSelectedSaved: boolean;
  modified: boolean;
  onSelectView: (ref: AccountViewRef) => void;
  onSaveView: () => void;
  onOpenViewForm: (kind: "create" | "rename") => void;
  onDeleteView: () => void;
  criteria: AccountViewCriteria;
  onPatch: (patch: Partial<AccountViewCriteria>) => void;
  onClear: () => void;
  pickRows: AccountViewRow[];
  sort: AccountViewSort;
  onSort: (next: AccountViewSort) => void;
}

export function ViewsBar(props: ViewsBarProps) {
  const { criteria, onPatch, sort } = props;
  return (
    <div className="accounts-views">
      <div className="accounts-views__row">
        <Field label="As of" className="accounts-asof">
          <TextInput
            type="date"
            value={props.asOf}
            onChange={(e) => props.onAsOf(e.target.value)}
          />
        </Field>
        <Select
          aria-label="Account view"
          value={refValue(props.viewRef)}
          onChange={(e) => {
            const ref = parseRefValue(e.target.value);
            if (ref !== null) props.onSelectView(ref);
          }}
        >
          <optgroup label="Presets">
            {ACCOUNT_VIEW_PRESETS.map((p) => (
              <option key={p.id} value={`preset:${p.id}`}>
                {p.name}
              </option>
            ))}
          </optgroup>
          {props.savedViews.length > 0 && (
            <optgroup label="Saved views">
              {props.savedViews.map((v) => (
                <option key={v.id} value={`saved:${v.id}`}>
                  {v.name}
                </option>
              ))}
            </optgroup>
          )}
        </Select>
        {props.modified ? (
          <span className="accounts-badge" aria-label="View modified">
            Modified
          </span>
        ) : null}
        <Button
          size="sm"
          disabled={!props.hasSelectedSaved || !props.modified}
          onClick={props.onSaveView}
        >
          Save view
        </Button>
        <Button size="sm" onClick={() => props.onOpenViewForm("create")}>
          Save as new view
        </Button>
        {props.hasSelectedSaved ? (
          <>
            <Button size="sm" onClick={() => props.onOpenViewForm("rename")}>
              Rename view
            </Button>
            <Button size="sm" variant="danger" onClick={props.onDeleteView}>
              Delete view
            </Button>
          </>
        ) : null}
      </div>

      <div className="accounts-views__row" role="group" aria-label="Account filters">
        {TYPE_FILTERS.map(({ value, label }) => (
          <Checkbox
            key={value}
            label={label}
            checked={criteria.types.includes(value)}
            onChange={(e) => onPatch({ types: toggled(criteria.types, value, e.target.checked) })}
          />
        ))}
        {SUBTYPE_FILTERS.map(({ value, label }) => (
          <Checkbox
            key={value}
            label={label}
            checked={criteria.subtypes.includes(value)}
            onChange={(e) =>
              onPatch({ subtypes: toggled(criteria.subtypes, value, e.target.checked) })
            }
          />
        ))}
        <Checkbox
          label="Hide zero balances"
          checked={criteria.hideZero}
          onChange={(e) => onPatch({ hideZero: e.target.checked })}
        />
        <Checkbox
          label="Show archived"
          checked={criteria.includeArchived}
          onChange={(e) => onPatch({ includeArchived: e.target.checked })}
        />
      </div>

      <div className="accounts-views__row">
        <TextInput
          type="search"
          aria-label="Search accounts"
          placeholder="Search accounts"
          maxLength={200}
          value={criteria.search}
          onChange={(e) => onPatch({ search: e.target.value })}
        />
        <Select
          multiple
          aria-label="Pick accounts"
          className="accounts-pick"
          value={criteria.accountIds.map(String)}
          onChange={(e) =>
            onPatch({ accountIds: Array.from(e.target.selectedOptions, (o) => Number(o.value)) })
          }
        >
          {props.pickRows.map((row) => (
            <option key={row.account.id} value={row.account.id}>
              {row.path}
            </option>
          ))}
        </Select>
        <Button size="sm" onClick={props.onClear}>
          Clear filters
        </Button>
        <Select
          aria-label="Sort accounts"
          value={sort.key}
          onChange={(e) => {
            const key = e.target.value as AccountViewSortKey;
            props.onSort({ key, direction: key === "tree" ? "asc" : sort.direction });
          }}
        >
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
        <IconButton
          label="Sort direction"
          disabled={sort.key === "tree"}
          icon={sort.direction === "asc" ? <ArrowUp size={16} /> : <ArrowDown size={16} />}
          onClick={() =>
            props.onSort({ ...sort, direction: sort.direction === "asc" ? "desc" : "asc" })
          }
        />
        <span className="accounts-sort-dir">
          {sort.direction === "asc" ? "Ascending" : "Descending"}
        </span>
      </div>
    </div>
  );
}
