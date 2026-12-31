import { internalError, jsonResponse } from "../_shared/http.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { isCountryCode, isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { LEVEL_ALL, callerLevel } from "../_shared/permissions.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { effectiveCountry, loadOrgLocale } from "../_shared/organisation-locale.ts";
import { storedUploadRules } from "../_shared/upload-rules.ts";
import { parseChecksOff } from "../_shared/file-inspection.ts";
import { parseListColumns, storedListColumns } from "../_shared/list-columns.ts";
import { changedKeys } from "../_shared/admin-events.ts";
import { assistantSetting, storedAbilities } from "../_shared/assistants.ts";
import { storedServices } from "../_shared/assistant-services.ts";
import { storedCompany } from "../_shared/company.ts";
import { storedAccent } from "../_shared/accent.ts";
import { storedSignIn } from "../_shared/sign-in-panel.ts";
import { canManageMembers, cleanTeamDetails, joiningIds, newTeamChoices, normalizeTeamSettings, normalizeMembers, normalizeTeamIds, personTeamsError, selfLockoutError, type TeamRole } from "../_shared/team-rules.ts";
import { recorded } from "./recorded.ts";
import { GLOBAL_ONLY, roleInTeam, type TeamContext, teamExists, theOrganisation } from "./context.ts";
import { readStorageFacts } from "../_shared/storage-use.ts";
import { storageState } from "../_shared/storage-rules.ts";

// Teams: who is in them, their name, country and switch (a global admin's) and their settings (their team admins').

// One team's members: for its own members and global admins.
export async function readMembers(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
  const teamId = url.searchParams.get("teamId") ?? "";
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!globalAdmin && !(await roleInTeam(serviceClient, teamId, callerId))) {
    return jsonResponse({ error: "You are not a member of that team." }, request, 403);
  }
  const { data, error } = await selectAllRows(() =>
    serviceClient
      .from("team_members")
      .select("user_id, role, profiles!inner(full_name, email, status)")
      .eq("team_id", teamId)
      .order("user_id")
  );
  if (error) return internalError(request, error, "team members");
  const members = data
    .map((m) => {
      const p = m.profiles as { full_name: string; email: string; status: string };
      return { personId: m.user_id, name: p.full_name, email: p.email, status: p.status, role: m.role };
    })
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return jsonResponse({ members }, request);
}

