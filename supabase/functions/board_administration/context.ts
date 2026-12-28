import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUuid } from "../_shared/validation.ts";
import { type AdminEventInput } from "../_shared/admin-events.ts";
import { type AuditEntry, type AuditOnlyAction } from "../_shared/audit.ts";
import { storedFields, type CategoryField } from "../_shared/document-fields.ts";
import { selectForIds } from "../_shared/paging.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { clientsFor, engagementsFor } from "../_shared/document-access-load.ts";
import { callerTeams } from "../_shared/permissions.ts";
import { stageFacts, type StageFacts } from "../_shared/card-status.ts";
import {
  ARCHIVED_BOARD, ARCHIVED_CARD, boardLevel, homeSeen, levelRefusal, reaches, storedFieldRules, type AccessEntry, type AccessKind, type BoardCaller,
  type BoardLevel, type FieldRules,
} from "../_shared/boards.ts";

// Boards: what every handler here is given, and how a board or a card is read for the caller. Who may do
// what is boardLevel (boards.ts): a board is read here once, with the caller's level on it, before anything
// is done to it. A board that belongs to a client or an engagement the caller does not see is not there for
// them, whatever its list says and whoever they are: the same rule the Documents page reads by.

export type Row = Record<string, unknown>;

export interface BoardContext {
  request: Request;
  serviceClient: ServiceClient;
  callerId: string;
  /** The caller's teams and groups, which settle their level on each board. */
  caller: BoardCaller;
  /** The request's body; empty for a read. */
  payload: Row;
  /** One line of admin history, by the caller. */
  history: (event: Omit<AdminEventInput, "actor">) => Promise<void>;
}

/** The groups (approver groups) the caller is in. Throws on a read error. */
export async function groupsOf(serviceClient: ServiceClient, callerId: string): Promise<string[]> {
  const { data, error } = await serviceClient.from("approver_group_members").select("group_id").eq("profile_id", callerId);
  if (error) throw error;
  return ((data ?? []) as Row[]).map((r) => String(r.group_id));
}

/** The caller as the boards' rules need them: their teams, the ones they are an admin of, and their groups. Throws on a read error. */
export async function callerOf(serviceClient: ServiceClient, callerId: string, fresh = false): Promise<BoardCaller> {
  const [teams, groupIds] = await Promise.all([callerTeams(serviceClient, callerId, fresh), groupsOf(serviceClient, callerId)]);
  return { callerId, globalAdmin: teams.globalAdmin, teamIds: teams.teamIds, adminTeamIds: teams.adminTeamIds, groupIds };
}

// The organisation's switch is read by every request and changes a few times a year, so each running
// function keeps it for half a minute, as the other settings are kept.
let keptSwitch: { until: number; on: boolean } | null = null;

/** Whether the organisation has boards switched on. Throws on a read error. */
export async function boardsEnabled(serviceClient: ServiceClient): Promise<boolean> {
  if (keptSwitch && keptSwitch.until > Date.now()) return keptSwitch.on;
  const { data, error } = await serviceClient.from("organisations").select("boards_enabled").order("created_at").limit(1).maybeSingle();
  if (error) throw error;
  keptSwitch = { until: Date.now() + 30_000, on: data?.boards_enabled !== false };
  return keptSwitch.on;
}

/** A board as the caller stands to it. */
export interface Board {
  id: string;
  teamId: string;
  name: string;
  /** Its ID: B- and eight characters, given by the database and never changed. */
  code: string;
  description: string;
  clientId: string | null;
  engagementId: string | null;
  fields: CategoryField[];
  /** Which columns each field shows in, is required in and can't be left without. A column since removed may still be named. */
  fieldRules: FieldRules;
  /** Put away: it reads as it was, and nothing on it changes until it is restored. */
  archived: boolean;
  /** After how many days in the Done column a card is archived by itself; null for never. */
  archiveDoneDays: number | null;
  level: BoardLevel;
}

export const BOARD_COLUMNS = "id, team_id, name, code, description, client_id, engagement_id, fields, field_rules, archived_at, archive_done_days";

