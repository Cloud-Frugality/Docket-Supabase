import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUuid } from "../_shared/validation.ts";
import { selectAllRows } from "../_shared/paging.ts";
import { shapeChange, storedFields } from "../_shared/document-fields.ts";
import {
  isFormKind, MANDATORY_FIELDS, MANDATORY_LABELS, parseLimits, parseOrganisationFields, parseRequired, parseStandardSettings, parseTeamFields,
  standardOffer, standardOn, standardShowWhenRefusal, STANDARD_FIELDS, SYSTEM_FIELDS, type FormKind,
} from "../_shared/form-fields.ts";
import { loadFormFields, loadStandardLimits } from "../_shared/form-field-sets.ts";
import { canManageMembers } from "../_shared/team-rules.ts";
import { SETTING, mayManage, roleInTeam, type TeamContext } from "./context.ts";

// The extra fields on the client, engagement, folder and category forms: the organisation's and a team's.

// The fields one form has. Its extra ones: the organisation's, and one team's
// when a team is named (for a category, that category's). And, for a client,
// engagement or folder, its own: `mandatory`, which it always has, `standard`,
// the ones the organisation may put on any form (each with whether it is on
// this one and required, the settings the organisation gave it on this form
// (help, default, placeholder, showWhen, each only when set), and the country
// and the industry also with what the organisation limits them to), and
// `system`, which Docket fills in. The labels use
// the standard words; the app swaps in the organisation's. Anyone signed in
// reads the organisation's; a team's are for its members and global admins.
// The organisation's own fields: Form Fields, or for a category's (kept with the category) Lists too.
const mayEditOrganisationFields = async (ctx: TeamContext, kind: string) =>
  (await mayManage(ctx, SETTING.formFields, "write")) || (kind === "category" && await mayManage(ctx, SETTING.lists, "write"));

