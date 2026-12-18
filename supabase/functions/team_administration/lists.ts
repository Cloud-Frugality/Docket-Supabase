import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { engagementsFor } from "../_shared/document-access-load.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { cleanTeamDetails } from "../_shared/team-rules.ts";
import { NOT_YOURS, SETTING, mayManage, type TeamContext, theOrganisation } from "./context.ts";

// The list global admins keep: engagement types.

// Engagement types: every signed-in user reads them (the engagement and
// forms offer them), with how many of the engagements they see use each.
export async function readEngagementTypes(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const { data: types, error: typeErr } = await selectAllRows(() =>
    serviceClient.from("engagement_types").select("id, name, sort_order, is_active").order("sort_order").order("id")
  );
  if (typeErr) return internalError(request, typeErr, "engagement types");
  // Counted over the engagements the caller sees.
  const { data: uses, error: useErr } = await selectAllRows(() =>
    engagementsFor(serviceClient, callerId, "id, engagement_type_id").is("archived_at", null).order("id")
  );
  if (useErr) return internalError(request, useErr, "engagement type use");
  const counts = new Map<string, number>();
  for (const u of uses) counts.set(String(u.engagement_type_id), (counts.get(String(u.engagement_type_id)) ?? 0) + 1);
  return jsonResponse({
    types: types.map((t) => ({
      id: t.id,
      name: t.name,
      sortOrder: t.sort_order,
      isActive: t.is_active,
      engagementCount: counts.get(String(t.id)) ?? 0,
    })),
  }, request);
}

// Engagement types: global admins keep the list. A type in use is switched off
// rather than deleted, so no engagement loses its type.
const typeDetails = (ctx: TeamContext) => {
  const { payload } = ctx;
  const details = cleanTeamDetails(payload.name, "", "engagement type");
  if ("error" in details) return details;
  const sortOrder = payload.sortOrder === undefined ? undefined : Number(payload.sortOrder);
  if (sortOrder !== undefined && (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 10000)) {
    return { error: "sortOrder must be a whole number from 0 to 10000." };
  }
  return { ...details, sortOrder };
};

export const createEngagementType = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, history } = ctx;
  if (!(await mayManage(ctx, SETTING.lists, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const details = typeDetails(ctx);
  if ("error" in details) return jsonResponse({ error: details.error }, request, 400);
  const { data: org, error: orgErr } = await theOrganisation(serviceClient);
  if (orgErr) return internalError(request, orgErr, "organisation");
  const { data: last } = await serviceClient
    .from("engagement_types").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
  const { data, error } = await serviceClient
    .from("engagement_types")
    .insert({
      organisation_id: org.id,
      name: details.name,
      sort_order: details.sortOrder ?? (Number(last?.sort_order ?? 0) + 1),
      created_by: callerId,
    })
    .select("id")
    .single();
  if (error) {
    if (isUniqueViolation(error)) return jsonResponse({ error: "An engagement type with that name already exists." }, request, 409);
    return internalError(request, error, "engagement type insert");
  }
  await history({ action: "setting_saved", targetKind: "engagement_type", targetId: data.id, detail: { name: details.name } });
  return jsonResponse({ message: "Engagement type created.", id: data.id }, request);
};

export const updateEngagementType = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.lists, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const typeId = typeof payload.typeId === "string" ? payload.typeId : "";
  if (!isUuid(typeId)) return jsonResponse({ error: "A valid engagement type id is required." }, request, 400);
  const details = typeDetails(ctx);
  if ("error" in details) return jsonResponse({ error: details.error }, request, 400);
  const update: Record<string, unknown> = {
    name: details.name,
    updated_at: new Date().toISOString(),
    updated_by: callerId,
  };
  // Not sent, it stays as it is: a rename must not switch a type back on.
  if ("isActive" in payload) update.is_active = payload.isActive !== false;
  if (details.sortOrder !== undefined) update.sort_order = details.sortOrder;
  const { data, error } = await serviceClient.from("engagement_types").update(update).eq("id", typeId).select("id");
  if (error) {
    if (isUniqueViolation(error)) return jsonResponse({ error: "An engagement type with that name already exists." }, request, 409);
    return internalError(request, error, "engagement type update");
  }
  if ((data ?? []).length === 0) return jsonResponse({ error: "Engagement type not found." }, request, 404);
  await history({
    action: "setting_saved",
    targetKind: "engagement_type",
    targetId: typeId,
    detail: { name: details.name, ...("isActive" in payload ? { isActive: payload.isActive !== false } : {}) },
  });
  return jsonResponse({ message: "Engagement type updated." }, request);
};

// Deleting works only on an entry nothing uses: the database refuses the
// rest, and those are switched off instead.
const deleteListEntry = async (ctx: TeamContext, table: "engagement_types", id: unknown, noun: string): Promise<Response> => {
  const { request, serviceClient, history } = ctx;
  if (!(await mayManage(ctx, SETTING.lists, "delete"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  if (!isUuid(id)) return jsonResponse({ error: `A valid ${noun} id is required.` }, request, 400);
  const { data, error } = await serviceClient.from(table).delete().eq("id", id).select("id, name");
  if (error) {
    if (error.code === "23503") return jsonResponse({ error: `This ${noun} is in use. Switch it off instead.` }, request, 409);
    return internalError(request, error, `${noun} delete`);
  }
  if ((data ?? []).length === 0) return jsonResponse({ error: "Not found." }, request, 404);
  await history({ action: "setting_deleted", targetKind: noun.replace(" ", "_"), targetId: id, detail: { name: data[0].name } });
  return jsonResponse({ message: "Deleted." }, request);
};
export const deleteEngagementType = (ctx: TeamContext) => deleteListEntry(ctx, "engagement_types", ctx.payload.typeId, "engagement type");
