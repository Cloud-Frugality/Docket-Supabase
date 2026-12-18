import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { LEVEL_OWN, callerLevel } from "../_shared/permissions.ts";
import { placeFor, teamParam } from "../_shared/document-access-load.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { idList } from "../_shared/list-links.ts";
import { parseCategoryFields, shapeChange, showWhenRefusal, storedFields } from "../_shared/document-fields.ts";
import { allowedDocumentTypes } from "../_shared/document-categories.ts";
import { parseOrganisationFields } from "../_shared/form-fields.ts";
import { parseRetentionYears } from "../_shared/file-approval.ts";
import { cleanTeamDetails } from "../_shared/team-rules.ts";
import { NOT_YOURS, SETTING, mayManage, type TeamContext } from "./context.ts";
import { teamKeys } from "./form-fields.ts";

// Document categories, and the types a file on one record may be.

// Document categories: every signed-in user reads them (the file forms
// offer them), with how many files of each the caller can see: none
// without Documents read, and at Own only what Own shows them. `teamId`
// narrows the counts to one team.
export async function readCategories(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const teamId = teamParam(url.searchParams);
  if (teamId === false) return jsonResponse({ error: "Invalid teamId." }, request, 400);
  const { data: categories, error } = await selectAllRows(() =>
    serviceClient.from("document_categories").select("id, name, code, sort_order, is_active, is_binding, retention_years, fields").order("sort_order").order("id")
  );
  if (error) return internalError(request, error, "categories");
  const counts = new Map<string, number>();
  const documentsRead = await callerLevel(serviceClient, callerId, "Documents", "read");
  if (documentsRead > 0) {
    // Every version the caller sees (at Own, what Own shows them), counted in SQL.
    const { data: uses, error: useErr } = await serviceClient.rpc("document_category_counts", {
      p_user: callerId,
      p_team: teamId,
      p_own: documentsRead === LEVEL_OWN,
    });
    if (useErr) return internalError(request, useErr, "category use");
    for (const u of (uses ?? []) as Record<string, unknown>[]) counts.set(String(u.document_type), Number(u.files ?? 0));
  }
  const typeLinks = await selectAllRows(() =>
    serviceClient.from("document_category_engagement_types").select("category_id, engagement_type_id").order("category_id").order("engagement_type_id")
  );
  if (typeLinks.error) return internalError(request, typeLinks.error, "category links");
  return jsonResponse({
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      code: c.code,
      sortOrder: c.sort_order,
      isActive: c.is_active,
      isBinding: c.is_binding,
      retentionYears: c.retention_years ?? null,
      fields: storedFields(c.fields),
      fileCount: counts.get(String(c.name)) ?? 0,
      engagementTypeIds: typeLinks.data.filter((l) => l.category_id === c.id).map((l) => String(l.engagement_type_id)),
    })),
  }, request);
}

// The types a file on one client or engagement may be: the categories
// offered to it. No record yet means every active category.
export async function readDocumentTypes(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const record = url.searchParams.get("record") ?? "";
  const recordId = url.searchParams.get("recordId") ?? "";
  if ((record !== "engagement" && record !== "client") || (recordId && !isUuid(recordId))) {
    return jsonResponse({ error: "Invalid record." }, request, 400);
  }
  try {
    // Its team's own fields come back with the types, so the record must be one the caller sees.
    if (recordId && !(await placeFor(serviceClient, callerId, record, recordId))?.seen) {
      return jsonResponse({ error: "Record not found." }, request, 404);
    }
    const allowed = await allowedDocumentTypes(serviceClient, record, recordId || null);
    return jsonResponse({
      types: allowed.types.map((name) => ({ name, binding: allowed.binding.includes(name), fields: allowed.fields?.[name] ?? [] })),
    }, request);
  } catch (error) {
    return internalError(request, error, "document types");
  }
}