// One person's teams, for their detail drawer: themselves, anyone who
// reads all of People, and global admins.
export async function readPersonTeams(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
  const personId = url.searchParams.get("personId") ?? "";
  if (!isUuid(personId)) return jsonResponse({ error: "A valid person id is required." }, request, 400);
  const allowed = globalAdmin || personId === callerId ||
    (await callerLevel(serviceClient, callerId, "Users", "read")) >= LEVEL_ALL;
  if (!allowed) return jsonResponse({ error: "You don't have permission to read that person's teams." }, request, 403);
  const { data, error } = await serviceClient
    .from("team_members")
    .select("team_id, role, teams!inner(name)")
    .eq("user_id", personId);
  if (error) return internalError(request, error, "person teams");
  const teams = (data ?? [])
    .map((m) => ({ teamId: m.team_id, name: (m.teams as unknown as { name: string }).name, role: m.role }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return jsonResponse({ teams }, request);
}

// Default: the organisation, and the teams the caller can see (all of
// them for a global admin, their own otherwise) with their role in each.
export async function readOrganisationAndTeams(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient, callerId, globalAdmin } = ctx;
const { data: org, error: orgErr } = await theOrganisation(serviceClient);
if (orgErr) return internalError(request, orgErr, "organisation");
const { data: mine, error: mineErr } = await serviceClient
  .from("team_members").select("team_id, role").eq("user_id", callerId);
if (mineErr) return internalError(request, mineErr, "my teams");
const myRole = new Map<string, TeamRole>((mine ?? []).map((m) => [String(m.team_id), m.role as TeamRole]));

const { data: teams, error: teamErr } = globalAdmin
  ? await selectAllRows(() =>
    serviceClient.from("teams").select("id, name, country_code, is_active, created_at, email, list_columns").order("name")
  )
  : await selectForIds([...myRole.keys()], (chunk) =>
    serviceClient.from("teams").select("id, name, country_code, is_active, created_at, email, list_columns").in("id", chunk).order("name")
  );
if (teamErr) return internalError(request, teamErr, "teams");

const teamIds = teams.map((t) => t.id as string);
// Each team's default approvers. (How many members a team has and who owns it are not sent: the app
// shows neither here, and reading every member of every team for them cost each start-up a trip.)
const { data: approverRows, error: approverErr } = await selectForIds(teamIds, (chunk) =>
  serviceClient.from("team_approvers").select("team_id, profile_id").in("team_id", chunk).order("team_id")
);
if (approverErr) return internalError(request, approverErr, "team settings");
const approverNames = await buildDisplayNameMap(serviceClient, approverRows.map((a) => String(a.profile_id)));
const approvers = new Map<string, { personId: string; name: string }[]>();
for (const a of approverRows) {
  const id = String(a.profile_id);
  approvers.set(String(a.team_id), [...(approvers.get(String(a.team_id)) ?? []), { personId: id, name: approverNames.get(id) ?? "Unknown" }]);
}

// Where storage stands, for the line the app shows everyone when it is nearly or quite full. Left out if it can't be read.
let storage: { level: string; graceEnds: string | null } | null = null;
try {
  const state = storageState(await readStorageFacts(serviceClient), new Date());
  storage = { level: state.level, graceEnds: state.graceEnds };
} catch (storageError) {
  console.error("storage state:", (storageError as { message?: string }).message ?? storageError);
}

return jsonResponse({
  organisation: {
    id: org.id,
    name: org.name,
    // The country every country field starts on, and whether it's locked.
    defaultCountryCode: org.default_country_code,
    lockCountry: org.lock_country === true,
    timeZone: org.time_zone,
    dateFormat: org.date_format,
    // Off: the organisation works without them, and they're hidden.
    clientsEnabled: org.clients_enabled !== false,
    engagementsEnabled: org.engagements_enabled !== false,
    foldersEnabled: org.folders_enabled !== false,
    // On: someone may approve a document they wrote.
    allowSelfApproval: org.allow_self_approval === true,
    // On: a folder with files in it can be deleted, its files going to the recycle bin.
    foldersDeletedWithFiles: org.folders_deleted_with_files === true,
    // Off: no board is read or changed, and none is deleted.
    boardsEnabled: org.boards_enabled !== false,
    // Its own company details: registered and trading names, numbers and registered address.
    company: storedCompany(org.company),
    // The colour the app paints in, #RRGGBB; null for Docket's blue.
    accentColour: storedAccent(org.accent_colour),
    // What the app's sign-in card shows beside its form: the monster, none or image, with the image's place, zoom
    // and hash (its bytes are read with resource=sign_in_image).
    signIn: storedSignIn(org.sign_in),
    // Whether assistants such as Claude may act for people (off or on), and what each service switched on may do.
    assistants: assistantSetting(org.assistants),
    assistantServices: storedServices(org.assistant_services),
    // For an older app: what any service may do.
    assistantAbilities: storedAbilities(Object.values(storedServices(org.assistant_services)).flat()),
    binRetentionDays: typeof org.bin_retention_days === "number" ? org.bin_retention_days : null,
    storage,
    openedEventsKeepMonths: typeof org.opened_events_keep_months === "number" ? org.opened_events_keep_months : null,
    // The kinds of file that may be uploaded, and how big one may be.
    uploadTypes: storedUploadRules(org.upload_types, org.upload_max_mb).types,
    uploadMaxMb: storedUploadRules(org.upload_types, org.upload_max_mb).maxMb,
    // The checks on an uploaded file that are switched off.
    uploadChecksOff: parseChecksOff(org.upload_checks_off) ?? [],
    // What the organisation calls a client and an engagement.
    terms: {
      client: org.client_term,
      clients: org.clients_term,
      engagement: org.engagement_term,
      engagements: org.engagements_term,
      folder: org.folder_term,
      folders: org.folders_term,
    },
    // The icon each level is drawn with, a Segoe Fluent Icons code.
    icons: { client: org.client_icon, engagement: org.engagement_icon, folder: org.folder_icon },
  },
  isGlobalAdmin: globalAdmin,
  teams: teams
    .map((t) => ({
      id: t.id,
      name: t.name,
      countryCode: String(t.country_code ?? ""),
      email: String(t.email ?? ""),
      approvers: (approvers.get(String(t.id)) ?? []).sort((a, b) => a.name.localeCompare(b.name)),
      // The columns its file lists start with; null is Docket's usual.
      listColumns: storedListColumns(t.list_columns),
      isActive: t.is_active !== false,
      createdAtUtc: t.created_at,
      myRole: myRole.get(t.id as string) ?? null,
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name))),
}, request);
}

export const createTeam = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload, history } = ctx;
  if (!globalAdmin) return jsonResponse({ error: GLOBAL_ONLY }, request, 403);
  // A team is just its name.
  const details = cleanTeamDetails(payload.name, "");
  if ("error" in details) return jsonResponse({ error: details.error }, request, 400);
  // Teams aren't all in one country.
  const locale = await loadOrgLocale(serviceClient);
  const countryCode = effectiveCountry(typeof payload.countryCode === "string" ? payload.countryCode.trim().toUpperCase() : "", locale);
  if (!isCountryCode(countryCode)) return jsonResponse({ error: "A team needs its country." }, request, 400);
  const { data: org, error: orgErr } = await theOrganisation(serviceClient);
  if (orgErr) return internalError(request, orgErr, "organisation");
  const { data, error } = await serviceClient
    .from("teams")
    .insert({ organisation_id: org.id, name: details.name, country_code: countryCode, created_by: callerId })
    .select("id")
    .single();
  if (error) {
    if (isUniqueViolation(error)) return jsonResponse({ error: "A team with that name already exists." }, request, 409);
    return internalError(request, error, "team insert");
  }
  await history({ action: "team_created", targetKind: "team", targetId: data.id, teamId: data.id, detail: { name: details.name, countryCode } });
  return jsonResponse({ message: "Team created.", id: data.id }, request);
};