export async function readFormFields(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
  const kind = url.searchParams.get("kind");
  const teamId = url.searchParams.get("teamId") || null;
  const categoryId = url.searchParams.get("categoryId") || null;
  if (!isFormKind(kind)) return jsonResponse({ error: "kind must be client, engagement, folder or category." }, request, 400);
  if (teamId && !isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (kind === "category" ? !isUuid(categoryId) : categoryId !== null) {
    return jsonResponse({ error: "A category's fields need its categoryId, and only a category's." }, request, 400);
  }
  const role = teamId ? await roleInTeam(serviceClient, teamId, callerId) : null;
  if (teamId && !globalAdmin && !role) return jsonResponse({ error: "You are not a member of that team." }, request, 403);
  if (kind === "category") {
    const { data: category, error } = await serviceClient.from("document_categories").select("id").eq("id", categoryId).maybeSingle();
    if (error) return internalError(request, error, "category");
    if (!category) return jsonResponse({ error: "Category not found." }, request, 404);
  }
  try {
    const [sets, limits] = await Promise.all([
      loadFormFields(serviceClient, kind, teamId, categoryId),
      kind === "category" ? {} : loadStandardLimits(serviceClient),
    ]);
    const on = standardOn(kind, sets.layout);
    return jsonResponse({
      organisation: sets.organisation,
      team: sets.team,
      layout: sets.layout,
      ...(kind === "category" ? {} : {
        mandatory: MANDATORY_FIELDS[kind].map((id) => ({ id, label: MANDATORY_LABELS[kind][id] })),
        standard: STANDARD_FIELDS.map((f) => ({
          ...f, ...standardOffer(f.id, limits), onForm: on.includes(f.id), required: sets.required.includes(f.id), ...sets.settings[f.id],
        })),
        system: SYSTEM_FIELDS,
      }),
      canEditOrganisation: await mayEditOrganisationFields(ctx, kind),
      canEditTeam: !!teamId && canManageMembers(globalAdmin, role),
    }, request);
  } catch (error) {
    return internalError(request, error, "form fields");
  }
}

// The keys every team uses on one form (for a category, that category), so
// the organisation can't take one of them.
export const teamKeys = async (ctx: TeamContext, kind: FormKind, categoryId: string | null): Promise<string[] | Response> => {
  const { request, serviceClient } = ctx;
  const { data, error } = await selectAllRows(() => {
    const q = serviceClient.from("form_field_sets").select("fields").eq("kind", kind).not("team_id", "is", null);
    return (categoryId ? q.eq("category_id", categoryId) : q.is("category_id", null)).order("id");
  });
  if (error) return internalError(request, error, "team form fields");
  return data.flatMap((r) => storedFields(r.fields).map((f) => f.key));
};

// POST { kind, teamId, categoryId?, fields, layout?, required?, limits?, standardSettings? }: one form's extra fields, whole.
// layout, the organisation's only, places the form's own fields among them, and a standard field
// is on the form only while it is named there. required, the organisation's too, is the standard
// fields the form must have an answer to. limits, the organisation's as well, is what its country
// and industry fields offer on every form, whichever form it is sent with: a field left out keeps
// its limit and an empty list offers everything again. standardSettings, the organisation's too,
// is what it sets on this form's standard fields, by id (help, default, placeholder, showWhen):
// sent, it replaces them all, and a field that is off the form keeps none.
// No team is the organisation's, for global admins (a category's are kept on
// the category); a team's are its team admins' and global admins', and only
// ever add to the organisation's.
export const saveFormFields = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload, history } = ctx;
  const kind = payload.kind;
  const sent = (value: unknown) => (value === undefined || value === null || value === "" ? null : value);
  const teamId = sent(payload.teamId);
  const categoryId = sent(payload.categoryId);
  if (!isFormKind(kind)) return jsonResponse({ error: "kind must be client, engagement, folder or category." }, request, 400);
  if (teamId !== null && !isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (categoryId !== null && !isUuid(categoryId)) return jsonResponse({ error: "Invalid category id." }, request, 400);
  if ((kind === "category") !== (categoryId !== null)) {
    return jsonResponse({ error: "A category's fields need its categoryId, and only a category's." }, request, 400);
  }
  if (teamId === null && !(await mayEditOrganisationFields(ctx, kind))) return jsonResponse({ error: "Your access role doesn't let you change the organisation's fields." }, request, 403);
  if (teamId !== null) {
    const [{ data: team, error }, role] = await Promise.all([
      serviceClient.from("teams").select("id").eq("id", teamId).maybeSingle(),
      roleInTeam(serviceClient, teamId, callerId),
    ]);
    if (error) return internalError(request, error, "team");
    if (!team) return jsonResponse({ error: "Team not found." }, request, 404);
    if (!canManageMembers(globalAdmin, role)) return jsonResponse({ error: "Only a team admin or a global admin can change this team's fields." }, request, 403);
  }
  let category: { name: string } | null = null;
  if (categoryId) {
    const { data, error } = await serviceClient.from("document_categories").select("name").eq("id", categoryId).maybeSingle();
    if (error) return internalError(request, error, "category");
    if (!data) return jsonResponse({ error: "Category not found." }, request, 404);
    category = { name: String(data.name) };
  }

  let sets;
  try {
    sets = await loadFormFields(serviceClient, kind, teamId, categoryId);
  } catch (error) {
    return internalError(request, error, "form fields");
  }
  let fields;
  if (teamId === null) {
    const keys = await teamKeys(ctx, kind, categoryId);
    if (keys instanceof Response) return keys;
    fields = parseOrganisationFields(payload.fields, keys, kind, payload.layout, sets.layout);
  } else {
    fields = parseTeamFields(payload.fields, sets.organisation, kind, sets.layout);
  }
  if (!fields.ok) return jsonResponse({ error: fields.error }, request, 400);
  // A saved field keeps its shape, so the answers already given still fit it.
  const reshaped = shapeChange(teamId === null ? sets.organisation : sets.team, fields.fields);
  if (reshaped) return jsonResponse({ error: reshaped }, request, 400);
  // Only the organisation lays a form out; a team's fields always come after it. Not sent keeps the one there.
  const sentLayout = payload.layout !== undefined && payload.layout !== null;
  const also = (value: unknown) => value !== undefined && value !== null;
  if (teamId !== null && (sentLayout || also(payload.required) || also(payload.limits) || also(payload.standardSettings))) {
    return jsonResponse({ error: "Only the organisation's fields can be laid out among the form's own." }, request, 400);
  }
  const layout = "layout" in fields ? fields.layout : [];
  const required = parseRequired(payload.required, kind, sentLayout ? layout : sets.layout);
  if (!required.ok) return jsonResponse({ error: required.error }, request, 400);
  const limits = parseLimits(payload.limits, kind);
  if (!limits.ok) return jsonResponse({ error: limits.error }, request, 400);
  const settings = parseStandardSettings(payload.standardSettings, kind, sentLayout ? layout : sets.layout, fields.fields);
  if (!settings.ok) return jsonResponse({ error: settings.error }, request, 400);
  // Not sent, the settings stay, so they are held to the fields and the layout as this save leaves them.
  if (teamId === null && kind !== "category" && !settings.settings) {
    const unshown = standardShowWhenRefusal(kind, sentLayout ? layout : sets.layout, sets.settings, fields.fields);
    if (unshown) return jsonResponse({ error: unshown }, request, 400);
  }

  // A category's own fields stay on the category, as save_document_category keeps them.
  const { error } = kind === "category" && teamId === null
    ? await serviceClient.from("document_categories").update({ fields: fields.fields, updated_at: new Date().toISOString(), updated_by: callerId }).eq("id", categoryId)
    : await serviceClient.rpc("save_form_field_set", { p_kind: kind, p_team: teamId, p_category: categoryId, p_fields: fields.fields, p_actor: callerId, p_layout: sentLayout ? layout : null, p_required: required.required, p_limits: limits.limits, p_settings: settings.settings });
  if (error) return internalError(request, error, "save form fields");
  await history({
    action: "form_fields_saved",
    targetKind: teamId ? "team" : "organisation",
    targetId: teamId,
    teamId,
    detail: { kind, categoryId, categoryName: category?.name ?? null, fieldCount: fields.fields.length, keys: fields.fields.map((f) => f.key), ...(limits.limits ? { limits: limits.limits } : {}), ...(settings.settings ? { standardSettings: settings.settings } : {}) },
  });
  return jsonResponse({ message: "Fields saved." }, request);
};
