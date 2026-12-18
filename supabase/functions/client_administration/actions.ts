import { internalError, jsonResponse } from "../_shared/http.ts";
import type { ServiceClient } from "../_shared/service-client.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { isDisplayName, isUuid, MAX_NAME, overMaxLength } from "../_shared/validation.ts";
import { callerLevel, type AccessAction } from "../_shared/permissions.ts";
import {
  ARCHIVED_CLIENT,
  clientCreateError,
  duplicateNameError,
  restoresClient,
} from "../_shared/engagement-rules.ts";
import { clientsFor, placesFor } from "../_shared/document-access-load.ts";
import { clientDocumentConfig, clientRefusal, type RecordContext } from "../_shared/record-documents.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { saveEntity } from "../_shared/legal-entities.ts";
import { applyFolderTemplate } from "../_shared/folder-template-apply.ts";
import { logAdminEvent } from "../_shared/admin-events.ts";
import { clientToDelete, logClientDeleted, removeStored } from "../_shared/client-delete.ts";
import { audited } from "../_shared/audit-guard.ts";
import { BIG_DELETE_VERSIONS } from "../_shared/jobs.ts";
import { queueJob } from "../_shared/job-store.ts";
import { checkFormAnswers, loadLayout } from "../_shared/form-field-sets.ts";
import { shownStandard, standardColumns, standardFromRow, standardToRow } from "../_shared/form-fields.ts";
import {
  handleDeleteDocument,
  handleDocumentUploadUrl,
  handleDocumentUploadUrls,
  handlePurgeDocument,
  handleRegisterDocument,
  handleRegisterDocuments,
  handleRestoreDocument,
  handleUpdateDocument,
} from "../_shared/document-handlers.ts";

// Clients: every handler, apart from the entry (index.ts), so the mcp function can run one as the person,
// as the function does.
// Each client is a team's, and is seen by the rule in SQL (clients_for and
// places_for): its team, global admins, and anyone added to or shared it. On
// top of the access role, a client is made by a member of its team, changed
// by whoever has Can edit on it, and deleted only by a global admin; everyone
// else archives. An archived client leaves the lists but its documents stay.

/**
 * The clients the caller sees, with their engagement counts, archived ones
 * included and flagged (the panel hides them unless asked). `createdBy`
 * narrows it at Own level, `teamId` to one team. Paged, because an unranged
 * read stops at 1,000.
 */
async function buildSnapshot(serviceClient: ServiceClient, callerId: string, createdBy: string | null, teamId: string | null) {
  const CLIENT_COLUMNS =
    `id, code, name, ${standardColumns("client")}, archived_at, created_at, created_by, updated_at, updated_by, team_id, restricted, on_hold, custom, teams(name)`;
  const [{ data: clients, error: clientError }, layout] = await Promise.all([
    selectAllRows(() => {
      let query = clientsFor(serviceClient, callerId, CLIENT_COLUMNS);
      if (createdBy) query = query.eq("created_by", createdBy);
      if (teamId) query = query.eq("team_id", teamId);
      return query.order("name", { ascending: true }).order("id");
    }),
    // It says which standard fields are on the client form.
    loadLayout(serviceClient, "client").catch(() => null),
  ]);

  if (clientError || !layout) {
    return { ok: false as const, error: "Unable to load clients." };
  }
  const names = await buildDisplayNameMap(serviceClient, clients.flatMap((c) => [c.created_by, c.updated_by]).filter((id): id is string => typeof id === "string"));
  const by = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);

  // Engagement counts were once sent too. The app doesn't read them, and they cost a read of every
  // engagement of the team on each load, so they are no longer built.
  const str = (value: unknown) => (typeof value === "string" ? value : "");
  return {
    ok: true as const,
    clients: clients.map((client) => ({
      id: str(client.id),
      // The ID Docket gave it, which never changes.
      code: str(client.code),
      clientName: str(client.name),
      // Answers to the standard fields on the client form, by field id.
      standard: shownStandard("client", layout, standardFromRow("client", client)),
      teamId: str(client.team_id),
      teamName: str((client.teams as { name?: unknown } | null)?.name),
      restricted: client.restricted === true,
      onHold: client.on_hold === true,
      // Answers to the client form's own fields, by field key.
      custom: client.custom && typeof client.custom === "object" ? client.custom : {},
      isArchived: client.archived_at !== null && client.archived_at !== undefined,
      createdAtUtc: str(client.created_at),
      createdByDisplayName: by(client.created_by),
      // One never changed was last modified when it was made.
      modifiedAtUtc: str(client.updated_at ?? client.created_at),
      modifiedByDisplayName: by(client.updated_by ?? client.created_by),
    })),
  };
}