const entryOf = (row: Row): AccessEntry => ({
  kind: row.principal_kind as AccessKind,
  id: String(row.principal_id),
  canEdit: row.can_edit === true,
  canComment: row.can_edit === true || row.can_comment === true,
});

/** Each board's list of who may see it, by board. Throws on a read error. */
export async function accessOf(serviceClient: ServiceClient, boardIds: readonly string[]): Promise<Map<string, AccessEntry[]>> {
  const { data, error } = await selectForIds(boardIds, (chunk) =>
    serviceClient.from("board_access").select("board_id, principal_kind, principal_id, can_edit, can_comment").in("board_id", chunk)
      .order("board_id").order("principal_kind").order("principal_id")
  );
  if (error) throw error;
  const byBoard = new Map<string, AccessEntry[]>();
  for (const row of data) byBoard.set(String(row.board_id), [...(byBoard.get(String(row.board_id)) ?? []), entryOf(row)]);
  return byBoard;
}

/**
 * The clients and engagements these boards belong to that the caller sees, in two reads however many boards
 * there are (clients_for and engagements_for, the Documents page's own rule). Throws on a read error.
 */
async function seenHomes(ctx: BoardContext, rows: readonly Row[]): Promise<{ clients: Set<string>; engagements: Set<string> }> {
  const { serviceClient, callerId } = ctx;
  const ids = (values: unknown[]) => [...new Set(values.filter((v): v is string => typeof v === "string"))];
  const engagementIds = ids(rows.map((r) => r.engagement_id));
  // A board tied to an engagement goes by the engagement alone.
  const clientIds = ids(rows.filter((r) => typeof r.engagement_id !== "string").map((r) => r.client_id));
  const none = Promise.resolve({ data: [] as Row[], error: null });
  const [clients, engagements] = await Promise.all([
    clientIds.length ? selectForIds(clientIds, (chunk) => clientsFor(serviceClient, callerId, "id").in("id", chunk).order("id")) : none,
    engagementIds.length ? selectForIds(engagementIds, (chunk) => engagementsFor(serviceClient, callerId, "id").in("id", chunk).order("id")) : none,
  ]);
  if (clients.error ?? engagements.error) throw clients.error ?? engagements.error;
  return {
    clients: new Set(clients.data.map((c) => String(c.id))),
    engagements: new Set(engagements.data.map((e) => String(e.id))),
  };
}

/** Board rows as boards, each with the caller's level on it. Throws on a read error. */
export async function withLevels(ctx: BoardContext, rows: readonly Row[]): Promise<Board[]> {
  const [access, homes] = await Promise.all([accessOf(ctx.serviceClient, rows.map((r) => String(r.id))), seenHomes(ctx, rows)]);
  return rows.map((r) => {
    const clientId = typeof r.client_id === "string" ? r.client_id : null;
    const engagementId = typeof r.engagement_id === "string" ? r.engagement_id : null;
    return {
      id: String(r.id),
      teamId: String(r.team_id),
      name: String(r.name),
      code: String(r.code),
      description: String(r.description ?? ""),
      clientId,
      engagementId,
      fields: storedFields(r.fields),
      fieldRules: storedFieldRules(r.field_rules, storedFields(r.fields)),
      archived: !!r.archived_at,
      archiveDoneDays: typeof r.archive_done_days === "number" ? r.archive_done_days : null,
      // Admins too: an admin who can't see the client can't see its board.
      level: homeSeen({ clientId, engagementId }, homes.clients, homes.engagements)
        ? boardLevel(ctx.caller, String(r.team_id), access.get(String(r.id)) ?? [])
        : "none",
    };
  });
}

/** Whether the request is a change: a read of something archived is always given. */
const changing = (ctx: BoardContext) => ctx.request.method !== "GET";

/**
 * One board, for a caller who must at least view, comment on, edit or manage it, or the response that
 * refuses them. A board they can't see reads as not there. A change to an archived board is refused unless
 * `archivedOk` says this one may be made (restoring it, deleting it).
 */
