// The extra fields on the client, engagement, folder and document category
// forms. The organisation sets the fields every form has; a team's admins may
// add their own on top, never change the organisation's. Fields are the same
// shape as a category's (document-fields.ts). No database here, so the tests
// run this file.
import {
  isBuiltInKey, isFieldKey, MAX_FIELD_HELP, MAX_FIELD_PLACEHOLDER, MAX_SHOW_WHEN_VALUES, parseCategoryFields, parseCustomValues, showWhenRefusal,
  type CategoryField,
} from "./document-fields.ts";
import { MAX_REFERENCE } from "./engagement-rules.ts";
import { isCountryCode, isIsoDateString } from "./validation.ts";
import { INDUSTRIES, PRIORITIES } from "./vocabularies.ts";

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

/** The keys of a team's own fields: what effectiveFields keeps of the team's. A unique answer to one of these is
 *  unique within the team, as no other team's form has that field, whatever key it uses. */
export function teamOnlyKeys(organisation: readonly CategoryField[], team: readonly CategoryField[]): string[] {
  const keys = new Set(organisation.map((f) => f.key));
  return team.filter((f) => !keys.has(f.key)).map((f) => f.key);
}

/**
 * A team's own fields as sent, or why they can't be saved. They may not reuse an organisation field's key or name.
 * A field may wait on the organisation's, its own or the `kind` of form's own fields that are on it (`layout`,
 * the organisation's).
 */
export function parseTeamFields(
  raw: unknown,
  organisation: readonly CategoryField[],
  kind: FormKind,
  layout: readonly string[] = [],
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
  const unshown = showWhenRefusal(parsed.fields, organisation, builtInTokens(kind, layout));
  if (unshown) return { ok: false, error: unshown };
  return parsed;
}

/**
 * The organisation's fields and layout as sent, or why they can't be saved. A key a team already uses is
 * refused, since the team's answers are stored under it. A field may wait on another or on one of the `kind`
 * of form's own fields that the layout leaves on it; a layout not sent keeps the one `stored`.
 */
export function parseOrganisationFields(
  raw: unknown,
  teamKeys: Iterable<string>,
  kind: FormKind,
  rawLayout?: unknown,
  stored: readonly string[] = [],
): { ok: true; fields: CategoryField[]; layout: string[] } | { ok: false; error: string } {
  const parsed = parseCategoryFields(raw);
  if (!parsed.ok) return parsed;
  const taken = new Set(teamKeys);
  const clash = parsed.fields.find((f) => taken.has(f.key));
  if (clash) return { ok: false, error: `A team already has a field with the key "${clash.key}". Choose another key.` };
  const sent = rawLayout !== undefined && rawLayout !== null;
  const layout = sent ? parseLayout(rawLayout, kind, parsed.fields.map((f) => f.key)) : { ok: true as const, layout: [] };
  if (!layout.ok) return layout;
  const unshown = showWhenRefusal(parsed.fields, [], builtInTokens(kind, sent ? layout.layout : stored));
  if (unshown) return { ok: false, error: unshown };
  return { ok: true, fields: parsed.fields, layout: layout.layout };
}

/**
 * A record's answers as sent, checked against its form's fields, merged over
 * what it has stored. Sent answers replace the answers to today's fields (one
 * left out is cleared); answers to fields that have since been removed are
 * kept as they were, but never shown or checked. Keys that are neither are
 * dropped. `builtIns` is the form's own fields' answers as the record will be
 * saved (builtInAnswers), for the fields that wait on one of them. `asSaved`
 * is the keys this save leaves alone: `raw` holds their stored answers, which
 * are neither asked for nor checked.
 */
export function parseFormAnswers(
  fields: readonly CategoryField[],
  raw: unknown,
  stored: unknown = {},
  builtIns: Readonly<Record<string, string>> = {},
  asSaved: ReadonlySet<string> = new Set(),
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  const wrong = wrongCustom(fields, raw);
  if (wrong) return { ok: false, error: wrong };
  const checked = parseCustomValues(fields, raw, undefined, builtIns, asSaved);
  if (!checked.ok) return checked;
  return { ok: true, values: { ...removedAnswers(fields, stored), ...checked.values } };
}

