import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { isTimeZone } from "../_shared/app-date.ts";
import { loadOrgLocale } from "../_shared/organisation-locale.ts";
import { selectForIds } from "../_shared/paging.ts";
import { type CallerTeams } from "../_shared/permissions.ts";
import {
  entryOf, parseAuditFilters, parseScope, scopeRefusal, type AuditCursor, type AuditFilters, type AuditLine, type AuditReader, type AuditScope, type PlaceNames,
} from "../_shared/audit-rules.ts";
import { itemNow, type ItemNow } from "../_shared/dashboard-rules.ts";
import { isUuid } from "../_shared/validation.ts";
import { placeSight, shownDetail } from "../_shared/place-refs.ts";

// The audit log's function: what every handler is given, and how a scope is checked and its lines are read.

export type Row = Record<string, unknown>;

export interface AuditContext {
  request: Request;
  serviceClient: ServiceClient;
  callerId: string;
  teams: CallerTeams;
  /** What the caller may read: whether they are an auditor, the teams they run and the engagements they own. */
  reader: AuditReader;
  /** The request's body; empty for a read. */
  payload: Row;
  /** The assistant reading for the caller, named on the line a search writes; unset in the app. */
  via?: string;
}

/** The caller as the audit log sees them. Throws on a read error. */
export async function loadReader(serviceClient: ServiceClient, callerId: string, teams: CallerTeams): Promise<AuditReader> {
  const [auditor, owned] = await Promise.all([
    serviceClient.from("auditors").select("profile_id").eq("profile_id", callerId).maybeSingle(),
    serviceClient.from("engagement_owners").select("engagement_id").eq("profile_id", callerId).order("engagement_id").limit(1000),
  ]);
  if (auditor.error ?? owned.error) throw auditor.error ?? owned.error;
  return {
    auditor: !!auditor.data,
    adminTeamIds: teams.adminTeamIds,
    ownedEngagementIds: ((owned.data ?? []) as Row[]).map((o) => String(o.engagement_id)),
  };
}

/** A scope the caller may read, with what it is called for the line that says it was read. */
export interface CheckedScope {
  scope: AuditScope;
  teamId: string | null;
  engagementId: string | null;
  /** "Everything", or the team's or engagement's name in quotation marks. */
  label: string;
}

/**
 * The scope and filters a read or an export names (`scope`, `id`, `from`, `to`, `zone` or `timeZone`, `actorIds`,
 * `actions`, `kinds`, `search`), checked: the caller may read that scope, or the response that refuses them.
 */
export async function checkedSearch(ctx: AuditContext, raw: Row): Promise<{ scope: CheckedScope; filters: AuditFilters; zone: string } | Response> {
  const { request, serviceClient, reader } = ctx;
  const parsed = parseScope(raw.scope, raw.id);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  const filters = parseAuditFilters(raw);
  if (!filters.ok) return jsonResponse({ error: filters.error }, request, 400);
  const { scope } = parsed;
  try {
    // A team or engagement that has gone still has its lines, for whoever may read them.
    const named = scope.kind === "team"
      ? await serviceClient.from("teams").select("name").eq("id", scope.id).maybeSingle()
      : scope.kind === "project"
      ? await serviceClient.from("engagements").select("name, team_id").eq("id", scope.id).maybeSingle()
      : { data: null, error: null };
    if (named.error) throw named.error;
    const refusal = scopeRefusal(scope, reader, typeof named.data?.team_id === "string" ? named.data.team_id : null);
    if (refusal) return jsonResponse({ error: refusal }, request, 403);
    // The days are whole days where the reader is, when their PC says where; else the organisation's.
    const sent = String(raw.zone ?? raw.timeZone ?? "").trim();
    const zone = isTimeZone(sent) ? sent : (await loadOrgLocale(serviceClient)).timeZone;
    const name = typeof named.data?.name === "string" ? `"${named.data.name}"` : "one that has gone";
    return {
      scope: {
        scope,
        teamId: scope.kind === "team" ? scope.id : null,
        engagementId: scope.kind === "project" ? scope.id : null,
        label: scope.kind === "all" ? "Everything" : scope.kind === "team" ? `Team ${name}` : `Engagement ${name}`,
      },
      filters: filters.filters,
      zone,
    };
  } catch (error) {
    return internalError(request, error, "audit scope");
  }
}

/** A page of a scope's rows, newest first, after `cursor`. At most 1,000 a call. Throws on a read error. */
/**
 * When place names in a line's detail went in by id (place-refs.ts), so each reader is told only the ones they see.
 * Older lines' details can name a place the reader doesn't see, so only an auditor's search looks in them.
 */