export async function loadBoard(ctx: BoardContext, id: unknown, need: BoardLevel, options: { archivedOk?: boolean } = {}): Promise<Board | Response> {
  const { request, serviceClient } = ctx;
  if (!isUuid(id)) return jsonResponse({ error: "Invalid board." }, request, 400);
  try {
    const { data, error } = await serviceClient.from("boards").select(BOARD_COLUMNS).eq("id", id).maybeSingle();
    if (error) throw error;
    const [board] = data ? await withLevels(ctx, [data as Row]) : [];
    if (!board || board.level === "none") return jsonResponse({ error: "Board not found." }, request, 404);
    if (!reaches(board.level, need)) return jsonResponse({ error: levelRefusal(board.level, need) }, request, 403);
    if (board.archived && changing(ctx) && !options.archivedOk) return jsonResponse({ error: ARCHIVED_BOARD }, request, 409);
    return board;
  } catch (error) {
    return internalError(request, error, "read board");
  }
}

export const CARD_COLUMNS = "id, board_id, column_id, pos, number, code, revision, title, description, due_date, label_ids, custom, status, priority, archived_at, archived_by, created_at, created_by, updated_at, updated_by";

/**
 * One card and its board, for a caller who must at least view, comment on or edit the board, or the
 * response that refuses them. A change to an archived card is refused unless `archivedOk` says this one may
 * be made (restoring it, deleting it); `anyBoard` lets one through on an archived board too.
 */
export async function loadCard(
  ctx: BoardContext,
  id: unknown,
  need: BoardLevel,
  options: { archivedOk?: boolean; anyBoard?: boolean } = {},
): Promise<{ card: Row; board: Board } | Response> {
  const { request, serviceClient } = ctx;
  if (!isUuid(id)) return jsonResponse({ error: "Invalid card." }, request, 400);
  const { data, error } = await serviceClient.from("board_cards").select(CARD_COLUMNS).eq("id", id).maybeSingle();
  if (error) return internalError(request, error, "read card");
  const missing = () => jsonResponse({ error: "Card not found." }, request, 404);
  if (!data) return missing();
  const board = await loadBoard(ctx, data.board_id, need, { archivedOk: options.anyBoard });
  // A card on a board they can't see is not there either.
  if (board instanceof Response) return board.status === 404 ? missing() : board;
  if (data.archived_at && changing(ctx) && !options.archivedOk) return jsonResponse({ error: ARCHIVED_CARD }, request, 409);
  return { card: data as Row, board };
}

/** A board's line for the audit log, with where the board is. */
export function boardEntry<A extends AuditOnlyAction>(ctx: BoardContext, board: Board, action: A, detail: string | null = null): AuditEntry<A> {
  return {
    actor: ctx.callerId, action, kind: "board", targetId: board.id, targetName: board.name, detail,
    teamId: board.teamId, clientId: board.clientId, engagementId: board.engagementId, boardId: board.id,
  };
}

/** A card's line for the audit log, with where its board is. */
export function cardEntry<A extends AuditOnlyAction>(ctx: BoardContext, card: Row, board: Board, action: A, detail: string | null = null): AuditEntry<A> {
  return { ...boardEntry(ctx, board, action, detail), kind: "card", targetId: String(card.id), targetName: String(card.title ?? "") };
}

/** The ID (code) the database gave a new card or board, to send beside its id. A failure reads as none. */
export async function codeOf(ctx: BoardContext, table: "board_cards" | "boards", id: unknown): Promise<string | null> {
  const { data } = await ctx.serviceClient.from(table).select("code").eq("id", id).maybeSingle();
  return typeof data?.code === "string" ? data.code : null;
}

/** The names of these columns, by id, for a line's detail. A failure reads as no names. */
export async function columnNames(ctx: BoardContext, ids: readonly string[]): Promise<Map<string, string>> {
  const { data } = await ctx.serviceClient.from("board_columns").select("id, name").in("id", [...new Set(ids)]);
  return new Map(((data ?? []) as Row[]).map((c) => [String(c.id), String(c.name)]));
}

/** A stage as a move needs it: its name, and whether it is the Done one and its board's first. */
export type Stage = StageFacts & { name: string };

/**
 * The stages of these boards, by id: each one's name, and whether it is the Done one and its board's first,
 * for a move's status and its line. A failure reads as no stages, which a move's status reads as no change.
 */
