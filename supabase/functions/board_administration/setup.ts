import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUniqueViolation, isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { selectAllRows, selectForIds } from "../_shared/paging.ts";
import { clientsFor, engagementsFor } from "../_shared/document-access-load.ts";
import { loadOrgLocale, switchedOffError } from "../_shared/organisation-locale.ts";
import {
  BOARD_COLOURS, columnMoves, DEFAULT_COLUMNS, DEFAULT_LABELS, entryReaches, MANAGERS_ONLY, MAX_BOARD_CARDS, MAX_BOARDS_A_TEAM, MAX_TEMPLATES_A_TEAM,
  parseAccessEntries, parseArchiveDays, parseBoardDetails, parseBoardFields, parseColumns, parseColumnTimes, parseFieldRules, parseLabels, parseTemplateName, reaches, rulesFromTemplate,
  setColumnStates, storedFieldRules, storedTemplate, templateOf,
  type AccessEntry, type BoardColour, type BoardColumn, type BoardLabel, type BoardTemplate,
} from "../_shared/boards.ts";
import { quoted, writeAudit } from "../_shared/audit.ts";
import { audited } from "../_shared/audit-guard.ts";
import { accessCounts } from "../_shared/board-audit.ts";
import { accessOf, BOARD_COLUMNS, boardEntry, codeOf, loadBoard, withLevels, type Board, type BoardContext, type Row } from "./context.ts";
import { readFaces } from "./cards.ts";

// Boards and how each is set up: its columns, labels, fields, who may see it, and the templates a team keeps.

const colourOf = (value: unknown): BoardColour => ((BOARD_COLOURS as readonly unknown[]).includes(value) ? value as BoardColour : "grey");

/** A board's columns, in order. Throws on a read error. */
async function columnsOf(ctx: BoardContext, boardId: string): Promise<BoardColumn[]> {
  const { data, error } = await ctx.serviceClient.from("board_columns").select("id, name, colour, done, card_limit, limit_holds, min_hours, max_hours").eq("board_id", boardId).order("pos").order("id");
  if (error) throw error;
  return ((data ?? []) as Row[]).map((c) => ({
    id: String(c.id),
    name: String(c.name),
    colour: colourOf(c.colour),
    done: c.done === true,
    limit: typeof c.card_limit === "number" ? c.card_limit : null,
    limitHolds: c.limit_holds === true,
    minHours: typeof c.min_hours === "number" ? c.min_hours : null,
    maxHours: typeof c.max_hours === "number" ? c.max_hours : null,
  }));
}

/** A board's labels, in order. Throws on a read error. */
async function labelsOf(ctx: BoardContext, boardId: string): Promise<BoardLabel[]> {
  const { data, error } = await ctx.serviceClient.from("board_labels").select("id, name, colour").eq("board_id", boardId).order("pos").order("id");
  if (error) throw error;
  return ((data ?? []) as Row[]).map((l) => ({ id: String(l.id), name: String(l.name), colour: colourOf(l.colour) }));
}

const managesTeam = (ctx: BoardContext, teamId: string) => ctx.caller.globalAdmin || ctx.caller.adminTeamIds.includes(teamId);

/** A board as a list and its own read give it. */
const summary = (board: Board) => ({
  id: board.id,
  teamId: board.teamId,
  name: board.name,
  code: board.code,
  description: board.description,
  clientId: board.clientId,
  engagementId: board.engagementId,
  archived: board.archived,
  canComment: reaches(board.level, "comment"),
  canEdit: reaches(board.level, "edit"),
  canManage: board.level === "manage",
});

/**
 * GET ?action=boards&teamId=&archived=: the boards of a team the caller can see, by name, with how many
 * cards each holds (archived cards not counted). Archived boards are left out; with archived=1 it is the
 * other way round, and only the archived boards the caller manages are listed.
 */
