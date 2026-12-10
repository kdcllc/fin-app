/** Account-views repository. All saved-view SQL lives here. */
import type { Database } from "../db";
import type {
  AccountViewCriteria,
  AccountViewInput,
  AccountViewPresetId,
  AccountViewRef,
  AccountViewSort,
  AccountViewState,
  AccountViewsRepo,
  SavedAccountView,
} from "../account-view-types";
import { ACCOUNT_VIEW_PRESETS, DEFAULT_ACCOUNT_VIEW_STATE } from "../account-view-types";
import { validateAccountViewCriteria, validateAccountViewSort } from "../account-views";
import { ValidationError, mapSqliteError } from "../errors";

const STATE_SCOPE = "accounts_page";
const MAX_NAME_LENGTH = 80;

interface ViewRow {
  id: number;
  name: string;
  criteria_json: string;
  sort_json: string;
  created_at: string;
  updated_at: string;
}

interface StateRow {
  view_ref: string;
  sort_json: string;
}

const VIEW_COLUMNS = "id, name, criteria_json, sort_json, created_at, updated_at";

function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown;
}

function rowToView(row: ViewRow): SavedAccountView {
  try {
    return {
      id: row.id,
      name: row.name,
      criteria: validateAccountViewCriteria(parseJson(row.criteria_json)),
      sort: validateAccountViewSort(parseJson(row.sort_json)),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ValidationError(`Saved view "${row.name}" is corrupt: ${detail}`);
  }
}

interface ValidatedInput {
  name: string;
  criteria: AccountViewCriteria;
  sort: AccountViewSort;
}

function validateInput(input: AccountViewInput): ValidatedInput {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length === 0) throw new ValidationError("View name is required.");
  if (name.length > MAX_NAME_LENGTH) {
    throw new ValidationError(`View name must be at most ${MAX_NAME_LENGTH} characters.`);
  }
  const lowered = name.toLowerCase();
  if (ACCOUNT_VIEW_PRESETS.some((p) => p.name.toLowerCase() === lowered)) {
    throw new ValidationError(`"${name}" is a built-in view name.`);
  }
  return {
    name,
    criteria: validateAccountViewCriteria(input.criteria),
    sort: validateAccountViewSort(input.sort),
  };
}

function mapWriteError(error: unknown, name: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("UNIQUE constraint failed")) {
    return new ValidationError(`A view named "${name}" already exists.`);
  }
  return mapSqliteError(error);
}

/**
 * `sort_json` holds either a plain sort (written before per-view sorts) or
 * `{ sort, byView }`. Invalid per-view entries are dropped, not fatal.
 */
function parseStoredState(ref: AccountViewRef, value: unknown): AccountViewState {
  if (value === null || typeof value !== "object" || !("sort" in value)) {
    return { ref, sort: validateAccountViewSort(value) };
  }
  const { sort, byView } = value as { sort: unknown; byView?: unknown };
  const state: AccountViewState = { ref, sort: validateAccountViewSort(sort) };
  if (byView !== null && typeof byView === "object") {
    const viewSorts: Record<string, AccountViewSort> = {};
    for (const [key, entry] of Object.entries(byView)) {
      if (parseRef(key) === null) continue;
      try {
        viewSorts[key] = validateAccountViewSort(entry);
      } catch {
        // drop the bad entry; the view falls back to its definition's sort
      }
    }
    if (Object.keys(viewSorts).length > 0) state.viewSorts = viewSorts;
  }
  return state;
}

function parseRef(text: string): AccountViewRef | null {
  const match = /^(preset|saved):(.+)$/.exec(text);
  if (!match) return null;
  if (match[1] === "preset") {
    const preset = ACCOUNT_VIEW_PRESETS.find((p) => p.id === match[2]);
    return preset ? { kind: "preset", id: preset.id } : null;
  }
  if (!/^[1-9][0-9]*$/.test(match[2])) return null;
  const id = Number(match[2]);
  return Number.isSafeInteger(id) ? { kind: "saved", id } : null;
}

