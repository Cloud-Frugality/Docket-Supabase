import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { parseTemplateFolders } from "../_shared/folder-templates.ts";
import { type TeamContext } from "./context.ts";

// Folder templates: the folders new clients and engagements start with.

// The folders new clients and engagements start with, for Settings.
export async function readFolderTemplates(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient, globalAdmin } = ctx;
  if (!globalAdmin) return jsonResponse({ error: "Only a global admin can read the folder templates." }, request, 403);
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
const TEMPLATES_ONLY = "Only a global admin can change the folder templates.";
export const saveFolderTemplate = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload, history } = ctx;
  if (!globalAdmin) return jsonResponse({ error: TEMPLATES_ONLY }, request, 403);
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
  const { request, serviceClient, globalAdmin, payload, history } = ctx;
  if (!globalAdmin) return jsonResponse({ error: TEMPLATES_ONLY }, request, 403);
  if (!isUuid(payload.templateId)) return jsonResponse({ error: "Invalid template id." }, request, 400);
  const { error } = await serviceClient.from("folder_templates").delete().eq("id", payload.templateId);
  if (error) return internalError(request, error, "folder template delete");
  await history({ action: "setting_deleted", targetKind: "folder_template", targetId: payload.templateId });
  return jsonResponse({ message: "Template deleted." }, request);
};
