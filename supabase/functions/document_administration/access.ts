// Who an item is locked to and shared with: reading it, locking and adding people, sharing and taking a share back.

import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, LEVEL_OWN, type CallerTeams } from "../_shared/permissions.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { inspectionRefusal } from "../_shared/document-rules.ts";
import { accessSummary, LOCKED_SHARE, mayManageAccess, mayRemoveShare, ownWriteRefusal, parseAccessPeople, parseAccessTarget, parseShareExpiry, pathInReach, placeRefusal, type AccessTarget } from "../_shared/document-access.ts";
import { fileCanEdit, loadReach, placeFor, registerFor } from "../_shared/document-access-load.ts";
import { fileEntry, logDocumentEvent } from "../_shared/document-events-log.ts";
import { adminEntry, logAdminEvent, type AdminEventInput } from "../_shared/admin-events.ts";
import { audited } from "../_shared/audit-guard.ts";
import { ENTITY, REGISTER_COLUMNS, type MutationContext, type Row } from "../_shared/document-actions.ts";
import { type Reader } from "./reading.ts";

// The column that names each kind of item in document_access and document_shares.
const ITEM_COLUMN: Record<string, string> = { client: "client_id", engagement: "engagement_id", folder: "folder_id", file: "family_id" };
// Every item column, sent empty, so an upsert names the whole unique key.
const SHARE_ITEM_NONE = { client_id: null, engagement_id: null, folder_id: null, family_id: null };

export const ITEM_TABLE: Record<string, string> = { client: "clients", engagement: "engagements", folder: "document_folders" };

/** An item the access and share actions name, as the caller stands to it. */
interface AccessItem {
  target: AccessTarget;
  teamId: string;
  restricted: boolean;
  /** Locked here or above, so it can't be shared. */
  locked: boolean;
  /** A file whose first version the caller uploaded. */
  uploadedByCaller: boolean;
  /** Can edit on it, by the visibility rule (team admins and global admins always). */
  canEdit: boolean;
  /** For a file, its latest version, which its history is written against. */
  file: Row | null;
  /** A client's, engagement's or folder's name, for the audit log. */
  name: string;
}

/** The item, if the caller sees it, or the response that refuses it. */
async function accessItem(
  serviceClient: ServiceClient,
  callerId: string,
  request: Request,
  target: AccessTarget,
  /** Set when the caller's Documents read is Own: their teams, for the admins' exception. */
  own: { caller: CallerTeams } | null,
): Promise<AccessItem | Response> {
  try {
    if (target.kind === "file") {
      const { data, error } = await registerFor(serviceClient, callerId, REGISTER_COLUMNS)
        .eq("record", target.record).eq("family_id", target.id).order("version", { ascending: false });
      if (error) throw error;
      const rows = (data ?? []) as Row[];
      const latest = rows.find((r) => r.is_latest === true) ?? rows[0];
      if (!latest) return jsonResponse({ error: "Document not found." }, request, 404);
      // At Own, someone else's file they don't reach reads as not there, as it does in the list.
      // Its team's admins and global admins keep its locks whatever their role.
      const admin = own?.caller.globalAdmin || own?.caller.adminTeamIds.includes(String(latest.team_id));
      if (own && !admin && latest.file_uploaded_by !== callerId && !pathInReach(latest.path, await loadReach(serviceClient, callerId))) {
        return jsonResponse({ error: "Document not found." }, request, 404);
      }
      const [where, canEdit] = await Promise.all([
        placeFor(serviceClient, callerId, latest.folder_id ? "folder" : String(target.record), String(latest.folder_id ?? latest.record_id)),
        fileCanEdit(serviceClient, callerId, String(target.record), target.id),
      ]);
      return {
        target,
        teamId: String(latest.team_id),
        restricted: latest.restricted === true,
        locked: latest.restricted === true || where?.locked === true,
        // Whoever uploaded the file first is its uploader; a later version's doesn't make it theirs.
        // Once an admin has chosen who sees the file, only admins change it.
        uploadedByCaller: latest.file_uploaded_by === callerId && latest.access_by_admin !== true,
        canEdit,
        file: latest,
        name: String(latest.file_name ?? ""),
      };
    }
    const place = await placeFor(serviceClient, callerId, target.kind, target.id);
    const refused = placeRefusal(place, "read", target.kind);
    if (refused || !place) return jsonResponse({ error: refused?.error ?? "Not found." }, request, refused?.status ?? 404);
    const { data, error } = await serviceClient.from(ITEM_TABLE[target.kind]).select("restricted, name").eq("id", target.id).maybeSingle();
    if (error) throw error;
    return { target, teamId: place.teamId, restricted: data?.restricted === true, locked: place.locked, uploadedByCaller: false, canEdit: place.canEdit, file: null, name: String(data?.name ?? "") };
  } catch (error) {
    return internalError(request, error, "read item");
  }
}

