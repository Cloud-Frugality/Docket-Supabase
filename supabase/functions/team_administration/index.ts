import { jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { RATE_LIMIT_RESPONSE, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { logAdminEvent, type AdminEventInput } from "../_shared/admin-events.ts";
import { forgetCallerContexts } from "../_shared/permissions.ts";
import { deleteApproverGroup, readApprovalRules, readApproverGroups, saveApproverGroup, setApprovalRule } from "./approvals.ts";
import { deleteDocumentCategory, readCategories, readDocumentTypes, saveDocumentCategory } from "./categories.ts";
import { isGlobalAdmin, type TeamContext } from "./context.ts";
import { readFormFields, saveFormFields } from "./form-fields.ts";
import { createEngagementType, deleteEngagementType, readEngagementTypes, updateEngagementType } from "./lists.ts";
import { readLocaleDrift, readModuleDrift, readSignInImage, saveUploadChecks, updateOrganisation } from "./organisation.ts";
import { createTeam, deleteTeam, readMembers, readOrganisationAndTeams, readPersonTeams, saveListColumns, saveMembers, saveTeamSettings, updatePersonTeams, updateTeam } from "./teams.ts";
import { readStorage, saveExtraStorage } from "./storage.ts";
import { applyTemplateEverywhere, deleteFolderTemplate, readFolderTemplates, saveFolderTemplate } from "./templates.ts";

// Organisation and teams: the entry. It checks who is calling and hands the
// request to the handler for its resource (a read) or its action (a change).
// The handlers are beside this file, one file per resource.

// Each read, by its `resource`. No resource is the organisation and the caller's teams.
const READS: Record<string, (ctx: TeamContext, url: URL) => Promise<Response>> = {
  members: readMembers,
  person: readPersonTeams,
  locale_drift: readLocaleDrift,
  module_drift: readModuleDrift,
  engagement_types: readEngagementTypes,
  categories: readCategories,
  document_types: readDocumentTypes,
  folder_templates: readFolderTemplates,
  approver_groups: readApproverGroups,
  approval_rules: readApprovalRules,
  approval_rule_options: readApprovalRules,
  form_fields: readFormFields,
  sign_in_image: readSignInImage,
  storage: readStorage,
};

// One table binds each mutation to its handler; each handler checks its own
// grant (global admin, or admin of the team in question).
const MUTATIONS: Record<string, (ctx: TeamContext) => Promise<Response>> = {
  save_folder_template: saveFolderTemplate,
  delete_folder_template: deleteFolderTemplate,
  apply_template_everywhere: applyTemplateEverywhere,
  save_approver_group: saveApproverGroup,
  delete_approver_group: deleteApproverGroup,
  set_approval_rule: setApprovalRule,
  create_team: createTeam,
  update_team: updateTeam,
  delete_team: deleteTeam,
  save_members: saveMembers,
  update_person_teams: updatePersonTeams,
  update_organisation: updateOrganisation,
  save_upload_checks: saveUploadChecks,
  save_extra_storage: saveExtraStorage,
  create_engagement_type: createEngagementType,
  update_engagement_type: updateEngagementType,
  delete_engagement_type: deleteEngagementType,
  save_document_category: saveDocumentCategory,
  delete_document_category: deleteDocumentCategory,
  save_team_settings: saveTeamSettings,
  save_form_fields: saveFormFields,
  save_list_columns: saveListColumns,
};

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
  // A change is checked against the caller's roles as they are now, not as this instance last read them,
  // so someone just demoted can't use the old rights to give themselves them back.
  if (request.method !== "GET") forgetCallerContexts();
  const globalAdmin = await isGlobalAdmin(serviceClient, callerId);
  // One line of admin history, by the caller.
  const history = (event: Omit<AdminEventInput, "actor">) => logAdminEvent(serviceClient, { actor: callerId, ...event });

  // Reads
  if (request.method === "GET") {
    const url = new URL(request.url);
    const resource = url.searchParams.get("resource") ?? "";
    const ctx: TeamContext = { request, serviceClient, callerId, globalAdmin, payload: {}, history };
    return Object.hasOwn(READS, resource) ? READS[resource](ctx, url) : readOrganisationAndTeams(ctx);
  }

  // Mutations
  const payload = await readPayload(request);
  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";

  const allowed = await takeRateLimitToken(serviceClient, `teams:${callerId}`, 30, 0.5);
  if (!allowed) return jsonResponse(RATE_LIMIT_RESPONSE, request, 429);

  const run = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
  if (!run) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
  return run({ request, serviceClient, callerId, globalAdmin, payload, history });
  }));
