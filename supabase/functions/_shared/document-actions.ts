// What the Documents page does to one file, in the form a batch runs it:
// submit, dispose, extend retention, move, copy, and remove, restore and
// delete for good through the file's record. The Documents function runs
// them for a request and the job worker for a batch too big for one, so both
// go through the same checks.
import type { ServiceClient } from "./service-client.ts";
import { internalError, jsonResponse } from "./http.ts";
import { storageRefusal } from "./storage-use.ts";
import { callerLevel, LEVEL_ALL, LEVEL_OWN, requirePermission, type CallerTeams } from "./permissions.ts";
import { isUuid } from "./validation.ts";
import { buildDisplayNameMap } from "./display-names.ts";
import { appToday } from "./app-date.ts";
import { loadOrgLocale, switchedOffError } from "./organisation-locale.ts";
import { clashOf, fileNameTaken, handleDeleteDocument, handlePurgeDocument, handleRestoreDocument, readCheckout } from "./document-handlers.ts";
import { checkOutRefusal, liveCheckout } from "./document-checkout.ts";
import { renameRefusal } from "./document-rename.ts";
import { clientDocumentConfig, engagementDocumentConfig, type RecordContext } from "./record-documents.ts";
import { documentStoragePath } from "./documents.ts";
import { type BatchAction, type BatchItem } from "./document-list.ts";
import { inspectionRefusal, SAME_FILE_NAME, type DocumentRecord } from "./document-rules.ts";
import { placeHoldRefusal, submitRefusal } from "./file-approval.ts";
import { disposalRefusal, extensionRefusal, latestRetention, MAX_DISPOSAL_REASON } from "./document-disposal.ts";
import { LEAVES_RESTRICTION, LEAVING_RESTRICTION, leavesRestriction, pathInReach, placeRefusal, VIEW_ONLY } from "./document-access.ts";
import { fileCanEdit, loadReach, placeFor, placeHold, registerFor, type Place } from "./document-access-load.ts";
import { fileEntry, logDocumentEvent } from "./document-events-log.ts";
import { audited } from "./audit-guard.ts";
import { placeRef, type PlaceKind } from "./place-refs.ts";
import { allowedDocumentTypes } from "./document-categories.ts";
import { leaveRefusal, mayFileOnClient, mayFileOnEngagement, moveTeamRefusal, type Mover } from "./document-move.ts";

// The two records the register covers. Feature request files are product
// feedback and stay out of it.
export const REGISTER: Record<string, {
  table: string;
  idColumn: string;
  bucket: string;
  record: DocumentRecord;
  entityLabel: string;
}> = {
  engagement: {
    table: "file_versions",
    idColumn: "engagement_id",
    bucket: "engagement-documents",
    record: "engagement",
    entityLabel: "engagement",
  },
  client: {
    table: "file_versions",
    idColumn: "client_id",
    bucket: "client-documents",
    record: "client",
    entityLabel: "client",
  },
};

export const ENTITY = "Documents";

export const REGISTER_COLUMNS =
  "id, record, record_id, record_name, client_id, client_name, work_type, team_id, record_archived_at, file_name, content_type, size_bytes, uploaded_by, created_at, document_type, status, reference, effective_from, effective_to, note, family_id, version, version_count, is_latest, updated_at, updated_by, archived_at, archived_by, approval_state, submitted_by, submitted_at, decided_by, decided_for, decided_at, decision_comment, on_hold, retain_until, folder_id, custom, restricted, path, file_uploaded_by, access_by_admin, decided_for_group, category_id, inspection, inspection_note";

export type Row = Record<string, unknown>;

export const orgToday = async (serviceClient: ServiceClient) => appToday(new Date(), (await loadOrgLocale(serviceClient)).timeZone);

/** One file as the register has it, or null when there is none the caller sees. */
export async function readRegisterRow(serviceClient: ServiceClient, callerId: string, record: string, documentId: string, own = false) {
  const { data, error } = await registerFor(serviceClient, callerId, REGISTER_COLUMNS, undefined, own)
    .eq("record", record)
    .eq("id", documentId)
    .maybeSingle();
  return { row: (data as Row | null) ?? null, error };
}

// A folder is on a client or an engagement, named by one of two columns.
export const folderOwner = (record: string) => (record === "client" ? "client_id" : "engagement_id");

