// What the document list is asked for: its filters, its order, and the
// distinct values of one column. No database here, so the tests run this file.
import { DOCUMENT_STATUSES } from "./document-rules.ts";
import { APPROVAL_STATES } from "./file-approval.ts";
import { isUuid } from "./validation.ts";
import { isFieldKey, MAX_FIELD_VALUE } from "./document-fields.ts";
import { type FindGroup, parseFind } from "./document-find.ts";

const RECORDS = ["client", "engagement"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The most days one "created on" filter names, so the request stays short. */
export const MAX_CREATED_DAYS = 31;
/** The most values one column offers. */
export const MAX_COLUMN_VALUES = 500;
/** The most category fields one list filters on, and the most answers each names. */
export const MAX_CUSTOM_FILTERS = 12;
export const MAX_CUSTOM_VALUES = 100;

/**
 * Free text as it goes into a filter, kept as typed: the SQL quotes it and
 * reads % and _ literally (private.find_like), so O'Brien finds O'Brien.
 */
export function searchText(raw: string | null): string {
  return (raw ?? "").trim().slice(0, 100);
}

/** The list's filters, as sent and checked. An empty list or text means no filter. */
export interface ListFilters {
  shared: boolean;
  records: string[];
  types: string[];
  statuses: string[];
  approvalStates: string[];
  kept: boolean;
  due: boolean;
  clientIds: string[];
  recordIds: string[];
  folderId: string | null;
  /** With a folder: the folders inside it too. */
  under: boolean;
  /** Only what sits directly on its record, in no folder. */
  direct: boolean;
  workTypes: string[];
  uploaderIds: string[];
  removedByIds: string[];
  search: string;
  nameContains: string;
  effective: string;
  /** Days (yyyy-mm-dd) in the organisation's zone. */
  createdOn: string[];
  /** A range of days, each end kept; "" leaves that end open. */
  createdFrom: string;
  createdTo: string;
  /** Size bands: small (under 1 MB), medium (1 to 10 MB), large (over 10 MB). */
  sizes: string[];
  /** Answers to category fields: a file matches when its answer to each key is one of that key's values. */
  custom: CustomFilter[];
  /** Advanced Find's conditions, on top of everything above; null for none. */
  find: FindGroup | null;
}

export interface CustomFilter {
  key: string;
  values: string[];
}

const CUSTOM_ERROR = "custom must be an object of field keys, each with a list of answers.";

/** `custom` as sent: JSON such as {"risk":["High","Low"]}. A key with no answers is left out. */
export function parseCustomFilter(raw: string | null): CustomFilter[] | { error: string } {
  if (!raw) return [];
  let sent: unknown;
  try {
    sent = JSON.parse(raw);
  } catch {
    return { error: CUSTOM_ERROR };
  }
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return { error: CUSTOM_ERROR };
  const entries = Object.entries(sent as Record<string, unknown>);
  if (entries.length > MAX_CUSTOM_FILTERS) return { error: `Filter on ${MAX_CUSTOM_FILTERS} fields or fewer.` };
  const filters: CustomFilter[] = [];
  for (const [key, list] of entries) {
    if (!isFieldKey(key) || !Array.isArray(list)) return { error: CUSTOM_ERROR };
    if (list.length > MAX_CUSTOM_VALUES) return { error: `Pick ${MAX_CUSTOM_VALUES} answers or fewer for one field.` };
    if (list.some((v) => typeof v !== "string" && typeof v !== "number")) return { error: CUSTOM_ERROR };
    const values = [...new Set(list.map((v) => String(v).trim()).filter(Boolean))];
    if (values.some((v) => v.length > MAX_FIELD_VALUE)) return { error: CUSTOM_ERROR };
    if (values.length > 0) filters.push({ key, values });
  }
  return filters;
}

const listOf = (params: URLSearchParams, name: string) =>
  (params.get(name) ?? "").split(",").map((v) => v.trim()).filter(Boolean);

// A real day: the date it parses to is written the same, so 2026-02-30 isn't taken for 2 March.
const isDay = (value: string) => {
  if (!ISO_DATE.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

/** The bands the Size filter offers, smallest first. */
export const SIZE_BANDS = ["small", "medium", "large"] as const;

/** The filters a list request carries. Values that mean nothing are left out, as before; a bad day is refused. */
export function parseListFilters(params: URLSearchParams): ListFilters | { error: string } {
  const createdOn = [...new Set(listOf(params, "createdOn"))].sort();
  if (!createdOn.every(isDay)) return { error: "createdOn must be days written yyyy-MM-dd." };
  if (createdOn.length > MAX_CREATED_DAYS) return { error: `Pick ${MAX_CREATED_DAYS} days or fewer.` };
  const createdFrom = params.get("createdFrom") ?? "";
  const createdTo = params.get("createdTo") ?? "";
  if ((createdFrom && !isDay(createdFrom)) || (createdTo && !isDay(createdTo))) return { error: "createdFrom and createdTo must be days written yyyy-MM-dd." };
  if (createdFrom && createdTo && createdFrom > createdTo) return { error: "The first day comes after the last. Pick them the other way round." };
  const custom = parseCustomFilter(params.get("custom"));
  if ("error" in custom) return custom;
  const find = parseFind(params.get("find"));
  if (find && "error" in find) return find;
  const folderId = params.get("folderId") ?? "";
  const inFolder = isUuid(folderId);
  return {
    shared: params.get("shared") === "true",
    records: listOf(params, "records").filter((r) => RECORDS.includes(r)),
    types: listOf(params, "types"),
    statuses: listOf(params, "statuses").filter((s) => (DOCUMENT_STATUSES as readonly string[]).includes(s)),
    approvalStates: listOf(params, "approvalStates").filter((s) => (APPROVAL_STATES as readonly string[]).includes(s)),
    kept: params.get("kept") === "true",
    due: params.get("due") === "true",
    clientIds: listOf(params, "clientIds").filter(isUuid),
    recordIds: listOf(params, "recordIds").filter(isUuid),
    folderId: inFolder ? folderId : null,
    under: inFolder && params.get("under") === "true",
    direct: !inFolder && params.get("direct") === "true",
    workTypes: listOf(params, "workTypes"),
    uploaderIds: listOf(params, "uploaderIds").filter(isUuid),
    removedByIds: listOf(params, "removedByIds").filter(isUuid),
    search: searchText(params.get("search")),
    nameContains: searchText(params.get("nameContains")),
    effective: params.get("effective") ?? "",
    createdOn,
    createdFrom,
    createdTo,
    sizes: listOf(params, "sizes").filter((b) => (SIZE_BANDS as readonly string[]).includes(b)),
    custom,
    find,
  };
}

// Each column the list sorts by, and the register column behind it.
const SORT_COLUMNS: Record<string, string> = {
  name: "file_name",
  workType: "work_type",
  category: "document_type",
  filedOn: "record_name",
  size: "size_bytes",
  created: "created_at",
  uploadedBy: "uploaded_by_name",
  status: "status",
};

/**
 * The order a list was asked for: null for the usual one (newest first). The
 * recycle bin's date column is when a file was removed, so `created` sorts by
 * that there.
 */
export function parseSort(params: URLSearchParams, removed: boolean): { column: string; ascending: boolean } | null | { error: string } {
  const sort = params.get("sort") ?? "";
  const dir = params.get("dir") ?? "";
  if (dir && dir !== "asc" && dir !== "desc") return { error: "dir must be asc or desc." };
  if (!sort) return null;
  if (!Object.hasOwn(SORT_COLUMNS, sort)) return { error: `sort must be one of: ${Object.keys(SORT_COLUMNS).join(", ")}.` };
  return { column: removed && sort === "created" ? "archived_at" : SORT_COLUMNS[sort], ascending: dir !== "desc" };
}

// Each column that offers its values, and the filter that narrows by it.
const VALUE_COLUMNS: Record<string, keyof ListFilters> = {
  workType: "workTypes",
  category: "types",
  filedOn: "recordIds",
  createdOn: "createdOn",
  size: "sizes",
  uploadedBy: "uploaderIds",
  status: "statuses",
};

/** The field key of a custom:<key> column, or null when it is another column. */
export function customColumnKey(column: string): string | null {
  const key = column.startsWith("custom:") ? column.slice("custom:".length) : "";
  return isFieldKey(key) ? key : null;
}

export const isValueColumn = (column: string) => Object.hasOwn(VALUE_COLUMNS, column) || customColumnKey(column) !== null;

/** Who is asking, as a list knows them. */
export interface ListScope {
  /** The recycle bin rather than the live files. */
  removed: boolean;
  /** Documents Own: only files they started, and what they are added to or shared. */
  own: boolean;
  /** The bin at Own: only versions this person uploaded. */
  uploader: string | null;
  teamId: string | null;
  timeZone: string;
  today: string;
}

/**
 * What the SQL list functions (list_documents and its neighbours, through
 * private.document_where) are given: the filters and who is asking, as one
 * object. The one place a list's filters are put to the database.
 */
export function listArgs(filters: ListFilters, scope: ListScope): Record<string, unknown> {
  return {
    removed: scope.removed,
    own: scope.own,
    uploader: scope.uploader,
    teamId: scope.teamId,
    timeZone: scope.timeZone,
    today: scope.today,
    ...filters,
  };
}

/**
 * What document_column_values is called with: the list's filters without the
 * one on the column itself, so its other values stay on offer. One more than
 * the cap is asked for, to know whether there are more.
 */
export function columnValueArgs(column: string, filters: ListFilters, callerId: string, scope: ListScope): Record<string, unknown> {
  const key = customColumnKey(column);
  const others = key
    ? { ...filters, custom: filters.custom.filter((f) => f.key !== key) }
    : { ...filters, [VALUE_COLUMNS[column]]: [] };
  return {
    p_user: callerId,
    p_args: listArgs(others, scope),
    p_column: column,
    p_limit: MAX_COLUMN_VALUES + 1,
  };
}

/** The most files one batch names and still runs in the request. More goes to a background job. */
export const MAX_BATCH_ITEMS = 200;

export const BATCH_ACTIONS = ["remove", "restore", "purge", "submit", "dispose", "extend_retention", "move", "copy"] as const;
export type BatchAction = (typeof BATCH_ACTIONS)[number];

export interface BatchItem {
  record: "client" | "engagement";
  documentId: string;
}

/** What a batch request asks for, or why it is refused. `max` is the most files it may name. */
export function parseBatch(
  payload: Record<string, unknown>,
  max: number = MAX_BATCH_ITEMS,
): { ok: true; action: BatchAction; items: BatchItem[] } | { ok: false; error: string } {
  if (!(BATCH_ACTIONS as readonly unknown[]).includes(payload.do)) return { ok: false, error: `do must be one of: ${BATCH_ACTIONS.join(", ")}.` };
  if (!Array.isArray(payload.items) || payload.items.length === 0) return { ok: false, error: "Name at least one file." };
  if (payload.items.length > max) return { ok: false, error: `That is too many files at once. Send ${max.toLocaleString("en-GB")} or fewer.` };
  const items: BatchItem[] = [];
  for (const raw of payload.items) {
    const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    if ((item.record !== "client" && item.record !== "engagement") || !isUuid(item.documentId)) return { ok: false, error: "Every file needs a record and a documentId." };
    items.push({ record: item.record, documentId: item.documentId });
  }
  return { ok: true, action: payload.do as BatchAction, items };
}

/** What a batch answers: each file's result, and how many went through and did not. */
export function batchSummary(results: readonly ({ documentId: string; ok: true } | { documentId: string; ok: false; error: string })[]) {
  const done = results.filter((r) => r.ok).length;
  return { results, done, failed: results.length - done };
}