/**
 * GET ?kind=client|engagement|folder|file&id=&record=: whether an item is
 * locked, who is added to it, who it is shared with, and what the caller may
 * change. For a file, id is its family and record its table.
 */
export async function handleAccess(reader: Reader, request: Request, params: URLSearchParams, caller: CallerTeams) {
  const { serviceClient, callerId } = reader;
  const target = parseAccessTarget({ kind: params.get("kind"), id: params.get("id"), record: params.get("record") });
  if ("error" in target) return jsonResponse({ error: target.error }, request, 400);
  const item = await accessItem(serviceClient, callerId, request, target, reader.own ? { caller } : null);
  if (item instanceof Response) return item;
  const column = ITEM_COLUMN[target.kind];
  const [writeLevel, added, shares] = await Promise.all([
    callerLevel(serviceClient, callerId, ENTITY, "write"),
    serviceClient.from("document_access").select("profile_id, can_edit").eq(column, target.id),
    serviceClient.from("document_shares").select("id, profile_id, team_id, expires_at, shared_by, created_at").eq(column, target.id).order("created_at"),
  ]);
  if (added.error ?? shares.error) return internalError(request, added.error ?? shares.error, "read access");
  const people = (added.data ?? []) as Row[];
  const given = (shares.data ?? []) as Row[];
  const idsOf = (rows: Row[], key: string) => rows.map((r) => r[key]).filter((id): id is string => typeof id === "string");
  const teamIds = idsOf(given, "team_id");
  const addedIds = idsOf(people, "profile_id");
  const [names, teams, working] = await Promise.all([
    buildDisplayNameMap(serviceClient, new Set([...addedIds, ...idsOf(given, "profile_id"), ...idsOf(given, "shared_by")])),
    teamIds.length > 0 ? serviceClient.from("teams").select("id, name").in("id", teamIds) : Promise.resolve({ data: [], error: null }),
    // Which of the people added are still active: set_access refuses a list with anyone who is not, so the app marks them.
    addedIds.length > 0 ? serviceClient.from("profiles").select("id").in("id", addedIds).eq("status", "active") : Promise.resolve({ data: [], error: null }),
  ]);
  if (teams.error) return internalError(request, teams.error, "read teams");
  if (working.error) return internalError(request, working.error, "read people");
  const activeIds = new Set(((working.data ?? []) as Row[]).map((p) => String(p.id)));
  const teamNames = new Map(((teams.data ?? []) as Row[]).map((t) => [String(t.id), String(t.name)]));
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  const now = Date.now();
  // At Documents write Own, only for a file the caller uploaded.
  const admin = caller.globalAdmin || caller.adminTeamIds.includes(item.teamId);
  const ownOnly = ownWriteRefusal(writeLevel, target.kind, item.uploadedByCaller, admin) !== null;
  const mayManage = !ownOnly && mayManageAccess({
    globalAdmin: caller.globalAdmin,
    adminTeamIds: caller.adminTeamIds,
    teamId: item.teamId,
    uploadedByCaller: item.uploadedByCaller && writeLevel > 0,
  });
  // Who else is added or shared is for those who may change the item; everyone
  // else sees only their own way in.
  const seesAll = mayManage || item.canEdit;
  const mine = (personId: unknown, teamId: unknown) =>
    personId === callerId || (typeof teamId === "string" && caller.teamIds.includes(teamId));
  return jsonResponse({
    access: {
      kind: target.kind,
      id: target.id,
      record: target.record,
      restricted: item.restricted,
      locked: item.locked,
      people: people
        .filter((p) => seesAll || mine(p.profile_id, null))
        .map((p) => ({
          personId: String(p.profile_id),
          name: names.get(String(p.profile_id)) ?? "Unknown",
          canEdit: p.can_edit === true,
          active: activeIds.has(String(p.profile_id)),
        }))
        .sort(byName),
      shares: given.filter((s) => seesAll || mine(s.profile_id, s.team_id)).map((s) => ({
        shareId: s.id,
        personId: s.profile_id ?? null,
        teamId: s.team_id ?? null,
        name: typeof s.team_id === "string" ? (teamNames.get(s.team_id) ?? "Unknown") : (names.get(String(s.profile_id)) ?? "Unknown"),
        expiresAt: s.expires_at ?? null,
        expired: typeof s.expires_at === "string" && Date.parse(s.expires_at) <= now,
        sharedByDisplayName: typeof s.shared_by === "string" ? (names.get(s.shared_by) ?? "Unknown") : null,
        canRemove: mayRemoveShare({
          callerId,
          sharedBy: typeof s.shared_by === "string" ? s.shared_by : null,
          globalAdmin: caller.globalAdmin,
          adminTeamIds: caller.adminTeamIds,
          teamId: item.teamId,
        }),
      })),
      // Locking it and choosing who is added.
      canEdit: mayManage,
      canShare: writeLevel > 0 && !ownOnly && !item.locked && item.canEdit,
    },
  }, request);
}