/** Who is asking, for the rules on adding a file to a client or an engagement. */
export async function moverOf(serviceClient: ServiceClient, callerId: string, caller: CallerTeams): Promise<Mover> {
  const [clientLevel, engagementLevel] = await Promise.all([
    callerLevel(serviceClient, callerId, "Clients", "write"),
    callerLevel(serviceClient, callerId, "Engagements", "write"),
  ]);
  return { callerId, clientLevel, engagementLevel, teamIds: caller.teamIds };
}

export interface MutationContext {
  serviceClient: ServiceClient;
  callerId: string;
  request: Request;
  payload: Record<string, unknown>;
  caller: CallerTeams;
  /** The caller's Documents read level. */
  readLevel: number;
}

/** Whether a word names one of the two records. "constructor" and the like are not records. */
export const isRegister = (record: string) => Object.hasOwn(REGISTER, record);

/**
 * The file a mutation names, or the response that refuses it. With `own`
 * (Documents read at Own) only a file the caller started or reaches.
 */
export async function namedFile(ctx: MutationContext, own = false): Promise<{ row: Row; table: string } | Response> {
  const record = typeof ctx.payload.record === "string" ? ctx.payload.record : "";
  const documentId = typeof ctx.payload.documentId === "string" ? ctx.payload.documentId : "";
  if (!isRegister(record) || !isUuid(documentId)) return jsonResponse({ error: "Invalid document." }, ctx.request, 400);
  const { row, error } = await readRegisterRow(ctx.serviceClient, ctx.callerId, record, documentId, own);
  if (error) return internalError(ctx.request, error, "read document");
  // A file the caller doesn't see reads as not there.
  if (!row) return jsonResponse({ error: "Document not found." }, ctx.request, 404);
  return { row, table: REGISTER[record].table };
}

/** A file the caller may only view, as the response that refuses changing it; null when they may. */
export async function viewOnlyRefusal(ctx: MutationContext, row: Row): Promise<Response | null> {
  try {
    if (await fileCanEdit(ctx.serviceClient, ctx.callerId, String(row.record), String(row.family_id))) return null;
  } catch (error) {
    return internalError(ctx.request, error, "read document access");
  }
  return jsonResponse({ error: VIEW_ONLY }, ctx.request, 403);
}

/** A file whose client or engagement is on hold, as the response that refuses the change; null when neither is. */
export async function placeHeldRefusal(ctx: MutationContext, row: Row): Promise<Response | null> {
  let refusal: string | null;
  try {
    refusal = placeHoldRefusal(await placeHold(ctx.serviceClient, String(row.record), String(row.record_id)));
  } catch (error) {
    return internalError(ctx.request, error, "read hold");
  }
  return refusal ? jsonResponse({ error: refusal }, ctx.request, 400) : null;
}

/** How the caller stands to a client, engagement or folder, or the response that refuses it. */
export async function namedPlace(ctx: MutationContext, kind: string, id: string, intent: "read" | "write"): Promise<Place | Response> {
  let place: Place | null;
  try {
    place = await placeFor(ctx.serviceClient, ctx.callerId, kind, id);
  } catch (error) {
    return internalError(ctx.request, error, `read ${kind}`);
  }
  const refused = placeRefusal(place, intent, kind === "folder" ? "folder" : kind);
  if (refused || !place) return jsonResponse({ error: refused?.error ?? "Not found." }, ctx.request, refused?.status ?? 404);
  return place;
}

/** Send a file for approval: its uploader, or someone who manages documents. */
export async function handleSubmit(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request } = ctx;
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const { row } = file;
  const viewOnly = await viewOnlyRefusal(ctx, row);
  if (viewOnly) return viewOnly;
  if (row.uploaded_by !== callerId && (await callerLevel(serviceClient, callerId, ENTITY, "write")) < LEVEL_ALL) {
    return jsonResponse({ error: "Only the person who uploaded this file, or someone who can manage documents, can send it for approval." }, request, 403);
  }
  const refusal = submitRefusal({ approvalState: String(row.approval_state), archived: !!row.archived_at, isLatest: row.is_latest === true });
  if (refusal) return jsonResponse({ error: refusal }, request, 400);
  const unchecked = inspectionRefusal(row.inspection, row.inspection_note);
  if (unchecked) return jsonResponse({ error: unchecked }, request, 409);

  // The state is checked again as it changes, so two submits can't both land, and the last round's
  // approvals go in the same step: a submit that loses clears nothing.
  const { data: sent, error } = await serviceClient.rpc("submit_document", { p_version: row.id, p_by: callerId });
  if (error) return internalError(request, error, "submit document");
  if (sent !== true) return jsonResponse({ error: "This file's approval changed just now. Reload and try again." }, request, 409);
  await logDocumentEvent(serviceClient, row, "submitted", callerId);
  return jsonResponse({ message: "Sent for approval." }, request);
}