export async function readBoards(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const teamId = params.get("teamId");
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  const archived = ["1", "true"].includes((params.get("archived") ?? "").trim().toLowerCase());
  try {
    const all = serviceClient.from("boards").select(BOARD_COLUMNS).eq("team_id", teamId);
    const { data, error } = await (archived ? all.not("archived_at", "is", null) : all.is("archived_at", null)).order("name");
    if (error) throw error;
    // Every board's level comes from two reads of who may see them and two of the clients and engagements seen.
    const boards = (await withLevels(ctx, (data ?? []) as Row[])).filter((b) => (archived ? b.level === "manage" : b.level !== "none"));
    const counts = boards.length ? await serviceClient.rpc("board_card_counts", { p_boards: boards.map((b) => b.id) }) : { data: [], error: null };
    if (counts.error) throw counts.error;
    const cards = new Map(((counts.data ?? []) as Row[]).map((r) => [String(r.board_id), Number(r.cards)]));
    return jsonResponse({
      boards: boards
        .map((b) => ({ ...summary(b), cardCount: cards.get(b.id) ?? 0 }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      // Adding a board is for the team's admins and global admins.
      canCreate: managesTeam(ctx, teamId),
    }, request);
  } catch (error) {
    return internalError(request, error, "boards");
  }
}

/**
 * GET ?action=board&id=: one board with its columns, labels, fields and the face of every card that is not
 * archived, in the order of the board. An archived board reads the same, with archived true.
 */
export async function readBoard(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, callerId } = ctx;
  const board = await loadBoard(ctx, params.get("id"), "view");
  if (board instanceof Response) return board;
  try {
    const [columns, labels, faces] = await Promise.all([columnsOf(ctx, board.id), labelsOf(ctx, board.id), readFaces(ctx, [board])]);
    const order = new Map(columns.map((c, at) => [c.id, at]));
    const cards = faces.slice(0, MAX_BOARD_CARDS)
      .sort((a, b) => (order.get(a.columnId) ?? 0) - (order.get(b.columnId) ?? 0) || a.position - b.position);
    return jsonResponse({
      board: {
        // me is the caller, as the people on a card are named, so the app can offer Assign to Me.
        ...summary(board), me: callerId, archiveDoneDays: board.archiveDoneDays, columns, labels, fields: board.fields,
        fieldRules: storedFieldRules(board.fieldRules, board.fields, columns.map((c) => c.id)), cards,
      },
      truncated: faces.length > MAX_BOARD_CARDS,
    }, request);
  } catch (error) {
    return internalError(request, error, "board");
  }
}

/**
 * The client or engagement a board is tied to, checked: one of the board's team that the caller sees. An
 * engagement brings its client with it. Returns the two ids to save, or the response that refuses them.
 */
async function resolveHome(ctx: BoardContext, teamId: string, clientRaw: unknown, engagementRaw: unknown): Promise<{ clientId: string | null; engagementId: string | null } | Response> {
  const { request, serviceClient, callerId } = ctx;
  const empty = (value: unknown) => value === undefined || value === null || value === "";
  const refuse = (error: string, status = 400) => jsonResponse({ error }, request, status);
  if ((!empty(clientRaw) && !isUuid(clientRaw)) || (!empty(engagementRaw) && !isUuid(engagementRaw))) return refuse("Invalid client or engagement.");
  let clientId = empty(clientRaw) ? null : String(clientRaw);
  const engagementId = empty(engagementRaw) ? null : String(engagementRaw);
  if (!clientId && !engagementId) return { clientId, engagementId };
  const off = switchedOffError(await loadOrgLocale(serviceClient), { client: true, engagement: !!engagementId });
  if (off) return refuse(off);
  if (engagementId) {
    const { data, error } = await engagementsFor(serviceClient, callerId, "id, client_id, team_id").eq("id", engagementId).maybeSingle();
    if (error) return internalError(request, error, "read engagement");
    if (!data) return refuse("Engagement not found.", 404);
    if (data.team_id !== teamId) return refuse("That engagement belongs to another team.");
    if (clientId && clientId !== data.client_id) return refuse("That engagement belongs to another client.");
    clientId = String(data.client_id);
  }
  const { data, error } = await clientsFor(serviceClient, callerId, "id, team_id").eq("id", clientId).maybeSingle();
  if (error) return internalError(request, error, "read client");
  if (!data) return refuse("Client not found.", 404);
  if (data.team_id !== teamId) return refuse("That client belongs to another team.");
  return { clientId, engagementId };
}

const NAME_TAKEN = "A board of that name is already in this team.";

/**
 * POST { teamId, name, description?, clientId?, engagementId?, templateId?, copyOf?, empty? }: a new board, for the
 * team's admins and global admins. From a template it takes the template's columns, labels, fields and their
 * column rules; as a copy, the other board's, and who may see it, never its cards; `empty` starts with no
 * columns and no labels, for whoever makes it to add their own; otherwise it starts
 * with To Do, In Progress and Done and the labels Critical, High, Medium and Low, and nobody but the admins sees it until they say who.
 * A copy's list is checked as a saved one is, for the team the copy is in: whoever that team's board can't
 * name (someone no longer active, a team that has gone, another team's group) is left out.
 */
export const createBoard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  const teamId = payload.teamId;
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!managesTeam(ctx, teamId)) return jsonResponse({ error: "Only a team admin or a global admin can add a board to this team." }, request, 403);
  const details = parseBoardDetails(payload, true);
  if (!details.ok) return jsonResponse({ error: details.error }, request, 400);
  const sent = (value: unknown) => value !== undefined && value !== null && value !== "";
  if (sent(payload.templateId) && sent(payload.copyOf)) return jsonResponse({ error: "Start a board from a template or from another board, not both." }, request, 400);
  try {
    const [team, count] = await Promise.all([
      serviceClient.from("teams").select("is_active").eq("id", teamId).maybeSingle(),
      serviceClient.from("boards").select("id", { count: "exact", head: true }).eq("team_id", teamId),
    ]);
    if (team.error ?? count.error) throw team.error ?? count.error;
    if (!team.data) return jsonResponse({ error: "Team not found." }, request, 404);
    if (team.data.is_active === false) return jsonResponse({ error: "That team is inactive. Pick an active team." }, request, 400);
    if ((count.count ?? 0) >= MAX_BOARDS_A_TEAM) return jsonResponse({ error: `A team can have at most ${MAX_BOARDS_A_TEAM} boards.` }, request, 409);
    const home = await resolveHome(ctx, teamId, payload.clientId, payload.engagementId);
    if (home instanceof Response) return home;

    let setup: BoardTemplate = templateOf(DEFAULT_COLUMNS.map((c) => ({ ...c, id: "" })), DEFAULT_LABELS.map((l) => ({ ...l, id: "" })), []);
    let access: AccessEntry[] = [];
    let from: string | null = null;
    if (sent(payload.copyOf)) {
      // Copying an archived board changes nothing on it.
      const source = await loadBoard(ctx, payload.copyOf, "manage", { archivedOk: true });
      if (source instanceof Response) return source;
      const [columns, labels, entries] = await Promise.all([columnsOf(ctx, source.id), labelsOf(ctx, source.id), accessOf(serviceClient, [source.id])]);
      setup = templateOf(columns, labels, source.fields, source.fieldRules);
      const listed = entries.get(source.id) ?? [];
      const faults = await entryFaults(ctx, teamId, listed);
      access = listed.filter((_, at) => faults[at] === null);
      const left = listed.length - access.length;
      from = `Copied from "${source.name}"${left > 0 ? `, ${left} left off its list` : ""}`;
    } else if (sent(payload.templateId)) {
      if (!isUuid(payload.templateId)) return jsonResponse({ error: "Invalid template id." }, request, 400);
      const { data, error } = await serviceClient.from("board_templates").select("columns, labels, fields, field_rules").eq("id", payload.templateId).eq("team_id", teamId).maybeSingle();
      if (error) throw error;
      if (!data) return jsonResponse({ error: "Template not found." }, request, 404);
      setup = storedTemplate(data);
      from = "From a template";
    } else if (payload.empty === true) {
      setup = templateOf([], [], []);
      from = "Started empty";
    }
    // The columns get their ids here, so the rules, kept by a column's place, can name them.
    const columns = setup.columns.map((c) => ({ ...c, id: crypto.randomUUID() }));
    let id: string | null = null;
    const create = async (): Promise<Response | null> => {
      const { data, error } = await serviceClient.rpc("create_board", {
        p_team: teamId,
        p_name: details.name,
        p_description: details.description ?? "",
        p_client: home.clientId,
        p_engagement: home.engagementId,
        p_fields: setup.fields,
        p_columns: columns,
        p_labels: setup.labels,
        p_access: access,
        p_actor: callerId,
        p_rules: rulesFromTemplate(setup.rules, setup.fields, columns.map((c) => c.id)),
      });
      if (isUniqueViolation(error)) return jsonResponse({ error: NAME_TAKEN }, request, 409);
      if (error) throw error;
      id = String(data);
      return null;
    };
    const place = { actor: callerId, kind: "board", targetName: details.name, teamId, clientId: home.clientId, engagementId: home.engagementId };
    // A copy brings who may see it, and that is in the audit log before the board is made (so without its id).
    const failed = access.length > 0
      ? await audited(serviceClient, request, { ...place, action: "board_access_set" as const, detail: `${accessCounts(access)}. ${from}` }, create)
      : await create();
    if (failed) return failed;
    await writeAudit(serviceClient, { ...place, action: "board_created", targetId: id, boardId: id, detail: from });
    if (access.length > 0) await history({ action: "access_set", targetKind: "board", targetId: String(id), teamId, detail: { name: details.name, entries: access, copiedFrom: payload.copyOf }, audited: true });
    return jsonResponse({ id, code: await codeOf(ctx, "boards", id), message: "Board added." }, request);
  } catch (error) {
    return internalError(request, error, "create board");
  }
};

