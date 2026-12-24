// Advanced Find: conditions on a file list, sent as `find`, and checked here
// before the database turns them into SQL (private.find_where). No database
// here, so the tests run this file.
import { DOCUMENT_STATUSES } from "./document-rules.ts";
import { APPROVAL_STATES } from "./file-approval.ts";
import { isUuid } from "./validation.ts";
import { isFieldKey, MAX_FIELD_VALUE } from "./document-fields.ts";
import { UPLOAD_FILE_TYPES } from "./upload-rules.ts";

/** The most conditions one search holds, groups' included, and the most groups. */
export const MAX_FIND_CONDITIONS = 25;
export const MAX_FIND_GROUPS = 10;
/** The most values one condition names. */
export const MAX_FIND_VALUES = 200;
/** "In the last" goes back this many days at most. */
export const MAX_FIND_DAYS = 3650;

const TEXT_OPS = ["contains", "notContains", "is", "startsWith", "empty", "notEmpty"] as const;
const CHOICE_OPS = ["anyOf", "noneOf"] as const;
const EMPTY_OPS = ["empty", "notEmpty"] as const;
const DATE_OPS = ["on", "before", "after", "between", "last"] as const;

type Kind = "text" | "choice" | "date" | "answer";

interface FieldRule {
  kind: Kind;
  /** For a choice: the values it may take, or how to check one. */
  values?: readonly string[] | ((value: string) => boolean);
  /** A choice a file may have none of (no category, no kind of work). */
  emptyable?: boolean;
}

const text = (value: string) => value.length > 0 && value.length <= MAX_FIELD_VALUE;

// Every field a condition may name. custom:<key> is a category field's answer.
const FIELDS: Record<string, FieldRule> = {
  name: { kind: "text" },
  reference: { kind: "text" },
  note: { kind: "text" },
  category: { kind: "choice", values: text, emptyable: true },
  workType: { kind: "choice", values: text, emptyable: true },
  filedOn: { kind: "choice", values: isUuid },
  client: { kind: "choice", values: isUuid },
  status: { kind: "choice", values: DOCUMENT_STATUSES },
  approval: { kind: "choice", values: APPROVAL_STATES },
  size: { kind: "choice", values: ["small", "medium", "large"] },
  // PDF, Word and the rest, as uploads name the kinds; "other" is anything else (private.file_kind).
  fileType: { kind: "choice", values: [...UPLOAD_FILE_TYPES.map((t) => t.key as string), "other"] },
  uploadedBy: { kind: "choice", values: isUuid },
  keeping: { kind: "choice", values: ["held", "retained", "due"] },
  window: { kind: "choice", values: ["in_force", "expiring", "expired"] },
  created: { kind: "date" },
  // When the latest version was sent for approval, when the file last changed, and the day it is retained until.
  submitted: { kind: "date" },
  modified: { kind: "date" },
  retainUntil: { kind: "date" },
};

export interface FindCondition {
  field: string;
  op: string;
  values: string[];
}

export interface FindGroup {
  match: "all" | "any";
  items: (FindCondition | FindGroup)[];
}

