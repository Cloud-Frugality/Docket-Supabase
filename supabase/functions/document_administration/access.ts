// Who has access to an item: reading its list, restricting it, and saving who is listed.

import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, LEVEL_ALL, LEVEL_OWN, type CallerTeams } from "../_shared/permissions.ts";
import { removedFileReadable } from "../_shared/document-handlers.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { selectForIds } from "../_shared/paging.ts";
import { inspectionRefusal } from "../_shared/document-rules.ts";
import { accessChangeRefusal, accessStamp, accessSummary, endNoLaterThan, LIST_CHANGED, mayManageAccess, newViewRows, ownWriteRefusal, parseAccessPeople, pastEndRefusal, wouldLoseEditing, parseAccessTarget, pathInReach, placeRefusal, type AccessTarget } from "../_shared/document-access.ts";
import { fileCanEdit, loadReach, placeFor, registerFor } from "../_shared/document-access-load.ts";
import { fileEntry, logDocumentEvent } from "../_shared/document-events-log.ts";
import { adminEntry, logAdminEvent, type AdminEventInput } from "../_shared/admin-events.ts";
import { audited } from "../_shared/audit-guard.ts";
import { ENTITY, REGISTER_COLUMNS, type MutationContext, type Row } from "../_shared/document-actions.ts";
import { type Reader } from "./reading.ts";

// The column that names each kind of item in document_access.
const ITEM_COLUMN: Record<string, string> = { client: "client_id", engagement: "engagement_id", folder: "folder_id", file: "family_id" };

export const ITEM_TABLE: Record<string, string> = { client: "clients", engagement: "engagements", folder: "document_folders" };

