// Folders on the Documents page: making, renaming, moving and deleting one, and giving a record its template's folders.

import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, LEVEL_ALL } from "../_shared/permissions.ts";
import { isUuid } from "../_shared/validation.ts";
import { folderDeleteRefusal, folderFilesMoveRefusal, folderFilesRefusal, folderMoveRefusal, folderTreeRefusal, parseFolderName } from "../_shared/document-folders.ts";
import { addTemplateFolders } from "../_shared/folder-template-apply.ts";
import { checkFormAnswers } from "../_shared/form-field-sets.ts";
import { standardFromRow, standardToRow } from "../_shared/form-fields.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { loadOrgLocale } from "../_shared/organisation-locale.ts";
import { checkOutRefusal, liveCheckout } from "../_shared/document-checkout.ts";
import { clashOf, handleRemovalCheck } from "../_shared/document-handlers.ts";
import { placeFor, placesFor } from "../_shared/document-access-load.ts";
import { LEAVES_RESTRICTION, LEAVING_RESTRICTION, leavesRestriction } from "../_shared/document-access.ts";
import { logDocumentEvent } from "../_shared/document-events-log.ts";
import { audited } from "../_shared/audit-guard.ts";
import { placeRef, type PlaceKind } from "../_shared/place-refs.ts";
import { ENTITY, fileableTarget, folderOwner, foldersOffRefusal, handleMoveDocument, isRegister, namedFolder, namedPlace, onRecord, REGISTER, type MutationContext, type Row } from "../_shared/document-actions.ts";

/** Folders are kept by whoever may change every document. Null to proceed. */
async function folderKeeperRefusal(ctx: MutationContext): Promise<Response | null> {
  if ((await callerLevel(ctx.serviceClient, ctx.callerId, ENTITY, "write")) >= LEVEL_ALL) return null;
  return jsonResponse({ error: "Only someone who can change every document can keep folders." }, ctx.request, 403);
}

const SAME_NAME = "A folder of that name is already here.";

const isDuplicate = (error: unknown) => (error as { code?: string } | null)?.code === "23505";

/** The database refuses a folder more than 50 deep (folder_depth_check), with its whole contents counted on a move. */
const MAX_FOLDER_DEPTH = 50;
const TOO_DEEP = `Folders can sit at most ${MAX_FOLDER_DEPTH} deep.`;
const isTooDeep = (error: unknown) => String((error as { message?: string } | null)?.message ?? "").includes("folder_too_deep");

/** POST { record, recordId, parentId?, name, standard?, custom? }: a new folder
 *  on a client or an engagement, or inside one of its folders. `standard`
 *  answers the standard fields on the folder form and `custom` its extra ones. */
export async function handleCreateFolder(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const refused = (await foldersOffRefusal(ctx)) ?? (await folderKeeperRefusal(ctx));
  if (refused) return refused;
  const record = typeof payload.record === "string" ? payload.record : "";
  const recordId = typeof payload.recordId === "string" ? payload.recordId : "";
  if (!isRegister(record) || !isUuid(recordId)) return jsonResponse({ error: "Invalid record." }, request, 400);
  const parsed = parseFolderName(payload.name);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);

  // It needs Can edit where it goes: the folder it sits in, or the record itself.
  let parentId: string | null = null;
  let teamId: string;
  if (payload.parentId) {
    const parent = await namedFolder(ctx, payload.parentId);
    if (parent instanceof Response) return parent;
    // A folder sits inside a folder of the same record.
    if (parent[folderOwner(record)] !== recordId) return jsonResponse({ error: "That folder is on another record." }, request, 400);
    parentId = String(parent.id);
    teamId = String(parent.team_id);
  } else {
    const place = await namedPlace(ctx, record, recordId, "write");
    if (place instanceof Response) return place;
    teamId = place.teamId;
  }
  // Checked even when nothing is sent, since a field may be required.
  let answers;
  try {
    answers = await checkFormAnswers(serviceClient, "folder", teamId, { name: parsed.name }, { standard: payload.standard ?? {}, custom: payload.custom ?? {} });
  } catch (fieldsError) {
    return internalError(request, fieldsError, "read folder fields");
  }
  if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);

  const { data, error } = await serviceClient
    .from("document_folders")
    .insert({ [folderOwner(record)]: recordId, parent_id: parentId, name: parsed.name, ...standardToRow("folder", answers.standard ?? {}), custom: answers.custom ?? {}, created_by: callerId })
    .select("id, code")
    .single();
  if (isDuplicate(error)) return jsonResponse({ error: SAME_NAME }, request, 409);
  if (isTooDeep(error)) return jsonResponse({ error: TOO_DEEP }, request, 400);
  // The client or engagement named isn't there.
  if ((error as { code?: string } | null)?.code === "23503") return jsonResponse({ error: "Record not found." }, request, 404);
  if (error || !data) return internalError(request, error, "create folder");
  return jsonResponse({ message: "Folder created.", id: data.id, code: data.code }, request);
}

