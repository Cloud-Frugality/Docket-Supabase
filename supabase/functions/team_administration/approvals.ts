import { internalError, jsonResponse } from "../_shared/http.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { LEVEL_ALL, callerLevel, callerTeams } from "../_shared/permissions.ts";
import { placeFor } from "../_shared/document-access-load.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { idList } from "../_shared/list-links.ts";
import { draftRuleRight, parseGroupName, RULE_SCOPES, type RuleScope } from "../_shared/file-approval.ts";
import { canManageMembers } from "../_shared/team-rules.ts";
import { recorded } from "./recorded.ts";
import { SETTING, mayManage, roleInTeam, type TeamContext } from "./context.ts";

// Approver groups and approval rules.

// Whose approval rules these are: who may read and change them, and which
// team's approver groups they can name besides the organisation's.
type RuleTarget = { scope: RuleScope; id: string; teamId: string | null; clientId: string | null; canRead: boolean; canEdit: boolean };
const ruleTarget = async (ctx: TeamContext, scope: unknown, id: unknown): Promise<RuleTarget | Response> => {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
  if (!(RULE_SCOPES as readonly unknown[]).includes(scope) || !isUuid(id)) return jsonResponse({ error: "Invalid record." }, request, 400);
  const missing = () => jsonResponse({ error: "Record not found." }, request, 404);
  if (scope === "team") {
    const [{ data }, role] = await Promise.all([
      serviceClient.from("teams").select("id").eq("id", id).maybeSingle(),
      roleInTeam(serviceClient, id, callerId),
    ]);
    if (!data) return missing();
    return { scope, id, teamId: id, clientId: null, canRead: globalAdmin || !!role, canEdit: canManageMembers(globalAdmin, role) };
  }
  // A client or an engagement: seen and changed as the visibility rule has it, under the access role.
  const place = await placeFor(serviceClient, callerId, String(scope), id);
  if (!place?.seen) return missing();
  if (scope === "client") {
    const [{ data }, read, write] = await Promise.all([
      serviceClient.from("clients").select("id, created_by").eq("id", id).maybeSingle(),
      callerLevel(serviceClient, callerId, "Clients", "read"),
      callerLevel(serviceClient, callerId, "Clients", "write"),
    ]);
    if (!data) return missing();
    // Own on Clients is the clients you created.
    const own = data.created_by === callerId;
    return {
      scope: "client",
      id,
      teamId: place.teamId,
      clientId: id,
      canRead: read >= LEVEL_ALL || (read > 0 && own),
      canEdit: place.canEdit && (write >= LEVEL_ALL || (write > 0 && own)),
    };
  }
  const [{ data }, read, write, teams] = await Promise.all([
    serviceClient.from("engagements").select("id, team_id, client_id").eq("id", id).maybeSingle(),
    callerLevel(serviceClient, callerId, "Engagements", "read"),
    callerLevel(serviceClient, callerId, "Engagements", "write"),
    callerTeams(serviceClient, callerId),
  ]);
  if (!data) return missing();
  // Own on Engagements is an engagement of your teams.
  const ofMyTeam = globalAdmin || teams.teamIds.includes(String(data.team_id));
  return {
    scope: "engagement",
    id,
    teamId: String(data.team_id),
    clientId: String(data.client_id),
    canRead: read >= LEVEL_ALL || (read > 0 && ofMyTeam),
    canEdit: place.canEdit && (write >= LEVEL_ALL || (write > 0 && ofMyTeam)),
  };
};

