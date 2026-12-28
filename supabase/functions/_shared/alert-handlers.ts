// The alerts a client, engagement or folder has: who gets them, and setting or removing one. The rules are
// in alerts.ts (tested); the sending is the alert_sender function's.
import type { ServiceClient } from "./service-client.ts";
import { internalError, jsonResponse } from "./http.ts";
import type { CallerTeams } from "./permissions.ts";
import { isUuid } from "./validation.ts";
import { buildDisplayNameMap } from "./display-names.ts";
import { selectForIds } from "./paging.ts";
import { folderPaths, placeFor, placesFor, type Place } from "./document-access-load.ts";
import { ALERT_PLACES, alertRefusal, parseAlertInput, rosterTeams } from "./alerts.ts";

type Row = Record<string, unknown>;

const ALERT_COLUMNS = "id, place_kind, place_id, team_id, recipient_kind, recipient_id, changes, timing, created_at";

// Whoever may change the place, or is its team's admin or a global admin, manages its alerts.
const manages = (place: Place, caller: CallerTeams) => place.canEdit || caller.globalAdmin || caller.adminTeamIds.includes(place.teamId);

// The groups the caller is in, so an alert on a group they belong to counts as theirs.
async function groupsOf(serviceClient: ServiceClient, callerId: string): Promise<string[]> {
  const { data, error } = await serviceClient.from("approver_group_members").select("group_id").eq("profile_id", callerId);
  if (error) throw error;
  return ((data ?? []) as Row[]).map((r) => String(r.group_id));
}

// The team and group alerts the caller has taken themselves off.
async function optOutsOf(serviceClient: ServiceClient, callerId: string): Promise<Set<string>> {
  const { data, error } = await serviceClient.from("alert_opt_outs").select("alert_id").eq("profile_id", callerId);
  if (error) throw error;
  return new Set(((data ?? []) as Row[]).map((r) => String(r.alert_id)));
}

// Whether an alert reaches the caller: named, or through a team or group they are in.
const reaches = (alert: Row, callerId: string, caller: CallerTeams, groups: readonly string[]) =>
  (alert.recipient_kind === "person" && alert.recipient_id === callerId) ||
  (alert.recipient_kind === "team" && caller.teamIds.includes(String(alert.recipient_id))) ||
  (alert.recipient_kind === "group" && groups.includes(String(alert.recipient_id)));

/** Names for the people, teams and groups the alerts name, and how many people each team and group holds. */
async function describe(serviceClient: ServiceClient, alerts: Row[]) {
  const ids = (kind: string) => alerts.filter((a) => a.recipient_kind === kind).map((a) => String(a.recipient_id));
  const teamIds = ids("team");
  const groupIds = ids("group");
  const [people, teams, groups, teamMembers, groupMembers] = await Promise.all([
    buildDisplayNameMap(serviceClient, ids("person")),
    teamIds.length ? serviceClient.from("teams").select("id, name").in("id", teamIds) : Promise.resolve({ data: [], error: null }),
    groupIds.length ? serviceClient.from("approver_groups").select("id, name").in("id", groupIds) : Promise.resolve({ data: [], error: null }),
    teamIds.length ? serviceClient.from("team_members").select("team_id").in("team_id", teamIds) : Promise.resolve({ data: [], error: null }),
    groupIds.length ? serviceClient.from("approver_group_members").select("group_id, profile_id").in("group_id", groupIds) : Promise.resolve({ data: [], error: null }),
  ]);
  const failed = teams.error ?? groups.error ?? teamMembers.error ?? groupMembers.error;
  if (failed) throw failed;
  const names = new Map<string, string>([...people]);
  for (const r of [...(teams.data ?? []), ...(groups.data ?? [])] as Row[]) names.set(String(r.id), String(r.name));
  const counts = new Map<string, number>();
  for (const r of (teamMembers.data ?? []) as Row[]) counts.set(String(r.team_id), (counts.get(String(r.team_id)) ?? 0) + 1);
  for (const r of (groupMembers.data ?? []) as Row[]) counts.set(String(r.group_id), (counts.get(String(r.group_id)) ?? 0) + 1);
  // A group is named by who is in it, the first three by name.
  const memberRows = (groupMembers.data ?? []) as Row[];
  const memberNames = await buildDisplayNameMap(serviceClient, memberRows.map((r) => String(r.profile_id)));
  const members = new Map<string, string[]>();
  for (const r of memberRows) {
    const list = members.get(String(r.group_id)) ?? [];
    list.push(memberNames.get(String(r.profile_id)) ?? "Unknown");
    members.set(String(r.group_id), list);
  }
  for (const list of members.values()) list.sort((a, b) => a.localeCompare(b));
  return { names, counts, members };
}