/** POST { folderId, name, standard?, custom? }: without `standard` or `custom` those answers stay as they are. */
export async function handleRenameFolder(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const refused = await folderKeeperRefusal(ctx);
  if (refused) return refused;
  const folder = await namedFolder(ctx, payload.folderId);
  if (folder instanceof Response) return folder;
  const parsed = parseFolderName(payload.name);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  let answers;
  try {
    answers = await checkFormAnswers(serviceClient, "folder", String(folder.team_id), { name: parsed.name },
      { standard: payload.standard, custom: payload.custom }, { standard: standardFromRow("folder", folder), custom: folder.custom }, String(folder.id));
  } catch (fieldsError) {
    return internalError(request, fieldsError, "read folder fields");
  }
  if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);
  const { error } = await serviceClient.from("document_folders").update({
    name: parsed.name,
    ...(answers.standard ? standardToRow("folder", answers.standard) : {}),
    ...(answers.custom ? { custom: answers.custom } : {}),
    updated_at: new Date().toISOString(),
    updated_by: callerId,
  }).eq("id", folder.id);
  if (isDuplicate(error)) return jsonResponse({ error: SAME_NAME }, request, 409);
  if (error) return internalError(request, error, "rename folder");
  return jsonResponse({ message: "Folder renamed." }, request);
}

/** POST { folderId, parentId | null, to?: { record, recordId } }: move a folder and all that is in it under another
 *  folder of the same client or engagement, or onto the record itself. Its path and lock follow from where it lands
 *  (triggers). With `to` naming another record it goes there, its files with it (see moveFolderToRecord). */
export async function handleMoveFolder(ctx: MutationContext): Promise<Response> {
  const { serviceClient, request, payload } = ctx;
  const refused = await folderKeeperRefusal(ctx);
  if (refused) return refused;
  const folder = await namedFolder(ctx, payload.folderId);
  if (folder instanceof Response) return folder;
  const where = (row: Record<string, unknown>) =>
    row.engagement_id ? { record: "engagement", recordId: String(row.engagement_id) } : { record: "client", recordId: String(row.client_id) };
  const from = where(folder);
  const to = payload.to && typeof payload.to === "object" ? payload.to as Row : null;
  if (to && (String(to.record) !== from.record || String(to.recordId) !== from.recordId)) return moveFolderToRecord(ctx, folder, from, to);
  let parentId: string | null = null;
  let target: { record: string; recordId: string; path: string[] } | null = null;
  if (payload.parentId !== null && payload.parentId !== undefined) {
    const parent = await namedFolder(ctx, payload.parentId);
    if (parent instanceof Response) return parent;
    const { data, error } = await serviceClient.from("document_folders").select("path").eq("id", parent.id).maybeSingle();
    if (error) return internalError(request, error, "read folder");
    parentId = String(parent.id);
    target = { ...where(parent), path: ((data?.path ?? []) as unknown[]).map(String) };
  } else {
    // Onto the record itself, so the caller has to be able to change it.
    const place = await namedPlace(ctx, from.record, from.recordId, "write");
    if (place instanceof Response) return place;
  }
  const refusal = folderMoveRefusal({ id: String(folder.id), ...from }, target);
  if (refusal) return jsonResponse({ error: refusal }, request, 400);
  if ((folder.parent_id ?? null) === parentId) return jsonResponse({ message: "Folder moved." }, request);
  const leaving = await leavingRestriction(ctx, folder, parentId ? "folder" : from.record, parentId ?? from.recordId);
  if (leaving) return leaving;
  const { error } = await serviceClient.from("document_folders")
    .update({ parent_id: parentId, updated_at: new Date().toISOString(), updated_by: ctx.callerId }).eq("id", folder.id);
  if (isDuplicate(error)) return jsonResponse({ error: SAME_NAME }, request, 409);
  if (isTooDeep(error)) return jsonResponse({ error: TOO_DEEP }, request, 400);
  if (error) return internalError(request, error, "move folder");
  return jsonResponse({ message: "Folder moved." }, request);
}