const asObject = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;

/** Why `custom` as sent can't be read at all, or null. */
function wrongCustom(fields: readonly CategoryField[], raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "custom must be an object of field keys and answers.";
  for (const field of fields) {
    const value = (raw as Record<string, unknown>)[field.key];
    if (value !== undefined && value !== null && typeof value !== "string" && typeof value !== "number") {
      return `"${field.label}" has an answer of the wrong kind.`;
    }
  }
  return null;
}

/** The stored answers to fields that have since been removed. They are kept as they were. */
function removedAnswers(fields: readonly CategoryField[], stored: unknown): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [key, value] of Object.entries(asObject(stored))) {
    if (!fields.some((f) => f.key === key) && typeof value === "string") kept[key] = value;
  }
  return kept;
}

type RecordKind = Exclude<FormKind, "category">;

/** The fields a form always has. They can't be taken off it. */
export const MANDATORY_FIELDS: Readonly<Record<RecordKind, readonly string[]>> = {
  client: ["name"],
  engagement: ["client", "name", "team", "type"],
  folder: ["name"],
};

/** One of the fields the organisation may put on any of the three forms, or take off again. */
export interface StandardField {
  id: string;
  label: string;
  type: "choice" | "country" | "text" | "date-range";
  /** What a choice offers. */
  options?: readonly string[];
  /** The most characters a text takes. */
  maxLength?: number;
}

/** An answer is text, as an extra field's is: a country its two-letter code, the dates 2026-01-01/2026-03-31. */
export const STANDARD_FIELDS: readonly StandardField[] = [
  { id: "industry", label: "Industry", type: "choice", options: INDUSTRIES },
  { id: "country", label: "Country", type: "country" },
  { id: "reference", label: "Reference", type: "text", maxLength: MAX_REFERENCE },
  { id: "dates", label: "Dates", type: "date-range" },
  // No form starts with it, and the organisation can't limit what it offers.
  { id: "priority", label: "Priority", type: "choice", options: PRIORITIES },
];

/** What Docket fills in on every client, engagement and folder. Nobody types them. */
export const SYSTEM_FIELDS: readonly { id: string; label: string }[] = [
  { id: "code", label: "ID" },
  { id: "created", label: "Created" },
  { id: "created-by", label: "Created By" },
  { id: "modified", label: "Modified" },
  { id: "modified-by", label: "Modified By" },
];

/** What the app calls each field a form always has. It swaps in the organisation's own words. */
export const MANDATORY_LABELS: Readonly<Record<RecordKind, Readonly<Record<string, string>>>> = {
  client: { name: "Client Name" },
  engagement: { client: "Client", name: "Engagement Name", team: "Team", type: "Engagement Type" },
  folder: { name: "Folder Name" },
};

/**
 * Each form's own fields until the organisation saves a layout, in the order
 * the app draws them: the ones it always has and the standard ones it starts with.
 */
export const DEFAULT_BUILT_INS: Readonly<Record<RecordKind, readonly string[]>> = {
  client: ["name", "industry", "country"],
  engagement: ["client", "name", "reference", "team", "type", "country", "dates"],
  folder: ["name"],
};

/**
 * Every field of its own a form may hold, by id: the ones it always has, then
 * every standard field. The organisation lays them out among its extra fields
 * (a layout); a category's own picker is not one, as it decides the fields.
 */
export const BUILT_IN_FIELDS: Readonly<Record<RecordKind, readonly string[]>> = {
  client: [...MANDATORY_FIELDS.client, ...STANDARD_FIELDS.map((f) => f.id)],
  engagement: [...MANDATORY_FIELDS.engagement, ...STANDARD_FIELDS.map((f) => f.id)],
  folder: [...MANDATORY_FIELDS.folder, ...STANDARD_FIELDS.map((f) => f.id)],
};

/** How a built-in field is named in a layout, apart from any extra field's key. */
export const builtInToken = (id: string): string => `built-in:${id}`;