// A client or engagement not saved yet: no rules of its own, but the groups,
// categories and fallbacks it will have once it is. A new engagement names
// its client and takes the client's team; a new client names its team.
const draftRuleTarget = async (ctx: TeamContext, teamIdRaw: string | null, clientId: string | null) => {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
  if ((teamIdRaw && !isUuid(teamIdRaw)) || (clientId && !isUuid(clientId))) return jsonResponse({ error: "Invalid record." }, request, 400);
  let teamId = teamIdRaw || null;
  if (clientId) {
    const place = await placeFor(serviceClient, callerId, "client", clientId);
    if (!place?.seen) return jsonResponse({ error: "Record not found." }, request, 404);
    teamId = place.teamId;
  }
  const scope: RuleScope = clientId ? "engagement" : "client";
  const write = await callerLevel(serviceClient, callerId, scope === "engagement" ? "Engagements" : "Clients", "write");
  const inTeam = !!teamId && !globalAdmin && !!(await roleInTeam(serviceClient, teamId, callerId));
  const allowed = draftRuleRight({ writeLevel: write, inTeam, globalAdmin });
  return { scope, id: null, teamId, clientId, canRead: allowed, canEdit: allowed };
};

const RULE_COLUMN: Record<RuleScope, string> = { team: "team_id", client: "client_id", engagement: "engagement_id" };