/** A folder going from a restricted place to one that isn't, as the response that asks first; null when it isn't, or the caller has said so. */
async function leavingRestriction(ctx: MutationContext, folder: Row, kind: string, id: string): Promise<Response | null> {
  if (ctx.payload.leaveRestricted === true) return null;
  try {
    const { data, error } = await ctx.serviceClient.from("document_folders").select("lock_root").eq("id", folder.id).maybeSingle();
    if (error) throw error;
    const place = await placeFor(ctx.serviceClient, ctx.callerId, kind, id);
    const lockRoot = typeof data?.lock_root === "string" ? data.lock_root : null;
    if (!leavesRestriction({ id: String(folder.id), lockRoot }, place?.locked === true)) return null;
    return jsonResponse({ error: LEAVING_RESTRICTION, code: LEAVES_RESTRICTION }, ctx.request, 409);
  } catch (error) {
    return internalError(ctx.request, error, "read restriction");
  }
}

/** The most stored versions a folder may take between a client and an engagement in one request: each is moved to
 *  another bucket in turn, and one stopped part way would leave files where Docket doesn't look for them. */
export const MAX_FOLDER_MOVE_VERSIONS = 200;

/**
 * A folder going to another client or engagement, with every folder and live file in it, all or nothing. Each file
 * has to pass what moving it alone there would ask (move_document with `check`), so a held, retained or view-only
 * file, or a category the place doesn't offer, keeps the whole folder where it is. The stored versions cross buckets
 * first and come back if the rows don't follow. Files in the Recycle Bin stay on the old record.
 */
