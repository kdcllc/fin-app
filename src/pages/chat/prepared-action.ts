/** Parsers for persisted module prepare-tool results and action outcomes (no React, no SQL). */

export interface PreparedSummary {
  title: string;
  lines: { label: string; value: string }[];
  warnings: string[];
}

export interface PreparedResult<A> {
  action: A;
  summary: PreparedSummary;
}

/** Every action outcome carries `ok` and a user-facing `message`. */
export interface ActionOutcomeBase {
  ok: boolean;
  message: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** The prepared action of `kind` inside a successful tool result JSON, or null. */
export function parsePreparedAction<A extends { kind: string }>(
  resultJson: string,
  kind: A["kind"],
): PreparedResult<A> | null {
  const parsed = parseJson(resultJson);
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) return null;
  const { action, summary } = parsed.data;
  if (!isRecord(action) || action.kind !== kind || !isRecord(summary)) return null;
  if (typeof summary.title !== "string" || !Array.isArray(summary.lines)) return null;
  if (!Array.isArray(summary.warnings)) return null;
  return parsed.data as unknown as PreparedResult<A>;
}

/** The persisted outcome, or null when absent or malformed. */
export function parseActionOutcome<O extends ActionOutcomeBase>(json: string | null): O | null {
  if (json === null) return null;
  const v = parseJson(json);
  if (isRecord(v) && typeof v.ok === "boolean" && typeof v.message === "string") {
    return v as unknown as O;
  }
  return null;
}

/** The sentence appended to the model-visible tool result for a prepare call. */
export function preparedHistoryLine(
  kind: string,
  status: "pending" | "confirmed" | "cancelled" | "failed" | null,
  actionResultJson: string | null,
): string {
  switch (status) {
    case "confirmed":
    case "failed": {
      const message = parseActionOutcome(actionResultJson)?.message ?? "outcome not recorded";
      return `[action ${kind}: ${status}; ${message}]`;
    }
    case "cancelled":
      return `[action ${kind}: cancelled; cancelled by the user]`;
    default:
      return `[action ${kind}: awaiting user confirmation]`;
  }
}