// ---------------------------------------------------------------- end of retention

/** A file past its retention is reviewed by whoever manages documents. Null to proceed. */
export async function retentionReviewerRefusal(ctx: MutationContext): Promise<Response | null> {
  if ((await callerLevel(ctx.serviceClient, ctx.callerId, ENTITY, "delete")) >= LEVEL_ALL) return null;
  return jsonResponse({ error: "Only someone who can manage documents can dispose of a file or extend its retention." }, ctx.request, 403);
}

/**
 * POST { record, documentId, reason }: destroy a file whose retention has run
 * out, every version with it, and keep a line saying so for good.
 */
export async function handleDispose(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const refused = await retentionReviewerRefusal(ctx);
  if (refused) return refused;
  const reason = typeof payload.reason === "string" ? payload.reason.trim() : "";
  if (!reason) return jsonResponse({ error: "Say why this file is being disposed of. The reason is kept on the disposal record." }, request, 400);
  if (reason.length > MAX_DISPOSAL_REASON) {
    return jsonResponse({ error: `The reason must be ${MAX_DISPOSAL_REASON} characters or fewer.` }, request, 400);
  }
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const { row, table } = file;
  const viewOnly = await viewOnlyRefusal(ctx, row);
  if (viewOnly) return viewOnly;
  const placeHeld = await placeHeldRefusal(ctx, row);
  if (placeHeld) return placeHeld;

  const versions = await serviceClient.from(table).select("on_hold, retain_until").eq("file_id", row.family_id);
  if (versions.error) return internalError(request, versions.error, "read document versions");
  const kept = (v: Row) => ({ onHold: v.on_hold === true, retainUntil: typeof v.retain_until === "string" ? v.retain_until : null });
  const refusal = disposalRefusal(
    { ...kept(row), archived: !!row.archived_at, isLatest: row.is_latest === true },
    ((versions.data ?? []) as Row[]).map(kept),
    await orgToday(serviceClient),
  );
  if (refusal) return jsonResponse({ error: refusal }, request, 400);

  const retainedUntil = latestRetention([kept(row), ...((versions.data ?? []) as Row[]).map(kept)]);

  const names = await buildDisplayNameMap(serviceClient, new Set([callerId]));
  let paths: string[] = [];
  // Destroying a file is in the audit log before it happens.
  const failed = await audited(serviceClient, request, fileEntry(row, "disposed", callerId, reason), async () => {
    // The rows and the disposal line go together; the database still refuses a held or retained version.
    const { data, error } = await serviceClient.rpc("dispose_document_family", {
      p_record: row.record,
      p_family_id: row.family_id,
      p_file_name: row.file_name,
      p_document_type: row.document_type,
      p_client_name: row.client_name,
      p_record_name: row.record_name,
      p_retained_until: retainedUntil,
      p_reason: reason,
      p_by: callerId,
      p_by_name: names.get(callerId) ?? "Unknown",
    });
    if (error) return internalError(request, error, "dispose of document");
    paths = (data ?? []) as string[];
    return null;
  });
  if (failed) return failed;
  // A leftover object is invisible; the rows that pointed at it are gone.
  const { error: storageError } = await serviceClient.storage.from(REGISTER[String(row.record)].bucket).remove(paths);
  if (storageError) console.error("dispose of document: stored file left behind", storageError.message);
  await logDocumentEvent(serviceClient, row, "disposed", callerId, reason, true);
  return jsonResponse({ message: "Document disposed of." }, request);
}

/** POST { record, documentId, retainUntil }: keep a file longer than its category said. */
export async function handleExtendRetention(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const refused = await retentionReviewerRefusal(ctx);
  if (refused) return refused;
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const { row, table } = file;
  const viewOnly = await viewOnlyRefusal(ctx, row);
  if (viewOnly) return viewOnly;
  // Retention is the file's: an older approved version keeps it when a newer one has none yet.
  const versions = await serviceClient.from(table).select("retain_until").eq("file_id", row.family_id);
  if (versions.error) return internalError(request, versions.error, "read document versions");
  const until = latestRetention(((versions.data ?? []) as Row[]).map((v) => ({ onHold: false, retainUntil: typeof v.retain_until === "string" ? v.retain_until : null })));
  const refusal = extensionRefusal({ archived: !!row.archived_at, retainUntil: until }, payload.retainUntil, await orgToday(serviceClient));
  if (refusal) return jsonResponse({ error: refusal }, request, 400);
  // Every retained version is kept to the new day, so none comes due before the file does.
  const { error } = await serviceClient.from(table).update({ retain_until: payload.retainUntil })
    .eq("file_id", row.family_id).not("retain_until", "is", null);
  if (error) return internalError(request, error, "extend retention");
  await logDocumentEvent(serviceClient, row, "retention_extended", callerId, `From ${until} to ${payload.retainUntil}`);
  return jsonResponse({ message: "Retention extended." }, request);
}

