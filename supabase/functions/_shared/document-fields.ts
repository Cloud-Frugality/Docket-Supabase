// The fields a document category asks for, and what a file answers. No
// database here, so the tests run this file.

import { isCountryCode } from "./validation.ts";

export const FIELD_TYPES = ["text", "number", "date", "choice", "country"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const MAX_CATEGORY_FIELDS = 12;
export const MAX_FIELD_LABEL = 60;
export const MAX_FIELD_VALUE = 200;
export const MAX_FIELD_CHOICES = 30;

/** The longest answer to a text field of several lines. */
export const MAX_FIELD_LONG_VALUE = 2000;
export const MAX_FIELD_HELP = 200;
export const MAX_FIELD_AFFIX = 10;
export const MAX_FIELD_DECIMALS = 6;

export const TEXT_FORMATS = ["alphanumeric", "digits", "email", "url"] as const;
export type TextFormat = (typeof TEXT_FORMATS)[number];
export const DATE_MODES = ["datetime", "range"] as const;
export type DateMode = (typeof DATE_MODES)[number];

/**
 * One field of a category. `key` is what a file's answer is stored under, so it never changes.
 * Everything after `required` is a setting that narrows the answer or says how it is asked; each is
 * left out when it is not set, so a field without any is the shape it always was. An answer is
 * always text: a date and time as 2026-12-10T14:30, a range as 2026-01-01/2026-03-31, several
 * choices as "A; B" in the field's own order, a country as its two-letter code in capitals.
 */
export interface CategoryField {
  key: string;
  label: string;
  type: FieldType;
  /** What a choice field offers; empty on the other types. */
  options: string[];
  required: boolean;
  /** A line under the field saying what to put in it. */
  help?: string;
  /** What a new form starts with: a valid answer. */
  default?: string;
  /** Text: several lines. */
  lines?: "multi";
  /** Text: the most characters. */
  maxLength?: number;
  /** Text: what may be typed. */
  format?: TextFormat;
  /** Number: the least and the most. */
  min?: number;
  max?: number;
  /** Number: how many decimal places at most; 0 is whole numbers. */
  decimals?: number;
  /** Number: shown before and after it, such as R or %. Never part of the answer. */
  prefix?: string;
  suffix?: string;
  /** Date: with a time, or a from and a to. */
  mode?: DateMode;
  /** Date: the first and last day allowed, a day or "today". */
  earliest?: string;
  latest?: string;
  /** Choice: several may be picked. */
  multiple?: true;
  /** Choice: shown A to Z rather than in the order kept. */
  sorted?: true;
  /** Choice: an answer of the person's own may be typed, of at most otherMaxLength characters (100 when not set). */
  other?: true;
  otherMaxLength?: number;
  /** Choice: a search box over the list always or never; not set, from ten choices up. */
  search?: "on" | "off";
  /** Choice: what is picked shows as pills. Only how it is drawn. */
  pills?: true;
  /**
   * Shown, asked and kept only while another field of the form has one of these answers; no answers named is any answer.
   * The other field is an extra field's key or one of the form's own fields as `built-in:<id>` (form-fields.ts).
   */
  showWhen?: { key: string; values: string[] };
  /** Text and number: no two records may hold the same answer, capitals aside (form-field-sets.ts, takenAnswer). */
  unique?: true;
  /** Text and number: the example in the empty box. */
  placeholder?: string;
  /** Text: kept in capitals, or with each word's first letter a capital. */
  capitalise?: "upper" | "title";
  /** Number: shown without its thousands apart; arrows that move it by this much. Only how it is drawn. */
  plain?: true;
  step?: number;
  /** Number: never below zero. */
  noNegative?: true;
  /** Date: the days of the week it takes, 1 Monday to 7 Sunday. */
  weekdays?: number[];
  /** Date: a new form starts on the day it is opened. */
  defaultToday?: true;
  /** Date range: the most days from its from to its to. */
  maxRangeDays?: number;
}

export const MAX_FIELD_PLACEHOLDER = 100;
export const MAX_FIELD_RANGE_DAYS = 3660;
export const MAX_SHOW_WHEN_VALUES = 50;

/** The longest typed answer a choice field with Other takes when it sets none, and the most it can set. */
export const FIELD_OTHER_LENGTH = 100;
export const MAX_FIELD_OTHER_LENGTH = 200;

const KEY = /^[a-z0-9-]{1,40}$/;
/** What a field key looks like: lower-case letters, digits and hyphens. */
export const isFieldKey = (value: unknown): value is string => typeof value === "string" && KEY.test(value);
/** What one of a form's own fields looks like in a "show only when" rule: `built-in:<id>` (BUILT_IN_FIELDS in form-fields.ts). */
export const isBuiltInKey = (value: unknown): value is string => typeof value === "string" && /^built-in:[a-z-]{1,40}$/.test(value);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const text = (value: unknown) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");

/** A category's fields as sent, checked, or why they can't be saved. */
export function parseCategoryFields(raw: unknown): { ok: true; fields: CategoryField[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "Fields must be a list." };
  if (raw.length > MAX_CATEGORY_FIELDS) return { ok: false, error: `A category can have at most ${MAX_CATEGORY_FIELDS} fields.` };
  const fields: CategoryField[] = [];
  for (const item of raw) {
    const row = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    const key = typeof row.key === "string" ? row.key : "";
    if (!KEY.test(key)) return { ok: false, error: "A field is missing its key." };
    if (fields.some((f) => f.key === key)) return { ok: false, error: "Two fields share a key." };
    const label = text(row.label);
    if (!label) return { ok: false, error: "Give every field a name." };
    if (label.length > MAX_FIELD_LABEL) return { ok: false, error: `A field name can be at most ${MAX_FIELD_LABEL} characters.` };
    if (fields.some((f) => f.label.toLowerCase() === label.toLowerCase())) return { ok: false, error: `Two fields are named "${label}".` };
    const type = row.type as FieldType;
    if (!(FIELD_TYPES as readonly unknown[]).includes(type)) return { ok: false, error: `"${label}" needs a type.` };
    let options: string[] = [];
    if (type === "choice") {
      options = [...new Set((Array.isArray(row.options) ? row.options : []).map(text).filter(Boolean))];
      if (options.length === 0) return { ok: false, error: `"${label}" needs at least one choice.` };
      if (options.length > MAX_FIELD_CHOICES) return { ok: false, error: `"${label}" can offer at most ${MAX_FIELD_CHOICES} choices.` };
      if (options.some((o) => o.length > MAX_FIELD_VALUE)) return { ok: false, error: `A choice of "${label}" is too long.` };
    }
    const field: CategoryField = { key, label, type, options, required: row.required === true };
    const settings = parseSettings(field, row);
    if (settings) return { ok: false, error: settings };
    fields.push(field);
  }
  return { ok: true, fields };
}

const set = (value: unknown) => value !== undefined && value !== null && value !== "";
const DAY_OR_TODAY = (value: unknown): value is string => value === "today" || (typeof value === "string" && isDay(value));

/** Reads a field's settings off what was sent onto the field, or says why they can't be kept. Those of another type are dropped. */
function parseSettings(field: CategoryField, row: Record<string, unknown>): string | null {
  const name = `"${field.label}"`;
  const help = text(row.help);
  if (help.length > MAX_FIELD_HELP) return `The help text of ${name} can be at most ${MAX_FIELD_HELP} characters.`;
  if (help) field.help = help;

  if (row.showWhen && typeof row.showWhen === "object") {
    const when = row.showWhen as Record<string, unknown>;
    if (!(isFieldKey(when.key) || isBuiltInKey(when.key)) || when.key === field.key) return `${name} can't be shown by that field.`;
    const values = [...new Set((Array.isArray(when.values) ? when.values : []).map(text).filter(Boolean))];
    if (values.length > MAX_SHOW_WHEN_VALUES) return `${name} is shown by too many answers.`;
    field.showWhen = { key: when.key, values };
  }
  if (field.type === "text" || field.type === "number") {
    if (row.unique === true) field.unique = true;
    const placeholder = text(row.placeholder);
    if (placeholder.length > MAX_FIELD_PLACEHOLDER) return `The example in ${name} can be at most ${MAX_FIELD_PLACEHOLDER} characters.`;
    if (placeholder) field.placeholder = placeholder;
  }

  if (field.type === "text") {
    if (row.capitalise === "upper" || row.capitalise === "title") field.capitalise = row.capitalise;
    if (row.lines === "multi") field.lines = "multi";
    const most = field.lines ? MAX_FIELD_LONG_VALUE : MAX_FIELD_VALUE;
    if (set(row.maxLength)) {
      const length = Number(row.maxLength);
      if (!Number.isInteger(length) || length < 1 || length > most) return `The longest answer to ${name} is a whole number from 1 to ${most}.`;
      field.maxLength = length;
    }
    if (set(row.format)) {
      if (!(TEXT_FORMATS as readonly unknown[]).includes(row.format)) return `${name} has a format that isn't known.`;
      if (field.lines) return `${name} can't have several lines and a format.`;
      field.format = row.format as TextFormat;
    }
  }

  if (field.type === "number") {
    for (const edge of ["min", "max"] as const) {
      if (!set(row[edge])) continue;
      const number = Number(row[edge]);
      if (!Number.isFinite(number)) return `The ${edge === "min" ? "least" : "most"} of ${name} must be a number.`;
      field[edge] = number;
    }
    if (field.min !== undefined && field.max !== undefined && field.min > field.max) return `The least of ${name} is more than its most.`;
    if (row.plain === true) field.plain = true;
    if (row.noNegative === true) field.noNegative = true;
    if (set(row.step)) {
      const step = Number(row.step);
      if (!Number.isFinite(step) || step <= 0) return `The step of ${name} must be a number above zero.`;
      field.step = step;
    }
    if (set(row.decimals)) {
      const places = Number(row.decimals);
      if (!Number.isInteger(places) || places < 0 || places > MAX_FIELD_DECIMALS) return `The decimal places of ${name} are a whole number from 0 to ${MAX_FIELD_DECIMALS}.`;
      field.decimals = places;
    }
    for (const affix of ["prefix", "suffix"] as const) {
      const value = text(row[affix]);
      if (value.length > MAX_FIELD_AFFIX) return `What shows ${affix === "prefix" ? "before" : "after"} ${name} can be at most ${MAX_FIELD_AFFIX} characters.`;
      if (value) field[affix] = value;
    }
  }

  if (field.type === "date") {
    if (set(row.mode)) {
      if (!(DATE_MODES as readonly unknown[]).includes(row.mode)) return `${name} has a kind of date that isn't known.`;
      field.mode = row.mode as DateMode;
    }
    for (const edge of ["earliest", "latest"] as const) {
      if (!set(row[edge])) continue;
      if (!DAY_OR_TODAY(row[edge])) return `The ${edge} day of ${name} must be a date or today.`;
      field[edge] = row[edge];
    }
    if (field.earliest && field.latest && field.earliest !== "today" && field.latest !== "today" && field.earliest > field.latest) {
      return `The earliest day of ${name} is after its latest.`;
    }
    if (Array.isArray(row.weekdays) && row.weekdays.length > 0) {
      const days = [...new Set(row.weekdays.map(Number))].sort((a, b) => a - b);
      if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return `The days of the week of ${name} are 1, Monday, to 7, Sunday.`;
      // Every day is the same as none named.
      if (days.length < 7) field.weekdays = days;
    }
    if (row.defaultToday === true && field.mode !== "range") field.defaultToday = true;
    if (set(row.maxRangeDays) && field.mode === "range") {
      const most = Number(row.maxRangeDays);
      if (!Number.isInteger(most) || most < 1 || most > MAX_FIELD_RANGE_DAYS) return `The longest range of ${name} is a whole number of days from 1 to ${MAX_FIELD_RANGE_DAYS}.`;
      field.maxRangeDays = most;
    }
  }

  if (field.type === "choice" && row.multiple === true) {
    // Several answers are kept as one line with semicolons between, so a choice can't hold one.
    if (field.options.some((o) => o.includes(";"))) return `A choice of ${name} has a semicolon, which a field that takes several can't have.`;
    field.multiple = true;
  }
  if (field.type === "choice") {
    if (row.sorted === true) field.sorted = true;
    if (row.pills === true) field.pills = true;
    if (row.search === "on" || row.search === "off") field.search = row.search;
    if (row.other === true) {
      field.other = true;
      if (set(row.otherMaxLength)) {
        const length = Number(row.otherMaxLength);
        if (!Number.isInteger(length) || length < 1 || length > MAX_FIELD_OTHER_LENGTH) {
          return `The character limit of Other on ${name} is a whole number from 1 to ${MAX_FIELD_OTHER_LENGTH}.`;
        }
        field.otherMaxLength = length;
      }
    }
  }

  // A date that starts on today has no other start.
  if (set(row.default) && !field.defaultToday) {
    // Checked as an answer would be, against the settings just read.
    const checked = parseCustomValues([{ ...field, required: false }], { [field.key]: row.default });
    if (!checked.ok) return `The default of ${name} doesn't fit it: ${checked.error}`;
    if (checked.values[field.key]) field.default = checked.values[field.key];
  }
  return null;
}

/**
 * Why a saved field can't take the shape it is being given, or null. Answers already given are kept as text in the
 * field's shape, so a field once saved keeps its type, a date keeps its kind, and a choice of several never goes back
 * to one; anything else (its name, its limits, one choice becoming several) may change.
 */
export function shapeChange(before: readonly CategoryField[], after: readonly CategoryField[]): string | null {
  for (const field of after) {
    const was = before.find((f) => f.key === field.key);
    if (!was) continue;
    if (was.type !== field.type) return `"${field.label}" is already saved as ${article(was.type)} field, and its answers with it. Its type can't change.`;
    if (field.type === "date" && (was.mode ?? "") !== (field.mode ?? "")) return `"${field.label}" is already saved, and its answers with it. Its kind of date can't change.`;
    if (field.type === "choice" && was.multiple && !field.multiple) return `"${field.label}" already takes several choices, and its answers may have more than one. It can't go back to one.`;
  }
  return null;
}

const article = (type: FieldType) => (type === "text" ? "a text" : type === "number" ? "a number" : type === "date" ? "a date" : type === "country" ? "a country" : "a choice");

/** What is stored may be older than these rules, so it is read forgivingly. */
export function storedFields(raw: unknown): CategoryField[] {
  const parsed = parseCategoryFields(raw);
  return parsed.ok ? parsed.fields : [];
}

const isDay = (value: string) => ISO_DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
const DAY_TIME = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):[0-5]\d$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ALPHANUMERIC = /^[\p{L}\p{N} ]+$/u;
const DIGITS = /^\d+$/;

