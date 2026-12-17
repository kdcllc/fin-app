import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button, InlineAlert } from "../../components";
import {
  bankDetailsFieldsFor,
  type BankDetails,
  type BankDetailsField,
  type LedgerAccount,
  type Repositories,
} from "../../core";
import { ModuleSlot } from "../../modules/ModuleSlot";
import { INSTALLED_MODULES } from "../../modules/installed";
import type { ModuleCategorySetting } from "../../modules/types";
import { TYPE_LABELS, accountPath, describeSubtype } from "./account-utils";
import {
  BANK_GROUP_FIELDS,
  CONTACT_GROUP_FIELDS,
  NOTES_GROUP_FIELDS,
  fieldLabel,
  maskAccountNumber,
} from "./account-details-form";
import { CopyButton } from "./CopyButton";

export interface AccountDetailsViewProps {
  account: LedgerAccount;
  accountsById: Map<number, LedgerAccount>;
  /** Stored bank details; `null` when none are stored. */
  details: BankDetails | null;
  /** False when loading the bank details failed. */
  bankLoaded: boolean;
  /** Display text of the account's tax line, or `null` for none. */
  taxLineText: string | null;
  readOnly: boolean;
  /** Why closing or reopening failed, or `null`. */
  closeError?: string | null;
  onAddDetails: () => void;
  /** Settings of the active modules for an expense category; each renders nothing it cannot set. */
  categorySettings?: readonly ModuleCategorySetting[];
  repos?: Repositories;
  /** Called after a category setting was saved. */
  onCategorySettingChanged?: () => void;
}

const COPYABLE: readonly BankDetailsField[] = [
  "routing_number",
  "wire_routing_number",
  "swift_code",
  "account_number",
];
const OPEN_FAILED_MESSAGE = "Couldn't open the website.";

function NotSet(): JSX.Element {
  return <span className="account-details__unset">Not set</span>;
}

function httpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function Group({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="account-details__group">
      <h3 className="account-details__heading">{title}</h3>
      <dl className="account-details__list">{children}</dl>
    </section>
  );
}

