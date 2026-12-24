import { internalError, jsonResponse } from "../_shared/http.ts";
import type { ServiceClient } from "../_shared/service-client.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import {
  ARCHIVED_CLIENT,
  ARCHIVED_ENGAGEMENT,
  duplicateNameError,
  editsEngagement,
  engagementArchiveError,
  engagementArchiveRefusal,
  engagementInputError,
  normalizeEngagementStatus,
  switchedOffTypeRefusal,
} from "../_shared/engagement-rules.ts";
import { engagementsFor, placeFor, placesFor, teamParam } from "../_shared/document-access-load.ts";
import { placeRefusal } from "../_shared/document-access.ts";
import { logAdminEvent } from "../_shared/admin-events.ts";
import { engagementDocumentConfig, getEngagement, recordPlaceError, type RecordContext } from "../_shared/record-documents.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { handleDeleteDocument as sharedDeleteDocument, handleDocumentUploadUrl as sharedDocumentUploadUrl, handleDocumentUploadUrls as sharedDocumentUploadUrls, handleRegisterDocuments as sharedRegisterDocuments, handlePurgeDocument as sharedPurgeDocument, handleRegisterDocument as sharedRegisterDocument, handleRestoreDocument as sharedRestoreDocument, handleUpdateDocument as sharedUpdateDocument } from "../_shared/document-handlers.ts";
import { callerLevel, type AccessAction } from "../_shared/permissions.ts";
import { isLiveEntityOf } from "../_shared/legal-entities.ts";
import { applyFolderTemplate } from "../_shared/folder-template-apply.ts";
import { checkFormAnswers, loadLayout } from "../_shared/form-field-sets.ts";
import { shownStandard, standardColumns, standardFromRow, standardToRow } from "../_shared/form-fields.ts";

// Engagements: every handler, apart from the entry (index.ts), so the mcp function can run one as the
// person, as the function does.
// An engagement belongs to a client, is its client's team's (a trigger keeps
// team_id in step) and has a type from engagement_types. Who sees one is the
// rule in SQL (engagements_for and places_for). On top of the access role, it
// is created under a client the caller has Can edit on, changed with Can edit
// on it, and archived only by its team admins. Own on Engagements means
// engagements a team of yours owns.

/** The client and type an engagement points at exist and are usable; else
 *  the refusal message. A new engagement also needs its client's team active.
 *  The type an engagement already has (`keptTypeId`) passes even if since
 *  switched off, so an unrelated edit doesn't trip on it.
 *  Returns the client's team, which the engagement takes. */
async function referencesError(
  serviceClient: ServiceClient,
  input: { clientId: string; engagementTypeId: string },
  creating: boolean,
  keptTypeId: string | null = null,
): Promise<{ error: string; statusCode: number } | { teamId: string; clientName: string; teamName: string; typeName: string }> {
  const [client, type] = await Promise.all([
    serviceClient.from("clients").select("name, archived_at, team_id, teams(is_active, name)").eq("id", input.clientId).maybeSingle(),
    serviceClient.from("engagement_types").select("name, is_active").eq("id", input.engagementTypeId).maybeSingle(),
  ]);
  if (client.error || type.error) {
    console.error("referencesError:", client.error?.message ?? type.error?.message);
    return { error: "Unable to check the engagement's client and type.", statusCode: 500 };
  }
  if (!client.data) return { error: "Client not found.", statusCode: 404 };
  if (client.data.archived_at) return { error: ARCHIVED_CLIENT, statusCode: 400 };
  if (!type.data) return { error: "That engagement type does not exist.", statusCode: 400 };
  const switchedOff = switchedOffTypeRefusal(type.data.is_active === true, input.engagementTypeId, keptTypeId);
  if (switchedOff) return { error: switchedOff, statusCode: 400 };
  if (creating && (client.data.teams as { is_active?: unknown } | null)?.is_active === false) {
    return { error: "That client's team is inactive.", statusCode: 400 };
  }
  return {
    teamId: String(client.data.team_id),
    // Named for the extra fields that wait on the form's client, team or type.
    clientName: String(client.data.name ?? ""),
    teamName: String((client.data.teams as { name?: unknown } | null)?.name ?? ""),
    typeName: String(type.data.name ?? ""),
  };
}