export const updateTeam = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload, history } = ctx;
  if (!globalAdmin) return jsonResponse({ error: GLOBAL_ONLY }, request, 403);
  const teamId = typeof payload.teamId === "string" ? payload.teamId : "";
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  const details = cleanTeamDetails(payload.name, "");
  if ("error" in details) return jsonResponse({ error: details.error }, request, 400);
  const locale = await loadOrgLocale(serviceClient);
  const countryCode = effectiveCountry(typeof payload.countryCode === "string" ? payload.countryCode.trim().toUpperCase() : "", locale);
  if (!isCountryCode(countryCode)) return jsonResponse({ error: "A team needs its country." }, request, 400);
  // Inactive: out of the switcher and new work, but kept as it is.
  const active = "isActive" in payload ? { is_active: payload.isActive !== false } : {};
  const { data, error } = await serviceClient
    .from("teams")
    .update({
      name: details.name,
      country_code: countryCode,
      // Only when sent, so a save without it leaves it be.
      ...active,
      updated_at: new Date().toISOString(),
      updated_by: callerId,
    })
    .eq("id", teamId)
    .select("id");
  if (error) {
    if (isUniqueViolation(error)) return jsonResponse({ error: "A team with that name already exists." }, request, 409);
    return internalError(request, error, "team update");
  }
  if ((data ?? []).length === 0) return jsonResponse({ error: "Team not found." }, request, 404);
  await history({
    action: "team_updated",
    targetKind: "team",
    targetId: teamId,
    teamId,
    detail: { name: details.name, country_code: countryCode, ...active },
  });
  return jsonResponse({ message: "Team updated." }, request);
};

