import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { parseTemplateFolders } from "../_shared/folder-templates.ts";
import { EVERYWHERE_BATCH, engagementsTaking, missingFolderRows } from "../_shared/folder-template-everywhere.ts";
import { loadOrgLocale, switchedOffError } from "../_shared/organisation-locale.ts";
import { NOT_YOURS, SETTING, mayManage, type TeamContext } from "./context.ts";

// Folder templates: the folders new clients and engagements start with.

// The folders new clients and engagements start with, for Settings.
export async function readFolderTemplates(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient } = ctx;
  if (!(await mayManage(ctx, SETTING.templates, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const { data, error } = await selectAllRows(() =>
    serviceClient.from("folder_templates").select("id, kind, team_id, engagement_type_id, folders").order("id")
  );
  if (error) return internalError(request, error, "folder templates");
  return jsonResponse({
    templates: data.map((t) => ({
      id: t.id,
      kind: t.kind,
      teamId: t.team_id ?? null,
      engagementTypeId: t.engagement_type_id ?? null,
      folders: Array.isArray(t.folders) ? t.folders : [],
    })),
  }, request);
}

// One template for each thing it can be for: clients, or engagements of a
// team, a type, both or neither. What it is for is fixed once it is made.
export const saveFolderTemplate = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.templates, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const parsed = parseTemplateFolders(payload.folders);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  const stamp = { folders: parsed.folders, updated_by: callerId, updated_at: new Date().toISOString() };
  if (payload.templateId !== undefined && payload.templateId !== null) {
    if (!isUuid(payload.templateId)) return jsonResponse({ error: "Invalid template id." }, request, 400);
    const { data, error } = await serviceClient.from("folder_templates").update(stamp).eq("id", payload.templateId).select("id").maybeSingle();
    if (error) return internalError(request, error, "folder template update");
    if (!data) return jsonResponse({ error: "Template not found." }, request, 404);
    await history({ action: "setting_saved", targetKind: "folder_template", targetId: data.id });
    return jsonResponse({ message: "Template saved.", id: data.id }, request);
  }
  const kind = payload.kind;
  if (kind !== "client" && kind !== "engagement") return jsonResponse({ error: "A template is for clients or for engagements." }, request, 400);
  const optionalId = (value: unknown) => (value === undefined || value === null || value === "" ? null : value);
  const teamId = optionalId(payload.teamId);
  const engagementTypeId = optionalId(payload.engagementTypeId);
  if ((teamId !== null && !isUuid(teamId)) || (engagementTypeId !== null && !isUuid(engagementTypeId))) {
    return jsonResponse({ error: "Invalid team or engagement type." }, request, 400);
  }
  if (kind === "client" && (teamId || engagementTypeId)) {
    return jsonResponse({ error: "A client template has no team or engagement type." }, request, 400);
  }
  const { data, error } = await serviceClient
    .from("folder_templates")
    .insert({ kind, team_id: teamId, engagement_type_id: engagementTypeId, ...stamp })
    .select("id")
    .single();
  if (error) {
    if (isUniqueViolation(error)) return jsonResponse({ error: "There is already a template for that. Change that one instead." }, request, 409);
    if (error.code === "23503") return jsonResponse({ error: "That team or engagement type no longer exists." }, request, 400);
    return internalError(request, error, "folder template insert");
  }
  await history({ action: "setting_saved", targetKind: "folder_template", targetId: data.id, teamId, detail: { kind, engagementTypeId } });
  return jsonResponse({ message: "Template saved.", id: data.id }, request);
};

export const deleteFolderTemplate = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.templates, "delete"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  if (!isUuid(payload.templateId)) return jsonResponse({ error: "Invalid template id." }, request, 400);
  const { error } = await serviceClient.from("folder_templates").delete().eq("id", payload.templateId);
  if (error) return internalError(request, error, "folder template delete");
  await history({ action: "setting_deleted", targetKind: "folder_template", targetId: payload.templateId });
  return jsonResponse({ message: "Template deleted." }, request);
};