/** The fields the engagement form always has, as the engagement will be saved, by id, for the extra fields that wait on one. */
function engagementOwn(fields: ReturnType<typeof fieldsFrom>, refs: { clientName: string; teamName: string; typeName: string }) {
  return { client: refs.clientName, name: fields.engagementName, team: refs.teamName, type: refs.typeName };
}

/** The client entity an engagement names is one of this client's live ones.
 *  One it already names passes even if since switched off, so an unrelated
 *  edit doesn't trip on it. */
async function entityChoiceError(
  serviceClient: ServiceClient,
  clientId: string,
  fields: { clientEntityId: string },
  current: string | null = null,
): Promise<string | null> {
  if (
    fields.clientEntityId && fields.clientEntityId !== current &&
    !(await isLiveEntityOf(serviceClient, fields.clientEntityId, clientId))
  ) {
    return "That entity is not one of this client's live entities.";
  }
  return null;
}

function fieldsFrom(payload: Record<string, unknown>) {
  const text = (key: string) => (typeof payload[key] === "string" ? (payload[key] as string).trim() : "");
  return {
    engagementName: text("engagementName"),
    engagementTypeId: text("engagementTypeId"),
    // The client's side of the contract; "" means the client's default.
    clientEntityId: text("clientEntityId"),
  };
}

export async function handleListEngagements(ctx: RecordContext, request: Request, url: URL): Promise<Response> {
  const { serviceClient } = ctx;

  const clientId = url.searchParams.get("clientId") ?? "";
  if (clientId && !isUuid(clientId)) {
    return jsonResponse({ error: "Invalid clientId." }, request, 400);
  }
  const teamId = teamParam(url.searchParams);
  if (teamId === false) return jsonResponse({ error: "Invalid teamId." }, request, 400);
  if (ctx.ownOnly && ctx.teams.teamIds.length === 0) {
    return jsonResponse({ engagements: [] }, request);
  }

  // It says which standard fields are on the engagement form.
  let layout: string[];
  try {
    layout = await loadLayout(serviceClient, "engagement");
  } catch (layoutError) {
    return internalError(request, layoutError, "engagement form");
  }

  // Paged: the whole book can pass PostgREST's 1,000-row cap.
  const { data: engagements, error } = await selectAllRows(() => {
    let query = engagementsFor(
      serviceClient,
      ctx.callerId,
      `id, code, client_id, name, status, ${standardColumns("engagement")}, created_at, created_by, updated_at, updated_by, engagement_type_id, team_id, restricted, on_hold, engagement_types!inner(name), teams!inner(name), clients!inner(archived_at), custom, client_entity_id, theirs:legal_entities!engagements_client_entity_id_fkey(registered_name)`,
    )
      // Archived engagements are history, never listed.
      .is("archived_at", null);
    // One client's engagements show even when it's archived (browsing it); the
    // whole book leaves an archived client's engagements out.
    if (clientId) query = query.eq("client_id", clientId);
    else query = query.is("clients.archived_at", null);
    if (ctx.ownOnly) query = query.in("team_id", [...ctx.teams.teamIds]);
    if (teamId) query = query.eq("team_id", teamId);
    // Newest dates first; one without dates comes after them.
    return query.order("start_date", { ascending: false, nullsFirst: false }).order("id");
  });

  if (error) {
    return internalError(request, error);
  }

  // Each engagement's owners: the people who may read its audit log.
  const owned = await selectForIds(engagements.map((e) => String(e.id)), (chunk) =>
    serviceClient.from("engagement_owners").select("engagement_id, profile_id").in("engagement_id", chunk).order("engagement_id").order("profile_id"));
  if (owned.error) return internalError(request, owned.error, "engagement owners");
  const ownerIds = new Map<string, string[]>();
  for (const o of owned.data) ownerIds.set(String(o.engagement_id), [...(ownerIds.get(String(o.engagement_id)) ?? []), String(o.profile_id)]);

  const str = (value: unknown) => (typeof value === "string" ? value : "");
  const names = await buildDisplayNameMap(serviceClient, [
    ...engagements.flatMap((e) => [e.created_by, e.updated_by]).filter((id): id is string => typeof id === "string"),
    ...engagements.flatMap((e) => ownerIds.get(String(e.id)) ?? []),
  ]);
  const by = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);

  return jsonResponse({
    engagements: engagements.map((e) => ({
      id: str(e.id),
      // The ID Docket gave it, which never changes.
      code: str(e.code),
      clientId: str(e.client_id),
      engagementName: str(e.name),
      status: normalizeEngagementStatus(e.status) ?? "prospective",
      // Answers to the standard fields on the engagement form, by field id.
      standard: shownStandard("engagement", layout, standardFromRow("engagement", e)),
      engagementTypeId: str(e.engagement_type_id),
      engagementTypeName: str((e.engagement_types as { name?: unknown } | null)?.name),
      teamId: str(e.team_id),
      teamName: str((e.teams as { name?: unknown } | null)?.name),
      restricted: e.restricted === true,
      onHold: e.on_hold === true,
      // Null: the client's default.
      clientEntityId: typeof e.client_entity_id === "string" ? e.client_entity_id : null,
      clientEntityName: str((e.theirs as { registered_name?: unknown } | null)?.registered_name),
      // Answers to the engagement form's extra fields, by field key.
      custom: e.custom && typeof e.custom === "object" ? e.custom : {},
      createdAtUtc: str(e.created_at),
      createdByDisplayName: by(e.created_by),
      // One never changed was last modified when it was made.
      modifiedAtUtc: str(e.updated_at ?? e.created_at),
      modifiedByDisplayName: by(e.updated_by ?? e.created_by),
      owners: (ownerIds.get(String(e.id)) ?? [])
        .map((id) => ({ id, displayName: names.get(id) ?? "Unknown" }))
        .sort((a, b) => a.displayName.localeCompare(b.displayName)),
      // Choosing them is set_project_owners.
      canSetOwners: ctx.teams.globalAdmin || ctx.teams.adminTeamIds.includes(str(e.team_id)),
    })),
  }, request);
}