/**
 * The organisation's layout of one form as sent: its own fields' tokens and
 * its extra fields' keys, in order, each once. A standard field is on the form
 * only while the layout names it. Missing or empty is none: the form then has
 * the standard fields it starts with, and the app draws the extra fields first.
 * A field the form always has is put at the front when left out. Anything the
 * form can't have is refused.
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
  if (raw.length === 0) return { ok: true, layout: [] };
  const missing = MANDATORY_FIELDS[kind].map(builtInToken).filter((token) => !seen.has(token));
  return { ok: true, layout: [...missing, ...(raw as string[])] };
}

/** The standard fields on a form, by id: the ones its layout names, or the ones it starts with when none is saved. */
export function standardOn(kind: FormKind, layout: readonly string[]): string[] {
  if (kind === "category") return [];
  const ids = STANDARD_FIELDS.map((f) => f.id);
  return layout.length === 0 ? ids.filter((id) => DEFAULT_BUILT_INS[kind].includes(id)) : ids.filter((id) => layout.includes(builtInToken(id)));
}

/**
 * The standard fields a form must have an answer to, as sent: ids of standard fields on the form. Missing is
 * null, which keeps what is saved.
 */
export function parseRequired(
  raw: unknown,
  kind: FormKind,
  layout: readonly string[],
): { ok: true; required: string[] | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, required: null };
  if (kind === "category") return { ok: false, error: "A category's form has no standard fields." };
  if (!Array.isArray(raw)) return { ok: false, error: "required must be a list." };
  const on = standardOn(kind, layout);
  if (raw.some((id) => typeof id !== "string" || !on.includes(id))) {
    return { ok: false, error: "Only a standard field that is on the form can be required." };
  }
  return { ok: true, required: on.filter((id) => raw.includes(id)) };
}

/** The tokens of a form's own fields that are on it, which its extra fields may wait on. A category's form has none. */
export const builtInTokens = (kind: FormKind, layout: readonly string[] = []): string[] =>
  kind === "category" ? [] : [...MANDATORY_FIELDS[kind], ...standardOn(kind, layout)].map(builtInToken);

/**
 * A record's own fields' answers as it will be saved, by id, turned into the
 * tokens a "show only when" rule names. Each is trimmed; one not given is
 * empty. A standard field that is off the form has no token, so a rule left
 * naming it shows its field.
 */
export function builtInAnswers(
  kind: RecordKind,
  byId: Readonly<Record<string, string | null | undefined>>,
  layout: readonly string[] = [],
): Record<string, string> {
  return Object.fromEntries(builtInTokens(kind, layout).map((token) => [token, (byId[token.slice("built-in:".length)] ?? "").trim()]));
}

/** The standard fields the organisation may limit to some of what they offer, on every form at once. */
export const LIMITED_FIELDS = ["country", "industry"] as const;

/** What each limited field offers, by id: country codes, industry names. No list, or an empty one, is everything. */
export type StandardLimits = Readonly<Record<string, readonly string[]>>;

const textList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : []);

/** The limits as the organisation has them stored. Anything that isn't a list reads as no limit. */
export function storedLimits(raw: unknown): Record<string, string[]> {
  const kept = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const industries = textList(kept.industry);
  return { country: textList(kept.country), industry: INDUSTRIES.filter((name) => industries.includes(name)) };
}

/**
 * The limits as sent: the fields to change, each with the list it now offers (empty offers everything again).
 * Missing is null, and a field left out or null is not in the answer: both keep what is saved.
 */
export function parseLimits(
  raw: unknown,
  kind: FormKind,
): { ok: true; limits: Record<string, string[]> | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, limits: null };
  if (kind === "category") return { ok: false, error: "A category's form has no standard fields." };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "limits must be an object of fields and what each offers." };
  const limits: Record<string, string[]> = {};
  for (const [id, list] of Object.entries(raw)) {
    if (id !== "country" && id !== "industry") return { ok: false, error: "Only the country and the industry can be limited." };
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) {
      return { ok: false, error: `The limit on "${id === "country" ? "Country" : "Industry"}" must be a list of text.` };
    }
    const sent = (list as string[]).map((item) => item.trim());
    if (id === "country") {
      const bad = sent.find((code) => !isCountryCode(code));
      if (bad !== undefined) return { ok: false, error: `"${bad}" is not a country.` };
      limits.country = [...new Set(sent.map((code) => code.toUpperCase()))];
    } else {
      const bad = sent.find((name) => !(INDUSTRIES as readonly string[]).includes(name));
      if (bad !== undefined) return { ok: false, error: `"${bad}" is not an industry.` };
      limits.industry = INDUSTRIES.filter((name) => sent.includes(name));
    }
  }
  return { ok: true, limits };
}