/** With folders switched off, the response that refuses a folder action; null when they are on. */
export async function foldersOffRefusal(ctx: MutationContext): Promise<Response | null> {
  const off = switchedOffError(await loadOrgLocale(ctx.serviceClient), { client: false, engagement: false, folder: true });
  return off ? jsonResponse({ error: off }, ctx.request, 400) : null;
}

/** The folder a mutation names, if the caller can edit it, or the response that refuses it. */
export async function namedFolder(ctx: MutationContext, id: unknown): Promise<Row | Response> {
  const off = await foldersOffRefusal(ctx);
  if (off) return off;
  if (typeof id !== "string" || !isUuid(id)) return jsonResponse({ error: "Invalid folder." }, ctx.request, 400);
  const place = await namedPlace(ctx, "folder", id, "write");
  if (place instanceof Response) return place;
  const { data, error } = await ctx.serviceClient
    .from("document_folders").select("id, client_id, engagement_id, parent_id, name, team_id, custom, standard").eq("id", id).maybeSingle();
  if (error) return internalError(ctx.request, error, "read folder");
  if (!data) return jsonResponse({ error: "Folder not found." }, ctx.request, 404);
  return data as Row;
}

/** The client or engagement a file is moving to, if the caller may add to it. */
export async function fileableTarget(ctx: MutationContext, record: string, id: string): Promise<{ name: string; teamId: string } | Response> {
  const { serviceClient, callerId, request } = ctx;
  const [who, place] = await Promise.all([moverOf(serviceClient, callerId, ctx.caller), namedPlace(ctx, record, id, "read")]);
  if (place instanceof Response) return place;
  if (record === "client") {
    const { data, error } = await serviceClient.from("clients").select("name, created_by, archived_at").eq("id", id).maybeSingle();
    if (error) return internalError(request, error, "read client");
    if (!data) return jsonResponse({ error: "Client not found." }, request, 404);
    if (data.archived_at) return jsonResponse({ error: "That client is archived." }, request, 400);
    if (!mayFileOnClient(who, { createdBy: typeof data.created_by === "string" ? data.created_by : null, canEdit: place.canEdit })) {
      return jsonResponse({ error: "You cannot add files to that client." }, request, 403);
    }
    return { name: String(data.name), teamId: place.teamId };
  }
  const { data, error } = await serviceClient.from("engagements").select("name, team_id, archived_at, clients(archived_at)").eq("id", id).maybeSingle();
  if (error) return internalError(request, error, "read engagement");
  if (!data) return jsonResponse({ error: "Engagement not found." }, request, 404);
  if (data.archived_at || (data.clients as Row | null)?.archived_at) return jsonResponse({ error: "That engagement is archived." }, request, 400);
  if (!mayFileOnEngagement(who, { teamId: String(data.team_id), canEdit: place.canEdit })) {
    return jsonResponse({ error: "You cannot add files to that engagement." }, request, 403);
  }
  return { name: String(data.name), teamId: place.teamId };
}

/**
 * POST { record, documentId, folderId | null, to?: { record, recordId } }:
 * move a file, every version with it. Without `to` it stays on its record and
 * only changes folder. With one it goes to another client or engagement the
 * caller may add to, and its approval starts again there. Going from a restricted
 * place to one that isn't is refused (409, code leaves_restriction) unless
 * `leaveRestricted` is true, so the app can ask first.
 */