async function handleCreateEngagement(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const { serviceClient, callerId } = ctx;
  const clientId = typeof payload.clientId === "string" ? payload.clientId.trim() : "";
  const fields = fieldsFrom(payload);
  const status = normalizeEngagementStatus(payload.status) ?? "prospective";
  if (payload.status !== undefined && normalizeEngagementStatus(payload.status) === null) {
    return jsonResponse({ error: "Invalid engagement status." }, request, 400);
  }

  if (!clientId || !fields.engagementName || !fields.engagementTypeId) {
    return jsonResponse({ error: "clientId, engagementName, and engagementTypeId are required." }, request, 400);
  }
  if (!isUuid(clientId) || !isUuid(fields.engagementTypeId)) {
    return jsonResponse({ error: "Invalid clientId or engagementTypeId." }, request, 400);
  }

  // The shared rules, same as update.
  const inputError = engagementInputError(fields);
  if (inputError) return jsonResponse({ error: inputError }, request, 400);
  // Adding an engagement changes its client, so it needs Can edit there.
  const refused = await recordPlaceError(ctx, "client", clientId, "write");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const refs = await referencesError(serviceClient, { clientId, ...fields }, true);
  if ("error" in refs) return jsonResponse({ error: refs.error }, request, refs.statusCode);
  // At Own, an engagement is one of your teams'.
  if (ctx.ownOnly && !ctx.teams.teamIds.includes(refs.teamId)) {
    return jsonResponse({ error: "That client is not one of your teams'." }, request, 403);
  }
  const entityError = await entityChoiceError(serviceClient, clientId, fields);
  if (entityError) return jsonResponse({ error: entityError }, request, 400);
  // Checked even when nothing is sent, since a field may be required.
  let answers;
  try {
    answers = await checkFormAnswers(serviceClient, "engagement", refs.teamId, engagementOwn(fields, refs), { standard: payload.standard ?? {}, custom: payload.custom ?? {} });
  } catch (fieldsError) {
    return internalError(request, fieldsError, "read engagement fields");
  }
  if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);

  const { data: org, error: orgError } = await serviceClient
    .from("organisations").select("id").order("created_at").limit(1).single();
  if (orgError) return internalError(request, orgError, "organisation");

  const { data: createdEngagement, error } = await serviceClient
    .from("engagements")
    .insert({
      organisation_id: org.id,
      client_id: clientId,
      // The trigger sets it from the client anyway.
      team_id: refs.teamId,
      engagement_type_id: fields.engagementTypeId,
      name: fields.engagementName,
      status,
      ...standardToRow("engagement", answers.standard ?? {}),
      client_entity_id: fields.clientEntityId || null,
      custom: answers.custom ?? {},
      created_by: callerId,
    })
    .select("id, code")
    .single();

  const duplicate = duplicateNameError(error);
  if (duplicate) return jsonResponse({ error: duplicate }, request, 409);
  if (error) {
    return internalError(request, error);
  }
  if (typeof createdEngagement?.id === "string") {
    await applyFolderTemplate(serviceClient, "engagement", createdEngagement.id, callerId, {
      teamId: refs.teamId,
      engagementTypeId: fields.engagementTypeId,
    });
  }

  return jsonResponse({
    message: "Engagement created.",
    // Return the new id so the client doesn't have to re-list to find what it
    // just created.
    engagementId: typeof createdEngagement?.id === "string" ? createdEngagement.id : null,
    code: createdEngagement?.code ?? null,
    teamId: refs.teamId,
  }, request);
}

