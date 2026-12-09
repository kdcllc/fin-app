/** Parsers for `propose_*` tool result JSON (untrusted model-adjacent data). */
import type { ProposalCardItem, ProposalCardProps } from "./ProposalCard";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Props for a successful `propose_*` result JSON, or null when it is not a staged result. */
export function parseProposalResult(
  resultJson: string,
): Pick<ProposalCardProps, "changeSetId" | "itemCount" | "items"> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) return null;
  const data = parsed.data;
  if (typeof data.change_set_id !== "number" || !Array.isArray(data.items)) return null;
  const items: ProposalCardItem[] = [];
  for (const raw of data.items) {
    if (isRecord(raw)) {
      items.push({
        label: String(raw.label ?? ""),
        before: String(raw.before ?? ""),
        after: String(raw.after ?? ""),
      });
    }
  }
  const itemCount = typeof data.item_count === "number" ? data.item_count : items.length;
  return { changeSetId: data.change_set_id, itemCount, items };
}

/** The error message of a failed tool result JSON, or null. */
export function parseToolError(resultJson: string): string | null {
  try {
    const parsed: unknown = JSON.parse(resultJson);
    if (isRecord(parsed) && parsed.ok === false && isRecord(parsed.error)) {
      const m = parsed.error.message;
      return typeof m === "string" && m !== "" ? m : "The proposal could not be staged.";
    }
  } catch {
    // not JSON
  }
  return null;
}