/**
 * POST { id, name?, description?, clientId?, engagementId?, archiveDoneDays? }: only what is sent changes. A
 * clientId or engagementId of null unties it; a new client without an engagement drops the engagement it
 * had. archiveDoneDays is after how many days in the Done column a card is archived by itself, 1 to 365, or
 * null for never.
 */
export const updateBoard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  const details = parseBoardDetails(payload, false);
  if (!details.ok) return jsonResponse({ error: details.error }, request, 400);
  const change: Row = {};
  if (details.name !== undefined) change.name = details.name;
  if (details.description !== undefined) change.description = details.description;
  if (payload.archiveDoneDays !== undefined) {
    const days = parseArchiveDays(payload.archiveDoneDays);
    if (!days.ok) return jsonResponse({ error: days.error }, request, 400);
    change.archive_done_days = days.days;
  }
  const clientSent = payload.clientId !== undefined;
  const engagementSent = payload.engagementId !== undefined;
  if (clientSent || engagementSent) {
    const home = await resolveHome(
      ctx,
      board.teamId,
      // An engagement sent alone brings its own client.
      clientSent ? payload.clientId : engagementSent && payload.engagementId ? null : board.clientId,
      engagementSent ? payload.engagementId : clientSent ? null : board.engagementId,
    );
    if (home instanceof Response) return home;
    change.client_id = home.clientId;
    change.engagement_id = home.engagementId;
  }
  if (Object.keys(change).length === 0) return jsonResponse({ error: "There is nothing to change." }, request, 400);
  const save = async (): Promise<Response | null> => {
    const { error } = await serviceClient.from("boards").update({ ...change, updated_at: new Date().toISOString(), updated_by: callerId }).eq("id", board.id);
    if (isUniqueViolation(error)) return jsonResponse({ error: NAME_TAKEN }, request, 409);
    return error ? internalError(request, error, "update board") : null;
  };
  const parts = [
    change.name !== undefined && change.name !== board.name ? `name (was "${board.name}")` : "",
    change.description !== undefined && change.description !== board.description ? "description" : "",
    "client_id" in change && (change.client_id !== board.clientId || change.engagement_id !== board.engagementId) ? "client or engagement" : "",
    "archive_done_days" in change && change.archive_done_days !== board.archiveDoneDays ? `archiving of finished cards (was ${board.archiveDoneDays === null ? "never" : `after ${board.archiveDoneDays} days`})` : "",
  ].filter(Boolean);
  const now = { ...board, name: details.name ?? board.name, clientId: "client_id" in change ? change.client_id as string | null : board.clientId, engagementId: "client_id" in change ? change.engagement_id as string | null : board.engagementId };
  const entry = boardEntry(ctx, now, "board_updated", `Changed: ${parts.join(", ")}`);
  // The client or engagement it belongs to decides who sees it, so a change of that is in the audit log before it is made.
  const moved = "client_id" in change && (change.client_id !== board.clientId || change.engagement_id !== board.engagementId);
  const failed = moved ? await audited(serviceClient, request, entry, save) : await save();
  if (failed) return failed;
  if (!moved && parts.length > 0) await writeAudit(serviceClient, entry);
  return jsonResponse({ message: "Board saved." }, request);
};

