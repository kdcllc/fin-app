/** Plain labels and helpers for the data-brokers pages. */
import { outlookErrorText } from "../../components";
import type { DataBrokerConsent, PrivacyReplyCategory, PrivacyReplyDecidedBy } from "../../core";
import { OutlookError } from "../../outlook";

export const CONSENT_LABELS: Readonly<Record<DataBrokerConsent, string>> = {
  self: "Myself",
  agreed: "Agreed — adult family member",
  guardian: "Guardian — minor or dependent",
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

/** Plain-language text for anything thrown by the module: never a raw code. */
export function errorText(e: unknown): string {
  if (e instanceof OutlookError) {
    const text = outlookErrorText(e);
    return LOOKS_LIKE_CODE.test(text) ? codeText(e.code) : text;
  }
  if (e instanceof Error) {
    const m = e.message.trim();
    if (m === "") return GENERIC_ERROR;
    return LOOKS_LIKE_CODE.test(m) ? codeText(m) : m;
  }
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