export const DETAIL_NAMES_BY_ID_FROM = "2026-12-28T15:00:00Z";

export async function readRows(
  serviceClient: ServiceClient,
  search: { scope: CheckedScope; filters: AuditFilters; zone: string },
  cursor: AuditCursor | null,
  limit: number,
  auditor: boolean,
): Promise<Row[]> {
  const { scope, filters, zone } = search;
  const { data, error } = await serviceClient.rpc("audit_entries", {
    p_team: scope.teamId,
    p_engagement: scope.engagementId,
    p_from: filters.from,
    p_to: filters.to,
    p_zone: zone,
    p_actors: filters.actorIds,
    p_actions: filters.actions,
    p_kinds: filters.kinds,
    p_search: filters.search,
    p_before_at: cursor?.at ?? null,
    p_before_id: cursor?.id ?? null,
    p_limit: limit,
    p_detail_from: auditor ? null : DETAIL_NAMES_BY_ID_FROM,
  });
  if (error) throw error;
  return (data ?? []) as Row[];
}

/**
 * Rows as the app is sent them, with the names of the places they name as they are called now. A place a line's
 * detail names (a copy's or a move's) is named only to a reader who sees it, or to an auditor (`viewer.all`).
 * Throws on a read error.
 */
export async function toLines(serviceClient: ServiceClient, rows: readonly Row[], viewer: { callerId: string; all: boolean }): Promise<AuditLine[]> {
  const named = async (table: string, column: string): Promise<Map<string, string>> => {
    const ids = [...new Set(rows.map((r) => r[column]).filter((id): id is string => typeof id === "string"))];
    if (ids.length === 0) return new Map();
    const { data, error } = await selectForIds(ids, (chunk) => serviceClient.from(table).select("id, name").in("id", chunk).order("id"));
    if (error) throw error;
    return new Map(data.map((r) => [String(r.id), String(r.name)]));
  };
  const [teams, clients, engagements, boards] = await Promise.all([
    named("teams", "team_id"), named("clients", "client_id"), named("engagements", "engagement_id"), named("boards", "board_id"),
  ]);
  const names: PlaceNames = { teams, clients, engagements, boards };
  const lines = rows.map((row) => entryOf(row, names));
  const sight = await placeSight(serviceClient, viewer, lines);
  return lines.map((line) => ({ ...line, detail: shownDetail(line.action, line.detail, sight) }));
}

/**
 * Lines with where each one's item is now (`item`: a file's record and folder, a card's board, or `gone`), so the
 * app can go to it from an opened line. Ids only: what the caller may open is checked when they open it. Throws
 * on a read error.
 */
export async function withItems(serviceClient: ServiceClient, lines: readonly AuditLine[]): Promise<(AuditLine & { item: ItemNow | null })[]> {
  // Only ids that are ids: an odd one in an imported line would make the whole read fail.
  const ids = (kind: string) => [...new Set(lines.filter((l) => l.targetKind === kind && isUuid(l.targetId)).map((l) => l.targetId as string))];
  const read = async (kind: string, table: string, columns: string): Promise<Map<string, Row>> => {
    const wanted = ids(kind);
    if (wanted.length === 0) return new Map();
    const { data, error } = await selectForIds(wanted, (chunk) => serviceClient.from(table).select(columns).in("id", chunk).order("id"));
    if (error) throw error;
    return new Map((data as Row[]).map((r) => [String(r.id), r]));
  };
  const [files, cards, clients, engagements] = await Promise.all([
    read("file", "files", "id, family_id, client_id, engagement_id, folder_id, archived_at"),
    read("card", "board_cards", "id, board_id, archived_at, boards(archived_at)"),
    read("client", "clients", "id, archived_at"),
    read("engagement", "engagements", "id, archived_at"),
  ]);
  const found: Record<string, Map<string, Row>> = { file: files, card: cards, client: clients, engagement: engagements };
  return lines.map((line) => {
    if (!found[line.targetKind] || !isUuid(line.targetId)) return { ...line, item: null };
    const row = found[line.targetKind].get(line.targetId);
    // A card's board that has been archived takes the card with it.
    const board = (row?.boards ?? null) as { archived_at?: unknown } | null;
    const shaped = row && line.targetKind === "card" ? { ...row, board_archived: board?.archived_at != null } : row;
    return { ...line, item: itemNow(line.targetKind, shaped) };
  });
}