/**
 * What a limited field tells the app: `options`, what it offers now (no countries means every country, as the
 * app has its own list), `limitedTo`, the limit itself, and for the industry `allOptions`, everything there is
 * to tick. Any other field has nothing to add.
 */
export function standardOffer(id: string, limits: StandardLimits): { options?: string[]; limitedTo?: string[]; allOptions?: string[] } {
  const limit = [...(limits[id] ?? [])];
  if (id === "country") return { options: limit, limitedTo: limit };
  if (id === "industry") return { options: limit.length > 0 ? limit : [...INDUSTRIES], limitedTo: limit, allOptions: [...INDUSTRIES] };
  return {};
}

/** The limits a save is held to. Locked to one country, the organisation's is saved whatever the limit says. */
export const limitsInForce = (limits: StandardLimits, lockCountry: boolean): StandardLimits =>
  lockCountry ? { ...limits, country: [] } : limits;

/** A standard field as an extra field of the same shape, so its answer is checked by the same rules. */
const asField = (field: StandardField, required: boolean): CategoryField => ({
  key: field.id,
  label: field.label,
  type: field.type === "choice" ? "choice" : field.type === "date-range" ? "date" : "text",
  options: [...(field.options ?? [])],
  required,
  ...(field.type === "date-range" ? { mode: "range" as const } : {}),
  ...(field.maxLength ? { maxLength: field.maxLength } : {}),
});

/** What the organisation sets on a standard field of one form. Each is left out when not set. */
export interface StandardSetting {
  /** A line under the field. */
  help?: string;
  /** What a new form starts with: a valid answer. */
  default?: string;
  /** The example in the empty box, on a text. */
  placeholder?: string;
  /** Shown, asked and kept only while another field of the form has one of these answers, as an extra field's is. */
  showWhen?: { key: string; values: string[] };
}

/** One form's settings, by standard field id. */
export type StandardSettings = Readonly<Record<string, StandardSetting>>;

const SETTING_NAMES = ["help", "default", "placeholder", "showWhen"];
const tidy = (value: unknown) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");

/**
 * The standard fields on a form as extra fields named by their tokens, each with the rule it waits on. Put
 * beside the extra fields, one pass reads both, whichever waits on which.
 */
function standardWaits(kind: RecordKind, layout: readonly string[], required: readonly string[], settings: StandardSettings): CategoryField[] {
  const on = standardOn(kind, layout);
  return STANDARD_FIELDS.filter((f) => on.includes(f.id)).map((f) => {
    const showWhen = settings[f.id]?.showWhen;
    return { ...asField(f, required.includes(f.id)), key: builtInToken(f.id), ...(showWhen ? { showWhen } : {}) };
  });
}

/**
 * Why a form's standard fields can't wait as their settings say, or null. One waits on an extra field of the
 * organisation's (`fields`), a field the form always has or another standard field on it, never on itself, and
 * no rule leads back to its own field, through the extra fields either.
 */
export function standardShowWhenRefusal(
  kind: RecordKind,
  layout: readonly string[],
  settings: StandardSettings,
  fields: readonly CategoryField[],
): string | null {
  return showWhenRefusal(standardWaits(kind, layout, [], settings), fields, MANDATORY_FIELDS[kind].map(builtInToken));
}

/**
 * A form's settings for its standard fields as sent, by field id: the whole of them, replacing what is saved.
 * Missing is null, which keeps what is saved. Settings for a field that is not on the form are left out; an
 * empty setting is too. `fields` is the organisation's extra fields, which a field may wait on.
 */