/**
 * POST { id, archived }: archives a board (true) or restores it (false), for whoever manages it. Archived,
 * it leaves the list of boards, My Cards and searches; it still reads as it was, and nothing on it changes
 * until it is restored. The state it already has changes nothing.
 */
export const archiveBoard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage", { archivedOk: true });
  if (board instanceof Response) return board;
  if (typeof payload.archived !== "boolean") return jsonResponse({ error: "archived must be true or false." }, request, 400);
  const message = payload.archived ? "Board archived." : "Board restored.";
  if (payload.archived === board.archived) return jsonResponse({ message }, request);
  const now = new Date().toISOString();
  const { error } = await serviceClient.from("boards")
    .update({ archived_at: payload.archived ? now : null, archived_by: payload.archived ? callerId : null, updated_at: now, updated_by: callerId }).eq("id", board.id);
  if (error) return internalError(request, error, "archive board");
  await writeAudit(serviceClient, boardEntry(ctx, board, payload.archived ? "board_archived" : "board_restored"));
  return jsonResponse({ message }, request);
};

/** POST { id }: deletes a board for good, with its cards and everything on them. The files stay. An archived board can be deleted too. */
export const deleteBoard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload, history } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage", { archivedOk: true });
  if (board instanceof Response) return board;
  // A delete is in the audit log before it happens.
  const failed = await audited(serviceClient, request, boardEntry(ctx, board, "board_deleted"), async () => {
    const { error } = await serviceClient.from("boards").delete().eq("id", board.id);
    return error ? internalError(request, error, "delete board") : null;
  });
  if (failed) return failed;
  await history({ action: "setting_deleted", targetKind: "board", targetId: board.id, teamId: board.teamId, detail: { name: board.name }, audited: true });
  return jsonResponse({ message: "Board deleted." }, request);
};

/**
 * POST { id, columns: [{ id?, name, colour?, done, limit, limitHolds?, minHours?, maxHours? }], moveCardsTo?: { removedColumnId: columnId } }: a
 * board's columns, whole and in order. One without an id is new; one left out is removed, and if it holds
 * cards moveCardsTo must say which column that stays takes them (archived cards never hold a column back:
 * they go with the others, or to the first column). A column that stays keeps its times, its colour and
 * whether its limit holds unless they are sent; a colour is not asked for. With limitHolds, a card can't be
 * added to the column or moved into it once it holds `limit` cards. Answers with the columns as saved, so
 * the app has the new ones' ids.
 */