export async function handleMoveDocument(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const perm = await requirePermission(serviceClient, callerId, ENTITY, "write");
  if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const { row } = file;
  // A move takes every version, so the file has to be theirs: they uploaded its first version.
  if (perm.level < LEVEL_ALL && row.file_uploaded_by !== callerId) {
    return jsonResponse({ error: "You can only move files you uploaded." }, request, 403);
  }
  const fromRecord = String(row.record);
  const to = payload.to && typeof payload.to === "object" ? payload.to as Row : null;
  const toRecord = to ? String(to.record) : fromRecord;
  const toId = to ? String(to.recordId) : String(row.record_id);
  if (!isRegister(toRecord) || !isUuid(toId)) return jsonResponse({ error: "Invalid destination." }, request, 400);
  const viewOnly = await viewOnlyRefusal(ctx, row);
  if (viewOnly) return viewOnly;
  // The name it goes by: its family's latest live version.
  const { data: latest, error: latestError } = await serviceClient
    .from("files").select("file_name").eq("id", row.family_id).is("archived_at", null).maybeSingle();
  if (latestError) return internalError(request, latestError, "read document versions");
  const nameTaken = async (folder: string | null) =>
    !!latest && await fileNameTaken(serviceClient, REGISTER[toRecord], toId, folder, String(latest.file_name), String(row.family_id));

  let folderId: string | null = null;
  if (payload.folderId !== null && payload.folderId !== undefined) {
    const folder = await namedFolder(ctx, payload.folderId);
    if (folder instanceof Response) return folder;
    if (folder[folderOwner(toRecord)] !== toId) {
      return jsonResponse({ error: "That folder is not on the place the file is going to." }, request, 400);
    }
    folderId = String(folder.id);
  }

  // `check` asks only whether the file may go, for a folder moving with its files: their names go with them.
  const checkOnly = payload.check === true;
  try {
    if (!checkOnly && await nameTaken(folderId)) return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
  } catch (nameError) {
    return internalError(request, nameError, "check document name");
  }

  // Out of a restricted place to one that isn't, everyone in the team would see it: asked about first.
  if (!checkOnly && payload.leaveRestricted !== true) {
    try {
      const { data: now, error } = await serviceClient.from("files").select("path, lock_root").eq("id", row.family_id).maybeSingle();
      if (error) throw error;
      const place = await placeFor(serviceClient, callerId, folderId ? "folder" : toRecord, folderId ?? toId);
      if (now && leavesRestriction({ id: String(row.family_id), lockRoot: typeof now.lock_root === "string" ? now.lock_root : null }, place?.locked === true)) {
        return jsonResponse({ error: LEAVING_RESTRICTION, code: LEAVES_RESTRICTION }, request, 409);
      }
    } catch (error) {
      return internalError(request, error, "read restriction");
    }
  }

  // Staying on its record, only the folder changes.
  if (toRecord === fromRecord && toId === row.record_id) {
    // Out of its folders, it sits on the record itself.
    if (!folderId) {
      const onRecord = await namedPlace(ctx, toRecord, toId, "write");
      if (onRecord instanceof Response) return onRecord;
    }
    const { error } = await serviceClient.from("files").update({ folder_id: folderId }).eq("id", row.family_id);
    // Another file took the name there between the check and now.
    if (clashOf(error) === "name") return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
    if (error) return internalError(request, error, "move document");
    // Places by id, never by name: the file's readers needn't see where it went (place-refs.ts).
    await logDocumentEvent(serviceClient, row, "moved", callerId, folderId ? `To ${placeRef("folder", folderId)}` : "Out of its folder");
    return jsonResponse({ message: "Document moved." }, request);
  }

  const today = appToday(new Date(), (await loadOrgLocale(serviceClient)).timeZone);
  // Every version goes with it, so every version is asked, not only the one named.
  const held = await serviceClient.from(file.table).select("on_hold, retain_until").eq("file_id", row.family_id);
  if (held.error) return internalError(request, held.error, "read document versions");
  const stuck = leaveRefusal(
    { archived: !!row.archived_at },
    ((held.data ?? []) as Row[]).map((v) => ({ onHold: v.on_hold === true, retainUntil: typeof v.retain_until === "string" ? v.retain_until : null })),
    today,
  );
  if (stuck) return jsonResponse({ error: stuck }, request, 400);
  const placeHeld = await placeHeldRefusal(ctx, row);
  if (placeHeld) return placeHeld;
  const target = await fileableTarget(ctx, toRecord, toId);
  if (target instanceof Response) return target;
  const crossTeam = moveTeamRefusal(String(row.team_id), target.teamId, ctx.caller.globalAdmin);
  if (crossTeam) return jsonResponse({ error: crossTeam }, request, 403);
  let offered: readonly string[];
  try {
    offered = (await allowedDocumentTypes(serviceClient, toRecord as DocumentRecord, toId)).types;
  } catch (typesError) {
    return internalError(request, typesError, "read document categories");
  }
  if (!offered.includes(String(row.document_type))) {
    return jsonResponse({ error: `"${row.document_type}" is not a category offered on "${target.name}". Change the file's category first, then move it.` }, request, 400);
  }
  if (checkOnly) return jsonResponse({ message: "It can move." }, request);

  // A client's files and an engagement's are kept in different buckets, so
  // the stored versions go across first and come back if the rows don't follow.
  const source = REGISTER[fromRecord];
  const dest = REGISTER[toRecord];
  const crossed: string[] = [];
  const putBack = async () => {
    for (const path of crossed) {
      const { error } = await serviceClient.storage.from(dest.bucket).move(path, path, { destinationBucket: source.bucket });
      if (error) console.error("move document: could not put back", path, error.message);
    }
  };
  if (source.bucket !== dest.bucket) {
    const versions = await serviceClient.from(source.table).select("storage_path, inspection").eq("file_id", row.family_id);
    if (versions.error) return internalError(request, versions.error, "read document versions");
    for (const version of (versions.data ?? []) as Row[]) {
      // A version refused on inspection has no stored file left to take across.
      if (version.inspection === "refused") continue;
      const path = String(version.storage_path);
      const { error } = await serviceClient.storage.from(source.bucket).move(path, path, { destinationBucket: dest.bucket });
      if (error) {
        await putBack();
        return internalError(request, error, "move stored file");
      }
      crossed.push(path);
    }
  }
  const { error } = await serviceClient.rpc("move_document_family", {
    p_family: row.family_id,
    p_from: fromRecord,
    p_to: toRecord,
    p_to_id: toId,
    p_folder: folderId,
  });
  if (error) {
    await putBack();
    if (clashOf(error) === "name") return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
    return internalError(request, error, "move document");
  }
  await logDocumentEvent(
    serviceClient,
    { ...row, record: toRecord },
    "moved",
    callerId,
    `From ${placeRef(fromRecord as PlaceKind, String(row.record_id))} to ${placeRef(toRecord as PlaceKind, toId)}${folderId ? `, ${placeRef("folder", folderId)}` : ""}. Approval starts again.`,
  );
  return jsonResponse({ message: "Document moved." }, request);
}