/** An item the access and share actions name, as the caller stands to it. */
interface AccessItem {
  target: AccessTarget;
  teamId: string;
  restricted: boolean;
  /** Restricted here or above. */
  locked: boolean;
  /** A file whose first version the caller uploaded, that they can still edit and that nothing above restricts. */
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
      // One removed altogether is only for whoever the recycle bin shows it to, as its history and facts are.
      if (rows.some((r) => r.archived_at) &&
        !(await removedFileReadable(serviceClient, callerId, own ? LEVEL_OWN : LEVEL_ALL, target.id, rows.flatMap((r) => [r.uploaded_by, r.file_uploaded_by])))) {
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
        // Once an admin has chosen who sees the file, or restricted the place it is in, only admins change it;
        // and someone who has lost the file's place has lost this with it.
        uploadedByCaller: latest.file_uploaded_by === callerId && latest.access_by_admin !== true && canEdit && where?.locked !== true,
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
 * Whether the caller manages an item's access (its restriction and the whole list), whether they may at least give
 * Can view, and whether they may change the item at all, as their access role caps Can edit.
 */
function standing(item: AccessItem, caller: CallerTeams, kind: AccessTarget["kind"], writeLevel: number): { manager: boolean; mayAdd: boolean; mayChange: boolean } {
  const admin = caller.globalAdmin || caller.adminTeamIds.includes(item.teamId);
  // At Documents write Own, only for a file the caller uploaded.
  const ownOnly = ownWriteRefusal(writeLevel, kind, item.uploadedByCaller, admin) !== null;
  const manager = !ownOnly && mayManageAccess({
    globalAdmin: caller.globalAdmin,
    adminTeamIds: caller.adminTeamIds,
    teamId: item.teamId,
    uploadedByCaller: item.uploadedByCaller && writeLevel > 0,
  });
  const mayChange = writeLevel > 0 && !ownOnly && item.canEdit;
  return { manager, mayAdd: mayChange && !item.locked, mayChange };
}

/** The list as stored, in the shape the rules read. */
const asPeople = (rows: readonly Row[]) => rows.map((r) => ({
  personId: typeof r.profile_id === "string" ? r.profile_id : null,
  teamId: typeof r.team_id === "string" ? r.team_id : null,
  canEdit: r.can_edit === true,
  expiresAt: typeof r.expires_at === "string" ? new Date(r.expires_at).toISOString() : null,
  addedBy: typeof r.added_by === "string" ? r.added_by : null,
}));

/**
 * GET ?kind=client|engagement|folder|file&id=&record=: whether an item is restricted, who is listed on it
 * (people and teams, each Can view or Can edit until an end), who reaches it from a place above, and what
 * the caller may change. For a file, id is its family and record its table.
 */
export async function handleAccess(reader: Reader, request: Request, params: URLSearchParams, caller: CallerTeams) {
  const { serviceClient, callerId } = reader;
  const target = parseAccessTarget({ kind: params.get("kind"), id: params.get("id"), record: params.get("record") });
  if ("error" in target) return jsonResponse({ error: target.error }, request, 400);
  const item = await accessItem(serviceClient, callerId, request, target, reader.own ? { caller } : null);
  if (item instanceof Response) return item;
  const column = ITEM_COLUMN[target.kind];
  const [writeLevel, listed, over] = await Promise.all([
    callerLevel(serviceClient, callerId, ENTITY, "write"),
    serviceClient.from("document_access").select("profile_id, team_id, can_edit, expires_at, added_by, created_at").eq(column, target.id).order("created_at"),
    serviceClient.rpc("document_access_above", { p_kind: target.kind, p_id: target.id }),
  ]);
  if (listed.error ?? over.error) return internalError(request, listed.error ?? over.error, "read access");
  const rows = (listed.data ?? []) as Row[];
  const aboveData = (over.data ?? {}) as { hiddenBy?: { kind: string; id: string; name: string } | null; rows?: Row[] };
  // Someone let into only part of a restricted place isn't told the name of the place, nor who is listed on it.
  const overhead = new Map([...(aboveData.hiddenBy ? [aboveData.hiddenBy] : []), ...(aboveData.rows ?? []).map((r) => ({ kind: String(r.from_kind), id: String(r.from_id) }))].map((p) => [p.id, p.kind]));
  let seenAbove: Set<string>;
  try {
    const places = await Promise.all([...overhead].map(([id, kind]) => placeFor(serviceClient, callerId, kind, id)));
    seenAbove = new Set(places.filter((p) => p?.seen).map((p) => p!.id));
  } catch (error) {
    return internalError(request, error, "read places above");
  }
  const above = (aboveData.rows ?? []).filter((r) => seenAbove.has(String(r.from_id)) || r.profile_id === callerId);
  const hiddenBy = aboveData.hiddenBy ? { kind: aboveData.hiddenBy.kind, name: seenAbove.has(aboveData.hiddenBy.id) ? aboveData.hiddenBy.name : "" } : null;
  const idsOf = (from: Row[], key: string) => from.map((r) => r[key]).filter((id): id is string => typeof id === "string");
  const personIds = idsOf(rows, "profile_id");
  const teamIds = [...new Set([item.teamId, ...idsOf(rows, "team_id"), ...idsOf(above, "team_id")])];
  const [names, teams, working] = await Promise.all([
    buildDisplayNameMap(serviceClient, new Set([...personIds, ...idsOf(rows, "added_by"), ...idsOf(above, "profile_id")])),
    serviceClient.from("teams").select("id, name").in("id", teamIds),
    // Which of the people listed are still active: set_access refuses a list with anyone who is not, so the app marks them.
    personIds.length > 0 ? serviceClient.from("profiles").select("id").in("id", personIds).eq("status", "active") : Promise.resolve({ data: [], error: null }),
  ]);
  if (teams.error) return internalError(request, teams.error, "read teams");
  if (working.error) return internalError(request, working.error, "read people");
  const activeIds = new Set(((working.data ?? []) as Row[]).map((p) => String(p.id)));
  const teamNames = new Map(((teams.data ?? []) as Row[]).map((t) => [String(t.id), String(t.name)]));
  const nameOf = (row: Row) => (typeof row.team_id === "string" ? (teamNames.get(row.team_id) ?? "Unknown") : (names.get(String(row.profile_id)) ?? "Unknown"));
  const now = Date.now();
  const { manager, mayAdd, mayChange } = standing(item, caller, target.kind, writeLevel);
  // Who gets in without being listed, so the app doesn't offer them: the team's admins and the global admins
  // always (admins), and the rest of the team while nothing restricts it (members). Only for someone who can
  // add people.
  let admins: string[] = [];
  let members: string[] = [];
  if (manager || mayAdd) {
    const [inTeam, global] = await Promise.all([
      serviceClient.from("team_members").select("user_id, role").eq("team_id", item.teamId),
      serviceClient.rpc("global_admin_ids"),
    ]);
    if (inTeam.error ?? global.error) return internalError(request, inTeam.error ?? global.error, "read who has access");
    const team = (inTeam.data ?? []) as Row[];
    const globalIds = ((global.data ?? []) as unknown[]).map((row) => String(row && typeof row === "object" ? Object.values(row)[0] : row));
    admins = [...new Set([...team.filter((m) => m.role === "team_admin").map((m) => String(m.user_id)), ...globalIds])];
    members = team.map((m) => String(m.user_id));
  }
  // The whole list is for those who may change the item, as their access role allows; everyone else sees only
  // their own way in.
  const seesAll = manager || mayChange;
  const mine = (row: Row) => row.profile_id === callerId || (typeof row.team_id === "string" && caller.teamIds.includes(row.team_id));
  return jsonResponse({
    access: {
      kind: target.kind,
      id: target.id,
      record: target.record,
      restricted: item.restricted,
      locked: item.locked,
      // The place above that restricts it, when it is not restricted itself.
      // Its name is left empty when the caller doesn't see it.
      hiddenBy: !item.restricted && item.locked ? hiddenBy : null,
      // Sent back with a save, so a list changed meanwhile is not written over.
      stamp: accessStamp(item.restricted, asPeople(rows)),
      teamId: item.teamId,
      teamName: teamNames.get(item.teamId) ?? "",
      people: rows.filter((r) => seesAll || mine(r)).map((r) => ({
        personId: r.profile_id ?? null,
        teamId: r.team_id ?? null,
        name: nameOf(r),
        canEdit: r.can_edit === true,
        active: typeof r.team_id === "string" || activeIds.has(String(r.profile_id)),
        expiresAt: r.expires_at ?? null,
        expired: typeof r.expires_at === "string" && Date.parse(r.expires_at) <= now,
        addedBy: typeof r.added_by === "string" ? (names.get(r.added_by) ?? null) : null,
        // Whoever manages may change any row; someone who only gives Can view, the rows they gave.
        mine: manager || (mayAdd && r.added_by === callerId),
      })),
      above: above.filter((r) => seesAll || mine(r)).map((r) => ({
        personId: r.profile_id ?? null,
        teamId: r.team_id ?? null,
        name: nameOf(r),
        canEdit: r.can_edit === true,
        expiresAt: r.expires_at ?? null,
        fromKind: r.from_kind,
        fromName: seenAbove.has(String(r.from_id)) ? r.from_name : "",
      })),
      // Not offered when adding: they have access without being listed.
      admins,
      members,
      // Restricting it and changing anyone on the list.
      canEdit: manager,
      // Giving Can view, and changing the rows the caller gave.
      canShare: manager || mayAdd,
    },
  }, request);
}

/**
 * POST { kind, id, record?, restricted, people: [{ personId | teamId, canEdit, expiresAt? }], stamp? }: restrict
 * an item or not, and save its whole list. With `stamp`, as the read gave it, a list someone else has changed
 * since is refused (409). For global admins and the item's team admins; a file's uploader may for their own file. Anyone else who can edit it may give Can view rows and change or take back the ones
 * they gave, where nothing is restricted (accessChangeRefusal). At Documents write Own, only for a file the
 * caller uploaded.
 */
export async function handleSetAccess(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const target = parseAccessTarget(payload);
  if ("error" in target) return jsonResponse({ error: target.error }, request, 400);
  if (typeof payload.restricted !== "boolean") return jsonResponse({ error: "restricted must be true or false." }, request, 400);
  const wanted = parseAccessPeople(payload.people);
  if ("error" in wanted) return jsonResponse({ error: wanted.error }, request, 400);
  const item = await accessItem(serviceClient, callerId, request, target, ctx.readLevel === LEVEL_OWN ? { caller: ctx.caller } : null);
  if (item instanceof Response) return item;
  const writeLevel = await callerLevel(serviceClient, callerId, ENTITY, "write");
  const admin = ctx.caller.globalAdmin || ctx.caller.adminTeamIds.includes(item.teamId);
  const ownOnly = ownWriteRefusal(writeLevel, target.kind, item.uploadedByCaller, admin);
  if (ownOnly) return jsonResponse({ error: ownOnly }, request, 403);
  const { manager, mayAdd } = standing(item, ctx.caller, target.kind, writeLevel);

  const column = ITEM_COLUMN[target.kind];
  const { data: listed, error: listError } = await serviceClient.from("document_access").select("profile_id, team_id, can_edit, expires_at, added_by").eq(column, target.id);
  if (listError) return internalError(request, listError, "read access");
  const before = asPeople((listed ?? []) as Row[]);
  if (typeof payload.stamp === "string" && payload.stamp !== accessStamp(item.restricted, before)) return jsonResponse({ error: LIST_CHANGED }, request, 409);
  let people = wanted;
  const refused = accessChangeRefusal({
    manager,
    mayAdd,
    locked: item.locked,
    callerId,
    restrictedNow: item.restricted,
    restrictedWanted: payload.restricted,
    before,
    after: people,
  });
  if (refused) return jsonResponse({ error: refused }, request, 403);
  const pastEnd = pastEndRefusal(before, people, new Date());
  if (pastEnd) return jsonResponse({ error: pastEnd }, request, 400);
  if (!manager) {
    try {
      const losing = await losingEditing(serviceClient, target, item.teamId, newViewRows(before, people));
      if (losing) return jsonResponse({ error: wouldLoseEditing(losing) }, request, 403);
      people = endNoLaterThan(await ownEnd(serviceClient, target, ctx.caller, item.teamId, callerId, before), before, people);
    } catch (error) {
      return internalError(request, error, "check who has access");
    }
  }
  // A file not yet checked is not opened to more people by someone who only shares it.
  if (!manager && item.file) {
    const unchecked = inspectionRefusal(item.file.inspection, item.file.inspection_note);
    if (unchecked) return jsonResponse({ error: unchecked }, request, 409);
  }

  const personIds = people.flatMap((p) => (p.personId ? [p.personId] : []));
  const teamIds = people.flatMap((p) => (p.teamId ? [p.teamId] : []));
  const [active, teams] = await Promise.all([
    personIds.length > 0 ? serviceClient.from("profiles").select("id").in("id", personIds).eq("status", "active") : Promise.resolve({ data: [], error: null }),
    teamIds.length > 0 ? serviceClient.from("teams").select("id").in("id", teamIds) : Promise.resolve({ data: [], error: null }),
  ]);
  if (active.error ?? teams.error) return internalError(request, active.error ?? teams.error, "read people");
  if ((active.data ?? []).length !== personIds.length) return jsonResponse({ error: "Everyone listed must be an active person." }, request, 400);
  if ((teams.data ?? []).length !== teamIds.length) return jsonResponse({ error: "One of those teams does not exist." }, request, 400);

  const summary = accessSummary(payload.restricted, personIds.length, teamIds.length);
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
      p_people: people.map((p) => p.personId),
      p_teams: people.map((p) => p.teamId),
      p_can_edit: people.map((p) => p.canEdit),
      p_expires: people.map((p) => p.expiresAt),
      p_by: callerId,
      p_by_admin: admin,
      p_manage: manager,
    });
    return error ? internalError(request, error, "save access") : null;
  });
  if (failed) return failed;
  if (item.file) await logDocumentEvent(serviceClient, item.file, "access_changed", callerId, summary, true);
  else await logAdminEvent(serviceClient, event);
  return jsonResponse({ message: "Access saved." }, request);
}