// Approver groups: the organisation's, and one team's when a team is
// named. Every signed-in user reads them, since the rules name them.
export async function readApproverGroups(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
  const teamId = url.searchParams.get("teamId") ?? "";
  if (teamId && !isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  // A team's groups and who is in them are for its members and global admins.
  const role = teamId ? await roleInTeam(serviceClient, teamId, callerId) : null;
  if (teamId && !globalAdmin && !role) return jsonResponse({ error: "You are not a member of that team." }, request, 403);
  const { data: groups, error } = await selectAllRows(() => {
    const q = serviceClient.from("approver_groups").select("id, team_id, name, requires_all");
    return (teamId ? q.or(`team_id.is.null,team_id.eq.${teamId}`) : q.is("team_id", null)).order("name").order("id");
  });
  if (error) return internalError(request, error, "approver groups");
  const groupIds = groups.map((g) => String(g.id));
  const [members, rules] = await Promise.all([
    selectForIds(groupIds, (chunk) =>
      serviceClient.from("approver_group_members").select("group_id, profile_id").in("group_id", chunk).order("group_id").order("profile_id")),
    selectForIds(groupIds, (chunk) => serviceClient.from("approval_rules").select("id, group_id").in("group_id", chunk).order("id")),
  ]);
  if (members.error ?? rules.error) return internalError(request, members.error ?? rules.error, "approver group members");
  const names = await buildDisplayNameMap(serviceClient, members.data.map((m) => String(m.profile_id)));
  return jsonResponse({
    groups: groups.map((g) => ({
      id: g.id,
      teamId: g.team_id ?? null,
      name: g.name,
      requiresAll: g.requires_all === true,
      members: members.data
        .filter((m) => m.group_id === g.id)
        .map((m) => ({ personId: String(m.profile_id), name: names.get(String(m.profile_id)) ?? "Unknown" }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      ruleCount: rules.data.filter((r) => r.group_id === g.id).length,
    })),
    canEditOrganisation: await mayManage(ctx, SETTING.groups, "write"),
    canEditTeam: !!teamId && canManageMembers(globalAdmin, role),
  }, request);
}

// One team's, client's or engagement's approval rules, with the groups
// and categories a rule can name. An engagement also gets the rules it
// falls back to: its client's, then its team's.
export async function readApprovalRules(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient } = ctx;
  const resource = url.searchParams.get("resource");
  const target = resource === "approval_rules"
    ? await ruleTarget(ctx, url.searchParams.get("scope"), url.searchParams.get("id"))
    : await draftRuleTarget(ctx, url.searchParams.get("teamId"), url.searchParams.get("clientId"));
  if (target instanceof Response) return target;
  if (!target.canRead) return jsonResponse({ error: "You don't have permission to read these approval rules." }, request, 403);
  const rulesOf = (scope: RuleScope, id: string) =>
    selectAllRows(() => serviceClient.from("approval_rules").select("id, category_id, group_id").eq(RULE_COLUMN[scope], id).order("id"));
  const none = Promise.resolve({ data: [] as Record<string, unknown>[], error: null });
  const [own, fromClient, fromTeam, groups, categories] = await Promise.all([
    target.id ? rulesOf(target.scope, target.id) : none,
    target.scope === "engagement" && target.clientId ? rulesOf("client", target.clientId) : none,
    // A client's files fall back to its team's rules too.
    target.scope !== "team" && target.teamId ? rulesOf("team", target.teamId) : none,
    selectAllRows(() => {
      const q = serviceClient.from("approver_groups").select("id, team_id, name, requires_all");
      return (target.teamId ? q.or(`team_id.is.null,team_id.eq.${target.teamId}`) : q.is("team_id", null)).order("name").order("id");
    }),
    selectAllRows(() => serviceClient.from("document_categories").select("id, name, is_active, sort_order").order("sort_order").order("id")),
  ]);
  const failed = own.error ?? fromClient.error ?? fromTeam.error ?? groups.error ?? categories.error;
  if (failed) return internalError(request, failed, "approval rules");
  const shape = (r: Record<string, unknown>) => ({ categoryId: String(r.category_id), groupId: String(r.group_id) });
  return jsonResponse({
    rules: own.data.map(shape),
    inherited: [
      ...fromClient.data.map((r) => ({ ...shape(r), from: "client" })),
      ...fromTeam.data.map((r) => ({ ...shape(r), from: "team" })),
    ],
    groups: groups.data.map((g) => ({ id: g.id, teamId: g.team_id ?? null, name: g.name, requiresAll: g.requires_all === true })),
    categories: categories.data.map((c) => ({ id: c.id, name: c.name, isActive: c.is_active !== false })),
    canEdit: target.canEdit,
  }, request);
}

// Approver groups: the organisation's are kept by global admins, a team's
// by its team admins.
const mayKeepGroups = async (ctx: TeamContext, teamId: string | null, action: "write" | "delete") =>
  teamId === null ? await mayManage(ctx, SETTING.groups, action) : canManageMembers(ctx.globalAdmin, await roleInTeam(ctx.serviceClient, teamId, ctx.callerId));
const GROUPS_ONLY = (teamId: string | null) =>
  teamId === null
    ? "Your access role doesn't let you change the organisation's approver groups."
    : "Only a team admin or a global admin can change this team's approver groups.";

export const saveApproverGroup = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const teamId = payload.teamId === undefined || payload.teamId === null || payload.teamId === "" ? null : payload.teamId;
  if (teamId !== null && !isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!(await mayKeepGroups(ctx, teamId, "write"))) return jsonResponse({ error: GROUPS_ONLY(teamId) }, request, 403);
  const groupId = payload.groupId === undefined || payload.groupId === null || payload.groupId === "" ? null : payload.groupId;
  if (groupId !== null && !isUuid(groupId)) return jsonResponse({ error: "Invalid group id." }, request, 400);
  const parsed = parseGroupName(payload.name);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  const memberIds = idList(payload.memberIds);
  if (!memberIds) return jsonResponse({ error: "Members must be a list." }, request, 400);
  // A group approves files and can be given boards, so keeping the organisation's groups must not be a way
  // into them: only a global admin adds themselves. One already in it may stay.
  if (teamId === null && !ctx.globalAdmin && memberIds.includes(callerId)) {
    const { data: already, error: memberError } = await serviceClient
      .from("approver_group_members").select("group_id").eq("group_id", groupId ?? "00000000-0000-0000-0000-000000000000").eq("profile_id", callerId).maybeSingle();
    if (memberError) return internalError(request, memberError, "group members read");
    if (!already) return jsonResponse({ error: "You can't add yourself to a group. Ask a global admin to do it." }, request, 403);
  }
  const people = await selectForIds(memberIds, (chunk) =>
    serviceClient.from("profiles").select("id").in("id", chunk).eq("status", "active").order("id")
  );
  if (people.error) return internalError(request, people.error, "group members lookup");
  if (people.data.length !== memberIds.length) return jsonResponse({ error: "Every member must be an active person." }, request, 400);
  let savedId: string | null = null;
  const failed = await recorded(ctx, {
    action: "approver_group_saved",
    targetKind: "approver_group",
    targetId: groupId,
    teamId,
    detail: { name: parsed.name, requiresAll: payload.requiresAll === true, memberIds },
  }, async (event) => {
    const { data, error } = await serviceClient.rpc("save_approver_group", {
      p_group_id: groupId,
      p_team_id: teamId,
      p_name: parsed.name,
      p_requires_all: payload.requiresAll === true,
      p_member_ids: memberIds,
      p_actor: callerId,
    });
    if (error) {
      if (isUniqueViolation(error)) return jsonResponse({ error: "A group with that name already exists." }, request, 409);
      if (error.code === "23503") return jsonResponse({ error: "That team no longer exists." }, request, 400);
      return internalError(request, error, "approver group save");
    }
    if (!data) return jsonResponse({ error: "Group not found." }, request, 404);
    // A new group's id is only known now.
    event.targetId = savedId = String(data);
    return null;
  });
  if (failed) return failed;
  return jsonResponse({ message: "Group saved.", id: savedId }, request);
};

// Its rules go with it, and their categories fall back to the default approvers.
export const deleteApproverGroup = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, payload } = ctx;
  const groupId = payload.groupId;
  if (!isUuid(groupId)) return jsonResponse({ error: "Invalid group id." }, request, 400);
  const { data: group, error: readErr } = await serviceClient.from("approver_groups").select("id, team_id, name").eq("id", groupId).maybeSingle();
  if (readErr) return internalError(request, readErr, "approver group read");
  if (!group) return jsonResponse({ error: "Group not found." }, request, 404);
  const teamId = typeof group.team_id === "string" ? group.team_id : null;
  if (!(await mayKeepGroups(ctx, teamId, "delete"))) return jsonResponse({ error: GROUPS_ONLY(teamId) }, request, 403);
  const failed = await recorded(ctx, { action: "approver_group_deleted", targetKind: "approver_group", targetId: groupId, teamId, detail: { name: group.name } }, async () => {
    const { error } = await serviceClient.from("approver_groups").delete().eq("id", groupId);
    return error ? internalError(request, error, "approver group delete") : null;
  });
  if (failed) return failed;
  return jsonResponse({ message: "Group deleted." }, request);
};