export const saveBoardColumns = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  try {
    const before = await columnsOf(ctx, board.id);
    const parsed = parseColumns(payload.columns, before.map((c) => c.id), () => crypto.randomUUID(), before);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
    let moves: Record<string, string> = {};
    if (parsed.removed.length > 0) {
      const { data, error } = await selectAllRows(() =>
        serviceClient.from("board_cards").select("column_id").in("column_id", parsed.removed).is("archived_at", null).order("id")
      );
      if (error) throw error;
      const cards = (columnId: string) => data.filter((c) => c.column_id === columnId).length;
      const planned = columnMoves(
        before.filter((c) => parsed.removed.includes(c.id)).map((c) => ({ id: c.id, name: c.name, cards: cards(c.id) })),
        parsed.columns.map((c) => c.id).filter((id) => before.some((c) => c.id === id)),
        payload.moveCardsTo,
      );
      if (!planned.ok) return jsonResponse({ error: planned.error }, request, 409);
      moves = planned.moves;
    }
    const { error } = await serviceClient.rpc("save_board_columns", { p_board: board.id, p_columns: parsed.columns, p_moves: moves, p_actor: callerId });
    // A card was put in a column being removed between the check and the save.
    if (String(error?.message ?? "").includes("column_has_cards")) {
      return jsonResponse({ error: "A card was added to a stage being removed. Read the board again." }, request, 409);
    }
    if (error) throw error;
    // A removed column leaves the fields' rules. A read leaves it out anyway, so a failure is only logged.
    if (parsed.removed.length > 0 && Object.keys(board.fieldRules).length > 0) {
      const rules = storedFieldRules(board.fieldRules, board.fields, parsed.columns.map((c) => c.id));
      const { error: rulesError } = await serviceClient.from("boards").update({ field_rules: rules }).eq("id", board.id);
      if (rulesError) console.error("board field rules", rulesError.message ?? rulesError);
    }
    const gone = before.filter((c) => parsed.removed.includes(c.id)).map((c) => c.name);
    await writeAudit(serviceClient, boardEntry(ctx, board, "board_columns_saved",
      `${parsed.columns.length} stages${gone.length ? `. Removed: ${quoted(gone)}` : ""}`));
    return jsonResponse({ columns: parsed.columns, message: "Stages saved." }, request);
  } catch (error) {
    return internalError(request, error, "save columns");
  }
};

/**
 * POST { id, labels: [{ id?, name, colour }] }: a board's labels, whole and in order. One left out comes
 * off every card that had it. Answers with the labels as saved.
 */
export const saveBoardLabels = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  try {
    const parsed = parseLabels(payload.labels, (await labelsOf(ctx, board.id)).map((l) => l.id), () => crypto.randomUUID());
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
    const { error } = await serviceClient.rpc("save_board_labels", { p_board: board.id, p_labels: parsed.labels, p_actor: callerId });
    if (error) throw error;
    await writeAudit(serviceClient, boardEntry(ctx, board, "board_labels_saved", `${parsed.labels.length} labels`));
    return jsonResponse({ labels: parsed.labels, message: "Labels saved." }, request);
  } catch (error) {
    return internalError(request, error, "save labels");
  }
};

/**
 * POST { id, fields, rules? }: a board's extra fields, whole, in the shape and by the rules of a form's. A
 * field's key never changes; the answers to one that is removed stay on the cards, unseen. rules is
 * { fieldKey: { columns?: [columnId], add?: [columnId], leave?: [columnId], leaveAll?: true, hidden?: true } }:
 * the columns a field shows in (none is all of them, hidden is none of them), the ones it is required in,
 * and the ones a card can't leave without an answer to it (leaveAll is every column, the ones added later
 * too). Not sent, the fields that stay keep theirs.
 */
export const saveBoardFields = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  const parsed = parseBoardFields(payload.fields, board.fields);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  try {
    const columnIds = (await columnsOf(ctx, board.id)).map((c) => c.id);
    const rules = payload.rules === undefined
      ? { ok: true as const, rules: storedFieldRules(board.fieldRules, parsed.fields, columnIds) }
      : parseFieldRules(payload.rules, parsed.fields, columnIds);
    if (!rules.ok) return jsonResponse({ error: rules.error }, request, 400);
    const { error } = await serviceClient.from("boards")
      .update({ fields: parsed.fields, field_rules: rules.rules, updated_at: new Date().toISOString(), updated_by: callerId }).eq("id", board.id);
    if (error) throw error;
    await writeAudit(serviceClient, boardEntry(ctx, board, "board_fields_saved", `${parsed.fields.length} fields`));
    return jsonResponse({ fields: parsed.fields, fieldRules: rules.rules, message: "Fields saved." }, request);
  } catch (error) {
    return internalError(request, error, "save board fields");
  }
};

/**
 * POST { id, columnId, fields: { fieldKey: "hidden" | "shown" | "add" | "leave" } }: how the fields named
 * stand in one column: not shown, shown, required to add a card there, or required before a card leaves it.
 * The other columns and the fields not named stay as they are.
 */