async function moveFolderToRecord(ctx: MutationContext, folder: Row, from: { record: string; recordId: string }, to: Row): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const toRecord = String(to.record);
  const toId = String(to.recordId);
  if (!isRegister(toRecord) || !isUuid(toId)) return jsonResponse({ error: "Invalid destination." }, request, 400);
  const target = await fileableTarget(ctx, toRecord, toId);
  if (target instanceof Response) return target;
  if (!ctx.caller.globalAdmin && String(folder.team_id) !== target.teamId) {
    return jsonResponse({ error: "A folder can only move within its team." }, request, 403);
  }
  let parentId: string | null = null;
  if (payload.parentId !== null && payload.parentId !== undefined) {
    const parent = await namedFolder(ctx, payload.parentId);
    if (parent instanceof Response) return parent;
    if (parent[folderOwner(toRecord)] !== toId) return jsonResponse({ error: "That folder is not on the place the folder is going to." }, request, 400);
    parentId = String(parent.id);
  } else {
    const place = await namedPlace(ctx, toRecord, toId, "write");
    if (place instanceof Response) return place;
  }

  // The folder and every folder under it, the live files in them, and every version of those.
  const tree = await selectAllRows(() => serviceClient.from("document_folders").select("id").contains("path", [folder.id]).order("id"));
  if (tree.error) return internalError(request, tree.error, "read folder contents");
  const files = await selectForIds(tree.data.map((row) => String(row.id)), (chunk) =>
    serviceClient.from("files").select("id").in("folder_id", chunk).is("archived_at", null).order("id"));
  if (files.error) return internalError(request, files.error, "read folder contents");
  const familyIds = files.data.map((row) => String(row.id));
  const versions = await selectForIds(familyIds, (chunk) =>
    serviceClient.from("file_versions").select("id, file_id, file_name, storage_path, inspection, archived_at").in("file_id", chunk).order("id"));
  if (versions.error) return internalError(request, versions.error, "read folder contents");
  if (REGISTER[from.record].bucket !== REGISTER[toRecord].bucket && versions.data.length > MAX_FOLDER_MOVE_VERSIONS) {
    return jsonResponse({
      error: `This folder holds ${versions.data.length} file versions, and at most ${MAX_FOLDER_MOVE_VERSIONS} can go between a client and an engagement at once. Move the folders inside it one at a time.`,
    }, request, 400);
  }
  const leaving = await leavingRestriction(ctx, folder, parentId ? "folder" : toRecord, parentId ?? toId);
  if (leaving) return leaving;
  // One live version names each file to the checks and the file's history.
  const named = new Map<string, Row>();
  for (const v of versions.data as Row[]) if (!v.archived_at && !named.has(String(v.file_id))) named.set(String(v.file_id), v);

  // A few at a time, as each check reads the database several times.
  const reasons: string[] = [];
  const toCheck = [...named.values()];
  for (let i = 0; i < toCheck.length; i += 10) {
    const answers = await Promise.all(toCheck.slice(i, i + 10).map(async (v) => {
      const response = await handleMoveDocument({
        ...ctx,
        payload: { record: from.record, documentId: v.id, folderId: null, to: { record: toRecord, recordId: toId }, check: true },
      });
      if (response.ok) return null;
      if (response.status >= 500) return { failed: true, reason: "" };
      const body = await response.json().catch(() => null);
      // A file the caller can't see reads as not there; that is said plainly, without naming it.
      const reason = response.status === 404 ? "Some of its files are restricted, so you can't see them." : typeof body?.error === "string" ? body.error : "One of its files can't be moved.";
      return { failed: false, reason };
    }));
    for (const answer of answers) {
      if (!answer) continue;
      if (answer.failed) return internalError(request, null, "check folder files");
      reasons.push(answer.reason);
    }
  }
  const stuck = folderFilesMoveRefusal(reasons);
  if (stuck) return jsonResponse({ error: stuck }, request, 400);

  // A client's files and an engagement's are kept in different buckets.
  const source = REGISTER[from.record];
  const dest = REGISTER[toRecord];
  const crossed: string[] = [];
  const putBack = async () => {
    for (const path of crossed) {
      const { error } = await serviceClient.storage.from(dest.bucket).move(path, path, { destinationBucket: source.bucket });
      if (error) console.error("move folder: could not put back", path, error.message);
    }
  };

  const entry = {
    actor: callerId,
    action: "folder_moved" as const,
    kind: "folder",
    targetId: String(folder.id),
    targetName: String(folder.name),
    // Places by id, never by name: each reader is told only the names of places they see (place-refs.ts).
    detail: `To ${placeRef(toRecord as PlaceKind, toId)}${parentId ? `, ${placeRef("folder", parentId)}` : ""}${familyIds.length > 0 ? `, with ${familyIds.length} files` : ""}`,
    clientId: typeof folder.client_id === "string" ? folder.client_id : null,
    engagementId: typeof folder.engagement_id === "string" ? folder.engagement_id : null,
  };
  const failed = await audited(serviceClient, request, entry, async () => {
    if (source.bucket !== dest.bucket) {
      for (const version of versions.data as Row[]) {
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
      // A version added meanwhile would be left behind in the old bucket.
      const again = await selectForIds(familyIds, (chunk) => serviceClient.from("file_versions").select("id").in("file_id", chunk).order("id"));
      if (again.error || again.data.length !== versions.data.length) {
        await putBack();
        return again.error
          ? internalError(request, again.error, "read folder contents")
          : jsonResponse({ error: "Something was added to this folder just now. Try again." }, request, 409);
      }
    }
    const { data: done, error } = await serviceClient.rpc("move_folder_to_record", {
      p_folder: folder.id,
      p_to: toRecord,
      p_to_id: toId,
      p_parent: parentId,
      p_families: familyIds,
    });
    if (error || done !== true) await putBack();
    if (isDuplicate(error) && clashOf(error) !== "name") return jsonResponse({ error: SAME_NAME }, request, 409);
    if (isTooDeep(error)) return jsonResponse({ error: TOO_DEEP }, request, 400);
    if (error) return internalError(request, error, "move folder");
    return done === true ? null : jsonResponse({ error: "Something was added to this folder just now. Try again." }, request, 409);
  });
  if (failed) return failed;
  for (const v of named.values()) {
    await logDocumentEvent(serviceClient, { record: toRecord, id: v.id, family_id: v.file_id, file_name: v.file_name }, "moved", callerId,
      `With the folder ${placeRef("folder", String(folder.id))} to ${placeRef(toRecord as PlaceKind, toId)}. Approval starts again.`);
  }
  return jsonResponse({ message: "Folder moved.", moved: familyIds.length }, request);
}