export async function stagesOf(ctx: BoardContext, boardIds: readonly string[]): Promise<Map<string, Stage>> {
  const { data } = await ctx.serviceClient.from("board_columns").select("id, board_id, name, pos, done").in("board_id", [...new Set(boardIds)]);
  const rows = (data ?? []) as Row[];
  const facts = stageFacts(rows.map((c) => ({ id: String(c.id), board_id: String(c.board_id), pos: Number(c.pos), done: c.done === true })));
  return new Map(rows.map((c) => [String(c.id), { name: String(c.name), done: c.done === true, first: facts.get(String(c.id))?.first ?? false }]));
}

/** A card was changed: who by and when. What happened has happened, so a failure here is only logged. */
export async function touchCard(ctx: BoardContext, cardId: string): Promise<void> {
  const { error } = await ctx.serviceClient.from("board_cards")
    .update({ updated_at: new Date().toISOString(), updated_by: ctx.callerId }).eq("id", cardId);
  if (error) console.error("card stamp", error.message ?? error);
}

/** A set of ids as the API hands it back: bare, or one wrapped in a row each. */
const bareIds = (data: unknown): string[] =>
  ((data ?? []) as unknown[]).map((row) => String(row && typeof row === "object" ? Object.values(row)[0] : row));

/**
 * Everyone who can see a board, by id with their name: the global admins, its team's admins, and whoever its
 * list names or reaches through a team or group, each only if they see the client or engagement the board
 * belongs to. Only active people. With `only`, just the ones among those ids, so checking a few people
 * never reads everyone the board reaches. Throws on a read error.
 */
export async function boardPeople(serviceClient: ServiceClient, board: Board, only?: readonly string[]): Promise<Map<string, string>> {
  if (only && only.length === 0) return new Map();
  const entries = (await accessOf(serviceClient, [board.id])).get(board.id) ?? [];
  const idsOf = (kind: AccessKind) => entries.filter((e) => e.kind === kind).map((e) => e.id);
  const teamIds = idsOf("team");
  const groupIds = idsOf("group");
  const none = Promise.resolve({ data: [] as Row[], error: null });
  // deno-lint-ignore no-explicit-any
  const among = (query: any, column: string) => (only ? query.in(column, only) : query);
  const wanted = (personId: string) => !only || only.includes(personId);
  const [admins, teamAdmins, members, grouped] = await Promise.all([
    serviceClient.rpc("global_admin_ids"),
    among(serviceClient.from("team_members").select("user_id").eq("team_id", board.teamId).eq("role", "team_admin"), "user_id"),
    teamIds.length
      ? selectForIds(teamIds, (chunk) => among(serviceClient.from("team_members").select("user_id").in("team_id", chunk), "user_id").order("id"))
      : none,
    groupIds.length
      ? selectForIds(groupIds, (chunk) =>
        among(serviceClient.from("approver_group_members").select("profile_id").in("group_id", chunk), "profile_id").order("group_id").order("profile_id"))
      : none,
  ]);
  const failed = admins.error ?? teamAdmins.error ?? members.error ?? grouped.error;
  if (failed) throw failed;
  const ids = new Set<string>([
    ...bareIds(admins.data).filter(wanted),
    ...((teamAdmins.data ?? []) as Row[]).map((r) => String(r.user_id)),
    ...((members.data ?? []) as Row[]).map((r) => String(r.user_id)),
    ...((grouped.data ?? []) as Row[]).map((r) => String(r.profile_id)),
    ...idsOf("person").filter(wanted),
  ]);
  const active = await selectForIds([...ids], (chunk) => serviceClient.from("profiles").select("id").in("id", chunk).eq("status", "active").order("id"));
  if (active.error) throw active.error;
  let seeing = active.data.map((p) => String(p.id));
  if ((board.clientId || board.engagementId) && seeing.length > 0) {
    const seers = await serviceClient.rpc("board_home_seers", { p_client: board.clientId, p_engagement: board.engagementId, p_users: seeing });
    if (seers.error) throw seers.error;
    const sees = new Set(bareIds(seers.data));
    seeing = seeing.filter((personId) => sees.has(personId));
  }
  const names = await buildDisplayNameMap(serviceClient, seeing);
  return new Map(seeing.map((personId) => [personId, names.get(personId) ?? "Unknown"]));
}
