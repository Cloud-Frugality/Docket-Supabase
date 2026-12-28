import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { callerLevel, LEVEL_OWN } from "../_shared/permissions.ts";
import { clientsFor, engagementsFor, registerFor } from "../_shared/document-access-load.ts";
import { boardLevel, BOARDS_OFF, homeSeen, type AccessEntry, type AccessKind } from "../_shared/boards.ts";
import { writeAudit } from "../_shared/audit.ts";
import { removedFileReadable } from "../_shared/document-handlers.ts";
import { getEnvVars } from "../_shared/env.ts";
import {
  cursorIsOurs, dashboardFilterText, DASHBOARD_SCOPE, HISTORY_KINDS, MAX_AUDIT_PEOPLE, MAX_ITEM_ENTRIES, parseCursor, parseDashboardFilter, parseLimit, recordHistoryRefusal, searchText, signedCursor,
} from "../_shared/audit-rules.ts";
import { MAX_CARD_LIST, parseCardList, parseDashboardSpan, spanText, type DashboardSpan } from "../_shared/dashboard-rules.ts";
import { checkedSearch, readRows, toLines, withItems, type AuditContext, type Row } from "./context.ts";

// The audit log's reads.

/**
 * GET ?action=scopes: the logs the caller may read, for the app to offer: whether they are an auditor, the
 * teams they are an admin of and the engagements they own. Nothing in any of them means no Audit Log page.
 */
export async function readScopes(ctx: AuditContext): Promise<Response> {
  const { request, serviceClient, reader, teams } = ctx;
  const none = Promise.resolve({ data: [] as Row[], error: null });
  try {
    const [teamRows, projectRows] = await Promise.all([
      reader.adminTeamIds.length ? serviceClient.from("teams").select("id, name").in("id", [...reader.adminTeamIds]).order("name") : none,
      reader.ownedEngagementIds.length
        ? serviceClient.from("engagements").select("id, name, client_id, team_id, clients(name)").in("id", [...reader.ownedEngagementIds]).order("name")
        : none,
    ]);
    if (teamRows.error ?? projectRows.error) throw teamRows.error ?? projectRows.error;
    return jsonResponse({
      auditor: reader.auditor,
      // Choosing the auditors is a global admin's, whether or not they are one.
      canSetAuditors: teams.globalAdmin,
      teams: ((teamRows.data ?? []) as Row[]).map((t) => ({ id: t.id, name: t.name })),
      projects: ((projectRows.data ?? []) as Row[]).map((e) => ({
        id: e.id,
        name: e.name,
        clientId: e.client_id,
        clientName: String((e.clients as { name?: unknown } | null)?.name ?? ""),
        teamId: e.team_id,
      })),
    }, request);
  } catch (error) {
    return internalError(request, error, "audit scopes");
  }
}

/**
 * GET ?action=log&scope=all|team|project&id=&from=&to=&zone=&actorIds=&actions=&kinds=&search=&cursor=&limit=:
 * a page of the log, newest first, with `nextCursor` while more follow. The first page of a search is itself
 * written to the log (`audit_viewed`); the pages after it are not, but only a cursor this gave out for the same
 * search makes a later page.
 */
export async function readLog(ctx: AuditContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const search = await checkedSearch(ctx, Object.fromEntries(params));
  if (search instanceof Response) return search;
  const cursor = parseCursor(params.get("cursor"));
  if (cursor === false) return jsonResponse({ error: "Invalid cursor." }, request, 400);
  const limit = parseLimit(params.get("limit"));
  const env = getEnvVars();
  const secret = "error" in env ? "" : env.secretKey;
  const searched = JSON.stringify([callerId, search.scope.scope, search.filters, search.zone]);
  try {
    const firstPage = !cursor || !(await cursorIsOurs(secret, searched, cursor));
    // One more than the page, to know whether another follows.
    const rows = await readRows(serviceClient, search, cursor, limit + 1, ctx.reader.auditor);
    const page = rows.slice(0, limit);
    // Each with where its item is now, so an opened line can go to it.
    const entries = await withItems(serviceClient, await toLines(serviceClient, page, { callerId, all: ctx.reader.auditor }));
    if (firstPage) {
      await writeAudit(serviceClient, {
        actor: callerId,
        action: "audit_viewed",
        kind: "audit_log",
        targetName: search.scope.label,
        teamId: search.scope.teamId,
        engagementId: search.scope.engagementId,
        // An assistant reading for the person is named, as its changes are.
        detail: searchText(search.scope.label, search.filters) + (ctx.via ? `. By the assistant "${ctx.via}"` : ""),
      });
    }
    return jsonResponse({ entries, nextCursor: rows.length > limit ? await signedCursor(secret, searched, page[page.length - 1]) : null }, request);
  } catch (error) {
    return internalError(request, error, "audit log");
  }
}

