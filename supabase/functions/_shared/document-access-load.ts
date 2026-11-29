import type { ServiceClient } from "./service-client.ts";
import { callerContext } from "./permissions.ts";
import { isUuid } from "./validation.ts";

type Row = Record<string, unknown>;

// Who sees which client, engagement, folder and file is one rule in SQL
// (private.sees, behind register_for, clients_for, engagements_for,
// folders_for, places_for and the list functions). Every read on behalf of a
// caller starts from one of these. The first five are inlined into the query
// PostgREST makes, so its filters, order and page reach the indexes; a whole
// list goes through list_documents. A read that skips them is a leak.

// deno-lint-ignore no-explicit-any
type Query = any;

/**
 * Every file version the caller sees, as a query over the register's columns.
 * With `own` (Documents Own), only files they started or reach by being added
 * or shared. Filter it to a few rows (an id, a family, a record): a whole list
 * goes through list_documents.
 */
export function registerFor(serviceClient: ServiceClient, callerId: string, columns: string, options?: Record<string, unknown>, own = false): Query {
  return serviceClient.rpc("register_for", { p_user: callerId, p_own: own }, options).select(columns);
}

/**
 * Where each folder sits: its names from the top down, ending with its own,
 * through the folders the caller sees. Throws on a read error.
 */
export async function folderPaths(serviceClient: ServiceClient, callerId: string, folderIds: readonly string[]): Promise<Map<string, string[]>> {
  if (folderIds.length === 0) return new Map();
  const { data, error } = await serviceClient.rpc("folder_paths_for", { p_user: callerId, p_folders: folderIds });
  if (error) throw error;
  return new Map(((data ?? []) as Row[]).map((f) => [String(f.id), Array.isArray(f.path) ? f.path.map(String) : []]));
}

/** What the list marks on one file: a share reaching it (for those who may see shares), and its check-out row. */
export interface FileMarks {
  shared: boolean;
  checkout: { by: string; byName: string; at: string } | null;
}

/**
 * The marks for a page of files, by family, in one call (document_marks_for).
 * Whether a check-out has lapsed is left to the caller. Throws on a read error.
 */
export async function documentMarks(serviceClient: ServiceClient, callerId: string, familyIds: readonly string[]): Promise<Map<string, FileMarks>> {
  if (familyIds.length === 0) return new Map();
  const { data, error } = await serviceClient.rpc("document_marks_for", { p_user: callerId, p_families: familyIds });
  if (error) throw error;
  return new Map(((data ?? []) as Row[]).map((m) => [String(m.family_id), {
    shared: m.shared === true,
    checkout: typeof m.checked_out_by === "string"
      ? { by: m.checked_out_by, byName: String(m.checked_out_by_name ?? ""), at: String(m.checked_out_at) }
      : null,
  }]));
}

/** The clients the caller sees, as rows of the clients table. */
export function clientsFor(serviceClient: ServiceClient, callerId: string, columns: string): Query {
  return serviceClient.rpc("clients_for", { p_user: callerId }).select(columns);
}

/** The engagements the caller sees, as rows of the engagements table. */
export function engagementsFor(serviceClient: ServiceClient, callerId: string, columns: string): Query {
  return serviceClient.rpc("engagements_for", { p_user: callerId }).select(columns);
}

/** The folders the caller sees, as rows of document_folders. */
export function foldersFor(serviceClient: ServiceClient, callerId: string, columns: string): Query {
  return serviceClient.rpc("folders_for", { p_user: callerId }).select(columns);
}

/** One client, engagement or folder as the caller stands to it. */
export interface Place {
  kind: string;
  id: string;
  teamId: string;
  recordId: string;
  seen: boolean;
  /** Before the access role caps it. */
  canEdit: boolean;
  /** Locked here or above, so it can't be shared. */
  locked: boolean;
}

/** Every place of one kind as the caller stands to it (seen or not). */
export function placesFor(serviceClient: ServiceClient, callerId: string): Query {
  return serviceClient.rpc("places_for", { p_user: callerId }).select("kind, id, team_id, record_id, seen, can_edit, locked");
}

const toPlace = (row: Row): Place => ({
  kind: String(row.kind),
  id: String(row.id),
  teamId: String(row.team_id),
  recordId: String(row.record_id),
  seen: row.seen === true,
  canEdit: row.can_edit === true,
  locked: row.locked === true,
});

/** How the caller stands to one place, or null when there is no such place. Throws on a read error. */
export async function placeFor(serviceClient: ServiceClient, callerId: string, kind: string, id: string): Promise<Place | null> {
  const { data, error } = await placesFor(serviceClient, callerId).eq("kind", kind).eq("id", id).maybeSingle();
  if (error) throw error;
  return data ? toPlace(data as Row) : null;
}

/**
 * What the caller reaches by being added to an item or by a share that has
 * not run out, as the ids of those items (from their context). A file or place
 * is reached when its path names one (pathInReach). Throws rather than guess.
 */
export async function loadReach(serviceClient: ServiceClient, callerId: string): Promise<string[]> {
  const context = await callerContext(serviceClient, callerId);
  if (!context) throw new Error("Unable to read the caller's access.");
  return context.reachIds;
}

/** The `teamId` a list was asked to narrow to: null for every team, false when it isn't an id. */
export function teamParam(params: URLSearchParams): string | null | false {
  const teamId = (params.get("teamId") ?? "").trim();
  if (!teamId) return null;
  return isUuid(teamId) ? teamId : false;
}

/**
 * Whether the caller may change a file (its access role still caps it). The
 * rule is file_can_edit in SQL: admins of its team and global admins; someone
 * added to it, as added; a locked file's first uploader; else Can edit where it
 * sits. Throws on a read error.
 */
export async function fileCanEdit(serviceClient: ServiceClient, callerId: string, record: string, familyId: string): Promise<boolean> {
  const { data, error } = await serviceClient.rpc("file_can_edit", { p_user: callerId, p_record: record, p_family: familyId });
  if (error) throw error;
  return data === true;
}

/**
 * Whether the client or engagement a file is on is on hold. An engagement's
 * file is held by its client's hold too. Throws on a read error.
 */
export async function placeHold(serviceClient: ServiceClient, record: string, recordId: string): Promise<{ client: boolean; engagement: boolean }> {
  if (record === "client") {
    const { data, error } = await serviceClient.from("clients").select("on_hold").eq("id", recordId).maybeSingle();
    if (error) throw error;
    return { client: data?.on_hold === true, engagement: false };
  }
  const { data, error } = await serviceClient.from("engagements").select("on_hold, clients(on_hold)").eq("id", recordId).maybeSingle();
  if (error) throw error;
  return { client: (data?.clients as Row | null)?.on_hold === true, engagement: data?.on_hold === true };
}