/**
 * Who is in each team and group the caller could alert here, by name, A to Z: the active teams whose roster they
 * may read (their own, or every one for a global admin), the groups offered and any already alerted. Only for
 * whoever manages the place, so they can see who an alert would reach.
 */
async function membersOf(serviceClient: ServiceClient, caller: CallerTeams, groupIds: string[], shown: Row[]): Promise<Record<string, string[]>> {
  const { data: teamRows, error: teamError } = await serviceClient.from("teams").select("id").eq("is_active", true);
  if (teamError) throw teamError;
  const alerted = (kind: string) => shown.filter((a) => a.recipient_kind === kind).map((a) => String(a.recipient_id));
  const teamIds = rosterTeams([...new Set([...((teamRows ?? []) as Row[]).map((t) => String(t.id)), ...alerted("team")])], caller);
  const groups = [...new Set([...groupIds, ...alerted("group")])];
  const [teamMembers, groupMembers] = await Promise.all([
    selectForIds(teamIds, (chunk) => serviceClient.from("team_members").select("team_id, user_id").in("team_id", chunk).order("team_id").order("user_id")),
    selectForIds(groups, (chunk) => serviceClient.from("approver_group_members").select("group_id, profile_id").in("group_id", chunk).order("group_id").order("profile_id")),
  ]);
  const failed = teamMembers.error ?? groupMembers.error;
  if (failed) throw failed;
  const pairs = [
    ...teamMembers.data.map((r) => [String(r.team_id), String(r.user_id)]),
    ...groupMembers.data.map((r) => [String(r.group_id), String(r.profile_id)]),
  ];
  const names = await buildDisplayNameMap(serviceClient, pairs.map(([, person]) => person));
  const members: Record<string, string[]> = {};
  for (const [id, person] of pairs) (members[id] ??= []).push(names.get(person) ?? "Unknown");
  for (const list of Object.values(members)) list.sort((a, b) => a.localeCompare(b));
  return members;
}

/**
 * GET ?action=alerts&placeKind=&placeId=: the alerts on a client, engagement or folder. Whoever manages the
 * place sees every one, with the groups they may alert; everyone else sees the ones that reach them.
 */
export async function handleAlerts(serviceClient: ServiceClient, callerId: string, caller: CallerTeams, request: Request, params: URLSearchParams): Promise<Response> {
  const placeKind = params.get("placeKind") ?? "";
  const placeId = params.get("placeId") ?? "";
  if (!(ALERT_PLACES as readonly string[]).includes(placeKind) || !isUuid(placeId)) return jsonResponse({ error: "Invalid place." }, request, 400);
  try {
    const place = await placeFor(serviceClient, callerId, placeKind, placeId);
    if (!place?.seen) return jsonResponse({ error: "Not found." }, request, 404);
    const canManage = manages(place, caller);
    const [{ data, error }, groups, optedOut] = await Promise.all([
      serviceClient.from("alerts").select(ALERT_COLUMNS).eq("place_id", placeId).order("created_at"),
      groupsOf(serviceClient, callerId),
      optOutsOf(serviceClient, callerId),
    ]);
    if (error) throw error;
    const all = (data ?? []) as Row[];
    const shown = canManage ? all : all.filter((a) => reaches(a, callerId, caller, groups));
    const { names, counts, members } = await describe(serviceClient, shown);
    // The groups an alert here may name: the organisation's, and the place's team's.
    let offered: Row[] = [];
    if (canManage) {
      const { data: rows, error: groupError } = await serviceClient.from("approver_groups").select("id, name, team_id").or(`team_id.is.null,team_id.eq.${place.teamId}`).order("name");
      if (groupError) throw groupError;
      offered = (rows ?? []) as Row[];
    }
    return jsonResponse({
      canManage,
      alerts: shown.map((a) => {
        // Taken off a team's or group's alert, it no longer reaches them.
        const mine = reaches(a, callerId, caller, groups) && !optedOut.has(String(a.id));
        const self = a.recipient_kind === "person" && a.recipient_id === callerId;
        return {
          id: a.id,
          recipientKind: a.recipient_kind,
          recipientId: a.recipient_id,
          name: names.get(String(a.recipient_id)) ?? "Unknown",
          people: a.recipient_kind === "person" ? 1 : (counts.get(String(a.recipient_id)) ?? 0),
          // A group's first three members, to say who it is.
          memberNames: a.recipient_kind === "group" ? (members.get(String(a.recipient_id)) ?? []).slice(0, 3) : [],
          changes: a.changes,
          timing: a.timing,
          mine,
          canChange: self || canManage,
        };
      }),
      // A team's own group says which team, so the app can open it there.
      groups: offered.map((g) => ({ id: g.id, name: g.name, teamId: g.team_id ?? null })),
      members: canManage ? await membersOf(serviceClient, caller, offered.map((g) => String(g.id)), shown) : {},
    }, request);
  } catch (error) {
    return internalError(request, error, "read alerts");
  }
}