export const saveColumnFields = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  try {
    const columns = await columnsOf(ctx, board.id);
    const set = setColumnStates(board.fields, board.fieldRules, columns.map((c) => c.id), payload.columnId, payload.fields);
    if (!set.ok) return jsonResponse({ error: set.error }, request, 400);
    // The fields are saved only when one stopped being required everywhere.
    const unrequired = set.fields.some((f, at) => f.required !== board.fields[at].required);
    const { error } = await serviceClient.from("boards")
      .update({ ...(unrequired ? { fields: set.fields } : {}), field_rules: set.rules, updated_at: new Date().toISOString(), updated_by: callerId }).eq("id", board.id);
    if (error) throw error;
    const column = columns.find((c) => c.id === String(payload.columnId).trim().toLowerCase());
    const named = Object.keys(payload.fields as Row).length;
    await writeAudit(serviceClient, boardEntry(ctx, board, "board_fields_saved", `${named} ${named === 1 ? "field" : "fields"} in "${column?.name ?? "Unknown"}"`));
    return jsonResponse({ fields: set.fields, fieldRules: set.rules, message: "Fields saved." }, request);
  } catch (error) {
    return internalError(request, error, "save column fields");
  }
};

/**
 * POST { id, columnId, minHours, maxHours }: the least and the most hours a card should stay in one column,
 * each a whole number or null for none. The app marks a card that has reached either; nothing holds it.
 */
export const saveColumnTimes = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  const times = parseColumnTimes(payload.minHours, payload.maxHours);
  if (!times.ok) return jsonResponse({ error: times.error }, request, 400);
  try {
    const column = (await columnsOf(ctx, board.id)).find((c) => c.id === String(payload.columnId).trim().toLowerCase());
    if (!column) return jsonResponse({ error: "That stage is not one of this board's. Read the board again." }, request, 400);
    const { error } = await serviceClient.from("board_columns").update({ min_hours: times.minHours, max_hours: times.maxHours }).eq("id", column.id);
    if (error) throw error;
    const hours = (value: number | null) => (value === null ? "none" : value === 1 ? "1 hour" : `${value} hours`);
    await writeAudit(serviceClient, boardEntry(ctx, board, "board_columns_saved",
      `Time in "${column.name}": minimum ${hours(times.minHours)}, maximum ${hours(times.maxHours)}`));
    return jsonResponse({ message: "Stage saved." }, request);
  } catch (error) {
    return internalError(request, error, "save column times");
  }
};

// ---------------------------------------------------------------- who may see a board

/**
 * GET ?action=board_access&id=: who may see a board besides its team's admins and the global admins.
 * Whoever manages it sees every line, and the teams and groups that can be added; everyone else sees the
 * lines that reach them.
 */
export async function readBoardAccess(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const board = await loadBoard(ctx, params.get("id"), "view");
  if (board instanceof Response) return board;
  const canManage = board.level === "manage";
  try {
    const all = (await accessOf(serviceClient, [board.id])).get(board.id) ?? [];
    const shown = canManage ? all : all.filter((entry) => entryReaches(entry, ctx.caller));
    const idsOf = (kind: string) => shown.filter((e) => e.kind === kind).map((e) => e.id);
    const personIds = idsOf("person");
    const teamIds = idsOf("team");
    const groupIds = idsOf("group");
    const none = Promise.resolve({ data: [] as Row[], error: null });
    const [people, active, teams, groups, teamMembers, groupMembers, offeredTeams, offeredGroups] = await Promise.all([
      buildDisplayNameMap(serviceClient, personIds),
      personIds.length ? serviceClient.from("profiles").select("id").in("id", personIds).eq("status", "active") : none,
      teamIds.length ? serviceClient.from("teams").select("id, name").in("id", teamIds) : none,
      groupIds.length ? serviceClient.from("approver_groups").select("id, name").in("id", groupIds) : none,
      teamIds.length ? selectForIds(teamIds, (chunk) => serviceClient.from("team_members").select("team_id").in("team_id", chunk).order("id")) : none,
      groupIds.length
        ? selectForIds(groupIds, (chunk) => serviceClient.from("approver_group_members").select("group_id, profile_id").in("group_id", chunk).order("group_id").order("profile_id"))
        : none,
      // What can be added: any active team, and the organisation's groups and the board's team's.
      canManage ? serviceClient.from("teams").select("id, name").eq("is_active", true).order("name") : none,
      canManage ? serviceClient.from("approver_groups").select("id, name").or(`team_id.is.null,team_id.eq.${board.teamId}`).order("name") : none,
    ]);
    const failed = active.error ?? teams.error ?? groups.error ?? teamMembers.error ?? groupMembers.error ?? offeredTeams.error ?? offeredGroups.error;
    if (failed) throw failed;
    const names = new Map<string, string>([...people]);
    for (const r of [...(teams.data ?? []), ...(groups.data ?? [])] as Row[]) names.set(String(r.id), String(r.name));
    const activeIds = ((active.data ?? []) as Row[]).map((p) => String(p.id));
    const counts = new Map<string, number>();
    for (const r of (teamMembers.data ?? []) as Row[]) counts.set(String(r.team_id), (counts.get(String(r.team_id)) ?? 0) + 1);
    // A group is named by who is in it, the first three by name.
    const memberRows = (groupMembers.data ?? []) as Row[];
    const memberNames = await buildDisplayNameMap(serviceClient, memberRows.map((r) => String(r.profile_id)));
    const members = new Map<string, string[]>();
    for (const r of memberRows) members.set(String(r.group_id), [...(members.get(String(r.group_id)) ?? []), memberNames.get(String(r.profile_id)) ?? "Unknown"]);
    const order = ["person", "team", "group"];
    return jsonResponse({
      id: board.id,
      canManage,
      entries: shown
        .map((entry) => ({
          kind: entry.kind,
          id: entry.id,
          name: names.get(entry.id) ?? "Unknown",
          canEdit: entry.canEdit,
          canComment: entry.canComment,
          // A person who is no longer active can't be saved again, so the app marks them.
          active: entry.kind !== "person" || activeIds.includes(entry.id),
          people: entry.kind === "person" ? 1 : entry.kind === "team" ? (counts.get(entry.id) ?? 0) : (members.get(entry.id) ?? []).length,
          memberNames: entry.kind === "group" ? [...(members.get(entry.id) ?? [])].sort((a, b) => a.localeCompare(b)).slice(0, 3) : [],
        }))
        .sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || a.name.localeCompare(b.name)),
      teams: ((offeredTeams.data ?? []) as Row[]).map((t) => ({ id: t.id, name: t.name })),
      groups: ((offeredGroups.data ?? []) as Row[]).map((g) => ({ id: g.id, name: g.name })),
    }, request);
  } catch (error) {
    return internalError(request, error, "board access");
  }
}