export async function handleGetSnapshot(ctx: RecordContext, request: Request, teamId: string | null): Promise<Response> {
  const snapshot = await buildSnapshot(ctx.serviceClient, ctx.callerId, ctx.ownOnly ? ctx.callerId : null, teamId);
  if (!snapshot.ok) {
    return jsonResponse({ error: snapshot.error }, request, 500);
  }
  return jsonResponse({ clients: snapshot.clients }, request);
}

/** The client's name as sent, trimmed, and why it can't be saved, or null. */
function nameFrom(payload: Record<string, unknown>): { clientName: string; error: string | null } {
  const clientName = typeof payload.clientName === "string" ? payload.clientName.trim() : "";
  const error = !clientName ? "clientName is required."
    : !isDisplayName(clientName) ? "clientName must contain at least one letter or number."
    : overMaxLength(clientName, MAX_NAME) ? "clientName is too long."
    : null;
  return { clientName, error };
}

async function handleCreateClient(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const teamId = typeof payload.teamId === "string" ? payload.teamId.trim() : "";
  if (!isUuid(teamId)) return jsonResponse({ error: "Pick the team the client belongs to." }, request, 400);
  const teamError = clientCreateError(ctx.teams, teamId);
  if (teamError) return jsonResponse({ error: teamError }, request, 403);
  const { clientName, error: inputError } = nameFrom(payload);
  if (inputError) return jsonResponse({ error: inputError }, request, 400);

  const [{ data: org, error: orgError }, { data: team, error: teamReadError }] = await Promise.all([
    ctx.serviceClient.from("organisations").select("id").order("created_at").limit(1).single(),
    ctx.serviceClient.from("teams").select("is_active").eq("id", teamId).maybeSingle(),
  ]);
  if (orgError ?? teamReadError) return internalError(request, orgError ?? teamReadError, "organisation");
  if (!team) return jsonResponse({ error: "That team does not exist." }, request, 400);
  if (team.is_active === false) return jsonResponse({ error: "That team is inactive. Pick an active team." }, request, 400);
  // Checked even when nothing is sent, since a field may be required.
  let answers;
  try {
    answers = await checkFormAnswers(ctx.serviceClient, "client", teamId, { name: clientName }, { standard: payload.standard ?? {}, custom: payload.custom ?? {} });
  } catch (fieldsError) {
    return internalError(request, fieldsError, "read client fields");
  }
  if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);
  const standard = answers.standard ?? {};

  const { data: clientInsert, error: clientInsertError } = await ctx.serviceClient
    .from("clients")
    .insert({
      organisation_id: org.id,
      name: clientName,
      ...standardToRow("client", standard),
      custom: answers.custom ?? {},
      created_by: ctx.callerId,
      team_id: teamId,
    })
    .select("id, code")
    .single();

  const duplicate = duplicateNameError(clientInsertError);
  if (duplicate) return jsonResponse({ error: duplicate }, request, 409);
  if (clientInsertError || !clientInsert?.id) {
    return internalError(request, clientInsertError);
  }

  // Every client gets a default legal entity, named after it to start with, so
  // documents always have a registered name. If that fails the client is
  // removed rather than left half made.
  const entity = await saveEntity(ctx.serviceClient, String(clientInsert.id), {
    registeredName: clientName,
    countryCode: standard.country ?? "",
  }, ctx.callerId);
  if (entity.status !== 200) {
    await ctx.serviceClient.from("clients").delete().eq("id", clientInsert.id);
    return jsonResponse({ error: "Unable to create the client's legal entity." }, request, 500);
  }

  await applyFolderTemplate(ctx.serviceClient, "client", String(clientInsert.id), ctx.callerId);

  // Return the id: a caller that opened this drawer to fill a picker needs to
  // know which client was made.
  return jsonResponse(
    { message: "Client created.", id: typeof clientInsert.id === "string" ? clientInsert.id : null, code: clientInsert.code },
    request,
  );
}