// Document categories: global admins keep the list. One that files use is
// switched off rather than deleted, so no file loses its type.
export const saveDocumentCategory = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.lists, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const details = cleanTeamDetails(payload.name, "", "category");
  if ("error" in details) return jsonResponse({ error: details.error }, request, 400);
  const code = typeof payload.code === "string" ? payload.code.trim().toUpperCase() : "";
  if (!/^[A-Z0-9]{0,10}$/.test(code)) return jsonResponse({ error: "A code is up to 10 capital letters or digits." }, request, 400);
  const typeIds = idList(payload.engagementTypeIds);
  if (!typeIds) return jsonResponse({ error: "Engagement types must be a list." }, request, 400);
  // Years an approved file is kept. Not sent means unchanged.
  const retention = "retentionYears" in payload ? parseRetentionYears(payload.retentionYears) : null;
  if (retention && !retention.ok) return jsonResponse({ error: retention.error }, request, 400);
  // The fields its files answer. Not sent means unchanged.
  let fields = "fields" in payload ? parseCategoryFields(payload.fields) : null;
  const unshown = fields?.ok ? showWhenRefusal(fields.fields) : null;
  if (unshown) return jsonResponse({ error: unshown }, request, 400);
  if (fields && !fields.ok) return jsonResponse({ error: fields.error }, request, 400);
  const categoryId = typeof payload.categoryId === "string" ? payload.categoryId : "";
  if (categoryId && isUuid(categoryId) && fields) {
    // A key a team has added to this category is theirs.
    const keys = await teamKeys(ctx, "category", categoryId);
    if (keys instanceof Response) return keys;
    fields = parseOrganisationFields(payload.fields, keys, "category");
    if (!fields.ok) return jsonResponse({ error: fields.error }, request, 400);
    // A saved field keeps its shape, so the answers already given still fit it.
    const { data: was, error: wasError } = await serviceClient.from("document_categories").select("fields").eq("id", categoryId).maybeSingle();
    if (wasError) return internalError(request, wasError, "category fields");
    const reshaped = shapeChange(storedFields(was?.fields), fields.fields);
    if (reshaped) return jsonResponse({ error: reshaped }, request, 400);
  }
  // Saved with the category; one that has since gone refuses the lot.
  const saveLinks = async (id: string): Promise<Response | null> => {
    const { error } = await serviceClient.rpc("replace_document_category_links", { p_category_id: id, p_type_ids: typeIds });
    if (!error) return null;
    if (error.code === "23503") return jsonResponse({ error: "One of those engagement types no longer exists." }, request, 400);
    return internalError(request, error, "category links");
  };
  const duplicate = () => jsonResponse({ error: "A category with that name already exists." }, request, 409);

  if (categoryId) {
    if (!isUuid(categoryId)) return jsonResponse({ error: "Invalid category id." }, request, 400);
    // The two switches stay as they are unless sent.
    const { data: now, error: nowError } = await serviceClient
      .from("document_categories").select("is_active, is_binding").eq("id", categoryId).maybeSingle();
    if (nowError) return internalError(request, nowError, "category read");
    if (!now) return jsonResponse({ error: "Category not found." }, request, 404);
    const isActive = "isActive" in payload ? payload.isActive !== false : now.is_active === true;
    const isBinding = "isBinding" in payload ? payload.isBinding === true : now.is_binding === true;
    // Files name their category by id, so a rename is this one row.
    const { data: found, error } = await serviceClient.rpc("update_document_category", {
      p_category_id: categoryId,
      p_name: details.name,
      p_code: code,
      p_is_active: isActive,
      p_is_binding: isBinding,
      p_actor: callerId,
    });
    if (error) return isUniqueViolation(error) ? duplicate() : internalError(request, error, "category update");
    if (found !== true) return jsonResponse({ error: "Category not found." }, request, 404);
    if (retention?.ok || fields?.ok) {
      const { error: keptError } = await serviceClient
        .from("document_categories")
        .update({ ...(retention?.ok ? { retention_years: retention.years } : {}), ...(fields?.ok ? { fields: fields.fields } : {}) })
        .eq("id", categoryId);
      if (keptError) return internalError(request, keptError, "category retention and fields");
    }
    const linksRefused = await saveLinks(categoryId);
    if (linksRefused) return linksRefused;
    await history({
      action: "setting_saved",
      targetKind: "document_category",
      targetId: categoryId,
      detail: {
        name: details.name,
        isActive,
        isBinding,
        ...(retention?.ok ? { retentionYears: retention.years } : {}),
      },
    });
    return jsonResponse({ message: "Category saved." }, request);
  }
  const { data: org, error: orgErr } = await serviceClient.from("organisations").select("id").order("created_at").limit(1).single();
  if (orgErr) return internalError(request, orgErr, "organisation");
  const { data: last } = await serviceClient
    .from("document_categories").select("sort_order").order("sort_order", { ascending: false }).limit(1).maybeSingle();
  const { data, error } = await serviceClient
    .from("document_categories")
    .insert({ organisation_id: org.id, name: details.name, code, is_binding: payload.isBinding === true, retention_years: retention?.ok ? retention.years : null, fields: fields?.ok ? fields.fields : [], sort_order: Number(last?.sort_order ?? 0) + 1, created_by: callerId })
    .select("id")
    .single();
  if (error) return isUniqueViolation(error) ? duplicate() : internalError(request, error, "category insert");
  const linksRefused = await saveLinks(String(data.id));
  if (linksRefused) return linksRefused;
  await history({
    action: "setting_saved",
    targetKind: "document_category",
    targetId: data.id,
    detail: { name: details.name, isBinding: payload.isBinding === true, retentionYears: retention?.ok ? retention.years : null },
  });
  return jsonResponse({ message: "Category created.", id: data.id }, request);
};

export const deleteDocumentCategory = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.lists, "delete"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const categoryId = payload.categoryId;
  if (!isUuid(categoryId)) return jsonResponse({ error: "Invalid category id." }, request, 400);
  const { data: category, error: readErr } = await serviceClient.from("document_categories").select("name").eq("id", categoryId).maybeSingle();
  if (readErr) return internalError(request, readErr, "category read");
  if (!category) return jsonResponse({ error: "Category not found." }, request, 404);
  // Counted first for a plain answer; the foreign key refuses it too.
  const { count, error: useErr } = await serviceClient.from("file_versions").select("id", { count: "exact", head: true }).eq("category_id", categoryId);
  if (useErr) return internalError(request, useErr, "category use");
  if ((count ?? 0) > 0) return jsonResponse({ error: "This category is in use. Switch it off instead." }, request, 409);
  const { error } = await serviceClient.from("document_categories").delete().eq("id", categoryId);
  // A file was filed under it between the count and now.
  if (error?.code === "23503") return jsonResponse({ error: "This category is in use. Switch it off instead." }, request, 409);
  if (error) return internalError(request, error, "category delete");
  await history({ action: "setting_deleted", targetKind: "document_category", targetId: categoryId, detail: { name: category.name } });
  return jsonResponse({ message: "Category deleted." }, request);
};