/**
 * POST { kind, id, record?, restricted, people: [{ personId, canEdit }] }:
 * lock an item or not, and replace who is added to it. For global admins and
 * the item's team admins; a file's uploader may do it for their own file. At
 * Documents write Own, only for a file the caller uploaded.
 */
export async function handleSetAccess(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const target = parseAccessTarget(payload);
  if ("error" in target) return jsonResponse({ error: target.error }, request, 400);
  if (typeof payload.restricted !== "boolean") return jsonResponse({ error: "restricted must be true or false." }, request, 400);
  const people = parseAccessPeople(payload.people);
  if ("error" in people) return jsonResponse({ error: people.error }, request, 400);
  const item = await accessItem(serviceClient, callerId, request, target, ctx.readLevel === LEVEL_OWN ? { caller: ctx.caller } : null);
  if (item instanceof Response) return item;
  const writeLevel = await callerLevel(serviceClient, callerId, ENTITY, "write");
  const allowed = mayManageAccess({
    globalAdmin: ctx.caller.globalAdmin,
    adminTeamIds: ctx.caller.adminTeamIds,
    teamId: item.teamId,
    uploadedByCaller: item.uploadedByCaller && writeLevel > 0,
  });
  const byAdmin = ctx.caller.globalAdmin || (!!item.teamId && ctx.caller.adminTeamIds.includes(item.teamId));
  if (!allowed) {
    return jsonResponse({ error: "Only the team's admins or a global admin can lock this or choose who is added. A file's uploader can for their own file, until an admin has." }, request, 403);
  }
  const ownOnly = ownWriteRefusal(writeLevel, target.kind, item.uploadedByCaller, ctx.caller.globalAdmin || ctx.caller.adminTeamIds.includes(item.teamId));
  if (ownOnly) return jsonResponse({ error: ownOnly }, request, 403);

  const ids = people.map((p) => p.personId);
  if (ids.length > 0) {
    const { data, error } = await serviceClient.from("profiles").select("id").in("id", ids).eq("status", "active");
    if (error) return internalError(request, error, "read people");
    if ((data ?? []).length !== ids.length) return jsonResponse({ error: "Everyone added must be an active person." }, request, 400);
  }
  const summary = accessSummary(payload.restricted, ids.length);
  const event: AdminEventInput = {
    actor: callerId,
    action: "access_set",
    targetKind: target.kind,
    targetId: target.id,
    teamId: item.teamId,
    detail: { name: item.name, restricted: payload.restricted, people },
    audited: true,
  };
  // Who may see something is in the audit log before it changes.
  const failed = await audited(serviceClient, request, item.file ? fileEntry(item.file, "access_changed", callerId, summary) : adminEntry(event), async () => {
    const { error } = await serviceClient.rpc("replace_document_access", {
      p_kind: target.kind,
      p_id: target.id,
      p_record: target.record,
      p_restricted: payload.restricted,
      p_people: ids,
      p_can_edit: people.map((p) => p.canEdit),
      p_by_admin: byAdmin,
    });
    return error ? internalError(request, error, "save access") : null;
  });
  if (failed) return failed;
  if (item.file) await logDocumentEvent(serviceClient, item.file, "access_changed", callerId, summary, true);
  else await logAdminEvent(serviceClient, event);
  return jsonResponse({ message: "Access saved." }, request);
}