export function parseStandardSettings(
  raw: unknown,
  kind: FormKind,
  layout: readonly string[],
  fields: readonly CategoryField[] = [],
): { ok: true; settings: Record<string, StandardSetting> | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, settings: null };
  if (kind === "category") return { ok: false, error: "A category's form has no standard fields." };
  if (typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "standardSettings must be an object of standard fields and their settings." };
  const on = standardOn(kind, layout);
  const settings: Record<string, StandardSetting> = {};
  for (const [id, value] of Object.entries(raw)) {
    const field = STANDARD_FIELDS.find((f) => f.id === id);
    if (!field) return { ok: false, error: `"${id}" is not a standard field.` };
    if (!on.includes(id) || value === undefined || value === null) continue;
    if (typeof value !== "object" || Array.isArray(value)) return { ok: false, error: `The settings of "${field.label}" must be an object.` };
    const one = parseSetting(kind, layout, field, value as Record<string, unknown>);
    if (typeof one === "string") return { ok: false, error: one };
    if (Object.keys(one).length > 0) settings[id] = one;
  }
  const unshown = standardShowWhenRefusal(kind, layout, settings, fields);
  if (unshown) return { ok: false, error: unshown };
  return { ok: true, settings };
}

/** One standard field's settings as sent, or why they can't be kept. The limits are an extra field's. */
function parseSetting(kind: RecordKind, layout: readonly string[], field: StandardField, row: Record<string, unknown>): StandardSetting | string {
  const name = `"${field.label}"`;
  const set = (value: unknown) => value !== undefined && value !== null && value !== "";
  const unknown = Object.keys(row).find((key) => !SETTING_NAMES.includes(key));
  if (unknown !== undefined) return `${name} has no setting called "${unknown}".`;
  const one: StandardSetting = {};

  const help = tidy(row.help);
  if (set(row.help) && typeof row.help !== "string") return `The help text of ${name} must be text.`;
  if (help.length > MAX_FIELD_HELP) return `The help text of ${name} can be at most ${MAX_FIELD_HELP} characters.`;
  if (help) one.help = help;

  if (set(row.placeholder)) {
    if (field.type !== "text") return `${name} isn't a text field, so it can't have an example.`;
    if (typeof row.placeholder !== "string") return `The example in ${name} must be text.`;
    const placeholder = tidy(row.placeholder);
    if (placeholder.length > MAX_FIELD_PLACEHOLDER) return `The example in ${name} can be at most ${MAX_FIELD_PLACEHOLDER} characters.`;
    if (placeholder) one.placeholder = placeholder;
  }

  if (set(row.default)) {
    // An extra field's range has no default that moves with the day, so the dates have none.
    if (field.type === "date-range") return `${name} can't have a default.`;
    // Checked as an answer would be. A limit on what the field offers is not: it can change after this is saved.
    const checked = parseStandardAnswers(kind, layout, [], { [field.id]: row.default });
    if (!checked.ok) return `The default of ${name} doesn't fit it: ${checked.error}`;
    if (checked.values[field.id]) one.default = checked.values[field.id];
  }

  if (set(row.showWhen)) {
    const when = asObject(row.showWhen);
    if (!(isFieldKey(when.key) || isBuiltInKey(when.key)) || when.key === builtInToken(field.id)) return `${name} can't be shown by that field.`;
    const values = [...new Set((Array.isArray(when.values) ? when.values : []).map(tidy).filter(Boolean))];
    if (values.length > MAX_SHOW_WHEN_VALUES) return `${name} is shown by too many answers.`;
    one.showWhen = { key: when.key, values };
  }
  return one;
}

/** A form's settings as stored, for the standard fields on it. What is stored is read forgivingly. */
export function storedSettings(raw: unknown, kind: FormKind, layout: readonly string[]): Record<string, StandardSetting> {
  const kept = asObject(raw);
  const settings: Record<string, StandardSetting> = {};
  for (const id of standardOn(kind, layout)) {
    const row = asObject(kept[id]);
    const one: StandardSetting = {};
    for (const name of ["help", "default", "placeholder"] as const) {
      const value = row[name];
      if (typeof value === "string" && value) one[name] = value;
    }
    const when = asObject(row.showWhen);
    if (typeof when.key === "string" && when.key) one.showWhen = { key: when.key, values: textList(when.values) };
    if (Object.keys(one).length > 0) settings[id] = one;
  }
  return settings;
}

/** One form as a record is checked against it: the organisation's layout, required standard fields and their settings, and the extra fields. */
export interface RecordForm {
  layout: readonly string[];
  required: readonly string[];
  settings?: StandardSettings;
  fields?: readonly CategoryField[];
}