/** The recipient an alert names, checked: an active person, a team, or a group the place's team may use. */
async function recipientRefusal(serviceClient: ServiceClient, kind: string, id: string, place: Place): Promise<string | null> {
  if (kind === "person") {
    const { data, error } = await serviceClient.from("profiles").select("status").eq("id", id).maybeSingle();
    if (error) throw error;
    return data && data.status === "active" ? null : "That person can't be alerted: they aren't an active user.";
  }
  if (kind === "team") {
    const { data, error } = await serviceClient.from("teams").select("id").eq("id", id).maybeSingle();
    if (error) throw error;
    return data ? null : "That team no longer exists.";
  }
  const { data, error } = await serviceClient.from("approver_groups").select("team_id").eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) return "That group no longer exists.";
  return data.team_id === null || data.team_id === place.teamId ? null : "That group belongs to another team.";
}

/**
 * POST { placeKind, placeId, recipients: [{ kind, id }], changes, timing } (or one recipientKind and
 * recipientId): sets an alert for each, or changes the one already there for that recipient, all together or
 * none. Anyone who sees the place may alert themselves; others are alerted by whoever manages the place.
 */
export async function handleSaveAlert(serviceClient: ServiceClient, callerId: string, caller: CallerTeams, request: Request, payload: Record<string, unknown>): Promise<Response> {
  const input = parseAlertInput(payload);
  if ("error" in input) return jsonResponse({ error: input.error }, request, 400);
  try {
    const place = await placeFor(serviceClient, callerId, input.placeKind, input.placeId);
    const refused = alertRefusal({
      self: input.recipients.every((r) => r.kind === "person" && r.id === callerId),
      seen: place?.seen === true,
      manages: !!place && manages(place, caller),
    });
    if (refused || !place) return jsonResponse({ error: refused ?? "Not found." }, request, refused === "Not found." || !place ? 404 : 403);
    for (const recipient of input.recipients) {
      const wrong = await recipientRefusal(serviceClient, recipient.kind, recipient.id, place);
      if (wrong) return jsonResponse({ error: wrong }, request, 400);
    }
    const { data, error } = await serviceClient
      .from("alerts")
      .upsert(input.recipients.map((recipient) => ({
        place_kind: input.placeKind,
        place_id: input.placeId,
        team_id: place.teamId,
        recipient_kind: recipient.kind,
        recipient_id: recipient.id,
        changes: input.changes,
        timing: input.timing,
        created_by: callerId,
      })), { onConflict: "place_id,recipient_kind,recipient_id" })
      .select("id");
    if (error) throw error;
    const count = (data ?? []).length;
    return jsonResponse({ ids: (data ?? []).map((r) => r.id), message: count === 1 ? "Alert saved." : `${count} alerts saved.` }, request);
  } catch (error) {
    return internalError(request, error, "save alert");
  }
}