function Row({
  label,
  children,
  wide = false,
  hideLabel = false,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
  /** Keep the label for assistive technology only (the group heading already says it). */
  hideLabel?: boolean;
}): JSX.Element {
  return (
    <div
      className={wide ? "account-details__row account-details__row--wide" : "account-details__row"}
    >
      <dt className={hideLabel ? "ui-visually-hidden" : undefined}>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function AccountDetailsView({
  account,
  accountsById,
  details,
  bankLoaded,
  taxLineText,
  readOnly,
  closeError = null,
  onAddDetails,
  categorySettings = [],
  repos,
  onCategorySettingChanged,
}: AccountDetailsViewProps): JSX.Element {
  const [shown, setShown] = useState(false);
  const [announcement, setAnnouncement] = useState({ text: "", seq: 0 });
  const [failure, setFailure] = useState({ text: "", seq: 0 });
  const failureRef = useRef<HTMLDivElement>(null);
  // Every result replaces the live region's child, so a repeated message is announced again.
  const announce = (text: string) => setAnnouncement((prev) => ({ text, seq: prev.seq + 1 }));
  // A failure shows as one visible alert (which announces itself); the next success clears it.
  // The alert announces itself, so the polite region is emptied: it must not keep an old "Copied".
  const fail = (text: string) => {
    setFailure((prev) => ({ text, seq: prev.seq + 1 }));
    setAnnouncement((prev) => ({ text: "", seq: prev.seq + 1 }));
  };
  const clearFailure = () =>
    setFailure((prev) => (prev.text === "" ? prev : { ...prev, text: "" }));

  useEffect(() => {
    if (failure.text !== "") failureRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [failure]);

  const subtype = account.subtype;
  const applicable = account.placeholder ? [] : bankDetailsFieldsFor(subtype);
  const parent = account.parent_id === null ? null : (accountsById.get(account.parent_id) ?? null);
  const subtypeLabel = describeSubtype(subtype);
  const allEmpty = details === null || applicable.every((field) => (details[field] ?? "") === "");

  function valueOf(field: BankDetailsField): ReactNode {
    const value = details?.[field] ?? "";
    if (value === "") return <NotSet />;
    if (field === "account_number") {
      return (
        <span className="account-details__secret">
          {shown ? (
            <span className="account-details__code">{value}</span>
          ) : (
            <>
              <span className="account-details__code" aria-hidden="true">
                {maskAccountNumber(value)}
              </span>
              <span className="ui-visually-hidden">
                {value.length > 4
                  ? `Account number ending in ${value.slice(-4)}`
                  : "Account number hidden"}
              </span>
            </>
          )}
          <Button
            size="sm"
            aria-label={shown ? "Hide account number" : "Show account number"}
            onClick={() => setShown((s) => !s)}
          >
            {shown ? "Hide" : "Show"}
          </Button>
        </span>
      );
    }
    if (field === "website") {
      const href = httpUrl(value);
      if (href === null) return <span className="account-details__multiline">{value}</span>;
      return (
        <button
          type="button"
          className="account-details__link"
          onClick={() => {
            void Promise.resolve()
              .then(() => openUrl(value))
              .then(clearFailure)
              .catch(() => fail(OPEN_FAILED_MESSAGE));
          }}
        >
          {value}
        </button>
      );
    }
    if (field === "address" || field === "notes") {
      return <span className="account-details__multiline">{value}</span>;
    }
    if (COPYABLE.includes(field)) {
      return <span className="account-details__code">{value}</span>;
    }
    return value;
  }

  function renderRows(fields: readonly BankDetailsField[]): ReactNode {
    return fields
      .filter((field) => applicable.includes(field))
      .map((field) => {
        const value = details?.[field] ?? "";
        const label = fieldLabel(field, subtype);
        return (
          <Row
            key={field}
            label={label}
            wide={field === "address" || field === "notes"}
            hideLabel={field === "notes"}
          >
            <span className="account-details__value">
              {valueOf(field)}
              {COPYABLE.includes(field) && value !== "" ? (
                <CopyButton
                  label={field === "swift_code" ? "SWIFT code" : label.toLowerCase()}
                  value={value}
                  onCopied={() => {
                    clearFailure();
                    announce("Copied");
                  }}
                  onFailed={fail}
                />
              ) : null}
            </span>
          </Row>
        );
      });
  }

  const groups: Array<{ title: string; fields: readonly BankDetailsField[] }> = [
    { title: "Bank details", fields: BANK_GROUP_FIELDS },
    { title: "Contact", fields: CONTACT_GROUP_FIELDS },
    { title: "Notes", fields: NOTES_GROUP_FIELDS },
  ];

  let bankArea: ReactNode = null;
  if (applicable.length > 0) {
    if (!bankLoaded) {
      bankArea = <p className="account-details__note">Bank details couldn&apos;t be loaded.</p>;
    } else if (allEmpty) {
      bankArea = (
        <div className="account-details__empty">
          <p className="account-details__note">No bank details yet.</p>
          {readOnly ? null : <Button onClick={onAddDetails}>Add bank details</Button>}
        </div>
      );
    } else {
      bankArea = groups.map((group) => (
        <Group key={group.title} title={group.title}>
          {renderRows(group.fields)}
        </Group>
      ));
    }
  }

  return (
    <div className="account-details">
      {readOnly ? (
        <InlineAlert tone="info">
          This book is read-only, so details can&apos;t be changed.
        </InlineAlert>
      ) : null}
      {closeError !== null ? <InlineAlert tone="error">{closeError}</InlineAlert> : null}
      {failure.text !== "" ? (
        <div ref={failureRef} key={failure.seq}>
          <InlineAlert tone="error">{failure.text}</InlineAlert>
        </div>
      ) : null}
      <Group title="General">
        <Row label="Name">{account.name}</Row>
        {account.archived ? (
          <Row label="Status">
            <span className="accounts-badge">Closed</span>
          </Row>
        ) : null}
        <Row label="Parent">{parent === null ? "None" : accountPath(parent, accountsById)}</Row>
        <Row label="Type">{TYPE_LABELS[account.type]}</Row>
        <Row label="Subtype">{subtypeLabel === "" ? <NotSet /> : subtypeLabel}</Row>
        <Row label="Last 4 digits">
          {account.last4 === null ? (
            <NotSet />
          ) : (
            <span className="account-details__code">{account.last4}</span>
          )}
        </Row>
        <Row label="Tax line">{taxLineText ?? <NotSet />}</Row>
      </Group>
      {account.type === "EXPENSE" && repos !== undefined && categorySettings.length > 0 ? (
        <div className="account-details__settings">
          {categorySettings.map((setting) => (
            <ModuleSlot key={setting.id} modules={INSTALLED_MODULES} slot={setting}>
              <setting.component
                repos={repos}
                accountId={account.id}
                onChanged={onCategorySettingChanged}
              />
            </ModuleSlot>
          ))}
        </div>
      ) : null}
      {bankArea}
      <div role="status" aria-live="polite" className="ui-visually-hidden">
        {announcement.text !== "" ? <span key={announcement.seq}>{announcement.text}</span> : null}
      </div>
    </div>
  );
}