const ERROR = "find must be a search: {match, items}, each item a condition {field, op, values} or a group of conditions.";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (value: string) => {
  if (!ISO_DATE.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

function ruleOf(field: string): FieldRule | null {
  if (field.startsWith("custom:")) return isFieldKey(field.slice("custom:".length)) ? { kind: "answer" } : null;
  return Object.hasOwn(FIELDS, field) ? FIELDS[field] : null;
}

function opsOf(rule: FieldRule): readonly string[] {
  switch (rule.kind) {
    case "text": return TEXT_OPS;
    case "date": return DATE_OPS;
    case "answer": return [...CHOICE_OPS, "contains", "notContains", ...EMPTY_OPS];
    default: return rule.emptyable ? [...CHOICE_OPS, ...EMPTY_OPS] : CHOICE_OPS;
  }
}

// One condition as sent, checked and tidied; a string says why it was refused.
function condition(raw: Record<string, unknown>): FindCondition | string {
  const field = typeof raw.field === "string" ? raw.field : "";
  const rule = ruleOf(field);
  if (!rule) return `find names a field it can't search: ${field || "(none)"}.`;
  const op = typeof raw.op === "string" ? raw.op : "";
  if (!opsOf(rule).includes(op)) return `${field} can't be searched with ${op || "(no operator)"}.`;
  if (raw.values !== undefined && !Array.isArray(raw.values)) return ERROR;
  const sent = (raw.values ?? []) as unknown[];
  if (sent.length > MAX_FIND_VALUES) return `Pick ${MAX_FIND_VALUES} values or fewer for one condition.`;
  if (sent.some((v) => typeof v !== "string" && typeof v !== "number")) return ERROR;
  const values = [...new Set(sent.map((v) => String(v).trim()).filter(Boolean))];

  // Empty and not empty need nothing more.
  if (op === "empty" || op === "notEmpty") return { field, op, values: [] };
  if (values.length === 0) return `Give ${field} a value to search for.`;
  if (values.some((v) => v.length > MAX_FIELD_VALUE)) return `A value for ${field} is too long.`;

  if (rule.kind === "date") {
    if (op === "last") {
      const days = Number(values[0]);
      if (values.length !== 1 || !Number.isInteger(days) || days < 1 || days > MAX_FIND_DAYS) return `In the last takes a number of days from 1 to ${MAX_FIND_DAYS}.`;
      return { field, op, values: [String(days)] };
    }
    const need = op === "between" ? 2 : 1;
    if (values.length !== need || !values.every(isDay)) return `${op === "between" ? "Between takes two days" : "Give one day"}, written yyyy-mm-dd.`;
    if (op === "between" && values[0] > values[1]) return "The first day comes after the last. Pick them the other way round.";
    return { field, op, values };
  }
  if (rule.kind === "text" || op === "contains" || op === "notContains") {
    // One piece of text to look for.
    return { field, op, values: [values[0]] };
  }
  const check = rule.values;
  const ok = typeof check === "function" ? check : (v: string) => (check ?? []).includes(v);
  if (rule.kind === "choice" && !values.every(ok)) return `find names a value ${field} doesn't have.`;
  return { field, op, values };
}

/** Whether a search asks for the files that are due for disposal, which is for those who decide it. */
export function findsDue(find: FindGroup | null): boolean {
  return !!find && find.items.some((item) => ("items" in item ? findsDue(item) : item.field === "keeping" && item.values.includes("due")));
}

/**
 * Created "in the last N days" as the day it counts from, worked out from the reader's own today. The database
 * counts from the organisation's today, which is right for retention and wrong for someone a day ahead or behind.
 */
export function lastFromDay(find: FindGroup | null, today: string): FindGroup | null {
  if (!find) return null;
  const from = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  return {
    match: find.match,
    items: find.items.map((item) => {
      if ("items" in item) return lastFromDay(item, today) as FindGroup;
      return item.field === "created" && item.op === "last" ? { field: item.field, op: "after", values: [from(Number(item.values[0]))] } : item;
    }),
  };
}

/** `find` as sent: JSON, or nothing. A group with nothing in it is left out. */
export function parseFind(raw: string | null): FindGroup | null | { error: string } {
  if (!raw) return null;
  let sent: unknown;
  try {
    sent = JSON.parse(raw);
  } catch {
    return { error: ERROR };
  }
  let conditions = 0;
  let groups = 0;
  // Groups sit in the top level only, so a search reads as a list with some "any of these" inside.
  function group(value: unknown, depth: number): FindGroup | { error: string } {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { error: ERROR };
    const g = value as Record<string, unknown>;
    const match = g.match ?? "all";
    if (match !== "all" && match !== "any") return { error: "A group's match must be all or any." };
    if (!Array.isArray(g.items)) return { error: ERROR };
    const items: (FindCondition | FindGroup)[] = [];
    for (const item of g.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return { error: ERROR };
      if ("items" in item) {
        if (depth > 0) return { error: "A group can't hold another group." };
        if (++groups > MAX_FIND_GROUPS) return { error: `Use ${MAX_FIND_GROUPS} groups or fewer.` };
        const inner = group(item, depth + 1);
        if ("error" in inner) return inner;
        if (inner.items.length > 0) items.push(inner);
        continue;
      }
      if (++conditions > MAX_FIND_CONDITIONS) return { error: `Use ${MAX_FIND_CONDITIONS} conditions or fewer.` };
      const one = condition(item as Record<string, unknown>);
      if (typeof one === "string") return { error: one };
      items.push(one);
    }
    return { match, items };
  }
  const found = group(sent, 0);
  if ("error" in found) return found;
  return found.items.length > 0 ? found : null;
}