/**
 * The name of someone, or of a team with someone in it, that these Can view rows would take editing away from,
 * since the nearest row decides; null when there is nobody. A row for the item's own team never does: being in
 * the team counts for more.
 */
async function losingEditing(serviceClient: ServiceClient, target: AccessTarget, itemTeam: string, rows: readonly { personId: string | null; teamId: string | null }[]): Promise<string | null> {
  const people = rows.flatMap((r) => (r.personId ? [r.personId] : []));
  const teams = rows.flatMap((r) => (r.teamId && r.teamId !== itemTeam ? [r.teamId] : []));
  if (people.length + teams.length === 0) return null;
  const inTeams = teams.length > 0 ? await selectForIds(teams, (chunk) => serviceClient.from("team_members").select("id, team_id, user_id").in("team_id", chunk).order("id")) : { data: [], error: null };
  if (inTeams.error) throw inTeams.error;
  // Someone with a row of their own goes by that one, not their team's.
  const { data: own, error: ownError } = await serviceClient.from("document_access").select("profile_id").eq(ITEM_COLUMN[target.kind], target.id).not("profile_id", "is", null);
  if (ownError) throw ownError;
  const named = new Set(((own ?? []) as Row[]).map((r) => String(r.profile_id)));
  const members = inTeams.data.filter((m) => !named.has(String(m.user_id)));
  // The admins edit whatever is listed.
  const [editors, admins, global] = await Promise.all([
    serviceClient.rpc("who_can_edit", { p_kind: target.kind, p_id: target.id, p_users: [...new Set([...people, ...members.map((m) => String(m.user_id))])] }),
    serviceClient.from("team_members").select("user_id").eq("team_id", itemTeam).eq("role", "team_admin"),
    serviceClient.rpc("global_admin_ids"),
  ]);
  if (editors.error ?? admins.error ?? global.error) throw editors.error ?? admins.error ?? global.error;
  const always = new Set([
    ...((admins.data ?? []) as Row[]).map((m) => String(m.user_id)),
    ...((global.data ?? []) as unknown[]).map((row) => String(row && typeof row === "object" ? Object.values(row)[0] : row)),
  ]);
  const can = new Set(((editors.data ?? []) as Row[]).map((e) => String(e.user_id)).filter((id) => !always.has(id)));
  const person = people.find((id) => can.has(id));
  if (person) return (await buildDisplayNameMap(serviceClient, new Set([person]))).get(person) ?? "Someone";
  const member = members.find((m) => can.has(String(m.user_id)));
  if (!member) return null;
  const { data: team, error } = await serviceClient.from("teams").select("name").eq("id", member.team_id).maybeSingle();
  if (error) throw error;
  return `Someone in ${String(team?.name ?? "that team")}`;
}

/** When the caller's own editing of an item ends, for someone who can only edit it: null when it doesn't. */
async function ownEnd(
  serviceClient: ServiceClient,
  target: AccessTarget,
  caller: CallerTeams,
  itemTeam: string,
  callerId: string,
  here: readonly { personId: string | null; teamId: string | null; canEdit: boolean; expiresAt: string | null }[],
): Promise<string | null> {
  if (caller.teamIds.includes(itemTeam)) return null;
  const { data, error } = await serviceClient.rpc("document_access_above", { p_kind: target.kind, p_id: target.id });
  if (error) throw error;
  const now = new Date().toISOString();
  const theirs = [...here, ...asPeople(((data as { rows?: Row[] } | null)?.rows ?? []))].filter((r) =>
    r.canEdit && (r.expiresAt === null || r.expiresAt > now) && (r.personId === callerId || (r.teamId !== null && caller.teamIds.includes(r.teamId))));
  if (theirs.length === 0 || theirs.some((r) => r.expiresAt === null)) return null;
  return theirs.map((r) => r.expiresAt!).sort().at(-1) ?? null;
}