export const deleteTeam = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, globalAdmin, payload } = ctx;
  if (!globalAdmin) return jsonResponse({ error: GLOBAL_ONLY }, request, 403);
  const teamId = typeof payload.teamId === "string" ? payload.teamId : "";
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  const { data: team, error: readError } = await serviceClient.from("teams").select("name").eq("id", teamId).maybeSingle();
  if (readError) return internalError(request, readError, "team read");
  if (!team) return jsonResponse({ message: "Team deleted." }, request);
  // Memberships cascade away with the team; the clients, engagements and
  // boards it owns block the delete (on delete restrict).
  // The team column is left empty: the team it would name will have gone.
  const failed = await recorded(ctx, { action: "team_deleted", targetKind: "team", targetId: teamId, detail: { name: team.name } }, async () => {
    const { error } = await serviceClient.from("teams").delete().eq("id", teamId);
    if ((error as { code?: string } | null)?.code === "23503") {
      return jsonResponse({ error: "This team owns clients, engagements or boards, so it can't be deleted. Switch it off instead." }, request, 409);
    }
    return error ? internalError(request, error, "team delete") : null;
  });
  if (failed) return failed;
  return jsonResponse({ message: "Team deleted." }, request);
};

export const saveMembers = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload } = ctx;
  const teamId = typeof payload.teamId === "string" ? payload.teamId : "";
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!canManageMembers(globalAdmin, await roleInTeam(serviceClient, teamId, callerId))) {
    return jsonResponse({ error: "Only a team admin or a global admin can change this team's members." }, request, 403);
  }
  if (!(await teamExists(ctx, teamId))) return jsonResponse({ error: "Team not found." }, request, 404);
  const normalized = normalizeMembers(payload.members);
  if ("error" in normalized) return jsonResponse({ error: normalized.error }, request, 400);
  const lockout = selfLockoutError(callerId, globalAdmin, normalized.rows);
  if (lockout) return jsonResponse({ error: lockout }, request, 400);

  // Who was in the team and as what, so the history says who came, went or changed role.
  const { data: before, error: beforeErr } = await selectAllRows(() =>
    serviceClient.from("team_members").select("user_id, role").eq("team_id", teamId).order("user_id")
  );
  if (beforeErr) return internalError(request, beforeErr, "member read");

  // Everyone joining must be a real, active person.
  const ids = joiningIds(normalized.rows, before.map((m) => String(m.user_id)));
  const { data: found, error: findErr } = await selectForIds(ids, (chunk) =>
    serviceClient.from("profiles").select("id").in("id", chunk).eq("status", "active").order("id")
  );
  if (findErr) return internalError(request, findErr, "member lookup");
  if (found.length !== ids.length) {
    return jsonResponse({ error: "Everyone added to the team must be an active person." }, request, 400);
  }
  const failed = await recorded(ctx, {
    action: "team_members_saved",
    targetKind: "team",
    targetId: teamId,
    teamId,
    // Each person whose place changed: their role before and after, null for not in the team.
    detail: changedKeys(
      Object.fromEntries(before.map((m) => [String(m.user_id), m.role])),
      Object.fromEntries(normalized.rows.map((m) => [m.user_id, m.role])),
    ),
  }, async () => {
    const { error } = await serviceClient.rpc("replace_team_members", {
      p_team_id: teamId,
      p_rows: normalized.rows,
      p_actor: callerId,
    });
    return error ? internalError(request, error, "team members replace") : null;
  });
  if (failed) return failed;
  return jsonResponse({ message: "Team members saved." }, request);
};