/**
 * What a client, engagement or folder save sent for its form, checked in one pass: `standard`, the answers to the
 * standard fields on it by id, and `custom`, the answers to its extra fields. Either not sent (undefined) comes
 * back null and stays as stored, though the other side's fields that wait on it are still judged by it. A field
 * of either kind hidden by its "show only when" rule, against the record as it will be saved, is not asked,
 * checked or kept. `own` is the fields the form always has, by id.
 *
 * Of the standard fields only those on the form are read: one left out is cleared, and what is stored for a
 * field since taken off is kept. With a limit on the country or the industry, an answer is one of those offered,
 * or the one the record already has: a record made before the limit can still be saved. Stored answers to extra
 * fields since removed are kept too.
 */
export function parseRecordAnswers(
  kind: RecordKind,
  form: RecordForm,
  own: Readonly<Record<string, string>>,
  sent: { standard: unknown; custom: unknown },
  stored: { standard?: Readonly<Record<string, string>>; custom?: unknown } = {},
  limits: StandardLimits = {},
): { ok: true; standard: Record<string, string> | null; custom: Record<string, string> | null } | { ok: false; error: string } {
  const fields = form.fields ?? [];
  const waits = standardWaits(kind, form.layout, form.required, form.settings ?? {});
  const on = STANDARD_FIELDS.filter((f) => waits.some((w) => w.key === builtInToken(f.id)));
  const hasStandard = sent.standard !== undefined;
  const hasCustom = sent.custom !== undefined;

  let answers: Readonly<Record<string, string>> = stored.standard ?? {};
  if (hasStandard) {
    const read = readStandard(on, sent.standard);
    if (!read.ok) return read;
    answers = read.answers;
  }
  const wrong = hasCustom ? wrongCustom(fields, sent.custom) : null;
  if (wrong) return { ok: false, error: wrong };

  const all = { ...asObject(hasCustom ? sent.custom : stored.custom), ...Object.fromEntries(on.map((f) => [builtInToken(f.id), answers[f.id]])) };
  const mandatory = Object.fromEntries(MANDATORY_FIELDS[kind].map((id) => [builtInToken(id), (own[id] ?? "").trim()]));
  const asSaved = new Set([...(hasStandard ? [] : waits), ...(hasCustom ? [] : fields)].map((f) => f.key));
  const checked = parseCustomValues([...waits, ...fields], all, undefined, mandatory, asSaved);
  if (!checked.ok) return checked;

  let standard: Record<string, string> | null = null;
  if (hasStandard) {
    const shown = Object.fromEntries(on.filter((f) => checked.values[builtInToken(f.id)]).map((f) => [f.id, checked.values[builtInToken(f.id)]]));
    const refused = standardRefusal(shown, stored.standard ?? {}, limits);
    if (refused) return { ok: false, error: refused };
    const kept = Object.fromEntries(Object.entries(stored.standard ?? {}).filter(([id]) => !on.some((f) => f.id === id)));
    standard = { ...kept, ...shown };
  }
  let custom: Record<string, string> | null = null;
  if (hasCustom) {
    custom = { ...removedAnswers(fields, stored.custom), ...Object.fromEntries(fields.filter((f) => checked.values[f.key]).map((f) => [f.key, checked.values[f.key]])) };
  }
  return { ok: true, standard, custom };
}

/** The answers sent to a form's standard fields, by id, as they would be kept; or why they can't be read. */
function readStandard(on: readonly StandardField[], raw: unknown): { ok: true; answers: Record<string, string> } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "standard must be an object of field ids and answers." };
  const sent = raw as Record<string, unknown>;
  const answers: Record<string, string> = {};
  for (const field of on) {
    const value = sent[field.id];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { ok: false, error: `"${field.label}" has an answer of the wrong kind.` };
    const answer = value.trim();
    // A country is kept in capitals, however it was typed.
    answers[field.id] = field.type === "country" ? answer.toUpperCase() : answer;
  }
  return { ok: true, answers };
}