async function handleUpdateEngagement(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const { serviceClient } = ctx;
  const engagementId = typeof payload.engagementId === "string" ? payload.engagementId.trim() : "";
  const fields = fieldsFrom(payload);
  const status = normalizeEngagementStatus(payload.status);

  if (!engagementId || !fields.engagementName || !fields.engagementTypeId) {
    return jsonResponse({ error: "engagementId, engagementName, and engagementTypeId are required." }, request, 400);
  }
  if (!isUuid(engagementId) || !isUuid(fields.engagementTypeId)) {
    return jsonResponse({ error: "Invalid engagementId or engagementTypeId." }, request, 400);
  }
  if (payload.status !== undefined && status === null) {
    return jsonResponse({ error: "Invalid engagement status." }, request, 400);
  }

  const inputError = engagementInputError(fields);
  if (inputError) return jsonResponse({ error: inputError }, request, 400);

  const existing = await getEngagement(serviceClient, engagementId);
  if ("error" in existing) return jsonResponse({ error: existing.error }, request, existing.statusCode);
  if (existing.isArchived) return jsonResponse({ error: ARCHIVED_ENGAGEMENT }, request, 400);

  const refused = await recordPlaceError(ctx, "engagement", engagementId, "write");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const { data: chosen } = await serviceClient
    .from("engagements").select(`client_entity_id, engagement_type_id, custom, ${standardColumns("engagement")}`).eq("id", engagementId).maybeSingle();
  const keptTypeId = typeof chosen?.engagement_type_id === "string" ? chosen.engagement_type_id : null;
  const refs = await referencesError(serviceClient, { clientId: existing.clientId, ...fields }, false, keptTypeId);
  if ("error" in refs) return jsonResponse({ error: refs.error }, request, refs.statusCode);
  const entityError = await entityChoiceError(serviceClient, existing.clientId, fields, chosen?.client_entity_id ?? null);
  if (entityError) return jsonResponse({ error: entityError }, request, 400);
  // Not sent, the standard answers or the extra ones stay as they are.
  let answers;
  try {
    answers = await checkFormAnswers(serviceClient, "engagement", existing.teamId, engagementOwn(fields, refs),
      { standard: payload.standard, custom: payload.custom }, { standard: standardFromRow("engagement", chosen ?? {}), custom: chosen?.custom }, engagementId);
  } catch (fieldsError) {
    return internalError(request, fieldsError, "read engagement fields");
  }
  if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);

  const updatePayload: Record<string, unknown> = {
    name: fields.engagementName,
    engagement_type_id: fields.engagementTypeId,
    ...(answers.standard ? standardToRow("engagement", answers.standard) : {}),
    client_entity_id: fields.clientEntityId || null,
    updated_at: new Date().toISOString(),
    updated_by: ctx.callerId,
  };
  if (status !== null) updatePayload.status = status;
  if (answers.custom) updatePayload.custom = answers.custom;

  const { error } = await serviceClient.from("engagements").update(updatePayload).eq("id", engagementId);
  const duplicate = duplicateNameError(error);
  if (duplicate) return jsonResponse({ error: duplicate }, request, 409);
  if (error) {
    return internalError(request, error);
  }
  return jsonResponse({ message: "Engagement updated." }, request);
}