/** GET ?action=people&scope=&id=: the people with a line in that scope, by name, for the filter. */
export async function readPeople(ctx: AuditContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const search = await checkedSearch(ctx, { scope: params.get("scope"), id: params.get("id") });
  if (search instanceof Response) return search;
  const { data, error } = await serviceClient.rpc("audit_people", { p_team: search.scope.teamId, p_engagement: search.scope.engagementId, p_limit: MAX_AUDIT_PEOPLE });
  if (error) return internalError(request, error, "audit people");
  return jsonResponse({ people: ((data ?? []) as Row[]).map((p) => ({ id: p.id, name: p.name ?? "Unknown" })) }, request);
}

/**
 * GET ?action=dashboard&scope=all|team&id=&days=7|30|90|365&zone= (or &start=&end=, two days): the dashboard's
 * numbers for everything or one team: what is held (files, storage, kinds, categories, statuses, the largest
 * clients, what needs someone), and what happened in the span (files added over time, the most active people,
 * what was done, the files opened most, who opened far more than usual).
 * `cards` is the same for the boards' cards: open, overdue, added and finished, by person, board, priority,
 * status and how long open.
 * A click on it narrows it (`person`, `did`, `from`, `endings`, `client`, `category`, `status`, `approval`):
 * every number then counts only what matches, but the chart a pick was made on, which keeps its other marks.
 * It names people, so it is for whoever may read that scope's log, and reading it is written to the log.
 */
export async function readDashboard(ctx: AuditContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  if (params.get("scope") === "project") return jsonResponse({ error: DASHBOARD_SCOPE }, request, 400);
  const raw = Object.fromEntries(params);
  const span = parseDashboardSpan(raw);
  if (!span.ok) return jsonResponse({ error: span.error }, request, 400);
  const picked = parseDashboardFilter(raw);
  if (!picked.ok) return jsonResponse({ error: picked.error }, request, 400);
  const search = await checkedSearch(ctx, { scope: params.get("scope"), id: params.get("id"), zone: params.get("zone") });
  if (search instanceof Response) return search;
  try {
    // The files' numbers and the cards', counted side by side.
    const asked = { p_team: search.scope.teamId, p_zone: search.zone, p_filter: picked.filter, ...spanAsked(span.span) };
    const [files, cards] = await Promise.all([serviceClient.rpc("dashboard_summary", asked), serviceClient.rpc("dashboard_cards", asked)]);
    if (files.error) throw files.error;
    if (cards.error) throw cards.error;
    const data = { ...(files.data as Row), cards: cards.data };
    await writeAudit(serviceClient, {
      actor: callerId,
      action: "audit_viewed",
      kind: "audit_log",
      targetName: search.scope.label,
      teamId: search.scope.teamId,
      detail: `Dashboard for ${search.scope.label}, ${spanText(span.span)}${dashboardFilterText(picked.filter)}` + (ctx.via ? `. By the assistant "${ctx.via}"` : ""),
    });
    return jsonResponse(data, request);
  } catch (error) {
    return internalError(request, error, "dashboard");
  }
}

// The span as the dashboard's SQL takes it. Two days go only when picked, so this still calls the SQL before
// 20270102000301 as it was.
function spanAsked(span: DashboardSpan): Row {
  return span.start ? { p_days: span.days, p_start: span.start, p_end: span.end } : { p_days: span.days };
}

/**
 * GET ?action=card_list&scope=all|team&id=&which=&zone=&person=&client=&days= (or &start=&end=): the cards one of
 * the dashboard's card numbers counts (`which`: open, unassigned, blocked, overdue, soon, later, nodue, finished,
 * age0 to age4), by the same scope and picks, 200 at most with `total`. For whoever may read the dashboard, and
 * written to the log as it is.
 */
