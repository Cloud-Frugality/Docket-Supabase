// The Documents page's lists: the files, a column's values, the facets, the recycle bin's tree, the folders, where a file may move to, and a file's versions.

import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, LEVEL_ALL, type CallerTeams } from "../_shared/permissions.ts";
import { isUuid } from "../_shared/validation.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { appToday } from "../_shared/app-date.ts";
import { loadOrgLocale } from "../_shared/organisation-locale.ts";
import { checkoutMarks, liveCheckout } from "../_shared/document-checkout.ts";
import { columnValueArgs, isValueColumn, listArgs, MAX_COLUMN_VALUES, parseListFilters, parseSort } from "../_shared/document-list.ts";
import { peopleOptions } from "../_shared/document-rules.ts";
import { findsDue, lastFromDay } from "../_shared/document-find.ts";
import { clientsFor, documentMarks, engagementsFor, folderPaths, foldersFor, placesFor, registerFor } from "../_shared/document-access-load.ts";
import { moveTargets } from "../_shared/document-move.ts";
import { ENTITY, folderOwner, isRegister, moverOf, REGISTER_COLUMNS, type Row } from "../_shared/document-actions.ts";
import { loadLayout } from "../_shared/form-field-sets.ts";
import { shownStandard, standardFromRow } from "../_shared/form-fields.ts";
import type { ServiceClient } from "../_shared/service-client.ts";
import { MAX_PAGE, MAX_OFFSET, BAD_VALUE, type Reader, scopeOf, readerZoneOf, inTeam, NO_FILTERS, namesFor, toDocument, familyReadable } from "./reading.ts";

export async function handleList(reader: Reader, request: Request, params: URLSearchParams, removed = false) {
  const { serviceClient } = reader;
  const offset = Math.min(MAX_OFFSET, Math.max(0, Number.parseInt(params.get("offset") ?? "0", 10) || 0));
  const limit = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(params.get("limit") ?? "24", 10) || 24));
  const cursor = (params.get("cursor") ?? "").trim();
  if (cursor.length > 1000) return jsonResponse({ error: "Invalid cursor." }, request, 400);
  const filters = parseListFilters(params);
  if ("error" in filters) return jsonResponse({ error: filters.error }, request, 400);
  // What is due for disposal is for those who decide it.
  if ((filters.due || findsDue(filters.find)) && (await callerLevel(serviceClient, reader.callerId, ENTITY, "delete")) < LEVEL_ALL) {
    return jsonResponse({ error: "Only someone who can manage documents can review what is due for disposal." }, request, 403);
  }
  const sort = parseSort(params, removed);
  if (sort && "error" in sort) return jsonResponse({ error: sort.error }, request, 400);
  // Nothing is shared with the caller, so there is nothing to ask for.
  if (filters.shared && reader.reach.length === 0) {
    return jsonResponse({ documents: [], total: 0, totalCapped: false, nextCursor: null }, request);
  }

  const { timeZone, foldersEnabled } = await loadOrgLocale(serviceClient);
  // With folders switched off every file sits on its record.
  if (!foldersEnabled) Object.assign(filters, { folderId: null, under: false, direct: false });
  // Days a file was made on are the reader's own.
  const readerZone = readerZoneOf(params, timeZone);
  filters.find = lastFromDay(filters.find, appToday(new Date(), readerZone));
  // The usual order is newest first (the bin's newest removed); the id settles ties.
  const { data: page, error } = await serviceClient.rpc("list_documents", {
    p_user: reader.callerId,
    p_args: listArgs(filters, scopeOf(reader, removed, timeZone, readerZone)),
    p_sort: sort?.column ?? null,
    p_ascending: sort?.ascending ?? true,
    p_offset: offset,
    p_limit: limit,
    p_cursor: cursor || null,
  });
  if (error) {
    const refused = error as { message?: string; code?: string };
    if (String(refused.message ?? "").includes("Invalid cursor") || (cursor && BAD_VALUE.includes(String(refused.code)))) {
      return jsonResponse({ error: "Invalid cursor." }, request, 400);
    }
    return internalError(request, error, "document register");
  }
  const result = (page ?? {}) as { rows?: Row[]; total?: number; totalCapped?: boolean; nextCursor?: string | null };
  const rows = result.rows ?? [];

  // The names, the folder paths (when asked for, so a zip can lay the files out) and the marks (whether each
  // file is shared and who has it checked out) don't depend on each other, so they are read together.
  const wantPaths = params.get("paths") === "true";
  const [names, pathsRead, marksRead] = await Promise.all([
    namesFor(serviceClient, rows),
    wantPaths
      ? folderPaths(serviceClient, reader.callerId, [...new Set(rows.map((r) => r.folder_id).filter((id): id is string => typeof id === "string"))])
        .then((value) => ({ value }), (error: unknown) => ({ error }))
      : Promise.resolve({ value: null }),
    documentMarks(serviceClient, reader.callerId, [...new Set(rows.map((r) => String(r.family_id)))])
      .then((value) => ({ value }), (error: unknown) => ({ error })),
  ]);
  if ("error" in pathsRead) return internalError(request, pathsRead.error, "folder paths");
  if ("error" in marksRead) return internalError(request, marksRead.error, "document marks");
  const paths: Map<string, string[]> | null = pathsRead.value;
  const marks = marksRead.value;
  const now = new Date();
  return jsonResponse({
    documents: rows.map((row) => {
      const mark = marks.get(String(row.family_id));
      return {
        ...toDocument(row, names),
        ...(paths ? { folderPath: paths.get(String(row.folder_id)) ?? [] } : {}),
        shared: mark?.shared === true,
        ...checkoutMarks(reader.callerId, liveCheckout(mark?.checkout ?? null, now)),
      };
    }),
    // Exact, unless totalCapped says it counted this far and stopped.
    total: Number(result.total ?? 0),
    totalCapped: result.totalCapped === true,
    // Pass it back as `cursor` for the next page; null when this is the last.
    nextCursor: result.nextCursor ?? null,
  }, request);
}