/**
 * POST { kind, id, record?, personId | teamId, expiresAt? }: share an item,
 * view only, until a day in the future or until taken back. Sharing with
 * someone it is already shared with changes the end date. A locked item, or
 * anything inside one, can't be shared. A share to a team the caller is in
 * opens nothing more to the caller (the visibility rule leaves it out for
 * whoever gave it). At Documents write Own only a file the caller uploaded.
 */
export async function handleAddShare(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const target = parseAccessTarget(payload);
  if ("error" in target) return jsonResponse({ error: target.error }, request, 400);
  const personId = isUuid(payload.personId) ? payload.personId : null;
  const teamId = isUuid(payload.teamId) ? payload.teamId : null;
  if ((personId === null) === (teamId === null)) return jsonResponse({ error: "Share with one person or one team." }, request, 400);
  if (personId === callerId) return jsonResponse({ error: "You can't share an item with yourself." }, request, 400);
  const expiry = parseShareExpiry(payload.expiresAt, new Date());
  if (!expiry.ok) return jsonResponse({ error: expiry.error }, request, 400);
  const writeLevel = await callerLevel(serviceClient, callerId, ENTITY, "write");
  if (writeLevel === 0) {
    return jsonResponse({ error: "You don't have permission to share documents." }, request, 403);
  }
  const item = await accessItem(serviceClient, callerId, request, target, ctx.readLevel === LEVEL_OWN ? { caller: ctx.caller } : null);
  if (item instanceof Response) return item;
  const ownOnly = ownWriteRefusal(writeLevel, target.kind, item.uploadedByCaller, ctx.caller.globalAdmin || ctx.caller.adminTeamIds.includes(item.teamId));
  if (ownOnly) return jsonResponse({ error: ownOnly }, request, 403);
  // Sharing, or changing a share's end, is for those who can edit the item
  // (its team admins and global admins always can), never a sharee passing it on.
  if (!item.canEdit) return jsonResponse({ error: "Only someone who can edit this can share it." }, request, 403);
  if (item.locked) return jsonResponse({ error: LOCKED_SHARE }, request, 400);
  const unchecked = item.file ? inspectionRefusal(item.file.inspection, item.file.inspection_note) : null;
  if (unchecked) return jsonResponse({ error: unchecked }, request, 409);

  const who = personId
    ? await serviceClient.from("profiles").select("id").eq("id", personId).eq("status", "active").maybeSingle()
    : await serviceClient.from("teams").select("id, name").eq("id", teamId).maybeSingle();
  if (who.error) return internalError(request, who.error, "read share");
  if (!who.data) return jsonResponse({ error: personId ? "Share with an active person." : "That team does not exist." }, request, 400);

  const column = ITEM_COLUMN[target.kind];
  const sharedWith = personId ? ((await buildDisplayNameMap(serviceClient, new Set([personId]))).get(personId) ?? "Unknown") : String(who.data.name);
  const summary = `Shared with ${sharedWith}${expiry.expiresAt ? ` until ${expiry.expiresAt.slice(0, 10)}` : ""}`;
  const event: AdminEventInput = {
    actor: callerId,
    action: "share_added",
    targetKind: target.kind,
    targetId: target.id,
    teamId: item.teamId,
    detail: { name: item.name, sharedWith, personId, sharedWithTeamId: teamId, expiresAt: expiry.expiresAt },
    audited: true,
  };
  let shareId: unknown = null;
  // A share is in the audit log before it is given.
  const failed = await audited(serviceClient, request, item.file ? fileEntry(item.file, "access_changed", callerId, summary) : adminEntry(event), async () => {
    // One share an item and recipient (document_shares_one_each), so two shares
    // sent at once end as one row, and a second share changes the end date.
    const { data: saved, error } = await serviceClient.from("document_shares")
      .upsert(
        { ...SHARE_ITEM_NONE, [column]: target.id, profile_id: personId, team_id: teamId, expires_at: expiry.expiresAt, shared_by: callerId },
        { onConflict: "client_id,engagement_id,folder_id,family_id,profile_id,team_id" },
      )
      .select("id").single();
    if (error || !saved) return internalError(request, error, "save share");
    shareId = saved.id;
    return null;
  });
  if (failed) return failed;
  if (item.file) await logDocumentEvent(serviceClient, item.file, "access_changed", callerId, summary, true);
  else await logAdminEvent(serviceClient, event);
  return jsonResponse({ message: "Shared.", shareId }, request);
}

