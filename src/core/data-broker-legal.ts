/**
 * Picks what a request may rest on, from the person's state of residence.
 *
 * Rule: never cite a law that does not cover the person, and never claim a residency or
 * status they do not have. Where no law applies, the request is a polite, voluntary ask.
 * The state list is a starting point and must be checked by a lawyer before any customer
 * relies on it.
 */
import type { LegalBasis, PersonProfile } from "./data-broker-types";
import { personStates } from "./data-broker-types";

/** One state's consumer privacy law as a letter cites it. */
export interface StateLaw {
  readonly state: string;
  readonly name: string;
  readonly response_days: number;
  readonly regulator: string;
}

const law = (state: string, name: string, response_days: number, regulator: string): StateLaw => ({
  state,
  name,
  response_days,
  regulator,
});

// Verify before platform use: a lawyer must check this list.
const ROWS: readonly StateLaw[] = [
  law("CA", "the California Consumer Privacy Act", 45, "the California Privacy Protection Agency"),
  law("CO", "the Colorado Privacy Act", 45, "the Colorado Attorney General"),
  law("CT", "the Connecticut Data Privacy Act", 45, "the Connecticut Attorney General"),
  law("DE", "the Delaware Personal Data Privacy Act", 45, "the Delaware Department of Justice"),
  law(
    "IA",
    "Iowa's consumer data protection law (Iowa Code chapter 715D)",
    90,
    "the Iowa Attorney General",
  ),
  law("IN", "the Indiana Consumer Data Protection Act", 45, "the Indiana Attorney General"),
  law("KY", "the Kentucky Consumer Data Protection Act", 45, "the Kentucky Attorney General"),
  law(
    "MD",
    "the Maryland Online Data Privacy Act",
    45,
    "the Maryland Attorney General's Consumer Protection Division",
  ),
  law("MN", "the Minnesota Consumer Data Privacy Act", 45, "the Minnesota Attorney General"),
  law(
    "MT",
    "the Montana Consumer Data Privacy Act",
    45,
    "the Montana Office of Consumer Protection",
  ),
  law("NE", "the Nebraska Data Privacy Act", 45, "the Nebraska Attorney General"),
  law("NH", "the New Hampshire Data Privacy Act", 45, "the New Hampshire Attorney General"),
  law("NJ", "the New Jersey Data Privacy Act", 45, "the New Jersey Division of Consumer Affairs"),
  law("OR", "the Oregon Consumer Privacy Act", 45, "the Oregon Department of Justice"),
  law(
    "RI",
    "the Rhode Island Data Transparency and Privacy Protection Act",
    45,
    "the Rhode Island Attorney General",
  ),
  law("TN", "the Tennessee Information Protection Act", 45, "the Tennessee Attorney General"),
  law("TX", "the Texas Data Privacy and Security Act", 45, "the Texas Attorney General"),
  law("UT", "the Utah Consumer Privacy Act", 45, "the Utah Division of Consumer Protection"),
  law(
    "VA",
    "the Virginia Consumer Data Protection Act",
    45,
    "the Office of the Attorney General of Virginia",
  ),
];

export const STATE_LAWS: ReadonlyMap<string, StateLaw> = new Map(ROWS.map((r) => [r.state, r]));

/**
 * States with a comprehensive consumer privacy law that includes a deletion right.
 * California is handled on its own (CCPA) in legalBasis.
 */
export const STATES_WITH_DELETION_RIGHT: ReadonlySet<string> = new Set(
  ROWS.map((r) => r.state).filter((s) => s !== "CA"),
);

/**
 * The law a letter may cite: only when legalBasis would cite one, never for a guardian's
 * (minor's) request.
 */
export function stateLaw(residenceState: string, person: PersonProfile): StateLaw | null {
  if (person.consent === "guardian") return null;
  if (legalBasis(residenceState, person) === "voluntary") return null;
  return STATE_LAWS.get(residenceState) ?? null;
}

/** The household's state decides, and only if the person is recorded as living there. */
export function legalBasis(residenceState: string, person: PersonProfile): LegalBasis {
  if (!personStates(person).has(residenceState)) return "voluntary";
  if (residenceState === "CA") return "ccpa";
  if (STATES_WITH_DELETION_RIGHT.has(residenceState)) return "state_privacy_law";
  return "voluntary";
}