/**
 * GET ?action=column_values&column=: the distinct values one column has among
 * the files the list would show, for the column's filter. It takes the list's
 * own place and filters, and leaves out the filter on that column.
 */
export async function handleColumnValues(reader: Reader, request: Request, params: URLSearchParams, removed = false) {
  const { serviceClient } = reader;
  const column = params.get("column") ?? "";
  if (!isValueColumn(column)) return jsonResponse({ error: "Invalid column." }, request, 400);
  const filters = parseListFilters(params);
  if ("error" in filters) return jsonResponse({ error: filters.error }, request, 400);
  if ((filters.due || findsDue(filters.find)) && (await callerLevel(serviceClient, reader.callerId, ENTITY, "delete")) < LEVEL_ALL) {
    return jsonResponse({ error: "Only someone who can manage documents can review what is due for disposal." }, request, 403);
  }
  if (filters.shared && reader.reach.length === 0) return jsonResponse({ values: [], more: false }, request);

  const { timeZone, foldersEnabled } = await loadOrgLocale(serviceClient);
  if (!foldersEnabled) Object.assign(filters, { folderId: null, under: false, direct: false });
  const readerZone = readerZoneOf(params, timeZone);
  filters.find = lastFromDay(filters.find, appToday(new Date(), readerZone));
  const { data, error } = await serviceClient.rpc("document_value_counts", columnValueArgs(column, filters, reader.callerId, scopeOf(reader, removed, timeZone, readerZone)));
  if (error) return internalError(request, error, "column values");
  const rows = (data ?? []) as Row[];
  return jsonResponse({
    values: rows.slice(0, MAX_COLUMN_VALUES).map((r) => ({
      value: r.value,
      label: r.label,
      // Filed On: whether the value is a client or an engagement.
      ...(r.record ? { record: r.record } : {}),
      // How many files hold it, with the other filters on.
      files: Number(r.files ?? 0),
    })),
    more: rows.length > MAX_COLUMN_VALUES,
  }, request);
}

/** The filter drawer's options: only clients, types and kinds of work that
 *  have a file, so it never offers a choice that finds nothing. */