// DELETE archives, never erases: an archived engagement leaves every list but
// keeps its files and history. The owning team's admins do it.
async function handleDeleteEngagement(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const engagementId = typeof payload.engagementId === "string" ? payload.engagementId.trim() : "";
  if (!isUuid(engagementId)) {
    return jsonResponse({ error: "Invalid engagementId." }, request, 400);
  }

  const refused = await recordPlaceError(ctx, "engagement", engagementId, "read");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const existing = await getEngagement(ctx.serviceClient, engagementId);
  if ("error" in existing) return jsonResponse({ error: existing.error }, request, existing.statusCode);
  if (existing.isArchived) return jsonResponse({ error: "Engagement is already archived." }, request, 400);
  const teamError = engagementArchiveError(ctx.teams, existing.teamId);
  if (teamError) return jsonResponse({ error: teamError }, request, 403);

  const { data, error } = await ctx.serviceClient
    .from("engagements")
    .update({ archived_at: new Date().toISOString(), archived_by: ctx.callerId, updated_by: ctx.callerId })
    .eq("id", engagementId)
    .select("name");
  if (error) return internalError(request, error);
  await logAdminEvent(ctx.serviceClient, {
    actor: ctx.callerId,
    action: "engagement_archived",
    targetKind: "engagement",
    targetId: engagementId,
    teamId: existing.teamId,
    detail: { name: data?.[0]?.name ?? null },
  });

  return jsonResponse({ message: "Engagement deleted." }, request);
}

/**
 * POST { engagementId, archived }: archive an engagement, or bring it back.
 * An archived one leaves every list; its files, their holds and retention
 * stay as they are. For whoever may change it (Can edit and Engagements
 * write), and its team's admins and global admins, who need only read it.
 */
async function handleSetEngagementArchived(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const engagementId = typeof payload.engagementId === "string" ? payload.engagementId.trim() : "";
  if (!isUuid(engagementId)) return jsonResponse({ error: "Invalid engagementId." }, request, 400);
  if (typeof payload.archived !== "boolean") return jsonResponse({ error: "archived must be true or false." }, request, 400);
  const archive = payload.archived;

  let place;
  try {
    place = await placeFor(ctx.serviceClient, ctx.callerId, "engagement", engagementId);
  } catch (error) {
    return internalError(request, error, "read engagement");
  }
  const unseen = placeRefusal(place, "read", "engagement");
  if (unseen || !place) return jsonResponse({ error: unseen?.error ?? "Engagement not found." }, request, unseen?.status ?? 404);
  const existing = await getEngagement(ctx.serviceClient, engagementId);
  if ("error" in existing) return jsonResponse({ error: existing.error }, request, existing.statusCode);
  const writeLevel = await callerLevel(ctx.serviceClient, ctx.callerId, "Engagements", "write");
  const refusal = engagementArchiveRefusal(ctx.teams, {
    teamId: existing.teamId,
    canEdit: editsEngagement(place.canEdit, writeLevel, ctx.teams.teamIds.includes(existing.teamId)),
    archived: existing.isArchived,
    clientArchived: existing.clientArchived,
  }, archive);
  if (refusal) return jsonResponse({ error: refusal.error }, request, refusal.status);

  const { data, error } = await ctx.serviceClient
    .from("engagements")
    .update(archive
      ? { archived_at: new Date().toISOString(), archived_by: ctx.callerId, updated_by: ctx.callerId }
      : { archived_at: null, archived_by: null, updated_by: ctx.callerId })
    .eq("id", engagementId)
    .select("name");
  if (error) return internalError(request, error);
  await logAdminEvent(ctx.serviceClient, {
    actor: ctx.callerId,
    action: archive ? "engagement_archived" : "engagement_restored",
    targetKind: "engagement",
    targetId: engagementId,
    teamId: existing.teamId,
    detail: { name: data?.[0]?.name ?? null },
  });
  return jsonResponse({ message: archive ? "Engagement archived." : "Engagement restored." }, request);
}

/** The most owners one engagement has. */
const MAX_OWNERS = 50;