// One category's rule on a team, a client or an engagement: set, changed,
// or removed when no group is named.
export const setApprovalRule = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  const target = await ruleTarget(ctx, payload.scope, payload.id);
  if (target instanceof Response) return target;
  if (!target.canEdit) return jsonResponse({ error: "You don't have permission to change these approval rules." }, request, 403);
  const categoryId = payload.categoryId;
  if (!isUuid(categoryId)) return jsonResponse({ error: "Invalid category id." }, request, 400);
  const groupId = payload.groupId === undefined || payload.groupId === null || payload.groupId === "" ? null : payload.groupId;
  if (groupId !== null) {
    if (!isUuid(groupId)) return jsonResponse({ error: "Invalid group id." }, request, 400);
    const { data: group, error } = await serviceClient.from("approver_groups").select("id, team_id").eq("id", groupId).maybeSingle();
    if (error) return internalError(request, error, "approver group read");
    // The organisation's groups, or the groups of the team the record belongs to.
    if (!group || (group.team_id !== null && group.team_id !== target.teamId)) {
      return jsonResponse({ error: "That approver group can't be used here." }, request, 400);
    }
  }
  const { error } = await serviceClient.rpc("set_approval_rule", {
    p_scope: target.scope,
    p_id: target.id,
    p_category_id: categoryId,
    p_group_id: groupId,
    p_actor: callerId,
  });
  if (error) {
    if (error.code === "23503") return jsonResponse({ error: "That category or group no longer exists." }, request, 400);
    return internalError(request, error, "approval rule");
  }
  await history({
    action: groupId ? "approval_rule_set" : "approval_rule_removed",
    targetKind: target.scope,
    targetId: target.id,
    teamId: target.teamId,
    detail: { categoryId, groupId },
  });
  return jsonResponse({ message: groupId ? "Rule saved." : "Rule removed." }, request);
};