export async function handleFacets(reader: Reader, request: Request) {
  const { serviceClient } = reader;
  const { timeZone } = await loadOrgLocale(serviceClient);
  const { data, error } = await serviceClient.rpc("document_facets", { p_user: reader.callerId, p_args: listArgs(NO_FILTERS, scopeOf(reader, false, timeZone)) });
  if (error) return internalError(request, error, "document facets");
  const facets = (data ?? {}) as Row;
  const uploaderIds = new Set(((facets.uploaderIds ?? []) as unknown[]).map(String));
  const names = await buildDisplayNameMap(serviceClient, uploaderIds);
  return jsonResponse({
    clients: ((facets.clients ?? []) as Row[]).map((c) => ({ id: String(c.id), name: String(c.name ?? "") })),
    types: ((facets.types ?? []) as unknown[]).map(String),
    workTypes: ((facets.workTypes ?? []) as unknown[]).map(String),
    uploaders: peopleOptions(uploaderIds, names),
    // How many files each client has in all, and each client's own files or engagement.
    counts: { clients: facets.clientCounts ?? {}, records: facets.recordCounts ?? {} },
  }, request);
}

/**
 * Where the recycle bin's files were filed: only the clients, engagements and
 * folders that have a removed file, and how many each holds. `uploader`
 * narrows it to one person's removals, as the bin's list is.
 */
export async function handleBinTree(reader: Reader, request: Request, uploader: string | null) {
  const { serviceClient } = reader;
  const { timeZone } = await loadOrgLocale(serviceClient);
  const { data, error } = await serviceClient.rpc("document_bin_tree", {
    p_user: reader.callerId,
    p_args: listArgs(NO_FILTERS, scopeOf({ ...reader, uploader }, true, timeZone)),
  });
  if (error) return internalError(request, error, "recycle bin tree");
  const tree = (data ?? {}) as Row;
  // What the list's column filters offer: only what a removed file has.
  const removerIds = new Set(((tree.removerIds ?? []) as unknown[]).map(String));
  const names = await buildDisplayNameMap(serviceClient, removerIds);
  return jsonResponse({
    types: ((tree.types ?? []) as unknown[]).map(String),
    removers: peopleOptions(removerIds, names),
    // `canFile` is the tree's word for "show the client's own files".
    clients: ((tree.clients ?? []) as Row[]).map((c) => ({
      id: String(c.id),
      name: String(c.name ?? ""),
      canFile: c.canFile === true,
      engagements: ((c.engagements ?? []) as Row[]).map((e) => ({ id: String(e.id), name: String(e.name ?? "") })),
    })),
    counts: tree.counts ?? { clients: {}, records: {}, folders: {} },
  }, request);
}

// What every folder list reads of a folder beyond its place.
const FOLDER_COLUMNS = "id, code, parent_id, name, restricted, custom, standard, created_at, created_by, updated_at, updated_by";

/**
 * How each folder of a list goes to the app: its ID, its answers to the standard fields on the folder form and
 * to the extra ones, and who made and last changed it. Throws on a database error.
 */
async function folderDetails(serviceClient: ServiceClient, folders: readonly Row[]): Promise<(f: Row) => Record<string, unknown>> {
  const [layout, names] = await Promise.all([
    loadLayout(serviceClient, "folder"),
    buildDisplayNameMap(serviceClient, folders.flatMap((f) => [f.created_by, f.updated_by]).filter((id): id is string => typeof id === "string")),
  ]);
  const by = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);
  return (f) => ({
    // The ID Docket gave it, which never changes.
    code: f.code,
    standard: shownStandard("folder", layout, standardFromRow("folder", f)),
    custom: f.custom && typeof f.custom === "object" ? f.custom : {},
    createdAtUtc: f.created_at,
    createdByDisplayName: by(f.created_by),
    // One never changed was last modified when it was made.
    modifiedAtUtc: f.updated_at ?? f.created_at,
    modifiedByDisplayName: by(f.updated_by ?? f.created_by),
  });
}