/** POST { alertId }: stops an alert. Your own, or any on a place you manage. */
export async function handleRemoveAlert(serviceClient: ServiceClient, callerId: string, caller: CallerTeams, request: Request, payload: Record<string, unknown>): Promise<Response> {
  if (!isUuid(payload.alertId)) return jsonResponse({ error: "Invalid alert." }, request, 400);
  try {
    const { data: alert, error } = await serviceClient.from("alerts").select(ALERT_COLUMNS).eq("id", payload.alertId).maybeSingle();
    if (error) throw error;
    if (!alert) return jsonResponse({ error: "That alert has already been removed." }, request, 404);
    const place = await placeFor(serviceClient, callerId, String(alert.place_kind), String(alert.place_id));
    const refused = alertRefusal({
      self: alert.recipient_kind === "person" && alert.recipient_id === callerId,
      seen: place?.seen === true,
      manages: !!place && manages(place, caller),
    });
    if (refused) return jsonResponse({ error: refused }, request, refused === "Not found." ? 404 : 403);
    const { error: deleteError } = await serviceClient.from("alerts").delete().eq("id", payload.alertId);
    if (deleteError) throw deleteError;
    return jsonResponse({ message: "Alert removed." }, request);
  } catch (error) {
    return internalError(request, error, "remove alert");
  }
}

/** The alerts that reach the caller, named, through a team or through a group, on places they see. */
async function alertsReaching(serviceClient: ServiceClient, callerId: string, caller: CallerTeams, groups: readonly string[]): Promise<Row[]> {
  const ors = [`and(recipient_kind.eq.person,recipient_id.eq.${callerId})`];
  if (caller.teamIds.length) ors.push(`and(recipient_kind.eq.team,recipient_id.in.(${caller.teamIds.join(",")}))`);
  if (groups.length) ors.push(`and(recipient_kind.eq.group,recipient_id.in.(${groups.join(",")}))`);
  const { data, error } = await serviceClient.from("alerts").select(ALERT_COLUMNS).or(ors.join(",")).order("created_at");
  if (error) throw error;
  return (data ?? []) as Row[];
}

/**
 * GET ?action=my_alerts: every alert that reaches the caller, wherever it is, so they can see where they are
 * told about changes and take themselves off. Each says where it is (its names from the client down, and how
 * to open it), whether it names them or comes through a team or group, and whether they took themselves off.
 * Places they no longer see are left out: they hear nothing from those.
 */
