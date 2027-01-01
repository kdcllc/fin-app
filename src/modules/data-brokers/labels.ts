/** Plain labels and helpers for the data-brokers pages. */
import { useEffect, useSyncExternalStore } from "react";
import { outlookErrorText } from "../../components";
import { formatLongDate, parseIso } from "../../components/date-utils";
import { validationMessage } from "../../components/error-text";
import {
  activeCatalog,
  CatalogRefreshError,
  loadActiveCatalog,
  unregisteredIds,
  type DataBroker,
  type DataBrokerConsent,
  type Repositories,
  PrivacyReplyCategory,
  PrivacyReplyDecidedBy,
  SightingLabel,
  SightingStatus,
} from "../../core";
import { OutlookError } from "../../outlook";

export const CONSENT_LABELS: Readonly<Record<DataBrokerConsent, string>> = {
  self: "Myself",
  agreed: "Agreed — adult family member",
  none: "Skipped — no consent",
};

export const US_STATES: readonly string[] = [
  "AL",
  "AK",
  "AZ",
  "AR",
  "CA",
  "CO",
  "CT",
  "DE",
  "DC",
  "FL",
  "GA",
  "HI",
  "ID",
  "IL",
  "IN",
  "IA",
  "KS",
  "KY",
  "LA",
  "ME",
  "MD",
  "MA",
  "MI",
  "MN",
  "MS",
  "MO",
  "MT",
  "NE",
  "NV",
  "NH",
  "NJ",
  "NM",
  "NY",
  "NC",
  "ND",
  "OH",
  "OK",
  "OR",
  "PA",
  "RI",
  "SC",
  "SD",
  "TN",
  "TX",
  "UT",
  "VT",
  "VA",
  "WA",
  "WV",
  "WI",
  "WY",
];

const GENERIC_ERROR = "Something went wrong. Try again.";

const CODE_TEXT: Readonly<Record<string, string>> = {
  no_consent: "Not sent: this person is skipped, so no letter goes out.",
  already_sending: "A send is already running. Wait for it to finish.",
  already_checking: "A check for replies is already running. Wait for it to finish.",
  record_failed:
    "The letter went out, but it could not be recorded here. Check the Not sent list before sending again.",
  send_unknown: "It is not known whether the letter was sent. Check your Sent folder first.",
  needs_read_permission: "Sign in again so fin-app can read broker replies.",
  sign_in_expired: "The Outlook sign-in has expired. Connect again.",
  admin_approval:
    "An administrator of your organization must approve fin-app once before this account can be used.",
  denied: "Microsoft did not allow this sign-in.",
  busy: "Microsoft is busy. Try again in a moment.",
  not_connected: "No Outlook account is connected. Connect one first.",
  invalid_client_id: "Microsoft did not accept the application (client) ID. Check it in settings.",
  cancelled: "Sign-in was cancelled.",
  timeout: "Sign-in took too long. Try again.",
  no_password_store:
    "This computer's password store is not available, so the sign-in cannot be kept.",
  offline: "Could not reach Microsoft. Check the internet connection and try again.",
  too_large: "The message is too large to send with Outlook.",
  bad_attachment: "A file to attach cannot be read.",
  bad_address: "Outlook did not accept one of the addresses.",
  rejected: "Outlook could not complete the request.",
};

/** A plain sentence for an error code; unknown codes get a generic sentence. */
export function codeText(code: string | null | undefined): string {
  if (code === null || code === undefined) return GENERIC_ERROR;
  return CODE_TEXT[code] ?? GENERIC_ERROR;
}

const LOOKS_LIKE_CODE = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$|^[a-z]+$/;

/**
 * Details for the console only: the kind of error and its code, never its message (which can hold
 * database text, paths or names).
 */
function logDetails(e: unknown): void {
  const code = (e as { code?: unknown } | null)?.code;
  console.warn(
    "[data-brokers] error",
    e instanceof Error ? e.name : typeof e,
    typeof code === "string" ? code : "",
  );
}

/** Plain-language text for anything thrown by the module: never a raw code or raw message. */
export function errorText(e: unknown): string {
  if (e instanceof OutlookError) {
    const text = outlookErrorText(e);
    return LOOKS_LIKE_CODE.test(text) ? codeText(e.code) : text;
  }
  if (e instanceof Error) {
    const own = validationMessage(e);
    if (own !== null) return own;
    const code = e.message.trim();
    if (!(code in CODE_TEXT)) logDetails(e);
    return codeText(code);
  }
  logDetails(e);
  return GENERIC_ERROR;
}