/** Every folder the caller sees on one client or engagement. The page nests them by parent. */
export async function handleFolders(reader: Reader, request: Request, params: URLSearchParams) {
  const { serviceClient } = reader;
  const record = params.get("record") ?? "";
  const recordId = params.get("recordId") ?? "";
  if (!isRegister(record) || !isUuid(recordId)) return jsonResponse({ error: "Invalid record." }, request, 400);
  const { timeZone, foldersEnabled } = await loadOrgLocale(serviceClient);
  if (!foldersEnabled) return jsonResponse({ folders: [] }, request);
  const [{ data, error }, files] = await Promise.all([
    foldersFor(serviceClient, reader.callerId, FOLDER_COLUMNS)
      .eq(folderOwner(record), recordId)
      .order("name"),
    // The files the caller's list would show here, so a count never gives away one it hides.
    serviceClient.rpc("document_folder_counts", {
      p_user: reader.callerId,
      p_args: listArgs({ ...NO_FILTERS, recordIds: [recordId] }, { ...scopeOf(reader, false, timeZone), teamId: null }),
    }),
  ]);
  if (error ?? files.error) return internalError(request, error ?? files.error, "document folders");
  const inFolder = new Map(((files.data ?? []) as Row[]).map((f) => [String(f.folder_id), Number(f.files ?? 0)]));
  // Whether each is shared, told only to those who may see its shares, as a file's mark is.
  const marks = await serviceClient.rpc("folder_marks_for", { p_user: reader.callerId, p_folders: ((data ?? []) as Row[]).map((f) => f.id) });
  if (marks.error) return internalError(request, marks.error, "folder marks");
  const shared = new Set(((marks.data ?? []) as Row[]).filter((m) => m.shared === true).map((m) => String(m.folder_id)));
  let details;
  try {
    details = await folderDetails(serviceClient, (data ?? []) as Row[]);
  } catch (detailsError) {
    return internalError(request, detailsError, "folder details");
  }
  return jsonResponse({
    folders: ((data ?? []) as Row[])
      .map((f) => ({
        id: f.id,
        parentId: f.parent_id ?? null,
        name: f.name,
        restricted: f.restricted === true,
        shared: shared.has(String(f.id)),
        files: inFolder.get(String(f.id)) ?? 0,
        ...details(f),
      })),
  }, request);
}

/** How many records' folders one request may ask for. */
const MAX_FOLDER_RECORDS = 50;

/**
 * The folders of several clients and engagements in one request (recordIds,
 * comma-separated), each record's list as `folders` gives it, keyed by the
 * record's id. For the tree, which refreshes every open record at once.
 */
export async function handleFoldersOf(reader: Reader, request: Request, params: URLSearchParams) {
  const { serviceClient, callerId } = reader;
  const ids = [...new Set((params.get("recordIds") ?? "").split(",").map((id) => id.trim()).filter((id) => id !== ""))];
  if (ids.length === 0 || ids.length > MAX_FOLDER_RECORDS || !ids.every(isUuid)) return jsonResponse({ error: "Invalid records." }, request, 400);
  const records: Record<string, unknown[]> = Object.fromEntries(ids.map((id) => [id, []]));
  const { timeZone, foldersEnabled } = await loadOrgLocale(serviceClient);
  if (!foldersEnabled) return jsonResponse({ records }, request);
  const list = ids.join(",");
  const [found, files] = await Promise.all([
    selectAllRows(() =>
      foldersFor(serviceClient, callerId, `${FOLDER_COLUMNS}, client_id, engagement_id`)
        .or(`client_id.in.(${list}),engagement_id.in.(${list})`)
        .order("name").order("id")),
    // The files the caller's list would show in each, so a count never gives away one it hides.
    selectAllRows(() =>
      serviceClient.rpc("document_folder_counts", {
        p_user: callerId,
        p_args: listArgs({ ...NO_FILTERS, recordIds: ids }, { ...scopeOf(reader, false, timeZone), teamId: null }),
      }).order("folder_id")),
  ]);
  if (found.error ?? files.error) return internalError(request, found.error ?? files.error, "document folders");
  const inFolder = new Map(files.data.map((f) => [String(f.folder_id), Number(f.files ?? 0)]));
  const marks = await serviceClient.rpc("folder_marks_for", { p_user: callerId, p_folders: found.data.map((f) => f.id) });
  if (marks.error) return internalError(request, marks.error, "folder marks");
  const shared = new Set(((marks.data ?? []) as Row[]).filter((m) => m.shared === true).map((m) => String(m.folder_id)));
  let details;
  try {
    details = await folderDetails(serviceClient, found.data);
  } catch (detailsError) {
    return internalError(request, detailsError, "folder details");
  }
  for (const f of found.data) {
    records[String(f.client_id ?? f.engagement_id)]?.push({
      id: f.id,
      parentId: f.parent_id ?? null,
      name: f.name,
      restricted: f.restricted === true,
      shared: shared.has(String(f.id)),
      files: inFolder.get(String(f.id)) ?? 0,
      ...details(f),
    });
  }
  return jsonResponse({ records }, request);
}

