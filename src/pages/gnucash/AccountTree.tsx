import { Checkbox } from "../../components";
import type { AccountTreeNode } from "./model";
import { ACCOUNT_ELIGIBLE_TYPES } from "./model";

interface AccountTreeProps {
  nodes: AccountTreeNode[];
  /** When set, eligible accounts render as checkboxes bound to this selection. */
  selection?: { guids: string[]; onToggle: (guid: string, checked: boolean) => void };
  ariaLabel: string;
}

function TreeNodes({ nodes, selection }: Omit<AccountTreeProps, "ariaLabel">) {
  return (
    <ul className="gnucash-tree">
      {nodes.map((node) => {
        const { account } = node;
        const isEligible = !account.placeholder && ACCOUNT_ELIGIBLE_TYPES.has(account.account_type);
        return (
          <li key={account.guid} className="gnucash-tree__node">
            {selection !== undefined && isEligible ? (
              <Checkbox
                label={account.full_path}
                checked={selection.guids.includes(account.guid)}
                onChange={(event) => selection.onToggle(account.guid, event.currentTarget.checked)}
              />
            ) : (
              <span className={isEligible ? undefined : "gnucash-tree__muted"}>
                {account.full_path}
              </span>
            )}
            {node.children.length > 0 ? (
              <TreeNodes nodes={node.children} selection={selection} />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

export function AccountTree({ nodes, selection, ariaLabel }: AccountTreeProps) {
  return (
    <div className="gnucash-tree-wrap" role="group" aria-label={ariaLabel}>
      <TreeNodes nodes={nodes} selection={selection} />
    </div>
  );
}