function validateRef(ref: unknown): AccountViewRef {
  const candidate = ref as { kind?: unknown; id?: unknown } | null;
  if (candidate && candidate.kind === "preset") {
    const found = ACCOUNT_VIEW_PRESETS.find((p) => p.id === (candidate.id as AccountViewPresetId));
    if (found) return { kind: "preset", id: found.id };
    throw new ValidationError("Unknown account view preset.");
  }
  if (
    candidate &&
    candidate.kind === "saved" &&
    typeof candidate.id === "number" &&
    Number.isSafeInteger(candidate.id) &&
    candidate.id > 0
  ) {
    return { kind: "saved", id: candidate.id };
  }
  throw new ValidationError("Invalid account view reference.");
}

export function createAccountViewsRepo(db: Database): AccountViewsRepo {
  async function get(id: number): Promise<SavedAccountView | null> {
    const rows = await db.select<ViewRow>(
      `SELECT ${VIEW_COLUMNS} FROM account_views WHERE id = ?`,
      [id],
    );
    return rows.length === 0 ? null : rowToView(rows[0]);
  }

  return {
    async list() {
      const rows = await db.select<ViewRow>(
        `SELECT ${VIEW_COLUMNS} FROM account_views ORDER BY name COLLATE NOCASE, id`,
      );
      return rows.map(rowToView);
    },

    get,

    async create(input) {
      const v = validateInput(input);
      let id: number;
      try {
        const result = await db.execute(
          "INSERT INTO account_views (name, criteria_json, sort_json) VALUES (?, ?, ?)",
          [v.name, JSON.stringify(v.criteria), JSON.stringify(v.sort)],
        );
        id = result.lastInsertId;
      } catch (error) {
        throw mapWriteError(error, v.name);
      }
      const stored = await get(id);
      if (stored === null) throw new Error("Saved view vanished after insert.");
      return stored;
    },

    async update(id, input) {
      const v = validateInput(input);
      let affected: number;
      try {
        const result = await db.execute(
          "UPDATE account_views SET name = ?, criteria_json = ?, sort_json = ?, updated_at = datetime('now') WHERE id = ?",
          [v.name, JSON.stringify(v.criteria), JSON.stringify(v.sort), id],
        );
        affected = result.rowsAffected;
      } catch (error) {
        throw mapWriteError(error, v.name);
      }
      return affected === 0 ? null : get(id);
    },

    async delete(id) {
      try {
        const result = await db.execute("DELETE FROM account_views WHERE id = ?", [id]);
        return result.rowsAffected > 0;
      } catch (error) {
        throw mapSqliteError(error);
      }
    },

    async getState() {
      const rows = await db.select<StateRow>(
        "SELECT view_ref, sort_json FROM account_view_state WHERE scope = ?",
        [STATE_SCOPE],
      );
      if (rows.length === 0) return DEFAULT_ACCOUNT_VIEW_STATE;
      let state: AccountViewState;
      try {
        const ref = parseRef(rows[0].view_ref);
        if (ref === null) return DEFAULT_ACCOUNT_VIEW_STATE;
        state = parseStoredState(ref, parseJson(rows[0].sort_json));
      } catch {
        return DEFAULT_ACCOUNT_VIEW_STATE;
      }
      if (state.ref.kind === "saved") {
        const found = await db.select<{ id: number }>("SELECT id FROM account_views WHERE id = ?", [
          state.ref.id,
        ]);
        if (found.length === 0) return DEFAULT_ACCOUNT_VIEW_STATE;
      }
      return state;
    },

    async setState(state) {
      const ref = validateRef(state?.ref);
      const sort = validateAccountViewSort(state?.sort);
      const byView: Record<string, AccountViewSort> = {};
      for (const [key, value] of Object.entries(state?.viewSorts ?? {})) {
        if (parseRef(key) === null) throw new ValidationError(`Invalid view key: ${key}`);
        byView[key] = validateAccountViewSort(value);
      }
      const stored = Object.keys(byView).length > 0 ? { sort, byView } : sort;
      try {
        await db.execute(
          `INSERT INTO account_view_state (scope, view_ref, sort_json) VALUES (?, ?, ?)
           ON CONFLICT(scope) DO UPDATE SET view_ref = excluded.view_ref, sort_json = excluded.sort_json, updated_at = datetime('now')`,
          [STATE_SCOPE, `${ref.kind}:${ref.id}`, JSON.stringify(stored)],
        );
      } catch (error) {
        throw mapSqliteError(error);
      }
    },
  };
}