/**
 * POST { engagementId, ownerIds }: the engagement's owners, replaced whole. An owner may read the
 * engagement's audit log and nothing more comes with it. For its team's admins and global admins; every
 * owner must be an active person. The audit line is written with the change, or neither is.
 */
async function handleSetProjectOwners(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const engagementId = typeof payload.engagementId === "string" ? payload.engagementId.trim() : "";
  if (!isUuid(engagementId)) return jsonResponse({ error: "Invalid engagementId." }, request, 400);
  if (!Array.isArray(payload.ownerIds) || !payload.ownerIds.every(isUuid)) {
    return jsonResponse({ error: "ownerIds must be a list of people." }, request, 400);
  }
  const ownerIds = [...new Set(payload.ownerIds.map((id) => id.toLowerCase()))];
  if (ownerIds.length > MAX_OWNERS) return jsonResponse({ error: `An engagement can have at most ${MAX_OWNERS} owners.` }, request, 400);

  const refused = await recordPlaceError(ctx, "engagement", engagementId, "read");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const existing = await getEngagement(ctx.serviceClient, engagementId);
  if ("error" in existing) return jsonResponse({ error: existing.error }, request, existing.statusCode);
  if (!ctx.teams.globalAdmin && !ctx.teams.adminTeamIds.includes(existing.teamId)) {
    return jsonResponse({ error: "Only the team's admins or a global admin can choose an engagement's owners." }, request, 403);
  }
  if (ownerIds.length > 0) {
    const { data, error } = await ctx.serviceClient.from("profiles").select("id").in("id", ownerIds).eq("status", "active");
    if (error) return internalError(request, error, "read people");
    if ((data ?? []).length !== ownerIds.length) return jsonResponse({ error: "Every owner must be an active person." }, request, 400);
  }
  const { error } = await ctx.serviceClient.rpc("replace_engagement_owners", { p_engagement: engagementId, p_owners: ownerIds, p_actor: ctx.callerId });
  if (error) return internalError(request, error, "save engagement owners");
  return jsonResponse({ message: "Owners saved." }, request);
}

/**
 * GET ?action=archived: the archived engagements the caller sees (at Own, a
 * team of theirs), newest first, with whether they may bring each back.
 * `clientId` narrows it to one client and `teamId` to one team. An
 * engagement under an archived client is not itself archived, so it is not here.
 */
export async function handleArchivedEngagements(ctx: RecordContext, request: Request, url: URL): Promise<Response> {
  const { serviceClient, callerId } = ctx;
  const clientId = url.searchParams.get("clientId") ?? "";
  if (clientId && !isUuid(clientId)) return jsonResponse({ error: "Invalid clientId." }, request, 400);
  const teamId = teamParam(url.searchParams);
  if (teamId === false) return jsonResponse({ error: "Invalid teamId." }, request, 400);
  if (ctx.ownOnly && ctx.teams.teamIds.length === 0) return jsonResponse({ engagements: [] }, request);

  const [engagements, editable, writeLevel] = await Promise.all([
    selectAllRows(() => {
      let query = engagementsFor(serviceClient, callerId, "id, code, client_id, name, team_id, archived_at, archived_by, teams(name), clients(name, archived_at)")
        .not("archived_at", "is", null);
      if (clientId) query = query.eq("client_id", clientId);
      if (ctx.ownOnly) query = query.in("team_id", [...ctx.teams.teamIds]);
      if (teamId) query = query.eq("team_id", teamId);
      return query.order("archived_at", { ascending: false }).order("id");
    }),
    selectAllRows(() => placesFor(serviceClient, callerId).eq("kind", "engagement").eq("can_edit", true).order("id")),
    callerLevel(serviceClient, callerId, "Engagements", "write"),
  ]);
  if (engagements.error ?? editable.error) return internalError(request, engagements.error ?? editable.error, "archived engagements");
  const canEdit = new Set(editable.data.map((p) => String(p.id)));
  const names = await buildDisplayNameMap(serviceClient, engagements.data.map((e) => e.archived_by).filter((id): id is string => typeof id === "string"));
  return jsonResponse({
    engagements: engagements.data.map((e) => {
      const client = e.clients as { name?: unknown; archived_at?: unknown } | null;
      const clientArchived = !!client?.archived_at;
      const teamId = String(e.team_id ?? "");
      return {
        id: String(e.id),
        code: String(e.code ?? ""),
        clientId: String(e.client_id ?? ""),
        clientName: String(client?.name ?? ""),
        clientArchived,
        engagementName: String(e.name ?? ""),
        teamId,
        teamName: String((e.teams as { name?: unknown } | null)?.name ?? ""),
        archivedAtUtc: e.archived_at,
        // Null for one archived before this was kept.
        archivedByDisplayName: typeof e.archived_by === "string" ? (names.get(e.archived_by) ?? "Unknown") : null,
        // Bringing it back is set_archived.
        canRestore: engagementArchiveRefusal(ctx.teams, {
          teamId,
          canEdit: editsEngagement(canEdit.has(String(e.id)), writeLevel, ctx.teams.teamIds.includes(teamId)),
          archived: true,
          clientArchived,
        }, false) === null,
      };
    }),
  }, request);
}