/** Why the standard answers about to be kept can't be, past what an extra field of the same shape checks; or null. */
function standardRefusal(values: Readonly<Record<string, string>>, stored: Readonly<Record<string, string>>, limits: StandardLimits): string | null {
  if (values.country && !isCountryCode(values.country)) return '"Country" must be a two-letter country code.';
  // A day that isn't in the calendar (30 February) would otherwise reach the database.
  if (values.dates && !values.dates.split("/").every(isIsoDateString)) return '"Dates" must be a from and a to date.';
  for (const id of LIMITED_FIELDS) {
    const answer = values[id];
    const offered = limits[id] ?? [];
    if (answer && offered.length > 0 && !offered.includes(answer) && answer !== stored[id]) {
      return id === "country" ? '"Country" must be one of the countries offered.' : '"Industry" must be one of the industries offered.';
    }
  }
  return null;
}

/**
 * A record's answers to its form's standard fields as sent (`standard`, by id), merged over what it has stored:
 * parseRecordAnswers for a form with no settings and no extra fields.
 */
export function parseStandardAnswers(
  kind: RecordKind,
  layout: readonly string[],
  required: readonly string[],
  raw: unknown,
  stored: Readonly<Record<string, string>> = {},
  limits: StandardLimits = {},
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  const parsed = parseRecordAnswers(kind, { layout, required }, {}, { standard: raw, custom: undefined }, { standard: stored }, limits);
  return parsed.ok ? { ok: true, values: parsed.standard ?? {} } : parsed;
}

/** The standard answers a record shows: those to the fields on its form. The rest stay stored, unseen. */
export function shownStandard(kind: RecordKind, layout: readonly string[], all: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(standardOn(kind, layout).filter((id) => all[id]).map((id) => [id, all[id]]));
}

// Where a standard field's answer is kept when its table has a column for it. The rest sit in the row's `standard`.
const COLUMNS: Readonly<Record<RecordKind, Readonly<Record<string, string>>>> = {
  client: { industry: "industry", country: "country_code" },
  engagement: { reference: "reference", country: "country_code" },
  folder: {},
};
// An engagement's dates are two columns.
const DATES_FROM = "start_date";
const DATES_TO = "end_date";

/** The columns a record's standard answers are read from, for a select. */
export const standardColumns = (kind: RecordKind): string =>
  [...Object.values(COLUMNS[kind]), ...(kind === "engagement" ? [DATES_FROM, DATES_TO] : []), "standard"].join(", ");

/** Every standard answer a row holds, by id, whether its field is on the form or not. */
export function standardFromRow(kind: RecordKind, row: Readonly<Record<string, unknown>>): Record<string, string> {
  const values: Record<string, string> = {};
  const loose = row.standard && typeof row.standard === "object" && !Array.isArray(row.standard) ? (row.standard as Record<string, unknown>) : {};
  for (const [id, value] of Object.entries(loose)) {
    if (typeof value === "string" && value) values[id] = value;
  }
  for (const [id, column] of Object.entries(COLUMNS[kind])) {
    const value = typeof row[column] === "string" ? (row[column] as string).trim() : "";
    if (value) values[id] = value;
  }
  if (kind === "engagement" && typeof row[DATES_FROM] === "string" && typeof row[DATES_TO] === "string") {
    values.dates = `${row[DATES_FROM]}/${row[DATES_TO]}`;
  }
  return values;
}

/** A record's standard answers as the columns to write: each answer in its column, the rest in `standard`. */
export function standardToRow(kind: RecordKind, values: Readonly<Record<string, string>>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  const rest = { ...values };
  for (const [id, column] of Object.entries(COLUMNS[kind])) {
    // No industry or country is null, as each is one of a list. The text columns are never null.
    row[column] = values[id] || (id === "industry" || id === "country" ? null : "");
    delete rest[id];
  }
  if (kind === "engagement") {
    const [from, to] = (values.dates ?? "").split("/");
    row[DATES_FROM] = from || null;
    row[DATES_TO] = to || null;
    delete rest.dates;
  }
  row.standard = rest;
  return row;
}

/** What a record code looks like: its level, then eight characters with no 0, O, 1, I or L (the database makes them). */
export const RECORD_CODE = /^L[123]-[2-9A-HJKMNP-Z]{8}$/;