export const CATEGORY_LABELS: Readonly<Record<PrivacyReplyCategory, string>> = {
  done: "Done",
  needs_info: "Needs more information",
  confirm_link: "Confirmation link",
  refused: "Refused",
  no_record: "No record",
  acknowledged: "Acknowledged",
  auto_reply: "Automatic reply",
  needs_review: "Needs review",
};

export const DECIDED_BY_LABELS: Readonly<Record<PrivacyReplyDecidedBy, string>> = {
  rules: "Sorted by rules",
  model: "Sorted by local model",
  none: "Not sorted",
};

/** One entry per non-empty line. */
export function lines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

export const SIGHTING_LABEL_TEXT: Readonly<Record<SightingLabel, string>> = {
  possible: "Possible",
  likely: "Likely",
  confirmed: "Confirmed",
};

export const SIGHTING_STATUS_TEXT: Readonly<Record<SightingStatus, string>> = {
  seen: "Seen",
  gone: "Gone",
  back: "Back",
};

const SEARCH_CODE_TEXT: Readonly<Record<string, string>> = {
  no_key: "No Tavily key is stored. Add one in settings.",
  invalid_key: "Tavily did not accept the key. Check it in settings.",
  quota: "The Tavily plan has no searches left for now. Try again later.",
  busy: "Tavily is busy. Try again in a moment.",
  offline: "Could not reach Tavily. Check the internet connection and try again.",
  already_searching: "A search is already running. Wait for it to finish.",
  sightings_off: "Sightings are off. Turn them on in settings first.",
  no_address: "No address to search with.",
  rejected: "Tavily could not complete the search.",
  too_large: "Tavily sent back more than fin-app can read.",
  invalid_request: "The search could not be built for this person.",
  store_failed: "This computer's password store is not available.",
};

/** A plain sentence for a search error code or a `Error("code")` message. */
export function searchErrorText(e: unknown): string {
  const code =
    typeof e === "string"
      ? e
      : typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string"
        ? (e as { code: string }).code
        : e instanceof Error
          ? e.message
          : "";
  return SEARCH_CODE_TEXT[code] ?? GENERIC_ERROR;
}

/** Why a folder could not be read; the reader's own messages are never shown. */
export function folderErrorText(e: unknown): string {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  if (code === "invalid_request") return "That folder can't be read. Choose the export folder.";
  if (code === "too_large") return "That folder has too many or too large files to import.";
  if (code === "rejected") return "Some files in that folder could not be read.";
  return GENERIC_ERROR;
}

const IMPORT_CODE_TEXT: Readonly<Record<string, string>> = {
  missing_choice: "Choose keep, replace or add for every person that is already in the book.",
  duplicate_replace: "Two people cannot both replace the same person in the book.",
};

export function importErrorText(e: unknown): string {
  const own = validationMessage(e);
  if (own !== null) return own;
  const m = e instanceof Error ? e.message.trim() : "";
  return IMPORT_CODE_TEXT[m] ?? GENERIC_ERROR;
}

// The active broker catalog is shared by every page of the module: loaded once per open book, and
// re-announced after a refresh is applied so every mounted page re-renders with the new list.
let catalogVersion = 0;
let catalogLoadError: string | null = null;
let catalogLoadedFor: Repositories | null = null;
const catalogListeners = new Set<() => void>();

export const CATALOG_LOAD_ERROR_TEXT =
  "The saved broker list could not be read; the app's built-in list is in use.";

function announceCatalog(error: string | null): void {
  catalogLoadError = error;
  catalogVersion += 1;
  for (const l of catalogListeners) l();
}

/** Re-read the book's catalog and tell every mounted page (after Apply, or a failed refresh). */
export async function reloadCatalog(repos: Repositories): Promise<void> {
  catalogLoadedFor = repos;
  try {
    await loadActiveCatalog(repos);
    announceCatalog(null);
  } catch {
    announceCatalog(CATALOG_LOAD_ERROR_TEXT);
  }
}