// Archive, or bring back: an archived client leaves every list and its
// engagements with it, but nothing is deleted and its documents stay.
async function handleSetClientArchived(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const clientId = typeof payload.clientId === "string" ? payload.clientId.trim() : "";
  if (!isUuid(clientId)) return jsonResponse({ error: "Invalid clientId." }, request, 400);
  const refused = await clientRefusal(ctx, clientId, "write");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const archived = payload.archived === true;

  // Its files, their holds and retention are left as they are.
  const { data, error } = await ctx.serviceClient
    .from("clients")
    .update(archived
      ? { archived_at: new Date().toISOString(), archived_by: ctx.callerId }
      : { archived_at: null, archived_by: null })
    .eq("id", clientId)
    .select("id, name, team_id");
  if (error) return internalError(request, error);
  if ((data ?? []).length === 0) return jsonResponse({ error: "Client not found." }, request, 404);
  await logAdminEvent(ctx.serviceClient, {
    actor: ctx.callerId,
    action: archived ? "client_archived" : "client_restored",
    targetKind: "client",
    targetId: clientId,
    teamId: typeof data[0].team_id === "string" ? data[0].team_id : null,
    detail: { name: data[0].name },
  });
  return jsonResponse({ message: archived ? "Client archived." : "Client restored." }, request);
}

/**
 * GET ?action=archived: the archived clients the caller sees (at Own, ones
 * they created), newest first, with whether they may bring each back.
 * `teamId` narrows it to one team.
 */
export async function handleArchivedClients(ctx: RecordContext, request: Request, teamId: string | null): Promise<Response> {
  const { serviceClient, callerId } = ctx;
  const [clients, editable, writeLevel] = await Promise.all([
    selectAllRows(() => {
      let query = clientsFor(serviceClient, callerId, "id, code, name, team_id, archived_at, archived_by, created_by, teams(name)").not("archived_at", "is", null);
      if (ctx.ownOnly) query = query.eq("created_by", callerId);
      if (teamId) query = query.eq("team_id", teamId);
      return query.order("archived_at", { ascending: false }).order("id");
    }),
    selectAllRows(() => placesFor(serviceClient, callerId).eq("kind", "client").eq("can_edit", true).order("id")),
    callerLevel(serviceClient, callerId, "Clients", "write"),
  ]);
  if (clients.error ?? editable.error) return internalError(request, clients.error ?? editable.error, "archived clients");
  const canEdit = new Set(editable.data.map((p) => String(p.id)));
  const names = await buildDisplayNameMap(serviceClient, clients.data.map((c) => c.archived_by).filter((id): id is string => typeof id === "string"));
  return jsonResponse({
    clients: clients.data.map((c) => ({
      id: String(c.id),
      code: String(c.code ?? ""),
      clientName: String(c.name ?? ""),
      teamId: String(c.team_id ?? ""),
      teamName: String((c.teams as { name?: unknown } | null)?.name ?? ""),
      archivedAtUtc: c.archived_at,
      archivedByDisplayName: typeof c.archived_by === "string" ? (names.get(c.archived_by) ?? "Unknown") : null,
      // Bringing it back is set_archived, for whoever may change it.
      canRestore: restoresClient(canEdit.has(String(c.id)), writeLevel, c.created_by === callerId),
    })),
  }, request);
}