export async function handleMyAlerts(serviceClient: ServiceClient, callerId: string, caller: CallerTeams, request: Request): Promise<Response> {
  try {
    const [groups, optedOut] = await Promise.all([groupsOf(serviceClient, callerId), optOutsOf(serviceClient, callerId)]);
    const alerts = await alertsReaching(serviceClient, callerId, caller, groups);
    const placeIds = [...new Set(alerts.map((a) => String(a.place_id)))];
    if (placeIds.length === 0) return jsonResponse({ alerts: [] }, request);
    const { data: places, error: placeError } = await placesFor(serviceClient, callerId).in("id", placeIds);
    if (placeError) throw placeError;
    const seen = new Set(((places ?? []) as Row[]).filter((p) => p.seen === true).map((p) => String(p.id)));
    const shown = alerts.filter((a) => seen.has(String(a.place_id)));

    // Where each is: a folder's own record and path, an engagement's client, and the names of all of them.
    const ids = (kind: string) => shown.filter((a) => a.place_kind === kind).map((a) => String(a.place_id));
    const folderIds = ids("folder");
    const { data: folders, error: folderError } = folderIds.length
      ? await serviceClient.from("document_folders").select("id, client_id, engagement_id").in("id", folderIds)
      : { data: [], error: null };
    if (folderError) throw folderError;
    const folderRows = new Map(((folders ?? []) as Row[]).map((f) => [String(f.id), f]));
    const engagementIds = [...new Set([...ids("engagement"), ...[...folderRows.values()].map((f) => f.engagement_id).filter(Boolean).map(String)])];
    const { data: engagements, error: engagementError } = engagementIds.length
      ? await serviceClient.from("engagements").select("id, name, client_id").in("id", engagementIds)
      : { data: [], error: null };
    if (engagementError) throw engagementError;
    const engagementRows = new Map(((engagements ?? []) as Row[]).map((e) => [String(e.id), e]));
    const clientIds = [...new Set([
      ...ids("client"),
      ...[...folderRows.values()].map((f) => f.client_id).filter(Boolean).map(String),
      ...[...engagementRows.values()].map((e) => String(e.client_id)),
    ])];
    const { data: clients, error: clientError } = clientIds.length
      ? await serviceClient.from("clients").select("id, name").in("id", clientIds)
      : { data: [], error: null };
    if (clientError) throw clientError;
    const clientNames = new Map(((clients ?? []) as Row[]).map((c) => [String(c.id), String(c.name)]));
    const [paths, { names }] = await Promise.all([folderPaths(serviceClient, callerId, folderIds), describe(serviceClient, shown)]);

    const where = (a: Row) => {
      const id = String(a.place_id);
      if (a.place_kind === "client") return { record: "client", recordId: id, names: [clientNames.get(id) ?? ""] };
      const folder = a.place_kind === "folder" ? folderRows.get(id) : undefined;
      const engagementId = a.place_kind === "engagement" ? id : folder?.engagement_id ? String(folder.engagement_id) : null;
      const engagement = engagementId ? engagementRows.get(engagementId) : undefined;
      const clientId = engagement ? String(engagement.client_id) : String(folder?.client_id ?? "");
      const top = [clientNames.get(clientId) ?? "", ...(engagement ? [String(engagement.name)] : [])];
      return {
        record: engagementId ? "engagement" : "client",
        recordId: engagementId ?? clientId,
        names: folder ? [...top, ...(paths.get(id) ?? [])] : top,
      };
    };

    return jsonResponse({
      alerts: shown.map((a) => {
        const at = where(a);
        return {
          id: a.id,
          placeKind: a.place_kind,
          placeId: a.place_id,
          record: at.record,
          recordId: at.recordId,
          // The team the place is in: the list reaches across all the caller's teams, and the app opens a place within one.
          teamId: a.team_id,
          where: at.names.filter((n) => n.length > 0),
          recipientKind: a.recipient_kind,
          // The team or group it comes through; blank when it names the caller.
          through: a.recipient_kind === "person" ? "" : names.get(String(a.recipient_id)) ?? "Unknown",
          changes: a.changes,
          timing: a.timing,
          optedOut: optedOut.has(String(a.id)),
        };
      }),
    }, request);
  } catch (error) {
    return internalError(request, error, "read your alerts");
  }
}

/**
 * POST { alertId, optedOut }: takes the caller off a team's or group's alert, or puts them back on. The alert
 * stays as it is for everyone else. Their own alerts are removed with remove_alert instead.
 */
export async function handleOptOutAlert(serviceClient: ServiceClient, callerId: string, caller: CallerTeams, request: Request, payload: Record<string, unknown>): Promise<Response> {
  if (!isUuid(payload.alertId) || typeof payload.optedOut !== "boolean") return jsonResponse({ error: "Invalid alert." }, request, 400);
  try {
    const { data: alert, error } = await serviceClient.from("alerts").select(ALERT_COLUMNS).eq("id", payload.alertId).maybeSingle();
    if (error) throw error;
    const groups = await groupsOf(serviceClient, callerId);
    if (!alert || alert.recipient_kind === "person" || !reaches(alert, callerId, caller, groups)) {
      return jsonResponse({ error: "That alert doesn't come to you through a team or group." }, request, 404);
    }
    const { error: writeError } = payload.optedOut
      ? await serviceClient.from("alert_opt_outs").upsert({ alert_id: alert.id, profile_id: callerId }, { onConflict: "alert_id,profile_id", ignoreDuplicates: true })
      : await serviceClient.from("alert_opt_outs").delete().eq("alert_id", alert.id).eq("profile_id", callerId);
    if (writeError) throw writeError;
    return jsonResponse({ message: payload.optedOut ? "You won't get this alert." : "You'll get this alert again." }, request);
  } catch (error) {
    return internalError(request, error, "change your alert");
  }
}