// Adds one person to teams as a member, and takes them out of others, from
// their drawer. The caller must run every team involved. Teams they're
// already in are left as they are.
export const updatePersonTeams = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload } = ctx;
  // Lower case, as the caller's own id is, so "is this me?" can't be dodged with capitals.
  const personId = typeof payload.personId === "string" ? payload.personId.trim().toLowerCase() : "";
  if (!isUuid(personId)) return jsonResponse({ error: "A valid person id is required." }, request, 400);
  const adding = normalizeTeamIds(payload.addTeamIds);
  if ("error" in adding) return jsonResponse({ error: adding.error }, request, 400);
  const removing = normalizeTeamIds(payload.removeTeamIds);
  if ("error" in removing) return jsonResponse({ error: removing.error }, request, 400);
  const add = adding.ids;
  const remove = removing.ids;

  const [teams, mine, person] = await Promise.all([
    selectForIds(add, (chunk) => serviceClient.from("teams").select("id").in("id", chunk).eq("is_active", true).order("id")),
    serviceClient.from("team_members").select("team_id").eq("user_id", callerId).eq("role", "team_admin"),
    serviceClient.from("profiles").select("id").eq("id", personId).eq("status", "active").maybeSingle(),
  ]);
  if (teams.error || mine.error || person.error) {
    return internalError(request, teams.error ?? mine.error ?? person.error, "person teams lookup");
  }
  const refused = personTeamsError({
    callerId,
    personId,
    globalAdmin,
    adminOf: new Set((mine.data ?? []).map((m) => m.team_id)),
    add,
    remove,
  });
  if (refused) return jsonResponse({ error: refused }, request, 403);
  if (add.length > 0 && !person.data) return jsonResponse({ error: "Only an active person can join a team." }, request, 400);
  if (teams.data.length !== add.length) return jsonResponse({ error: "One of those teams is inactive or does not exist." }, request, 400);

  // Out of some and into others together, or not at all.
  if (add.length > 0 || remove.length > 0) {
    const failed = await recorded(ctx, { action: "person_teams_changed", targetKind: "person", targetId: personId, detail: { addedTo: add, removedFrom: remove } }, async () => {
      const { error } = await serviceClient.rpc("change_person_teams", { p_user: personId, p_add: add, p_remove: remove, p_actor: callerId });
      return error ? internalError(request, error, "change person teams") : null;
    });
    if (failed) return failed;
  }
  return jsonResponse({ message: "Teams saved." }, request);
};

// A team's working settings: email and default approvers. Its team admins
// keep them, as global admins can; both save together.
export const saveTeamSettings = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload, history } = ctx;
  const teamId = typeof payload.teamId === "string" ? payload.teamId : "";
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!canManageMembers(globalAdmin, await roleInTeam(serviceClient, teamId, callerId))) {
    return jsonResponse({ error: "Only a team admin or a global admin can change this team's settings." }, request, 403);
  }
  if (!(await teamExists(ctx, teamId))) return jsonResponse({ error: "Team not found." }, request, 404);
  const settings = normalizeTeamSettings(payload);
  if ("error" in settings) return jsonResponse({ error: settings.error }, request, 400);
  const { email, approverIds } = settings.value;
  // Approvers the team already has stay allowed; only a new one must be active.
  const savedApprovers = await serviceClient.from("team_approvers").select("profile_id").eq("team_id", teamId);
  if (savedApprovers.error) return internalError(request, savedApprovers.error, "team settings lookup");
  const fresh = newTeamChoices(settings.value, { approverIds: (savedApprovers.data ?? []).map((a) => String(a.profile_id)) });
  const people = await selectForIds(fresh.approverIds, (chunk) =>
    serviceClient.from("profiles").select("id").in("id", chunk).eq("status", "active").order("id")
  );
  if (people.error) return internalError(request, people.error, "team settings lookup");
  if (people.data.length !== fresh.approverIds.length) return jsonResponse({ error: "Every approver added must be an active person." }, request, 400);
  const { error } = await serviceClient.rpc("save_team_settings", {
    p_team_id: teamId,
    p_email: email,
    p_approver_ids: approverIds,
    p_actor: callerId,
  });
  if (error) return internalError(request, error, "team settings");
  await history({ action: "team_settings_saved", targetKind: "team", targetId: teamId, teamId, detail: { email, approverIds } });
  return jsonResponse({ message: "Team settings saved." }, request);
};

// POST { teamId, columns }: the columns the team's file lists start with,
// or null for Docket's usual. Its team admins keep them, as global admins can.
export const saveListColumns = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, globalAdmin, payload, history } = ctx;
  const teamId = typeof payload.teamId === "string" ? payload.teamId : "";
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!canManageMembers(globalAdmin, await roleInTeam(serviceClient, teamId, callerId))) {
    return jsonResponse({ error: "Only a team admin or a global admin can change this team's columns." }, request, 403);
  }
  const parsed = parseListColumns(payload.columns);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  const { data, error } = await serviceClient.from("teams").update({ list_columns: parsed.columns }).eq("id", teamId).select("id").maybeSingle();
  if (error) return internalError(request, error, "team columns");
  if (!data) return jsonResponse({ error: "Team not found." }, request, 404);
  await history({ action: "team_settings_saved", targetKind: "team", targetId: teamId, teamId, detail: { listColumns: parsed.columns } });
  return jsonResponse({ message: "Columns saved." }, request);
};