const INACTIVE_PERSON = "Everyone added must be an active person.";
const TEAM_GONE = "A team added no longer exists.";
const GROUP_GONE = "A group added no longer exists.";
const GROUP_ELSEWHERE = "A group added belongs to another team.";

/**
 * What is wrong with each line of a list for a board of this team, or null where nothing is: a person must
 * be active, a team must exist, and a group must be the organisation's or the team's own. One entry each,
 * in the order given. Throws on a read error.
 */
async function entryFaults(ctx: BoardContext, teamId: string, entries: readonly AccessEntry[]): Promise<(string | null)[]> {
  const { serviceClient } = ctx;
  const idsOf = (kind: string) => entries.filter((e) => e.kind === kind).map((e) => e.id);
  const personIds = idsOf("person");
  const teamIds = idsOf("team");
  const groupIds = idsOf("group");
  const none = Promise.resolve({ data: [] as Row[], error: null });
  const [people, teams, groups] = await Promise.all([
    personIds.length ? serviceClient.from("profiles").select("id").in("id", personIds).eq("status", "active") : none,
    teamIds.length ? serviceClient.from("teams").select("id").in("id", teamIds) : none,
    groupIds.length ? serviceClient.from("approver_groups").select("id, team_id").in("id", groupIds) : none,
  ]);
  const failed = people.error ?? teams.error ?? groups.error;
  if (failed) throw failed;
  const active = new Set(((people.data ?? []) as Row[]).map((p) => String(p.id)));
  const there = new Set(((teams.data ?? []) as Row[]).map((t) => String(t.id)));
  const groupTeam = new Map(((groups.data ?? []) as Row[]).map((g) => [String(g.id), g.team_id]));
  return entries.map((entry) => {
    if (entry.kind === "person") return active.has(entry.id) ? null : INACTIVE_PERSON;
    if (entry.kind === "team") return there.has(entry.id) ? null : TEAM_GONE;
    if (!groupTeam.has(entry.id)) return GROUP_GONE;
    const owner = groupTeam.get(entry.id);
    return owner !== null && owner !== teamId ? GROUP_ELSEWHERE : null;
  });
}

/** Why a board's list can't name these, or null. Throws on a read error. */
async function entriesRefusal(ctx: BoardContext, board: Board, entries: readonly AccessEntry[]): Promise<string | null> {
  const faults = await entryFaults(ctx, board.teamId, entries);
  return [INACTIVE_PERSON, TEAM_GONE, GROUP_GONE, GROUP_ELSEWHERE].find((fault) => faults.includes(fault)) ?? null;
}

/**
 * POST { id, entries: [{ kind, id, canEdit, canComment? }] }: who may see a board, replaced whole. kind is
 * person, team or group; canEdit lets them change its cards, canComment lets them comment on them (canEdit
 * does too), and with neither they only read it.
 */
export const saveBoardAccess = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload, history } = ctx;
  const board = await loadBoard(ctx, payload.id, "manage");
  if (board instanceof Response) return board;
  const parsed = parseAccessEntries(payload.entries);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  try {
    const wrong = await entriesRefusal(ctx, board, parsed.entries);
    if (wrong) return jsonResponse({ error: wrong }, request, 400);
    // Who may see a board is in the audit log before it changes.
    const failed = await audited(serviceClient, request, boardEntry(ctx, board, "board_access_set", accessCounts(parsed.entries)), async () => {
      const { error } = await serviceClient.rpc("replace_board_access", { p_board: board.id, p_entries: parsed.entries });
      return error ? internalError(request, error, "save board access") : null;
    });
    if (failed) return failed;
    await history({ action: "access_set", targetKind: "board", targetId: board.id, teamId: board.teamId, detail: { name: board.name, entries: parsed.entries }, audited: true });
    return jsonResponse({ message: "Access saved." }, request);
  } catch (error) {
    return internalError(request, error, "save board access");
  }
};