type MutationRun = (ctx: RecordContext, request: Request, payload: Record<string, unknown>) => Promise<Response>;

// One table binds each mutation to its permission.
export const MUTATIONS: Record<string, { permission: AccessAction; run: MutationRun }> = {
  create: { permission: "write", run: handleCreateEngagement },
  update: { permission: "write", run: handleUpdateEngagement },
  delete: { permission: "delete", run: handleDeleteEngagement },
  // Read, not write: a team admin archives and restores their team's without
  // Engagements write. The handler holds everyone else to write.
  set_archived: { permission: "read", run: handleSetEngagementArchived },
  // Read, for the same reason: the handler holds it to the team's admins and global admins.
  set_project_owners: { permission: "read", run: handleSetProjectOwners },
  // Two-step signed-URL upload.
  document_upload_url: {
    permission: "write",
    run: (ctx, request, payload) =>
      sharedDocumentUploadUrl(ctx, engagementDocumentConfig(ctx), request, { ...payload, entityId: payload.engagementId }),
  },
  register_document: {
    permission: "write",
    run: (ctx, request, payload) =>
      sharedRegisterDocument(ctx, engagementDocumentConfig(ctx), request, { ...payload, entityId: payload.engagementId }),
  },
  // The same two steps for up to 100 files in one request each.
  document_upload_urls: {
    permission: "write",
    run: (ctx, request, payload) =>
      sharedDocumentUploadUrls(ctx, engagementDocumentConfig(ctx), request, { ...payload, entityId: payload.engagementId }),
  },
  register_documents: {
    permission: "write",
    run: (ctx, request, payload) =>
      sharedRegisterDocuments(ctx, engagementDocumentConfig(ctx), request, { ...payload, entityId: payload.engagementId }),
  },
  // Removing, restoring and erasing a file only need read on the record (editing
  // details still needs write, like uploading). The shared handler decides who
  // may (document-rules.ts), so an uploader without delete on the record and a
  // Documents manager without write on it can both get through.
  delete_document: {
    permission: "read",
    run: (ctx, request, payload) => sharedDeleteDocument(ctx, engagementDocumentConfig(ctx), request, payload),
  },
  update_document: {
    permission: "write",
    run: (ctx, request, payload) => sharedUpdateDocument(ctx, engagementDocumentConfig(ctx), request, payload),
  },
  restore_document: {
    permission: "read",
    run: (ctx, request, payload) => sharedRestoreDocument(ctx, engagementDocumentConfig(ctx), request, payload),
  },
  purge_document: {
    permission: "read",
    run: (ctx, request, payload) => sharedPurgeDocument(ctx, engagementDocumentConfig(ctx), request, payload),
  },
};

/** 403 unless, at Own, the engagement in hand belongs to a team of the caller's. Null when it isn't there: the handler says so better. */
export async function ownEngagementRefusal(ctx: RecordContext, request: Request, engagementId: string): Promise<Response | null> {
  if (!ctx.ownOnly) return null;
  const engagement = await getEngagement(ctx.serviceClient, engagementId);
  if ("error" in engagement) return null;
  if (ctx.teams.teamIds.includes(engagement.teamId)) return null;
  return jsonResponse({ error: "That engagement is not one of your teams'." }, request, 403);
}
