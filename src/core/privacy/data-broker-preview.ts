/**
 * Preview of the first letter for each family member: the real composition, from the stored (or a
 * draft) subject and body templates and custom fields, for one broker. Reads only; it queues,
 * records and sends nothing, so a preview can run on every keystroke of the template editor.
 */
import { activeCatalog, loadActiveCatalog } from "./data-broker-catalog";
import { channelFor, checkWording, composeDirect } from "./data-broker-letters";
import {
  bookHousehold,
  loadTemplateSetup,
  templateFor,
  type TemplateDraft,
} from "./data-broker-queue";
import type { Repositories } from "../index";

export type PreviewStatus =
  /** The letter composed; `subject` and `body` are set. */
  | "letter"
  /** The member has not given consent; no letter is made for them. */
  | "no_consent"
  /** The broker has no mailbox in the catalog, so no letter is sent by email. */
  | "no_email"
  /** A draft template broke a rule; the default letter is shown and `reason` lists the rules. */
  | "template_fallback"
  /** No broker with an email address is in the catalog. */
  | "no_broker";

export interface LetterPreview {
  member_id: number;
  member_name: string;
  consent: "self" | "agreed" | "none";
  broker_id: string | null;
  broker_name: string | null;
  status: PreviewStatus;
  /** Why there is no letter, or which template rules failed; null for a clean letter. */
  reason: string | null;
  subject: string | null;
  body: string | null;
}

export interface PreviewOptions {
  /** Only this member; every member (not archived) when absent. */
  memberId?: number;
  /** Only this broker; the first active broker with an email address when absent. */
  brokerId?: string;
  /** Templates and fields not yet saved. */
  draft?: TemplateDraft;
  /** The date for `{date}`; now when absent. */
  now?: Date;
}

/** The letters the next send would make for the chosen member(s) and broker; writes nothing. */
export async function previewLetters(
  repos: Repositories,
  options: PreviewOptions = {},
): Promise<LetterPreview[]> {
  await loadActiveCatalog(repos);
  const settings = await repos.privacySettings.get();
  const members = (await repos.privacyMembers.list()).filter(
    (m) => options.memberId === undefined || m.id === options.memberId,
  );
  const catalog = activeCatalog();
  const broker =
    options.brokerId !== undefined
      ? catalog.find((b) => b.id === options.brokerId)
      : catalog.find((b) => channelFor(b).channel === "email");
  const base = (m: (typeof members)[number]) => ({
    member_id: m.id,
    member_name: m.full_name,
    consent: m.consent,
    broker_id: broker?.id ?? null,
    broker_name: broker?.name ?? null,
    subject: null,
    body: null,
  });
  if (broker === undefined) {
    return members.map((m) => ({
      ...base(m),
      status: "no_broker" as const,
      reason: "no broker with an email address in the catalog",
    }));
  }
  const setup = await loadTemplateSetup(repos, options.draft);
  const household = bookHousehold(settings, await repos.privacyMembers.list());
  const { wording } = checkWording(settings.letter_intro, settings.letter_closing);
  const now = options.now ?? new Date();
  return members.map((m): LetterPreview => {
    if (m.consent === "none") {
      return { ...base(m), status: "no_consent", reason: "no consent given for this person" };
    }
    const a = composeDirect(household, broker, `m${m.id}`, wording, templateFor(setup, m.id, now));
    if (a.channel !== "email") {
      return { ...base(m), status: "no_email", reason: "this broker has no email address" };
    }
    const fellBack = setup.templateFailed || setup.defaultFor.has(m.id);
    return {
      ...base(m),
      status: fellBack ? "template_fallback" : "letter",
      reason: fellBack ? setup.errors.join("; ") : null,
      subject: a.subject,
      body: a.body,
    };
  });
}