async function handleUpdateClient(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const clientId = typeof payload.clientId === "string" ? payload.clientId.trim() : "";
  if (!isUuid(clientId)) return jsonResponse({ error: "Invalid clientId." }, request, 400);
  const refused = await clientRefusal(ctx, clientId, "write");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const { clientName, error: inputError } = nameFrom(payload);
  if (inputError) return jsonResponse({ error: inputError }, request, 400);

  const { data: existing, error: readError } = await ctx.serviceClient
    .from("clients").select(`archived_at, team_id, custom, ${standardColumns("client")}`).eq("id", clientId).maybeSingle();
  if (readError) return internalError(request, readError);
  if (!existing) return jsonResponse({ error: "Client not found." }, request, 404);
  if (existing.archived_at) return jsonResponse({ error: ARCHIVED_CLIENT }, request, 400);
  // Not sent, the standard answers or the extra ones stay as they are.
  let answers;
  try {
    answers = await checkFormAnswers(ctx.serviceClient, "client", String(existing.team_id), { name: clientName },
      { standard: payload.standard, custom: payload.custom }, { standard: standardFromRow("client", existing), custom: existing.custom }, clientId);
  } catch (fieldsError) {
    return internalError(request, fieldsError, "read client fields");
  }
  if (!answers.ok) return jsonResponse({ error: answers.error }, request, 400);

  const { error } = await ctx.serviceClient.from("clients").update({
    name: clientName,
    ...(answers.standard ? standardToRow("client", answers.standard) : {}),
    ...(answers.custom ? { custom: answers.custom } : {}),
    updated_at: new Date().toISOString(),
    updated_by: ctx.callerId,
  }).eq("id", clientId);

  // Renaming onto another client's name in the team hits the same unique index.
  const duplicate = duplicateNameError(error);
  if (duplicate) return jsonResponse({ error: duplicate }, request, 409);
  if (error) {
    return internalError(request, error);
  }
  return jsonResponse({ message: "Client updated." }, request);
}

// Deleting outright is for global admins only; everyone else archives. Its
// engagements and every file under it go with it. A client with a great many
// files is deleted by a background job, and the answer carries its jobId.
async function handleDeleteClient(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const clientId = typeof payload.clientId === "string" ? payload.clientId.trim() : "";
  if (!isUuid(clientId)) {
    return jsonResponse({ error: "Invalid clientId." }, request, 400);
  }
  let client;
  try {
    client = await clientToDelete(ctx.serviceClient, ctx.teams, clientId);
  } catch (readError) {
    return internalError(request, readError, "read client");
  }
  if ("error" in client) return jsonResponse({ error: client.error }, request, client.status);
  const deleting = { actor: ctx.callerId, kind: "client", targetId: clientId, targetName: client.name, teamId: client.teamId, clientId };

  if (client.versions > BIG_DELETE_VERSIONS) {
    try {
      // Asked twice, it is still one job.
      const { data: waiting, error: waitingError } = await ctx.serviceClient
        .from("jobs").select("id").eq("kind", "delete_client").eq("payload->>clientId", clientId).in("state", ["queued", "running"]).limit(1);
      if (waitingError) throw waitingError;
      let jobId = waiting?.[0]?.id;
      if (!jobId) {
        // The delete is in the audit log before it starts; client_deleted follows when the job has finished.
        const started = { ...deleting, action: "client_delete_started" as const, detail: `${client.versions} file versions, in the background` };
        const failed = await audited(ctx.serviceClient, request, started, async () => {
          jobId = await queueJob(ctx.serviceClient, {
            kind: "delete_client",
            teamId: client.teamId,
            createdBy: ctx.callerId,
            payload: { clientId, name: client.name },
            total: client.versions,
          });
          return null;
        });
        if (failed) return failed;
      }
      return jsonResponse({ message: "This client is being deleted in the background.", jobId }, request);
    } catch (queueError) {
      return internalError(request, queueError, "queue client delete");
    }
  }

  // The rows cascade with the client but the storage objects don't, so their
  // paths are read first. Every version of every file under the client, its
  // engagements' included: a file's client is always set.
  const documents = await selectAllRows(() =>
    ctx.serviceClient.from("file_versions").select("id, storage_path, files!inner(client_id, engagement_id)")
      .eq("files.client_id", clientId).order("id")
  );
  if (documents.error) return internalError(request, documents.error, "read client files");

  // A delete is in the audit log before it happens.
  const failed = await audited(ctx.serviceClient, request, { ...deleting, action: "client_deleted" as const, detail: `files: ${documents.data.length}` }, async () => {
    const { error } = await ctx.serviceClient.from("clients").delete().eq("id", clientId);
    return error ? internalError(request, error) : null;
  });
  if (failed) return failed;
  // A client's own files are in one bucket, its engagements' in another.
  const onEngagement = (d: Record<string, unknown>) => typeof (d.files as Record<string, unknown> | null)?.engagement_id === "string";
  await removeStored(ctx.serviceClient, "client-documents", documents.data.filter((d) => !onEngagement(d)).map((d) => String(d.storage_path)));
  await removeStored(ctx.serviceClient, "engagement-documents", documents.data.filter(onEngagement).map((d) => String(d.storage_path)));
  await logClientDeleted(ctx.serviceClient, ctx.callerId, clientId, client, documents.data.length, true);

  return jsonResponse({ message: "Client deleted." }, request);
}

