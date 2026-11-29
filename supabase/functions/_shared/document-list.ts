// What the document list is asked for: its filters, its order, and the
// distinct values of one column. No database here, so the tests run this file.
import { DOCUMENT_STATUSES } from "./document-rules.ts";
import { APPROVAL_STATES } from "./file-approval.ts";
import { isUuid } from "./validation.ts";
import { zoneDayStart } from "./app-date.ts";

const RECORDS = ["client", "engagement"];
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The most days one "created on" filter names, so the request stays short. */
export const MAX_CREATED_DAYS = 31;
/** The most values one column offers. */
export const MAX_COLUMN_VALUES = 500;

/**
 * Free text as it goes into a filter. PostgREST's or() syntax gives commas,
 * brackets and quotes meaning, so they're dropped.
 */
export function searchText(raw: string | null): string {
  return (raw ?? "").replace(/[,()"'\\*%:]/g, " ").trim().slice(0, 100);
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
}

const listOf = (params: URLSearchParams, name: string) =>
  (params.get(name) ?? "").split(",").map((v) => v.trim()).filter(Boolean);

const isDay = (value: string) => ISO_DATE.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

/** The filters a list request carries. Values that mean nothing are left out, as before; a bad day is refused. */
export function parseListFilters(params: URLSearchParams): ListFilters | { error: string } {
  const createdOn = [...new Set(listOf(params, "createdOn"))].sort();
  if (!createdOn.every(isDay)) return { error: "createdOn must be days written yyyy-MM-dd." };
  if (createdOn.length > MAX_CREATED_DAYS) return { error: `Pick ${MAX_CREATED_DAYS} days or fewer.` };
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
  };
}

/**
 * The days as stretches of time, each from the start of a day to the start of
 * the day after its last, in UTC. Days that follow one another make one
 * stretch. `days` is sorted, as parseListFilters leaves it.
 */
export function dayRanges(days: readonly string[], timeZone: string): { from: string; to: string }[] {
  const next = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const runs: { first: string; last: string }[] = [];
  for (const day of days) {
    const run = runs[runs.length - 1];
    if (run && next(run.last) === day) run.last = day;
    else runs.push({ first: day, last: day });
  }
  return runs.map((run) => ({ from: zoneDayStart(run.first, timeZone), to: zoneDayStart(next(run.last), timeZone) }));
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
  uploadedBy: "uploaderIds",
  status: "statuses",
};

export const isValueColumn = (column: string) => Object.hasOwn(VALUE_COLUMNS, column);

/** Who is asking for a column's values, as the list knows them. */
export interface ValueScope {
  callerId: string;
  /** The recycle bin rather than the live files. */
  removed: boolean;
  ownUploader: string | null;
  teamId: string | null;
  reach: {
    clientIds: ReadonlySet<string>;
    engagementIds: ReadonlySet<string>;
    folderIds: ReadonlySet<string>;
    familyIds: ReadonlySet<string>;
  };
  timeZone: string;
  today: string;
}

/**
 * What register_column_values is called with: the list's filters without the
 * one on the column itself, so its other values stay on offer. One more than
 * the cap is asked for, to know whether there are more.
 */
export function columnValueArgs(column: string, filters: ListFilters, scope: ValueScope): Record<string, unknown> {
  const f: ListFilters = { ...filters, [VALUE_COLUMNS[column]]: [] };
  return {
    p_user: scope.callerId,
    p_column: column,
    p_time_zone: scope.timeZone,
    p_today: scope.today,
    p_limit: MAX_COLUMN_VALUES + 1,
    p_removed: scope.removed,
    p_own: scope.ownUploader,
    p_shared: f.shared,
    p_team: scope.teamId,
    p_reach_clients: [...scope.reach.clientIds],
    p_reach_engagements: [...scope.reach.engagementIds],
    p_reach_folders: [...scope.reach.folderIds],
    p_reach_families: [...scope.reach.familyIds],
    p_records: f.records,
    p_types: f.types,
    p_statuses: f.statuses,
    p_approval_states: f.approvalStates,
    p_kept: f.kept,
    p_due: f.due,
    p_client_ids: f.clientIds,
    p_record_ids: f.recordIds,
    p_folder: f.folderId,
    p_under: f.under,
    p_direct: f.direct,
    p_work_types: f.workTypes,
    p_uploader_ids: f.uploaderIds,
    p_removed_by_ids: f.removedByIds,
    p_search: f.search,
    p_name_contains: f.nameContains,
    p_effective: f.effective,
    p_created_on: f.createdOn,
  };
}

/** The most files one batch names. */
export const MAX_BATCH_ITEMS = 200;

export const BATCH_ACTIONS = ["remove", "restore", "purge", "submit", "dispose", "extend_retention", "move", "copy"] as const;
export type BatchAction = (typeof BATCH_ACTIONS)[number];

export interface BatchItem {
  record: "client" | "engagement";
  documentId: string;
}

/** What a batch request asks for, or why it is refused. */
export function parseBatch(payload: Record<string, unknown>): { ok: true; action: BatchAction; items: BatchItem[] } | { ok: false; error: string } {
  if (!(BATCH_ACTIONS as readonly unknown[]).includes(payload.do)) return { ok: false, error: `do must be one of: ${BATCH_ACTIONS.join(", ")}.` };
  if (!Array.isArray(payload.items) || payload.items.length === 0) return { ok: false, error: "Name at least one file." };
  if (payload.items.length > MAX_BATCH_ITEMS) return { ok: false, error: `That is too many files at once. Send ${MAX_BATCH_ITEMS} or fewer.` };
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
