import type { KeyboardEvent } from "react";
import { Field, TextInput } from "../../components";

interface EntitySearchBoxProps {
  /** Plural noun used in the label, e.g. "payees". */
  noun: string;
  value: string;
  onChange: (value: string) => void;
  matchCount: number;
  totalCount: number;
}

export function EntitySearchBox({
  noun,
  value,
  onChange,
  matchCount,
  totalCount,
}: EntitySearchBoxProps) {
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape" && value !== "") {
      event.preventDefault();
      event.stopPropagation();
      onChange("");
    }
  }

  return (
    <div className="entity-search">
      <Field label={`Search ${noun}`} className="entity-search__field">
        <TextInput
          type="search"
          value={value}
          autoComplete="off"
          spellCheck={false}
          placeholder="Type to filter…"
          onChange={(event) => onChange(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
      </Field>
      <p className="entity-search__count" aria-live="polite">
        {`${matchCount} of ${totalCount}`}
      </p>
    </div>
  );
}