/**
 * POST { record, documentId, fileName }: give a file a new name. Its latest
 * version takes it, as that is the name the file goes by; older versions keep
 * the names they had. The kind of file stays: only the part before the ending
 * changes. Asked for by the File Explorer drive, where renaming is everyday.
 */
export async function handleRenameDocument(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const perm = await requirePermission(serviceClient, callerId, ENTITY, "write");
  if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const { row } = file;
  // At Own, as with moving: only a file whose first version they uploaded.
  if (perm.level < LEVEL_ALL && row.file_uploaded_by !== callerId) {
    return jsonResponse({ error: "You can only rename files you uploaded." }, request, 403);
  }
  if (row.archived_at) return jsonResponse({ error: "A file in the recycle bin can't be renamed." }, request, 400);
  const viewOnly = await viewOnlyRefusal(ctx, row);
  if (viewOnly) return viewOnly;
  const placeHeld = await placeHeldRefusal(ctx, row);
  if (placeHeld) return placeHeld;

  const { data: latest, error: latestError } = await serviceClient
    .from("files").select("file_name, latest_version_id, folder_id, approval_state").eq("id", row.family_id).maybeSingle();
  if (latestError) return internalError(request, latestError, "read document versions");
  if (!latest?.latest_version_id) return jsonResponse({ error: "Document not found." }, request, 404);
  const name = typeof payload.fileName === "string" ? payload.fileName.trim() : "";
  const refusal = renameRefusal(String(latest.file_name), name);
  if (refusal) return jsonResponse({ error: refusal }, request, 400);
  if (name === latest.file_name) return jsonResponse({ message: "Document renamed." }, request);
  // What an approver is looking at doesn't change under them, its name included.
  if (latest.approval_state === "pending") {
    return jsonResponse({ error: "This document is waiting for approval and can't be renamed until it's decided." }, request, 400);
  }

  // Someone else has said they are editing it.
  try {
    const live = liveCheckout(await readCheckout(serviceClient, String(row.family_id)), new Date());
    if (live) {
      const { timeZone, dateFormat } = await loadOrgLocale(serviceClient);
      const busy = checkOutRefusal(callerId, live, timeZone, dateFormat);
      if (busy) return jsonResponse({ error: busy }, request, 409);
    }
  } catch (checkoutError) {
    return internalError(request, checkoutError, "read check-out");
  }
  try {
    const folder = typeof latest.folder_id === "string" ? latest.folder_id : null;
    if (await fileNameTaken(serviceClient, REGISTER[String(row.record)], String(row.record_id), folder, name, String(row.family_id))) {
      return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
    }
  } catch (nameError) {
    return internalError(request, nameError, "check document name");
  }

  const { error } = await serviceClient.from("file_versions").update({ file_name: name }).eq("id", latest.latest_version_id);
  if (clashOf(error) === "name") return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
  if (error) return internalError(request, error, "rename document");
  await logDocumentEvent(serviceClient, { ...row, file_name: name }, "renamed", callerId, `From ${latest.file_name}`);
  return jsonResponse({ message: "Document renamed." }, request);
}

