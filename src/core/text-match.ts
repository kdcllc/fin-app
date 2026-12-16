/** Text normalisation and fuzzy scoring shared by the agent tools and the payee matcher. */

export const normalizeText = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** Trigram set of a normalized text, for callers that score one text many times. */
export function trigramSet(value: string): Set<string> {
  return trigrams(value);
}

function trigrams(value: string): Set<string> {
  const padded = `  ${value} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i += 1) out.add(padded.slice(i, i + 3));
  return out;
}

function jaccard(a: string, b: string): number {
  const left = trigrams(a);
  const right = trigrams(b);
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  const union = left.size + right.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** exact 1 > prefix 0.9 > substring 0.75 > trigram Jaccard (>= 0.3) scaled to <= 0.7; else null. */
export function matchScore(query: string, candidate: string): number | null {
  if (query === "" || candidate === "") return null;
  if (candidate === query) return 1;
  if (candidate.startsWith(query)) return 0.9;
  if (candidate.includes(query)) return 0.75;
  const similarity = jaccard(query, candidate);
  return similarity >= 0.3 ? Math.round(similarity * 0.7 * 1000) / 1000 : null;
}

/** `matchScore` with the trigram sets precomputed; the same score for the same inputs. */
export function matchScorePrepared(
  query: string,
  queryGrams: Set<string>,
  candidate: string,
  candidateGrams: Set<string>,
): number | null {
  if (query === "" || candidate === "") return null;
  if (candidate === query) return 1;
  if (candidate.startsWith(query)) return 0.9;
  if (candidate.includes(query)) return 0.75;
  let shared = 0;
  for (const gram of queryGrams) if (candidateGrams.has(gram)) shared += 1;
  const union = queryGrams.size + candidateGrams.size - shared;
  const similarity = union === 0 ? 0 : shared / union;
  return similarity >= 0.3 ? Math.round(similarity * 0.7 * 1000) / 1000 : null;
}