/** POST { shareId }: take a share back. For whoever gave it, the item's team admins and global admins. */
export async function handleRemoveShare(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  if (!isUuid(payload.shareId)) return jsonResponse({ error: "Invalid share." }, request, 400);
  const { data: share, error } = await serviceClient
    .from("document_shares").select("id, client_id, engagement_id, folder_id, family_id, profile_id, team_id, expires_at, shared_by").eq("id", payload.shareId).maybeSingle();
  if (error) return internalError(request, error, "read share");
  if (!share) return jsonResponse({ error: "Share not found." }, request, 404);

  // The item's team, and for a file a version to write its history against.
  let teamId: string | null = null;
  let file: Row | null = null;
  let placeName = "";
  const kind = share.client_id ? "client" : share.engagement_id ? "engagement" : "folder";
  const placeId = String(share.client_id ?? share.engagement_id ?? share.folder_id);
  if (typeof share.family_id === "string") {
    const { data, error: fileError } = await serviceClient
      .from("document_register").select("id, record, family_id, file_name, team_id").eq("family_id", share.family_id).eq("is_latest", true).limit(1).maybeSingle();
    if (fileError) return internalError(request, fileError, "read share");
    file = (data as Row | null) ?? null;
    teamId = typeof file?.team_id === "string" ? file.team_id : null;
  } else {
    const place = await placeFor(serviceClient, callerId, kind, placeId);
    teamId = place?.teamId ?? null;
    const { data: named } = await serviceClient.from(ITEM_TABLE[kind]).select("name").eq("id", placeId).maybeSingle();
    placeName = String(named?.name ?? "");
  }
  const allowed = mayRemoveShare({
    callerId,
    sharedBy: typeof share.shared_by === "string" ? share.shared_by : null,
    globalAdmin: ctx.caller.globalAdmin,
    adminTeamIds: ctx.caller.adminTeamIds,
    teamId,
  });
  if (!allowed) return jsonResponse({ error: "Only the person who shared it, the team's admins or a global admin can take a share back." }, request, 403);
  const onFile = typeof share.family_id === "string";
  const event: AdminEventInput = {
    actor: callerId,
    action: "share_removed",
    // A share on a file whose versions have all gone is named by the file alone.
    targetKind: onFile ? "file" : kind,
    targetId: onFile ? String(share.family_id) : placeId,
    teamId,
    detail: { name: placeName, personId: share.profile_id ?? null, sharedWithTeamId: share.team_id ?? null, expiresAt: share.expires_at ?? null },
    audited: true,
  };
  // A share taken back is in the audit log before it goes.
  const failed = await audited(serviceClient, request, file ? fileEntry(file, "access_changed", callerId, "A share was taken back") : adminEntry(event), async () => {
    const { error: deleteError } = await serviceClient.from("document_shares").delete().eq("id", share.id);
    return deleteError ? internalError(request, deleteError, "remove share") : null;
  });
  if (failed) return failed;
  if (file) await logDocumentEvent(serviceClient, file, "access_changed", callerId, "A share was taken back", true);
  else if (!onFile) await logAdminEvent(serviceClient, event);
  return jsonResponse({ message: "Share removed." }, request);
}