/**
 * POST { record, documentId, folderId | null, to?: { record, recordId } }:
 * copy a file, leaving the original where it is. Only its latest version is
 * copied, as a new file of one version, to the same client or engagement or to
 * another the caller may add to. The copy starts as a new upload does: the
 * caller's, unapproved, not held, not retained and not locked.
 */
export async function handleCopyDocument(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const fromRecord = String(file.row.record);
  // The version that is copied: its family's latest live one.
  let source: Row | null = file.row;
  if (source.is_latest !== true) {
    const { data, error } = await registerFor(serviceClient, callerId, REGISTER_COLUMNS)
      .eq("record", fromRecord).eq("family_id", file.row.family_id).eq("is_latest", true).maybeSingle();
    if (error) return internalError(request, error, "read document versions");
    source = (data as Row | null) ?? null;
  }
  if (!source) return jsonResponse({ error: "A removed file can't be copied. Restore it first." }, request, 400);
  const unchecked = inspectionRefusal(source.inspection, source.inspection_note);
  if (unchecked) return jsonResponse({ error: unchecked }, request, 409);
  // At Documents read Own, only a file the caller started or reaches, as with opening it.
  if (ctx.readLevel < LEVEL_ALL && source.file_uploaded_by !== callerId) {
    let reach: readonly string[];
    try {
      reach = await loadReach(serviceClient, callerId);
    } catch (reachError) {
      return internalError(request, reachError, "read document access");
    }
    if (!pathInReach(source.path, reach)) return jsonResponse({ error: "Document not found." }, request, 404);
  }

  const to = payload.to && typeof payload.to === "object" ? payload.to as Row : null;
  const toRecord = to ? String(to.record) : fromRecord;
  const toId = to ? String(to.recordId) : String(source.record_id);
  if (!isRegister(toRecord) || !isUuid(toId)) return jsonResponse({ error: "Invalid destination." }, request, 400);
  let folderId: string | null = null;
  if (payload.folderId !== null && payload.folderId !== undefined) {
    const folder = await namedFolder(ctx, payload.folderId);
    if (folder instanceof Response) return folder;
    if (folder[folderOwner(toRecord)] !== toId) {
      return jsonResponse({ error: "That folder is not on the place the file is going to." }, request, 400);
    }
    folderId = String(folder.id);
  }
  // A copy is a new file there, so it needs what adding one needs.
  const target = await fileableTarget(ctx, toRecord, toId);
  if (target instanceof Response) return target;
  const crossTeam = moveTeamRefusal(String(source.team_id), target.teamId, ctx.caller.globalAdmin);
  if (crossTeam) return jsonResponse({ error: "A file can only be copied within its team." }, request, 403);
  let offered: readonly string[];
  try {
    offered = (await allowedDocumentTypes(serviceClient, toRecord as DocumentRecord, toId)).types;
  } catch (typesError) {
    return internalError(request, typesError, "read document categories");
  }
  if (!offered.includes(String(source.document_type))) {
    return jsonResponse({ error: `"${source.document_type}" is not a category offered on "${target.name}". Change the file's category first, then copy it.` }, request, 400);
  }
  const dest = REGISTER[toRecord];
  try {
    if (await fileNameTaken(serviceClient, dest, toId, folderId, String(source.file_name), null)) {
      return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
    }
  } catch (nameError) {
    return internalError(request, nameError, "check document name");
  }

  // A copy is stored again in full, so it needs room as an upload does.
  const full = await storageRefusal(serviceClient, Number(source.size_bytes ?? 0));
  if (full) return jsonResponse(full, request, 409);
  const { data: stored, error: storedError } = await serviceClient.from(file.table).select("storage_path").eq("id", source.id).maybeSingle();
  if (storedError || !stored) return internalError(request, storedError, "read document path");
  const path = documentStoragePath(toId, crypto.randomUUID(), String(source.file_name));
  const { error: copyError } = await serviceClient.storage
    .from(REGISTER[fromRecord].bucket)
    .copy(String(stored.storage_path), path, { destinationBucket: dest.bucket });
  if (copyError) return internalError(request, copyError, "copy stored file");
  // Its status, approval, hold, retention and lock are left to start as a new upload's do.
  const { data: inserted, error: insertError } = await serviceClient.rpc("insert_document", {
    p_record: toRecord,
    p_record_id: toId,
    p_folder: folderId,
    p_family: null,
    p_row: {
      file_name: source.file_name,
      content_type: source.content_type,
      size_bytes: source.size_bytes,
      storage_path: path,
      uploaded_by: callerId,
      document_type: source.document_type,
      reference: source.reference,
      effective_from: source.effective_from,
      effective_to: source.effective_to,
      note: source.note,
      custom: source.custom ?? {},
    },
  });
  if (insertError || !inserted?.id) {
    // Only the copy just made goes; the original is never touched.
    await serviceClient.storage.from(dest.bucket).remove([path]);
    if (clashOf(insertError) === "name") return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
    return internalError(request, insertError, "copy document");
  }
  // Places by id, never by name: each file's readers are told only the names of places they see (place-refs.ts).
  const where = `${placeRef(toRecord as PlaceKind, toId)}${folderId ? `, ${placeRef("folder", folderId)}` : ""}`;
  await logDocumentEvent(
    serviceClient,
    { record: toRecord, id: inserted.id, family_id: inserted.family_id, file_name: source.file_name },
    "copied",
    callerId,
    `From ${placeRef(fromRecord as PlaceKind, String(source.record_id))}`,
  );
  await logDocumentEvent(serviceClient, source, "copied", callerId, `To ${where}`);
  return jsonResponse({ message: "Document copied.", id: inserted.id }, request);
}