/** A day moved by a number of days. */
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Several lines as typed: each line's ends trimmed, the line breaks kept. */
const lines = (value: unknown) =>
  typeof value === "string" ? value.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim()).join("\n").trim() : "";

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

/** Why a day is outside a date field's earliest and latest, or null. "today" is given a day either side, as the server's day is not everyone's. */
function outsideDays(field: CategoryField, day: string, today: string): string | null {
  const earliest = field.earliest === "today" ? shift(today, -1) : field.earliest;
  const latest = field.latest === "today" ? shift(today, 1) : field.latest;
  // 1 Monday to 7 Sunday.
  if (field.weekdays && !field.weekdays.includes(new Date(`${day}T00:00:00Z`).getUTCDay() || 7)) {
    return `"${field.label}" can't be on a ${WEEKDAYS[(new Date(`${day}T00:00:00Z`).getUTCDay() || 7) - 1]}.`;
  }
  if (earliest && day < earliest) return `"${field.label}" can't be before ${field.earliest === "today" ? "today" : earliest}.`;
  if (latest && day > latest) return `"${field.label}" can't be after ${field.latest === "today" ? "today" : latest}.`;
  return null;
}

/** One answer checked against its field's type and settings: the answer as it is kept, or why not. */
function checkAnswer(field: CategoryField, value: string, today: string): { ok: true; value: string } | { ok: false; error: string } {
  const name = `"${field.label}"`;
  const no = (error: string) => ({ ok: false as const, error });
  if (field.type === "text") {
    // Kept in the capitals the field asks for, however it was typed.
    if (field.capitalise === "upper") value = value.toUpperCase();
    if (field.capitalise === "title") value = value.replace(/(^|[\s\-/(])(\p{Ll})/gu, (_, before: string, letter: string) => before + letter.toUpperCase());
    const most = field.maxLength ?? (field.lines ? MAX_FIELD_LONG_VALUE : MAX_FIELD_VALUE);
    if (value.length > most) return no(`${name} must be ${most} characters or fewer.`);
    if (field.format === "alphanumeric" && !ALPHANUMERIC.test(value)) return no(`${name} takes letters, numbers and spaces only.`);
    if (field.format === "digits" && !DIGITS.test(value)) return no(`${name} takes digits only.`);
    if (field.format === "email" && !EMAIL.test(value)) return no(`${name} must be an email address.`);
    if (field.format === "url" && !/^https?:\/\/[^\s]+\.[^\s]+$/i.test(value)) return no(`${name} must be a web address starting with http:// or https://.`);
    return { ok: true, value };
  }
  if (value.length > MAX_FIELD_LONG_VALUE) return no(`${name} is too long.`);
  if (field.type === "country") {
    // Every country is offered, which is more than a choice can list. Kept in capitals, however it was sent.
    if (!isCountryCode(value)) return no(`${name} must be a two-letter country code.`);
    return { ok: true, value: value.toUpperCase() };
  }
  if (field.type === "number") {
    const number = Number(value);
    if (!Number.isFinite(number)) return no(`${name} must be a number.`);
    if (field.noNegative && number < 0) return no(`${name} can't be below zero.`);
    if (field.min !== undefined && number < field.min) return no(`${name} must be ${field.min} or more.`);
    if (field.max !== undefined && number > field.max) return no(`${name} must be ${field.max} or less.`);
    if (field.decimals !== undefined) {
      const places = (/^-?\d*\.(\d+)$/.exec(value)?.[1] ?? "").replace(/0+$/, "").length;
      if (/e/i.test(value) || places > field.decimals) {
        return no(field.decimals === 0 ? `${name} must be a whole number.` : `${name} can have at most ${field.decimals} decimal places.`);
      }
    }
    return { ok: true, value };
  }
  if (field.type === "date") {
    if (field.mode === "datetime") {
      const match = DAY_TIME.exec(value);
      if (!match || !isDay(match[1])) return no(`${name} must be a date and a time.`);
      const outside = outsideDays(field, match[1], today);
      return outside ? no(outside) : { ok: true, value };
    }
    if (field.mode === "range") {
      const [from, to, more] = value.split("/");
      if (!from || !to || more !== undefined || !isDay(from) || !isDay(to)) return no(`${name} must be a from and a to date.`);
      if (from > to) return no(`${name} can't end before it starts.`);
      if (field.maxRangeDays !== undefined && (Date.parse(to) - Date.parse(from)) / 86_400_000 > field.maxRangeDays) {
        return no(`${name} can be at most ${field.maxRangeDays} days from its start to its end.`);
      }
      const outside = outsideDays(field, from, today) ?? outsideDays(field, to, today);
      return outside ? no(outside) : { ok: true, value };
    }
    if (!isDay(value)) return no(`${name} must be a date.`);
    const outside = outsideDays(field, value, today);
    return outside ? no(outside) : { ok: true, value };
  }
  // A choice. With Other, one answer of the person's own may stand beside or in place of the choices.
  const typedOther = (typed: string): string | null => {
    const most = field.otherMaxLength ?? FIELD_OTHER_LENGTH;
    return typed.length > most ? `The other answer to ${name} must be ${most} characters or fewer.` : null;
  };
  // Several come as one line with semicolons between, and are kept in the field's own order, each once.
  if (field.multiple) {
    const picked = value.split(";").map((part) => part.trim()).filter(Boolean);
    const strays = picked.filter((part) => !field.options.includes(part));
    if (strays.length > 0 && !field.other) return no(`${name} can't be "${strays[0]}". It is any of: ${field.options.join(", ")}.`);
    if (strays.length > 1) return no(`${name} takes one other answer.`);
    const wrong = strays.length === 1 ? typedOther(strays[0]) : null;
    if (wrong) return no(wrong);
    return { ok: true, value: [...field.options.filter((o) => picked.includes(o)), ...strays].join("; ") };
  }
  if (!field.options.includes(value)) {
    if (!field.other) return no(`${name} must be one of: ${field.options.join(", ")}.`);
    // Kept apart from a field that takes several, whose answers are split on semicolons.
    if (value.includes(";")) return no(`The other answer to ${name} can't have a semicolon.`);
    const wrong = typedOther(value);
    if (wrong) return no(wrong);
  }
  return { ok: true, value };
}

/**
 * A file's answers to its category's fields, as sent. Only the category's own
 * fields are kept, so changing a file's category drops the old answers.
 * `today` is the day the earliest and latest of a date field are counted from.
 * `builtIns` is the form's own fields' answers as the record will be saved, by
 * `built-in:<id>`, for the fields that wait on one of them. `asSaved` is the
 * keys whose answers this save did not send: they are read as stored, so the
 * fields waiting on them can be judged, and are neither asked for nor checked.
 */
export function parseCustomValues(
  fields: readonly CategoryField[],
  raw: unknown,
  today: string = new Date().toISOString().slice(0, 10),
  builtIns: Readonly<Record<string, string>> = {},
  asSaved: ReadonlySet<string> = new Set(),
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  const sent = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const values: Record<string, string> = {};
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const done = new Set<string>();
  // A field that shows only when another has an answer is read after that one. Hidden, it is not asked and its
  // answer is not kept. One whose other field has gone, or that leads back to itself, is simply shown.
  const read = (field: CategoryField, trail: readonly string[]): string | null => {
    if (done.has(field.key)) return null;
    done.add(field.key);
    const builtIn = field.showWhen && Object.hasOwn(builtIns, field.showWhen.key) ? builtIns[field.showWhen.key] : undefined;
    if (builtIn !== undefined && !builtInShows(builtIn, field.showWhen!.values)) return null;
    const other = field.showWhen ? byKey.get(field.showWhen.key) : undefined;
    if (other && !trail.includes(other.key)) {
      const refused = read(other, [...trail, field.key]);
      if (refused) return refused;
      if (!answerShows(other, values[other.key], field.showWhen!.values)) return null;
    }
    const answer = sent[field.key];
    const value = typeof answer === "number" ? String(answer) : field.lines ? lines(answer) : text(answer);
    if (asSaved.has(field.key)) {
      if (value) values[field.key] = value;
      return null;
    }
    if (!value) return field.required ? `"${field.label}" is required.` : null;
    const checked = checkAnswer(field, value, today);
    if (!checked.ok) return checked.error;
    if (checked.value) values[field.key] = checked.value;
    return null;
  };
  for (const field of fields) {
    const refused = read(field, []);
    if (refused) return { ok: false, error: refused };
  }
  return { ok: true, values };
}

/** Whether a field's answer shows the fields that wait on it: any answer when none is named, else one of those named. */
export function answerShows(field: CategoryField, answer: string | undefined, values: readonly string[]): boolean {
  if (!answer) return false;
  if (values.length === 0) return true;
  const given = field.type === "choice" && field.multiple ? answer.split(";").map((part) => part.trim()) : [answer];
  // A country's code is kept in capitals, however the rule names it.
  if (field.type === "country") return values.some((code) => code.toUpperCase() === answer);
  return given.some((part) => values.includes(part));
}

/** Whether one of a form's own fields shows the fields that wait on it: any answer when none is named, else exactly one of those named. */
export function builtInShows(answer: string | undefined, values: readonly string[]): boolean {
  const given = (answer ?? "").trim();
  if (!given) return false;
  return values.length === 0 || values.includes(given);
}

/**
 * Why a set's "show only when" rules can't be saved, or null: each names another field of the form (the set's own,
 * `others`, the organisation's under a team's, or `builtIns`, the form's own fields' tokens), and none leads back to
 * itself. A form's own field given as a token never waits on anything; a standard field that may is given among
 * the fields, under its token (form-fields.ts, standardWaits), and is followed like any other.
 */
export function showWhenRefusal(
  fields: readonly CategoryField[],
  others: readonly CategoryField[] = [],
  builtIns: readonly string[] = [],
): string | null {
  const byKey = new Map([...others, ...fields].map((f) => [f.key, f]));
  for (const field of fields) {
    if (!field.showWhen) continue;
    if (isBuiltInKey(field.showWhen.key) && !byKey.has(field.showWhen.key)) {
      if (!builtIns.includes(field.showWhen.key)) return `"${field.label}" is shown by a field that isn't on the form.`;
      continue;
    }
    if (!byKey.has(field.showWhen.key)) return `"${field.label}" is shown by a field that isn't on the form.`;
    const seen = new Set([field.key]);
    for (let at = byKey.get(field.showWhen.key); at; at = at.showWhen ? byKey.get(at.showWhen.key) : undefined) {
      if (seen.has(at.key)) return `"${field.label}" is shown by a field that it shows itself.`;
      seen.add(at.key);
    }
  }
  return null;
}