export async function readCardList(ctx: AuditContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  if (params.get("scope") === "project") return jsonResponse({ error: DASHBOARD_SCOPE }, request, 400);
  const raw = Object.fromEntries(params);
  const which = parseCardList(params.get("which"));
  if (!which.ok) return jsonResponse({ error: which.error }, request, 400);
  const span = parseDashboardSpan(raw);
  if (!span.ok) return jsonResponse({ error: span.error }, request, 400);
  const picked = parseDashboardFilter(raw);
  if (!picked.ok) return jsonResponse({ error: picked.error }, request, 400);
  const search = await checkedSearch(ctx, { scope: params.get("scope"), id: params.get("id"), zone: params.get("zone") });
  if (search instanceof Response) return search;
  try {
    const { data, error } = await serviceClient.rpc("dashboard_card_list", {
      p_team: search.scope.teamId, p_zone: search.zone, p_filter: picked.filter, p_which: which.which, ...spanAsked(span.span), p_limit: MAX_CARD_LIST,
    });
    if (error) throw error;
    await writeAudit(serviceClient, {
      actor: callerId,
      action: "audit_viewed",
      kind: "audit_log",
      targetName: search.scope.label,
      teamId: search.scope.teamId,
      detail: `Dashboard's cards (${which.which}) for ${search.scope.label}, ${spanText(span.span)}${dashboardFilterText(picked.filter)}`,
    });
    return jsonResponse(data, request);
  } catch (error) {
    return internalError(request, error, "dashboard cards");
  }
}

/**
 * The file an id names (a version's or the file's own), if the caller may see it: one removed altogether only
 * if the recycle bin shows it to them, as its own history has it. Throws on a read error.
 */
async function seenFile(ctx: AuditContext, id: string): Promise<string | null> {
  const level = await callerLevel(ctx.serviceClient, ctx.callerId, "Documents", "read");
  if (level === 0) return null;
  // One column at a time, so each read goes by its index.
  for (const column of ["family_id", "id"]) {
    const { data, error } = await registerFor(ctx.serviceClient, ctx.callerId, "family_id", undefined, level === LEVEL_OWN).eq(column, id).limit(1);
    if (error) throw error;
    const familyId = data?.[0]?.family_id;
    if (typeof familyId !== "string") continue;
    const versions = await registerFor(ctx.serviceClient, ctx.callerId, "archived_at, uploaded_by, file_uploaded_by", undefined, level === LEVEL_OWN)
      .eq("family_id", familyId);
    if (versions.error) throw versions.error;
    const rows = (versions.data ?? []) as Row[];
    if (rows.some((r) => r.archived_at) &&
      !(await removedFileReadable(ctx.serviceClient, ctx.callerId, level, familyId, rows.flatMap((r) => [r.uploaded_by, r.file_uploaded_by])))) {
      return null;
    }
    return familyId;
  }
  return null;
}

/**
 * Whether the caller may see a card: its board is one they can view, the client or engagement the board
 * belongs to is one they see, and boards are switched on. Throws on a read error.
 */
async function seenCard(ctx: AuditContext, id: string): Promise<boolean | Response> {
  const { request, serviceClient, callerId, teams } = ctx;
  const [org, card, groups] = await Promise.all([
    serviceClient.from("organisations").select("boards_enabled").order("created_at").limit(1).maybeSingle(),
    serviceClient.from("board_cards").select("board_id, boards(team_id, client_id, engagement_id)").eq("id", id).maybeSingle(),
    serviceClient.from("approver_group_members").select("group_id").eq("profile_id", callerId),
  ]);
  if (org.error ?? card.error ?? groups.error) throw org.error ?? card.error ?? groups.error;
  if (org.data?.boards_enabled === false) return jsonResponse({ error: BOARDS_OFF }, request, 400);
  if (!card.data) return false;
  const board = (card.data.boards ?? {}) as { team_id?: unknown; client_id?: unknown; engagement_id?: unknown };
  const clientId = typeof board.client_id === "string" ? board.client_id : null;
  const engagementId = typeof board.engagement_id === "string" ? board.engagement_id : null;
  // A board of a client or engagement they can't see is not there for them, as board_administration has it.
  if (clientId || engagementId) {
    const home = engagementId
      ? await engagementsFor(serviceClient, callerId, "id").eq("id", engagementId).maybeSingle()
      : await clientsFor(serviceClient, callerId, "id").eq("id", clientId).maybeSingle();
    if (home.error) throw home.error;
    const seen = new Set(home.data ? [String(home.data.id)] : []);
    if (!homeSeen({ clientId, engagementId }, seen, seen)) return false;
  }
  const { data: access, error } = await serviceClient.from("board_access").select("principal_kind, principal_id, can_edit, can_comment").eq("board_id", card.data.board_id);
  if (error) throw error;
  const entries: AccessEntry[] = ((access ?? []) as Row[]).map((a) => ({
    kind: a.principal_kind as AccessKind, id: String(a.principal_id), canEdit: a.can_edit === true, canComment: a.can_edit === true || a.can_comment === true,
  }));
  // The one rule for who sees a board, as board_administration reads it.
  const caller = { callerId, ...teams, groupIds: ((groups.data ?? []) as Row[]).map((g) => String(g.group_id)) };
  return boardLevel(caller, String(board.team_id), entries) !== "none";
}

