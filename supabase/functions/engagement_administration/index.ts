import { internalError, jsonResponse } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import type { ServiceClient } from "../_shared/service-client.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import {
  ARCHIVED_CLIENT,
  ARCHIVED_ENGAGEMENT,
  duplicateNameError,
  engagementArchiveError,
  engagementArchiveRefusal,
  engagementInputError,
  normalizeEngagementStatus,
} from "../_shared/engagement-rules.ts";
import { engagementsFor, placeFor, placesFor, teamParam } from "../_shared/document-access-load.ts";
import { placeRefusal } from "../_shared/document-access.ts";
import { logAdminEvent } from "../_shared/admin-events.ts";
import { engagementDocumentConfig, getEngagement, recordPlaceError, type RecordContext } from "../_shared/record-documents.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { handleDeleteDocument as sharedDeleteDocument, handleDocumentUploadUrl as sharedDocumentUploadUrl, handleDocumentUploadUrls as sharedDocumentUploadUrls, handleRegisterDocuments as sharedRegisterDocuments, handleDocumentUrl as sharedDocumentUrl, handleListDocuments as sharedListDocuments, handlePurgeDocument as sharedPurgeDocument, handleRegisterDocument as sharedRegisterDocument, handleRestoreDocument as sharedRestoreDocument, handleUpdateDocument as sharedUpdateDocument } from "../_shared/document-handlers.ts";
import { callerLevel, callerTeams, LEVEL_OWN, requirePermission, type AccessAction } from "../_shared/permissions.ts";
import { BULK_ACTIONS, RATE_LIMIT_RESPONSE, takeBulkToken, takeDownloadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { isLiveEntityOf } from "../_shared/legal-entities.ts";
import { isOffered } from "../_shared/list-links.ts";
import { applyFolderTemplate } from "../_shared/folder-template-apply.ts";
import { effectiveCountry, loadOrgLocale } from "../_shared/organisation-locale.ts";
import { checkFormAnswers } from "../_shared/form-field-sets.ts";

// Engagements
// An engagement belongs to a client, is its client's team's (a trigger keeps
// team_id in step) and has a type from engagement_types. Who sees one is the
// rule in SQL (engagements_for and places_for). On top of the access role, it
// is created under a client the caller has Can edit on, changed with Can edit
// on it, and archived only by its team admins. Own on Engagements means
// engagements a team of yours owns.

/** The client and type an engagement points at exist and are usable; else
 *  the refusal message. A new engagement also needs its client's team active.
 *  Returns the client's team, which the engagement takes. */
async function referencesError(
  serviceClient: ServiceClient,
  input: { clientId: string; engagementTypeId: string },
  creating: boolean,
): Promise<{ error: string; statusCode: number } | { teamId: string }> {
  const [client, type] = await Promise.all([
    serviceClient.from("clients").select("archived_at, team_id, teams(is_active)").eq("id", input.clientId).maybeSingle(),
    serviceClient.from("engagement_types").select("is_active").eq("id", input.engagementTypeId).maybeSingle(),
  ]);
  if (client.error || type.error) {
    console.error("referencesError:", client.error?.message ?? type.error?.message);
    return { error: "Unable to check the engagement's client and type.", statusCode: 500 };
  }
  if (!client.data) return { error: "Client not found.", statusCode: 404 };
  if (client.data.archived_at) return { error: ARCHIVED_CLIENT, statusCode: 400 };
  if (!type.data) return { error: "That engagement type does not exist.", statusCode: 400 };
  if (!type.data.is_active) return { error: "That engagement type is no longer in use.", statusCode: 400 };
  if (creating && (client.data.teams as { is_active?: unknown } | null)?.is_active === false) {
    return { error: "That client's team is inactive.", statusCode: 400 };
  }
  return { teamId: String(client.data.team_id) };
}

/** Why this type can't be used by this team, or null. Nothing listed for a
 *  type means every business unit. */
async function typeOfferError(serviceClient: ServiceClient, typeId: string, teamId: string): Promise<string | null> {
  const [links, team] = await Promise.all([
    serviceClient.from("engagement_type_business_units").select("business_unit_id").eq("engagement_type_id", typeId),
    serviceClient.from("teams").select("business_unit_id").eq("id", teamId).maybeSingle(),
  ]);
  if (links.error || team.error) return "Unable to check the engagement type against the team's business unit.";
  const limit = (links.data ?? []).map((l: { business_unit_id: string }) => l.business_unit_id);
  const unitId = typeof team.data?.business_unit_id === "string" ? team.data.business_unit_id : null;
  return isOffered(limit, unitId) ? null : "That engagement type is not offered to that team's business unit.";
}

/** The entities an engagement names are live and on the right side: ours, and
 *  one of this client's. One it already names passes even if since switched
 *  off, so an unrelated edit doesn't trip on it. */
async function entityChoiceError(
  serviceClient: ServiceClient,
  clientId: string,
  fields: { ourEntityId: string; clientEntityId: string },
  current: { our: string | null; theirs: string | null } = { our: null, theirs: null },
): Promise<string | null> {
  if (fields.ourEntityId && fields.ourEntityId !== current.our && !(await isLiveEntityOf(serviceClient, fields.ourEntityId, null))) {
    return "That is not one of our live entities.";
  }
  if (
    fields.clientEntityId && fields.clientEntityId !== current.theirs &&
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
    startDate: text("startDate"),
    endDate: text("endDate"),
    countryCode: text("countryCode").toUpperCase(),
    reference: text("reference"),
    description: text("description"),
    // Who the contract is between; "" means the default.
    ourEntityId: text("ourEntityId"),
    clientEntityId: text("clientEntityId"),
  };
}

async function handleListEngagements(ctx: RecordContext, request: Request, url: URL): Promise<Response> {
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

  // Paged: the whole book can pass PostgREST's 1,000-row cap.
  const { data: engagements, error } = await selectAllRows(() => {
    let query = engagementsFor(
      serviceClient,
      ctx.callerId,
      "id, client_id, name, status, start_date, end_date, country_code, reference, description, created_at, created_by, engagement_type_id, team_id, restricted, on_hold, engagement_types!inner(name), teams!inner(name), clients!inner(archived_at), custom, our_entity_id, client_entity_id, our:legal_entities!engagements_our_entity_id_fkey(registered_name), theirs:legal_entities!engagements_client_entity_id_fkey(registered_name)",
    )
      // Archived engagements are history, never listed.
      .is("archived_at", null);
    // One client's engagements show even when it's archived (browsing it); the
    // whole book leaves an archived client's engagements out.
    if (clientId) query = query.eq("client_id", clientId);
    else query = query.is("clients.archived_at", null);
    if (ctx.ownOnly) query = query.in("team_id", [...ctx.teams.teamIds]);
    if (teamId) query = query.eq("team_id", teamId);
    return query.order("start_date", { ascending: false }).order("id");
  });

  if (error) {
    return internalError(request, error);
  }

  const userIds = new Set<string>();
  for (const e of engagements) {
    if (typeof e.created_by === "string" && e.created_by) userIds.add(e.created_by);
  }
  const displayNameById = await buildDisplayNameMap(serviceClient, userIds);
  const str = (value: unknown) => (typeof value === "string" ? value : "");

  return jsonResponse({
    engagements: engagements.map((e) => ({
      id: str(e.id),
      clientId: str(e.client_id),
      engagementName: str(e.name),
      status: normalizeEngagementStatus(e.status) ?? "prospective",
      startDate: str(e.start_date),
      endDate: str(e.end_date),
      engagementTypeId: str(e.engagement_type_id),
      engagementTypeName: str((e.engagement_types as { name?: unknown } | null)?.name),
      teamId: str(e.team_id),
      teamName: str((e.teams as { name?: unknown } | null)?.name),
      restricted: e.restricted === true,
      onHold: e.on_hold === true,
      // Null: the team's default (ours) and the client's default (theirs).
      ourEntityId: typeof e.our_entity_id === "string" ? e.our_entity_id : null,
      ourEntityName: str((e.our as { registered_name?: unknown } | null)?.registered_name),
      clientEntityId: typeof e.client_entity_id === "string" ? e.client_entity_id : null,
      clientEntityName: str((e.theirs as { registered_name?: unknown } | null)?.registered_name),
      countryCode: str(e.country_code).trim(),
      reference: str(e.reference),
      description: str(e.description),
      // Answers to the engagement form's own fields, by field key.
      custom: e.custom && typeof e.custom === "object" ? e.custom : {},
      createdAtUtc: str(e.created_at),
      createdByDisplayName: typeof e.created_by === "string"
        ? (displayNameById.get(e.created_by) ?? "Unknown")
        : "Unknown",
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
  // Locked to one country, the organisation's is the only one saved.
  fields.countryCode = effectiveCountry(fields.countryCode, await loadOrgLocale(serviceClient));
  const status = normalizeEngagementStatus(payload.status) ?? "prospective";
  if (payload.status !== undefined && normalizeEngagementStatus(payload.status) === null) {
    return jsonResponse({ error: "Invalid engagement status." }, request, 400);
  }

  if (!clientId || !fields.engagementName || !fields.engagementTypeId || !fields.startDate || !fields.endDate) {
    return jsonResponse(
      { error: "clientId, engagementName, engagementTypeId, startDate, and endDate are required." },
      request,
      400,
    );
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
  const offerError = await typeOfferError(serviceClient, fields.engagementTypeId, refs.teamId);
  if (offerError) return jsonResponse({ error: offerError }, request, 400);
  const entityError = await entityChoiceError(serviceClient, clientId, fields);
  if (entityError) return jsonResponse({ error: entityError }, request, 400);
  // Checked even when nothing is sent, since a field may be required.
  let answers;
  try {
    answers = await checkFormAnswers(serviceClient, "engagement", refs.teamId, payload.custom ?? {});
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
      start_date: fields.startDate,
      end_date: fields.endDate,
      country_code: fields.countryCode,
      reference: fields.reference,
      our_entity_id: fields.ourEntityId || null,
      client_entity_id: fields.clientEntityId || null,
      description: fields.description,
      custom: answers.values,
      created_by: callerId,
    })
    .select("id")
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
  // Locked to one country, the organisation's is the only one saved.
  fields.countryCode = effectiveCountry(fields.countryCode, await loadOrgLocale(serviceClient));
  const status = normalizeEngagementStatus(payload.status);

  if (!engagementId || !fields.engagementName || !fields.engagementTypeId || !fields.startDate || !fields.endDate) {
    return jsonResponse(
      { error: "engagementId, engagementName, engagementTypeId, startDate, and endDate are required." },
      request,
      400,
    );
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
  const refs = await referencesError(serviceClient, { clientId: existing.clientId, ...fields }, false);
  if ("error" in refs) return jsonResponse({ error: refs.error }, request, refs.statusCode);
  const { data: chosen } = await serviceClient
    .from("engagements").select("our_entity_id, client_entity_id, engagement_type_id, custom").eq("id", engagementId).maybeSingle();
  // The type it already has stays allowed; a new type is held to the business unit's list.
  if (chosen?.engagement_type_id !== fields.engagementTypeId) {
    const offerError = await typeOfferError(serviceClient, fields.engagementTypeId, existing.teamId);
    if (offerError) return jsonResponse({ error: offerError }, request, 400);
  }
  const entityError = await entityChoiceError(serviceClient, existing.clientId, fields, {
    our: chosen?.our_entity_id ?? null,
    theirs: chosen?.client_entity_id ?? null,
  });
  if (entityError) return jsonResponse({ error: entityError }, request, 400);
  // Not sent, its answers stay as they are, so an older app can still save.
  let custom: Record<string, string> | null = null;
  if (payload.custom !== undefined) {
    let answers;
    try {
      answers = await checkFormAnswers(serviceClient, "engagement", existing.teamId, payload.custom, chosen?.custom);
    } catch (fieldsError) {
      return internalError(request, fieldsError, "read engagement fields");
    }
    if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);
    custom = answers.values;
  }

  const updatePayload: Record<string, unknown> = {
    name: fields.engagementName,
    engagement_type_id: fields.engagementTypeId,
    start_date: fields.startDate,
    end_date: fields.endDate,
    country_code: fields.countryCode,
    reference: fields.reference,
    our_entity_id: fields.ourEntityId || null,
    client_entity_id: fields.clientEntityId || null,
    description: fields.description,
    updated_at: new Date().toISOString(),
    updated_by: ctx.callerId,
  };
  if (status !== null) updatePayload.status = status;
  if (custom) updatePayload.custom = custom;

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
 * stay as they are. For whoever may change it, and its team's admins.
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
  const refusal = engagementArchiveRefusal(ctx.teams, {
    teamId: existing.teamId,
    canEdit: place.canEdit,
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

/**
 * GET ?action=archived: the archived engagements the caller sees (at Own, a
 * team of theirs), newest first, with whether they may bring each back.
 * `clientId` narrows it to one client and `teamId` to one team. An
 * engagement under an archived client is not itself archived, so it is not here.
 */
async function handleArchivedEngagements(ctx: RecordContext, request: Request, url: URL): Promise<Response> {
  const { serviceClient, callerId } = ctx;
  const clientId = url.searchParams.get("clientId") ?? "";
  if (clientId && !isUuid(clientId)) return jsonResponse({ error: "Invalid clientId." }, request, 400);
  const teamId = teamParam(url.searchParams);
  if (teamId === false) return jsonResponse({ error: "Invalid teamId." }, request, 400);
  if (ctx.ownOnly && ctx.teams.teamIds.length === 0) return jsonResponse({ engagements: [] }, request);

  const [engagements, editable, writeLevel] = await Promise.all([
    selectAllRows(() => {
      let query = engagementsFor(serviceClient, callerId, "id, client_id, name, team_id, archived_at, archived_by, teams(name), clients(name, archived_at)")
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
        canRestore: writeLevel > 0 && engagementArchiveRefusal(ctx.teams, {
          teamId,
          canEdit: canEdit.has(String(e.id)),
          archived: true,
          clientArchived,
        }, false) === null,
      };
    }),
  }, request);
}


type MutationRun = (ctx: RecordContext, request: Request, payload: Record<string, unknown>) => Promise<Response>;

// One table binds each mutation to its permission.
const MUTATIONS: Record<string, { permission: AccessAction; run: MutationRun }> = {
  create: { permission: "write", run: handleCreateEngagement },
  update: { permission: "write", run: handleUpdateEngagement },
  delete: { permission: "delete", run: handleDeleteEngagement },
  set_archived: { permission: "write", run: handleSetEngagementArchived },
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

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
  const ctx: RecordContext = {
    serviceClient,
    callerId,
    teams: await callerTeams(serviceClient, callerId),
  };

  /** 403 unless, at Own, the engagement in hand belongs to a team of the caller's. */
  async function denyIfNotOwnEngagement(engagementId: string): Promise<Response | null> {
    if (!ctx.ownOnly) return null;
    const engagement = await getEngagement(ctx.serviceClient, engagementId);
    if ("error" in engagement) return null; // the handler has a better 404
    if (ctx.teams.teamIds.includes(engagement.teamId)) return null;
    return jsonResponse({ error: "That engagement is not one of your teams'." }, request, 403);
  }

  // GET
  if (request.method === "GET") {
    const url = new URL(request.url);
    const action = (url.searchParams.get("action") ?? "").trim().toLowerCase();

    const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Engagements", "read");
    if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
    ctx.ownOnly = perm.level === LEVEL_OWN;

    const namedEngagement = (url.searchParams.get("engagementId") ?? "").trim();
    if (namedEngagement && isUuid(namedEngagement)) {
      const denied = await denyIfNotOwnEngagement(namedEngagement);
      if (denied) return denied;
    }

    if (action === "documents") {
      return sharedListDocuments(ctx, engagementDocumentConfig(ctx), request, url.searchParams.get("engagementId") ?? "");
    }
    if (action === "document_url") {
      if (!(await takeDownloadToken(ctx.serviceClient, ctx.callerId))) {
        return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
      }
      return sharedDocumentUrl(ctx, engagementDocumentConfig(ctx), request, url.searchParams.get("documentId") ?? "");
    }
    if (action === "archived") return handleArchivedEngagements(ctx, request, url);
    // Anything else falls through to the default listing by clientId.
    return handleListEngagements(ctx, request, url);
  }

  // Mutations
  let payload: Record<string, unknown> = {};
  try {
    payload = await request.json();
  } catch {
    payload = {};
  }

  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
  // One rate-limit token per mutating request; a bulk upload takes its from a bucket of its own.
  const allowed = BULK_ACTIONS.includes(action)
    ? await takeBulkToken(ctx.serviceClient, ctx.callerId)
    : await takeRateLimitToken(ctx.serviceClient, `engagement:${ctx.callerId}`, 40, 0.5);
  if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);

  const mutation = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
  if (!mutation) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
  // The access role first; the team rules run inside the handlers, on top of it.
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Engagements", mutation.permission);
  if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
  ctx.ownOnly = perm.level === LEVEL_OWN;

  const namedEngagement = typeof payload.engagementId === "string" ? payload.engagementId : "";
  if (namedEngagement && isUuid(namedEngagement)) {
    const denied = await denyIfNotOwnEngagement(namedEngagement);
    if (denied) return denied;
  }

  return mutation.run(ctx, request, payload);
  }));
