// The extra fields on the client, engagement, folder and document category
// forms. The organisation sets the fields every form has; a team's admins may
// add their own on top, never change the organisation's. Fields are the same
// shape as a category's (document-fields.ts). No database here, so the tests
// run this file.
import { parseCategoryFields, parseCustomValues, showWhenRefusal, type CategoryField } from "./document-fields.ts";

export const FORM_KINDS = ["client", "engagement", "folder", "category"] as const;
export type FormKind = (typeof FORM_KINDS)[number];

export const isFormKind = (value: unknown): value is FormKind => (FORM_KINDS as readonly unknown[]).includes(value);

/**
 * The fields one form shows: the organisation's, then the team's. A team field
 * whose key the organisation has since taken is left out, so a key always
 * means one field.
 */
export function effectiveFields(organisation: readonly CategoryField[], team: readonly CategoryField[]): CategoryField[] {
  const keys = new Set(organisation.map((f) => f.key));
  return [...organisation, ...team.filter((f) => !keys.has(f.key))];
}

/** A team's own fields as sent, or why they can't be saved. They may not reuse an organisation field's key or name. */
export function parseTeamFields(
  raw: unknown,
  organisation: readonly CategoryField[],
): { ok: true; fields: CategoryField[] } | { ok: false; error: string } {
  const parsed = parseCategoryFields(raw);
  if (!parsed.ok) return parsed;
  for (const field of parsed.fields) {
    if (organisation.some((f) => f.key === field.key)) {
      return { ok: false, error: `"${field.label}" uses the key "${field.key}", which an organisation field already has. Choose another key.` };
    }
    if (organisation.some((f) => f.label.toLowerCase() === field.label.toLowerCase())) {
      return { ok: false, error: `The organisation already has a field named "${field.label}".` };
    }
  }
  const unshown = showWhenRefusal(parsed.fields, organisation);
  if (unshown) return { ok: false, error: unshown };
  return parsed;
}

/**
 * The organisation's fields as sent, or why they can't be saved. A key a team
 * already uses is refused, since the team's answers are stored under it.
 */
export function parseOrganisationFields(
  raw: unknown,
  teamKeys: Iterable<string>,
): { ok: true; fields: CategoryField[] } | { ok: false; error: string } {
  const parsed = parseCategoryFields(raw);
  if (!parsed.ok) return parsed;
  const taken = new Set(teamKeys);
  const clash = parsed.fields.find((f) => taken.has(f.key));
  if (clash) return { ok: false, error: `A team already has a field with the key "${clash.key}". Choose another key.` };
  const unshown = showWhenRefusal(parsed.fields);
  if (unshown) return { ok: false, error: unshown };
  return parsed;
}

/**
 * A record's answers as sent, checked against its form's fields, merged over
 * what it has stored. Sent answers replace the answers to today's fields (one
 * left out is cleared); answers to fields that have since been removed are
 * kept as they were, but never shown or checked. Keys that are neither are
 * dropped.
 */
export function parseFormAnswers(
  fields: readonly CategoryField[],
  raw: unknown,
  stored: unknown = {},
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "custom must be an object of field keys and answers." };
  const sent = raw as Record<string, unknown>;
  for (const field of fields) {
    const value = sent[field.key];
    if (value !== undefined && value !== null && typeof value !== "string" && typeof value !== "number") {
      return { ok: false, error: `"${field.label}" has an answer of the wrong kind.` };
    }
  }
  const checked = parseCustomValues(fields, sent);
  if (!checked.ok) return checked;
  const kept: Record<string, string> = {};
  const was = (stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(was)) {
    if (!fields.some((f) => f.key === key) && typeof value === "string") kept[key] = value;
  }
  return { ok: true, values: { ...kept, ...checked.values } };
}

/**
 * Each form's own fields, by id, in the order the app draws them when nothing
 * else is set. The organisation may lay them out among its extra fields
 * (a layout); a category's own picker is not one, as it decides the fields.
 */
export const BUILT_IN_FIELDS: Readonly<Record<Exclude<FormKind, "category">, readonly string[]>> = {
  client: ["name", "short-name", "industry", "head-office", "contact-name", "contact-email"],
  engagement: ["client", "name", "reference", "team", "type", "country", "description"],
  folder: ["name"],
};

/** How a built-in field is named in a layout, apart from any extra field's key. */
export const builtInToken = (id: string): string => `built-in:${id}`;

/**
 * The organisation's layout of one form as sent: its own fields' tokens and
 * its extra fields' keys, in order, each once. Missing or empty is none, and
 * the app then draws the extra fields first. Anything it doesn't know is refused.
 */
export function parseLayout(
  raw: unknown,
  kind: FormKind,
  keys: readonly string[],
): { ok: true; layout: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, layout: [] };
  if (kind === "category") return { ok: false, error: "A category's fields have no layout." };
  if (!Array.isArray(raw)) return { ok: false, error: "layout must be a list." };
  const known = new Set([...BUILT_IN_FIELDS[kind].map(builtInToken), ...keys]);
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !known.has(item)) return { ok: false, error: "The layout names a field the form doesn't have." };
    if (seen.has(item)) return { ok: false, error: "The layout names a field twice." };
    seen.add(item);
  }
  return { ok: true, layout: raw as string[] };
}