/**
 * Removing, restoring and deleting for good belong to the file's record: the
 * same gate and the same handler its own function runs.
 */
export async function onRecord(ctx: MutationContext, run: typeof handleDeleteDocument): Promise<Response> {
  const record = String(ctx.payload.record);
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, record === "client" ? "Clients" : "Engagements", "read");
  if (!perm.ok) return jsonResponse({ error: perm.error }, ctx.request, perm.status);
  const recordCtx: RecordContext = { serviceClient: ctx.serviceClient, callerId: ctx.callerId, teams: ctx.caller, ownOnly: perm.level === LEVEL_OWN };
  const cfg = record === "client" ? clientDocumentConfig(recordCtx) : engagementDocumentConfig(recordCtx);
  return run(recordCtx, cfg, ctx.request, { documentId: ctx.payload.documentId });
}

// What each batch action runs for one file: the single action's own handler,
// so a batch can't do anything one request couldn't.
export const BATCH_RUNS: Record<BatchAction, (ctx: MutationContext) => Promise<Response>> = {
  remove: (ctx) => onRecord(ctx, handleDeleteDocument),
  restore: (ctx) => onRecord(ctx, handleRestoreDocument),
  purge: (ctx) => onRecord(ctx, handlePurgeDocument),
  submit: handleSubmit,
  dispose: handleDispose,
  extend_retention: handleExtendRetention,
  move: handleMoveDocument,
  copy: handleCopyDocument,
};
export type BatchResult = { documentId: string; ok: true; newId?: string } | { documentId: string; ok: false; error: string; code?: string };

/**
 * Runs one batch action on one file, as if it had been sent alone, and says
 * how it went. `ctx.payload` carries what the single action takes besides the
 * file (a reason, a folder, a destination).
 */
export async function runBatchItem(ctx: MutationContext, action: BatchAction, item: BatchItem): Promise<BatchResult> {
  let response: Response;
  try {
    response = await BATCH_RUNS[action]({ ...ctx, payload: { ...ctx.payload, ...item } });
  } catch (error) {
    response = internalError(ctx.request, error, `batch ${action}`);
  }
  const body = await response.json().catch(() => null);
  // A copy says the file it made, so the app can offer Undo.
  if (response.ok) return { documentId: item.documentId, ok: true, ...(typeof body?.id === "string" && action === "copy" ? { newId: body.id } : {}) };
  return { documentId: item.documentId, ok: false, error: typeof body?.error === "string" ? body.error : "An unexpected error occurred. Please try again.", ...(typeof body?.code === "string" ? { code: body.code } : {}) };
}