/**
 * GET ?action=item&kind=file|card|client|engagement&id=: everything the log holds about one file (by its family
 * id or a version's id), card, client or engagement, newest first. A file's or card's is for whoever can see it;
 * a client's or engagement's for whoever may read its team's or engagement's log. Reading it is not itself logged.
 */
export async function readItem(ctx: AuditContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const kind = params.get("kind");
  const id = (params.get("id") ?? "").trim().toLowerCase();
  if (!(HISTORY_KINDS as readonly unknown[]).includes(kind)) return jsonResponse({ error: "kind must be file, card, client or engagement." }, request, 400);
  if (!isUuid(id)) return jsonResponse({ error: `Invalid ${kind === "file" ? "document" : kind}.` }, request, 400);
  try {
    let targetId: string | null = id;
    if (kind === "file") targetId = await seenFile(ctx, id);
    else if (kind === "client" || kind === "engagement") {
      const { data, error } = await serviceClient.from(kind === "client" ? "clients" : "engagements").select("team_id").eq("id", id).maybeSingle();
      if (error) throw error;
      const refusal = recordHistoryRefusal(kind, id, ctx.reader, typeof data?.team_id === "string" ? data.team_id : null);
      if (refusal) return jsonResponse({ error: refusal }, request, 403);
    } else {
      const seen = await seenCard(ctx, id);
      if (seen instanceof Response) return seen;
      if (!seen) targetId = null;
    }
    if (!targetId) return jsonResponse({ error: kind === "file" ? "Document not found." : "Card not found." }, request, 404);
    const { data, error } = await serviceClient.from("audit_log").select("*")
      .eq("target_kind", kind).eq("target_id", targetId)
      .order("at", { ascending: false }).order("id", { ascending: false }).limit(MAX_ITEM_ENTRIES);
    if (error) throw error;
    return jsonResponse({ entries: await toLines(serviceClient, (data ?? []) as Row[], { callerId: ctx.callerId, all: ctx.reader.auditor }) }, request);
  } catch (error) {
    return internalError(request, error, "audit item");
  }
}

/** GET ?action=auditors: who the auditors are, by name. For global admins, who choose them, and for auditors. */
export async function readAuditors(ctx: AuditContext): Promise<Response> {
  const { request, serviceClient, reader, teams } = ctx;
  if (!teams.globalAdmin && !reader.auditor) {
    return jsonResponse({ error: "Only a global admin or an auditor can see who the auditors are." }, request, 403);
  }
  const { data, error } = await serviceClient.from("auditors").select("profile_id, added_by, added_at").order("added_at").limit(1000);
  if (error) return internalError(request, error, "auditors");
  const rows = (data ?? []) as Row[];
  const names = await buildDisplayNameMap(serviceClient, rows.flatMap((r) => [r.profile_id, r.added_by]).filter((id): id is string => typeof id === "string"));
  return jsonResponse({
    auditors: rows
      .map((r) => ({
        id: r.profile_id,
        displayName: names.get(String(r.profile_id)) ?? "Unknown",
        addedAtUtc: r.added_at,
        // Null when whoever added them has since been deleted.
        addedByDisplayName: typeof r.added_by === "string" ? (names.get(r.added_by) ?? "Unknown") : null,
      }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName)),
    canSet: teams.globalAdmin,
  }, request);
}
