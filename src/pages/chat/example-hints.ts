/**
 * The modules' `exampleHint` sentences, joined for the Ask empty state. Each module writes its own
 * sentence, so two can both start with "For example" and one can repeat an example chip shown right
 * above. This tidies that at render time: a quoted example that is already a chip is left out, and
 * only the first "For example" keeps its words (later ones start with "Or").
 */

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function dropChips(hint: string, chips: readonly string[]): string {
  let out = hint;
  for (const chip of chips) {
    const body = escapeRe(chip.trim().replace(/[?.!]+$/, ""));
    // The quoted chip (with or without its closing mark) and the separator that follows it.
    out = out.replace(new RegExp(`“${body}[?.!]?”(,\\s*or\\s+|,\\s*|\\s+or\\s+)?`, "i"), "");
  }
  return out
    .replace(/,\s*or\s*\./g, ".")
    .replace(/,\s*\./g, ".")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function combineExampleHints(hints: readonly string[], chips: readonly string[]): string {
  let spokeForExample = false;
  const parts: string[] = [];
  for (const raw of hints) {
    let hint = dropChips(raw, chips);
    // Nothing left of the sentence but its lead-in.
    if (/^(For example|Or)\s*[.,]?$/i.test(hint) || hint === "") continue;
    if (/^For example\b/i.test(hint)) {
      if (spokeForExample) hint = hint.replace(/^For example\s+/i, "Or ");
      spokeForExample = true;
    }
    parts.push(hint);
  }
  return parts.join(" ");
}