// A client's legal entities: the companies in its group a contract or invoice
// can be with. Changing them is changing the client, so they need what an
// update needs, and an archived client's stay as they were.
async function handleSaveEntity(
  ctx: RecordContext,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const clientId = typeof payload.clientId === "string" ? payload.clientId.trim() : "";
  if (!isUuid(clientId)) return jsonResponse({ error: "Invalid clientId." }, request, 400);
  const refused = await clientRefusal(ctx, clientId, "write");
  if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
  const { data: client, error } = await ctx.serviceClient.from("clients").select("archived_at").eq("id", clientId).maybeSingle();
  if (error) return internalError(request, error);
  if (!client) return jsonResponse({ error: "Client not found." }, request, 404);
  if (client.archived_at) return jsonResponse({ error: ARCHIVED_CLIENT }, request, 400);
  const result = await saveEntity(ctx.serviceClient, clientId, payload, ctx.callerId);
  return jsonResponse(result.body, request, result.status);
}

// One table binds each mutation to its permission.
// Every mutation here touches the Clients entity.
export const MUTATIONS: Record<string, {
  permission: AccessAction;
  run: (ctx: RecordContext, request: Request, payload: Record<string, unknown>) => Promise<Response>;
}> = {
  create:       { permission: "write",  run: handleCreateClient },
  set_archived: { permission: "write",  run: handleSetClientArchived },
  update:       { permission: "write",  run: handleUpdateClient },
  delete:       { permission: "delete", run: handleDeleteClient },
  save_entity:  { permission: "write",  run: handleSaveEntity },
  document_upload_url: {
    permission: "write",
    run: (ctx, request, payload) =>
      handleDocumentUploadUrl(ctx, clientDocumentConfig(ctx), request, { ...payload, entityId: payload.clientId }),
  },
  register_document: {
    permission: "write",
    run: (ctx, request, payload) =>
      handleRegisterDocument(ctx, clientDocumentConfig(ctx), request, { ...payload, entityId: payload.clientId }),
  },
  // The same two steps for up to 100 files in one request each.
  document_upload_urls: {
    permission: "write",
    run: (ctx, request, payload) =>
      handleDocumentUploadUrls(ctx, clientDocumentConfig(ctx), request, { ...payload, entityId: payload.clientId }),
  },
  register_documents: {
    permission: "write",
    run: (ctx, request, payload) =>
      handleRegisterDocuments(ctx, clientDocumentConfig(ctx), request, { ...payload, entityId: payload.clientId }),
  },
  // Removing, restoring and erasing a file only need read on the record (editing
  // details still needs write, like uploading). The shared handler decides who
  // may (document-rules.ts), so an uploader without delete on the record and a
  // Documents manager without write on it can both get through.
  delete_document: {
    permission: "read",
    run: (ctx, request, payload) => handleDeleteDocument(ctx, clientDocumentConfig(ctx), request, payload),
  },
  update_document: {
    permission: "write",
    run: (ctx, request, payload) => handleUpdateDocument(ctx, clientDocumentConfig(ctx), request, payload),
  },
  restore_document: {
    permission: "read",
    run: (ctx, request, payload) => handleRestoreDocument(ctx, clientDocumentConfig(ctx), request, payload),
  },
  purge_document: {
    permission: "read",
    run: (ctx, request, payload) => handlePurgeDocument(ctx, clientDocumentConfig(ctx), request, payload),
  },
};