/** The active catalog for the open book; loads it once and re-renders when it changes. */
export function useActiveCatalog(repos: Repositories): {
  catalog: readonly DataBroker[];
  unregistered: ReadonlySet<string>;
  loadError: string | null;
} {
  useSyncExternalStore(
    (l) => {
      catalogListeners.add(l);
      return () => catalogListeners.delete(l);
    },
    () => catalogVersion,
  );
  useEffect(() => {
    if (catalogLoadedFor !== repos) void reloadCatalog(repos);
  }, [repos]);
  return { catalog: activeCatalog(), unregistered: unregisteredIds(), loadError: catalogLoadError };
}

const REFRESH_FETCH_TEXT: Readonly<Record<string, string>> = {
  offline: "Could not reach the broker list. Check the internet connection and try again.",
  too_large: "The broker list is larger than fin-app can read.",
  busy: "A catalog check is already running. Try again in a moment.",
  rejected: "The broker list server did not send the list. Try again later.",
};

const REFRESH_PLAN_TEXT: Readonly<Record<string, string>> = {
  shape: "The broker list is not in the format fin-app expects, so nothing was changed.",
  missing_registry:
    "The broker list is missing one of the three state registries, so nothing was changed.",
  too_small:
    "The broker list has far fewer registered brokers than the catalog, so nothing was changed.",
};

/**
 * Plain text for a failed catalog check (never the underlying error's own message): a failed
 * fetch, a list the planner refused, a planner failure after a good fetch, or (neither) the
 * saved list that could not be read.
 */
export function refreshErrorText(e: unknown, fetchFailed: boolean, fetched = false): string {
  if (e instanceof CatalogRefreshError) {
    return (
      REFRESH_PLAN_TEXT[e.code] ?? "The broker list could not be used, so nothing was changed."
    );
  }
  if (!fetchFailed) {
    // The fetch worked: the planner failed, which has nothing to do with the saved list.
    if (fetched) return "The broker list could not be used, so nothing was changed.";
    return CATALOG_LOAD_ERROR_TEXT;
  }
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return (
    (typeof code === "string" ? REFRESH_FETCH_TEXT[code] : undefined) ??
    "The broker list could not be fetched. Nothing was changed."
  );
}

const OUTCOME_REASON_TEXT: Readonly<Record<string, string>> = {
  bad_domain: "no usable website",
  no_channel: "no usable mailbox or opt-out page",
  email_invalid: "mailbox not usable",
  rights_url_ignored: "opt-out page not on the broker's own site",
  duplicate_domain: "same site as another row",
  duplicate_mailbox: "same mailbox as another broker",
  id_collision: "name clashes with another broker",
  id_too_long: "site name too long",
  invalid_broker: "not a valid broker row",
  people_search: "hand-checked people-search site",
  not_in_catalog: "not in the catalog",
};

/** Plain text for an upstream outcome reason (codes from the planner; `same_as` rows say so). */
export function outcomeReasonText(reason: string | null): string {
  if (reason === null || reason === "") return "";
  return reason
    .split(",")
    .map((r) =>
      r.startsWith("same_as ") ? `merged into ${r.slice(8)}` : (OUTCOME_REASON_TEXT[r] ?? r),
    )
    .join("; ");
}

/** Short descriptions of the letter template's built-in placeholders, for the editor's chips. */
export const LETTER_PLACEHOLDER_HELP: Readonly<Record<string, string>> = {
  name: "The person's full name",
  first_name: "The person's first name",
  broker: "The broker's name",
  date: "Today's date",
  places: "The person's cities and states",
  intro: "Your letter intro (only in your own letters)",
  closing: "Your letter closing (only in your own letters)",
  request: "The fixed legal request; must appear once in the body",
  signer: "The name the letter is signed with",
};

/** A custom field key suggested from its label: lowercase letters, digits and `_`, 31 at most. */
export function customKeyFromLabel(label: string): string {
  return label
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .slice(0, 31)
    .replace(/_+$/, "");
}

/**
 * A stored date or timestamp as a long local calendar date ("Tuesday, December 1, 2026"). An ISO
 * timestamp is converted to the local day first; a plain date is used as it is. Stored values are
 * never changed. Text that is not a date is returned as it is.
 */
export function dateText(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const plain = /^\d{4}-\d{2}-\d{2}$/.test(value) ? parseIso(value) : null;
  if (plain !== null) return formatLongDate(plain);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return formatLongDate({ y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() });
}