// ---------------------------------------------------------------- templates

const TEMPLATE_TAKEN = "A template of that name is already in this team.";

/** GET ?action=board_templates&teamId=: the team's board templates, by name. For its admins and global admins, who add boards. */
export async function readBoardTemplates(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const teamId = params.get("teamId");
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  if (!managesTeam(ctx, teamId)) return jsonResponse({ error: MANAGERS_ONLY }, request, 403);
  const { data, error } = await serviceClient.from("board_templates").select("id, name, columns, labels, fields").eq("team_id", teamId).order("name");
  if (error) return internalError(request, error, "board templates");
  return jsonResponse({
    templates: ((data ?? []) as Row[])
      .map((t) => {
        const { columns, labels, fields } = storedTemplate(t);
        return { id: String(t.id), name: String(t.name), columns, labels, fields };
      })
      .sort((a, b) => a.name.localeCompare(b.name)),
  }, request);
}

/** POST { boardId, name }: keeps a board's columns, labels, fields and their column rules as a template of its team. */
export const saveBoardTemplate = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  // An archived board can still be kept as a template: nothing on it changes.
  const board = await loadBoard(ctx, payload.boardId, "manage", { archivedOk: true });
  if (board instanceof Response) return board;
  const name = parseTemplateName(payload.name);
  if (!name.ok) return jsonResponse({ error: name.error }, request, 400);
  try {
    const { count, error: countError } = await serviceClient.from("board_templates").select("id", { count: "exact", head: true }).eq("team_id", board.teamId);
    if (countError) throw countError;
    if ((count ?? 0) >= MAX_TEMPLATES_A_TEAM) return jsonResponse({ error: `A team can have at most ${MAX_TEMPLATES_A_TEAM} board templates.` }, request, 409);
    const { rules, ...template } = templateOf(await columnsOf(ctx, board.id), await labelsOf(ctx, board.id), board.fields, board.fieldRules);
    const { data, error } = await serviceClient.from("board_templates")
      .insert({ team_id: board.teamId, name: name.name, ...template, field_rules: rules, created_by: callerId })
      .select("id").single();
    if (isUniqueViolation(error)) return jsonResponse({ error: TEMPLATE_TAKEN }, request, 409);
    if (error) throw error;
    await writeAudit(serviceClient, { actor: callerId, action: "board_template_saved", kind: "board_template", targetId: data.id, targetName: name.name, teamId: board.teamId, detail: `From "${board.name}"` });
    return jsonResponse({ id: data.id, message: "Template saved." }, request);
  } catch (error) {
    return internalError(request, error, "save board template");
  }
};

/** A template, for an admin of its team or a global admin, or the response that refuses them. */
async function loadTemplate(ctx: BoardContext, id: unknown): Promise<Row | Response> {
  const { request, serviceClient } = ctx;
  if (!isUuid(id)) return jsonResponse({ error: "Invalid template id." }, request, 400);
  const { data, error } = await serviceClient.from("board_templates").select("id, team_id, name").eq("id", id).maybeSingle();
  if (error) return internalError(request, error, "read board template");
  // One of a team they don't run reads as not there.
  if (!data || !managesTeam(ctx, String(data.team_id))) return jsonResponse({ error: "Template not found." }, request, 404);
  return data as Row;
}

/** POST { id, name }: renames a template. */
export const renameBoardTemplate = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const template = await loadTemplate(ctx, payload.id);
  if (template instanceof Response) return template;
  const name = parseTemplateName(payload.name);
  if (!name.ok) return jsonResponse({ error: name.error }, request, 400);
  const { error } = await serviceClient.from("board_templates").update({ name: name.name, updated_at: new Date().toISOString(), updated_by: callerId }).eq("id", template.id);
  if (isUniqueViolation(error)) return jsonResponse({ error: TEMPLATE_TAKEN }, request, 409);
  if (error) return internalError(request, error, "rename board template");
  await writeAudit(serviceClient, { actor: callerId, action: "board_template_renamed", kind: "board_template", targetId: String(template.id), targetName: name.name, teamId: String(template.team_id), detail: `Was "${template.name}"` });
  return jsonResponse({ message: "Template renamed." }, request);
};

/** POST { id }: deletes a template. The boards made from it are not touched. */
export const deleteBoardTemplate = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const template = await loadTemplate(ctx, payload.id);
  if (template instanceof Response) return template;
  // A delete is in the audit log before it happens.
  const entry = { actor: callerId, action: "board_template_deleted" as const, kind: "board_template", targetId: String(template.id), targetName: String(template.name), teamId: String(template.team_id) };
  const failed = await audited(serviceClient, request, entry, async () => {
    const { error } = await serviceClient.from("board_templates").delete().eq("id", template.id);
    return error ? internalError(request, error, "delete board template") : null;
  });
  if (failed) return failed;
  return jsonResponse({ message: "Template deleted." }, request);
};