/** Every folder the caller sees, on every record (or one team's), for the tree's search. */
export async function handleAllFolders(reader: Reader, request: Request) {
  const { serviceClient, callerId, teamId } = reader;
  if (!(await loadOrgLocale(serviceClient)).foldersEnabled) return jsonResponse({ folders: [] }, request);
  const { data, error } = await selectAllRows(() => {
    const q = foldersFor(serviceClient, callerId, `${FOLDER_COLUMNS}, client_id, engagement_id`);
    // A folder keeps its record's team.
    return (teamId ? q.eq("team_id", teamId) : q).order("id");
  });
  if (error) return internalError(request, error, "document folders");
  let details;
  try {
    details = await folderDetails(serviceClient, data as Row[]);
  } catch (detailsError) {
    return internalError(request, detailsError, "folder details");
  }
  return jsonResponse({
    folders: (data as Row[])
      .map((f) => ({
        id: f.id,
        parentId: f.parent_id ?? null,
        name: f.name,
        restricted: f.restricted === true,
        record: f.client_id ? "client" : "engagement",
        recordId: f.client_id ?? f.engagement_id,
        ...details(f),
      })),
  }, request);
}

/** Every client and engagement the caller may move a file to: ones they can edit, in one team when asked. */
export async function handleMoveTargets(reader: Reader, request: Request, caller: CallerTeams) {
  const { serviceClient, callerId, teamId } = reader;
  const [who, places, clients, engagements] = await Promise.all([
    moverOf(serviceClient, callerId, caller),
    selectAllRows(() => placesFor(serviceClient, callerId).in("kind", ["client", "engagement"]).eq("can_edit", true).order("id")),
    selectAllRows(() => inTeam(clientsFor(serviceClient, callerId, "id, name, created_by, team_id").is("archived_at", null), teamId).order("id")),
    selectAllRows(() => inTeam(engagementsFor(serviceClient, callerId, "id, name, client_id, team_id").is("archived_at", null), teamId).order("id")),
  ]);
  const failed = places.error ?? clients.error ?? engagements.error;
  if (failed) return internalError(request, failed, "move targets");
  const editable = new Set(places.data.map((p) => String(p.id)));
  return jsonResponse({
    targets: moveTargets(
      clients.data.map((c) => ({
        id: String(c.id),
        name: String(c.name),
        createdBy: typeof c.created_by === "string" ? c.created_by : null,
        teamId: String(c.team_id),
        canEdit: editable.has(String(c.id)),
      })),
      engagements.data.map((e) => ({
        id: String(e.id),
        name: String(e.name),
        clientId: String(e.client_id),
        teamId: String(e.team_id),
        canEdit: editable.has(String(e.id)),
      })),
      who,
    ),
  }, request);
}

/** One file's family: every version, removed ones flagged, newest first. */
export async function handleVersions(reader: Reader, request: Request, params: URLSearchParams) {
  const { serviceClient } = reader;
  const record = params.get("record") ?? "";
  const familyId = params.get("familyId") ?? "";
  if (!isRegister(record) || !isUuid(familyId)) return jsonResponse({ error: "Invalid document." }, request, 400);

  const { data, error } = await registerFor(serviceClient, reader.callerId, REGISTER_COLUMNS, undefined, reader.own)
    .eq("record", record).eq("family_id", familyId).order("version", { ascending: false });
  if (error) return internalError(request, error, "document versions");
  const rows = (data ?? []) as Row[];
  // A file removed altogether is the recycle bin's: not there for anyone the bin doesn't show it to.
  try {
    if (!(await familyReadable(reader, rows))) return jsonResponse({ versions: [] }, request);
  } catch (removedError) {
    return internalError(request, removedError, "read document state");
  }
  const names = await namesFor(serviceClient, rows);
  return jsonResponse({ versions: rows.map((row) => toDocument(row, names)) }, request);
}
