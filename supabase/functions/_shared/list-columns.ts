import { isFieldKey } from "./document-fields.ts";

// The columns a team's file lists start with, as a team's admins set them:
// the ones on show, left to right, after Name (which always shows first).

/** The file list's own columns, besides Name. */
export const LIST_COLUMNS = ["workType", "category", "filedOn", "size", "created", "uploadedBy", "status"] as const;
/** A form field as a column: "custom:<key>". */
const CUSTOM = "custom:";
export const MAX_LIST_COLUMNS = 20;

const isColumn = (value: unknown): value is string =>
  typeof value === "string" &&
  ((LIST_COLUMNS as readonly string[]).includes(value) || (value.startsWith(CUSTOM) && isFieldKey(value.slice(CUSTOM.length))));

/** A team's columns as sent, checked. Null is Docket's usual columns. */
export function parseListColumns(raw: unknown): { ok: true; columns: string[] | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, columns: null };
  if (!Array.isArray(raw)) return { ok: false, error: "Columns must be a list." };
  if (raw.length > MAX_LIST_COLUMNS) return { ok: false, error: `A list can show at most ${MAX_LIST_COLUMNS} columns besides Name.` };
  if (!raw.every(isColumn)) return { ok: false, error: "That is not a column of the file list." };
  if (new Set(raw).size !== raw.length) return { ok: false, error: "A column can only be listed once." };
  return { ok: true, columns: raw };
}

/** What is stored, as the app reads it. Anything unreadable is Docket's usual columns. */
export function storedListColumns(raw: unknown): string[] | null {
  const parsed = parseListColumns(raw);
  return parsed.ok ? parsed.columns : null;
}
