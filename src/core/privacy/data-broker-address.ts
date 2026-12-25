/**
 * Reading one typed address line for a household member ("street, city, state, postal code").
 * Pure; no SQL. Forgiving about how people write US addresses: the state and ZIP code in one
 * part ("WA 99999"), a lowercase code ("wa"), a full state name ("Washington"), a trailing
 * "USA", and commas inside the street ("42 Birch Lane, Apt 2"). The result's state is always
 * a two-letter capital code, as the member record requires.
 */
import type { Address } from "./data-broker-types";

const STATES: Readonly<Record<string, string>> = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  "district of columbia": "DC",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
  "puerto rico": "PR",
  guam: "GU",
  "u.s. virgin islands": "VI",
  "virgin islands": "VI",
  "american samoa": "AS",
  "northern mariana islands": "MP",
  "washington dc": "DC",
  "washington d.c.": "DC",
  "d.c.": "DC",
};
const CODES: ReadonlySet<string> = new Set(Object.values(STATES));

const ZIP_RE = /^\d{5}(?:-\d{4})?$/;
const COUNTRY_RE = /^(?:usa|u\.s\.a\.|us|u\.s\.|united states(?: of america)?)$/i;

/** A two-letter code for a typed state (code in any case, or the full name); null if unknown. */
export function stateCode(text: string): string | null {
  const t = text.trim().replace(/\s+/g, " ");
  if (/^[A-Za-z]{2}$/.test(t)) {
    const code = t.toUpperCase();
    return CODES.has(code) ? code : null;
  }
  return STATES[t.toLowerCase()] ?? STATES[t.toLowerCase().replace(/\./g, "")] ?? null;
}

const EXAMPLE = "42 Birch Lane, Oakmere, WA 99999";

/** Street-type words: the street ends at the last one (plus any unit after it). */
const STREET_WORD_RE =
  /^(?:st|street|ave|avenue|av|rd|road|dr|drive|ln|lane|blvd|boulevard|way|ct|court|pl|place|ter|terrace|cir|circle|hwy|highway|pkwy|parkway|trl|trail|loop|row|sq|square|plz|plaza|aly|alley)\.?$/i;
const UNIT_RE = /^(?:apt|apartment|unit|ste|suite|#|no\.?|fl|floor|bldg)\.?$/i;

/** Splits trailing state words (and a ZIP code) off `words`; null when they end in no state. */
function takeStateAndZip(
  words: string[],
): { rest: string[]; state: string; postal: string | null } | null {
  const w = [...words];
  let postal: string | null = null;
  if (w.length > 0 && ZIP_RE.test(w[w.length - 1])) postal = w.pop() as string;
  // Longest state name first ("West Virginia" before "Virginia").
  for (let n = Math.min(4, w.length); n >= 1; n -= 1) {
    const code = stateCode(w.slice(w.length - n).join(" "));
    if (code !== null) return { rest: w.slice(0, w.length - n), state: code, postal };
  }
  return null;
}

/** "42 Birch Lane Apt 2 Oakmere" -> street "42 Birch Lane Apt 2", city "Oakmere"; null if unclear. */
function splitStreetCity(words: string[]): { street: string | null; city: string } | null {
  if (words.length === 0) return null;
  if (!/\d/.test(words.join(" "))) return { street: null, city: words.join(" ") };
  let end = -1;
  for (let i = 0; i < words.length - 1; i += 1) if (STREET_WORD_RE.test(words[i])) end = i;
  if (end < 0) return null;
  // A unit right after the street word belongs to the street: "Apt 2", "#4", "Unit 12B".
  if (end + 1 < words.length - 1 && UNIT_RE.test(words[end + 1])) end += 2;
  else if (end + 1 < words.length - 1 && /^#\w+$/.test(words[end + 1])) end += 1;
  const city = words.slice(end + 1);
  if (city.length === 0) return null;
  return { street: words.slice(0, end + 1).join(" "), city: city.join(" ") };
}

/**
 * One address from a line. `line` (1-based) only labels the error. Street and postal code are
 * optional; city and state are needed. Commas are optional where the line can still be read
 * from the right: ZIP code, state, then city after the last street word.
 */
export function parseAddressLine(text: string, line = 1): { address: Address } | { error: string } {
  const at = `Line ${line}`;
  const parts = text
    .split(",")
    .map((p) => p.trim().replace(/\s+/g, " "))
    .filter((p) => p !== "");
  if (parts.length > 0 && COUNTRY_RE.test(parts[parts.length - 1])) parts.pop();
  if (parts.length > 0) {
    // "… WA 99999 USA" with no comma before the country.
    const words = parts[parts.length - 1].split(" ");
    if (words.length > 1 && COUNTRY_RE.test(words[words.length - 1])) {
      parts[parts.length - 1] = words.slice(0, -1).join(" ");
    }
  }
  if (parts.length === 0) {
    return { error: `${at}: write at least the city and state, for example ${EXAMPLE}.` };
  }

  // A ZIP code on its own after the state: "…, WA, 99999".
  let postal: string | null = null;
  if (parts.length >= 2 && ZIP_RE.test(parts[parts.length - 1])) postal = parts.pop() as string;

  const lastWords = parts.pop()?.split(" ") ?? [];
  const tail = takeStateAndZip(lastWords);
  if (tail === null) {
    const shown = lastWords.join(" ");
    return {
      error: `${at}: no US state found at the end of “${shown}”. End the line with the state's two-letter code, for example ${EXAMPLE}.`,
    };
  }
  postal = tail.postal ?? postal;
  const state = tail.state;

  // Words left before the state in the same part ("Oakmere WA") are the city, or street + city.
  let city: string;
  let street: string | null;
  if (tail.rest.length > 0) {
    if (parts.length > 0) {
      city = tail.rest.join(" ");
      street = parts.join(", ");
    } else {
      const split = splitStreetCity(tail.rest);
      if (split === null) {
        return {
          error: `${at}: cannot tell where the street ends and the city starts in “${tail.rest.join(" ")}”. Put a comma between them, for example ${EXAMPLE}.`,
        };
      }
      ({ street, city } = split);
    }
  } else {
    const before = parts.pop();
    if (before === undefined) {
      return { error: `${at}: the city is missing, for example ${EXAMPLE}.` };
    }
    if (parts.length > 0) {
      city = before;
      street = parts.join(", ");
    } else {
      const split = splitStreetCity(before.split(" "));
      if (split === null) {
        // One part before the state with digits and no street word: treat it as the city
        // only when it has no digits; otherwise ask for a comma.
        return {
          error: `${at}: cannot tell where the street ends and the city starts in “${before}”. Put a comma between them, for example ${EXAMPLE}.`,
        };
      }
      ({ street, city } = split);
    }
  }
  return { address: { street, city, state, postal_code: postal } };
}