// A template only shapes what is made after it. This gives its folders to the
// clients or engagements already there, a batch a call: the app sends `next`
// back as `after` until it is null. A dry run counts and writes nothing.
export const applyTemplateEverywhere = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.templates, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  if (!isUuid(payload.templateId)) return jsonResponse({ error: "Invalid template id." }, request, 400);
  const after = payload.after === undefined || payload.after === null || payload.after === "" ? null : payload.after;
  if (after !== null && !isUuid(after)) return jsonResponse({ error: "Invalid place to carry on from." }, request, 400);
  const dryRun = payload.dryRun === true;

  const { data: all, error: templatesError } = await selectAllRows(() =>
    serviceClient.from("folder_templates").select("id, kind, team_id, engagement_type_id, folders").order("id")
  );
  if (templatesError) return internalError(request, templatesError, "folder templates");
  const templates = all.map((t) => ({
    id: String(t.id),
    kind: t.kind === "client" ? "client" as const : "engagement" as const,
    teamId: typeof t.team_id === "string" ? t.team_id : null,
    engagementTypeId: typeof t.engagement_type_id === "string" ? t.engagement_type_id : null,
    folders: Array.isArray(t.folders) ? (t.folders as string[]) : [],
  }));
  const template = templates.find((t) => t.id === payload.templateId);
  if (!template) return jsonResponse({ error: "Template not found." }, request, 404);
  const kind = template.kind;
  const off = switchedOffError(await loadOrgLocale(serviceClient), { client: kind === "client", engagement: kind === "engagement", folder: true });
  if (off) return jsonResponse({ error: off }, request, 400);

  // The next records by id. Archived ones are left as they are, and so are
  // the engagements of an archived client.
  let page = kind === "client"
    ? serviceClient.from("clients").select("id").is("archived_at", null)
    : serviceClient.from("engagements").select("id, team_id, engagement_type_id, clients!inner(archived_at)").is("archived_at", null).is("clients.archived_at", null);
  // A template for one team or type can only be the closest for its own.
  if (template.teamId) page = page.eq("team_id", template.teamId);
  if (template.engagementTypeId) page = page.eq("engagement_type_id", template.engagementTypeId);
  if (after !== null) page = page.gt("id", after);
  const { data: found, error: pageError } = await page.order("id").limit(EVERYWHERE_BATCH);
  if (pageError) return internalError(request, pageError, "template records");
  const records = ((found ?? []) as Record<string, unknown>[]).map((r) => ({
    id: String(r.id),
    teamId: typeof r.team_id === "string" ? r.team_id : null,
    engagementTypeId: typeof r.engagement_type_id === "string" ? r.engagement_type_id : null,
  }));
  const next = records.length === EVERYWHERE_BATCH ? records[records.length - 1].id : null;
  // A closer template keeps its engagements, as it does for a new one.
  const ids = (kind === "client" ? records : engagementsTaking(template, templates.filter((t) => t.kind === "engagement"), records)).map((r) => r.id);

  const owner = kind === "client" ? "client_id" : "engagement_id";
  const existing = await selectForIds(ids, (chunk) =>
    serviceClient.from("document_folders").select(`id, parent_id, name, ${owner}`).in(owner, chunk).order("id")
  );
  if (existing.error) return internalError(request, existing.error, "template folders");
  const rows = missingFolderRows(
    template.folders,
    ids,
    existing.data.map((f) => ({
      recordId: String(f[owner]),
      id: String(f.id),
      parentId: typeof f.parent_id === "string" ? f.parent_id : null,
      name: String(f.name),
    })),
    () => crypto.randomUUID(),
  );
  const counts = { records: new Set(rows.map((r) => r.recordId)).size, folders: rows.length, next };
  if (dryRun || rows.length === 0) return jsonResponse(counts, request);

  // A record's parents come before the folders inside them, so the rows can go in pieces.
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await serviceClient.from("document_folders").insert(
      rows.slice(i, i + 500).map((row) => ({ id: row.id, parent_id: row.parentId, name: row.name, [owner]: row.recordId, created_by: callerId })),
    );
    // Someone made one of these folders just now. What is left is added by sending it again.
    if (isUniqueViolation(error)) return jsonResponse({ error: "Folders were added while this ran. Try again." }, request, 409);
    if (error) return internalError(request, error, "template folders insert");
  }
  await history({
    action: "setting_saved",
    targetKind: "folder_template",
    targetId: template.id,
    teamId: template.teamId,
    detail: { addedTo: kind === "client" ? "clients" : "engagements", records: counts.records, folders: counts.folders },
  });
  return jsonResponse(counts, request);
};