/**
 * POST { folderId }: delete a folder. Its files already in the recycle bin
 * never keep it: they move up to the folder it was in (or its record), so a
 * restore brings them back there. Folders under it go with it. A live file
 * under it refuses the delete, unless the organisation lets a folder go with
 * its files: then every live
 * file under it goes to the recycle bin the same way and its folders go too,
 * all or nothing, and only when each file could be deleted on its own.
 */
export async function handleDeleteFolder(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const refused = await folderKeeperRefusal(ctx);
  if (refused) return refused;
  const folder = await namedFolder(ctx, payload.folderId);
  if (folder instanceof Response) return folder;
  const record = folder.engagement_id ? "engagement" : "client";

  // Read fresh, not from the kept settings: it decides whether files are removed.
  const org = await serviceClient.from("organisations").select("folders_deleted_with_files").order("created_at").limit(1).maybeSingle();
  if (org.error) return internalError(request, org.error, "read organisation");
  const withFiles = org.data?.folders_deleted_with_files === true;

  // The folder and every folder under it, then their files that still have a live version, then those versions.
  const tree = await selectAllRows(() => serviceClient.from("document_folders").select("id").contains("path", [folder.id]).order("id"));
  if (tree.error) return internalError(request, tree.error, "read folder contents");
  const treeIds = tree.data.map((row) => String(row.id));
  // Every folder under it goes too, so each must be one the caller could delete alone: seen, and Can edit there.
  const under = treeIds.filter((id) => id !== folder.id);
  const places = await selectForIds(under, (chunk) =>
    placesFor(serviceClient, callerId).eq("kind", "folder").in("id", chunk).order("id"));
  if (places.error) return internalError(request, places.error, "read folder contents");
  const treeRefusal = folderTreeRefusal(places.data.map((p) => ({ seen: p.seen === true, canEdit: p.can_edit === true })));
  if (treeRefusal) return jsonResponse({ error: treeRefusal }, request, 403);
  const files = await selectForIds(treeIds, (chunk) =>
    serviceClient.from("files").select("id").in("folder_id", chunk).is("archived_at", null).order("id"));
  if (files.error) return internalError(request, files.error, "read folder contents");
  const fileIds = files.data.map((row) => String(row.id));
  const versions = await selectForIds(fileIds, (chunk) =>
    serviceClient.from("file_versions").select("id, file_id, file_name").in("file_id", chunk).is("archived_at", null).order("id"));
  if (versions.error) return internalError(request, versions.error, "read folder contents");

  const refusal = folderDeleteRefusal({ folders: treeIds.length - 1, files: fileIds.length, versions: versions.data.length }, withFiles);
  if (refusal) return jsonResponse({ error: refusal }, request, 400);

  // Each file has to pass what deleting it alone would ask, and not be checked out by someone else.
  if (fileIds.length > 0) {
    const reasons = new Map<string, string>();
    try {
      const { timeZone, dateFormat } = await loadOrgLocale(serviceClient);
      const outs = await selectForIds(fileIds, (chunk) =>
        serviceClient.from("document_checkouts").select("family_id, by, by_name, at").in("family_id", chunk).order("family_id"));
      if (outs.error) throw outs.error;
      for (const row of outs.data) {
        const live = liveCheckout({ by: String(row.by), byName: String(row.by_name), at: String(row.at) }, new Date());
        const busy = checkOutRefusal(callerId, live, timeZone, dateFormat);
        if (busy) reasons.set(String(row.family_id), busy);
      }
    } catch (checkoutError) {
      return internalError(request, checkoutError, "read check-outs");
    }
    // A few at a time, as each check reads the database several times.
    const toCheck = versions.data.filter((v) => !reasons.has(String(v.file_id)));
    for (let i = 0; i < toCheck.length; i += 10) {
      const answers = await Promise.all(toCheck.slice(i, i + 10).map(async (v) => {
        const response = await onRecord({ ...ctx, payload: { record, documentId: v.id } }, handleRemovalCheck);
        if (response.ok) return null;
        if (response.status >= 500) return { fileId: String(v.file_id), failed: true, reason: "" };
        const body = await response.json().catch(() => null);
        // A file the caller can't see reads as not there; that is said plainly, without naming it.
        const reason = response.status === 404 ? "Some of its files are restricted, so you can't see them." : typeof body?.error === "string" ? body.error : "One of its files can't be deleted.";
        return { fileId: String(v.file_id), failed: false, reason };
      }));
      for (const answer of answers) {
        if (!answer) continue;
        if (answer.failed) return internalError(request, null, "check folder files");
        if (!reasons.has(answer.fileId)) reasons.set(answer.fileId, answer.reason);
      }
    }
    const stuck = folderFilesRefusal([...reasons.values()]);
    if (stuck) return jsonResponse({ error: stuck }, request, 400);
  }

  // One transaction: the versions checked go to the recycle bin, every file under the folder moves up, and the
  // folders go. False when a live version under it is not one of those checked: something was filed meanwhile.
  // The folder's own line is in the audit log before it goes; its files' lines follow.
  const inside = [treeIds.length > 1 ? `${treeIds.length - 1} folders inside` : "", fileIds.length > 0 ? `${fileIds.length} files to the Recycle Bin` : ""].filter(Boolean).join(", ");
  const entry = {
    actor: callerId,
    action: "folder_deleted" as const,
    kind: "folder",
    targetId: String(folder.id),
    targetName: String(folder.name),
    detail: inside || null,
    clientId: typeof folder.client_id === "string" ? folder.client_id : null,
    engagementId: typeof folder.engagement_id === "string" ? folder.engagement_id : null,
  };
  const failed = await audited(serviceClient, request, entry, async () => {
    const { data: done, error } = await serviceClient.rpc("delete_folder_with_files", {
      p_folder: folder.id,
      p_versions: versions.data.map((v) => String(v.id)),
      p_by: callerId,
    });
    if (clashOf(error) === "name") {
      return jsonResponse({ error: "A file in this folder has the same name as one already where its files would go. Rename or move it first." }, request, 409);
    }
    if (error) return internalError(request, error, "delete folder");
    return done === true ? null : jsonResponse({ error: "Something was added to this folder just now. Try again." }, request, 409);
  });
  if (failed) return failed;
  for (const v of versions.data) {
    await logDocumentEvent(serviceClient, { record, id: v.id, family_id: v.file_id, file_name: v.file_name }, "removed", callerId, "With its folder, which was deleted");
  }
  return jsonResponse({ message: "Folder deleted.", removed: fileIds.length }, request);
}

/** POST { record, recordId }: give a client or engagement the folders of its
 *  template, leaving the folders it has. */
export async function handleApplyTemplate(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const refused = (await foldersOffRefusal(ctx)) ?? (await folderKeeperRefusal(ctx));
  if (refused) return refused;
  const record = typeof payload.record === "string" ? payload.record : "";
  const recordId = typeof payload.recordId === "string" ? payload.recordId : "";
  if ((record !== "client" && record !== "engagement") || !isUuid(recordId)) return jsonResponse({ error: "Invalid record." }, request, 400);
  const place = await namedPlace(ctx, record, recordId, "write");
  if (place instanceof Response) return place;

  const { data: found, error } = record === "engagement"
    ? await serviceClient.from("engagements").select("id, team_id, engagement_type_id").eq("id", recordId).maybeSingle()
    : await serviceClient.from("clients").select("id").eq("id", recordId).maybeSingle();
  if (error) return internalError(request, error, "read record");
  if (!found) return jsonResponse({ error: "Record not found." }, request, 404);
  const of = found as Row;
  try {
    const made = await addTemplateFolders(serviceClient, record, recordId, callerId, {
      teamId: typeof of.team_id === "string" ? of.team_id : null,
      engagementTypeId: typeof of.engagement_type_id === "string" ? of.engagement_type_id : null,
    });
    if (made === null) return jsonResponse({ error: "There is no folder template for this. Add one in Settings, under Folder Templates." }, request, 400);
    return jsonResponse({ message: made === 0 ? "It already has every folder of its template." : "Folders added.", created: made }, request);
  } catch (applyError) {
    return internalError(request, applyError, "apply folder template");
  }
}
