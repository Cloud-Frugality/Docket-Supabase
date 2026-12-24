import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { selectForIds } from "../_shared/paging.ts";
import {
  addRefusal, ARCHIVED_CARD, columnFullText, COMMENT_THREADS, copiedAnswers, copyTitle, DEFAULT_CARD_PRIORITY, DEFAULT_CARD_ROLE, DEFAULT_CARD_STATUS,
  joiningAssignees, leaveRefusal, levelRefusal, MANAGERS_DELETE_CARDS, MAX_ARCHIVED_CARDS, MAX_BOARD_CARDS, MAX_CHECK_ITEMS, MAX_COMMENTS,
  MAX_FOUND_CARDS, MAX_MY_CARDS, mayDeleteComment, mayEditComment,
  orderAssignees, parseBefore, parseCard, parseCardAnswers, parseCardSearch, parseCheckDetails, parseChecklist, parseCheckOrder, parseCheckText,
  parseComment, parseIndex, parseMentionIds, parseNewFileIds, parseRevision, reaches, shownAnswers, STALE_CARD, takenText, threadOf, threadPage,
  uniqueAnswers, type BoardLevel,
} from "../_shared/boards.ts";
import { writeAudit } from "../_shared/audit.ts";
import { audited } from "../_shared/audit-guard.ts";
import {
  cardCreatedText, checkAddedText, checkChangeText, commentDeletedText, commentEditedText, editedParts, listChange, listChangeText, roleChanges, roleChangeText,
} from "../_shared/board-audit.ts";
import { BOARD_COLUMNS, boardPeople, cardEntry, codeOf, columnNames, loadBoard, loadCard, stagesOf, touchCard, withLevels, type Board, type BoardContext, type Row, type Stage } from "./context.ts";
import { statusAfterMove, statusMovedText } from "../_shared/card-status.ts";
import { cardFiles, filesToLink } from "./files.ts";

// Cards: reading them, and adding, changing, moving, archiving and deleting one, its checklist and its comments.

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/**
 * Cards as a board shows them, straight from board_card_faces, with the people on them: each by name, with
 * their part in the card, when they were added and their own country. The cards on the board unless
 * `archived` says the archived ones (true) or either (null). The rows come in the order asked for. Throws
 * on a read error.
 */
export async function readFaces(
  ctx: BoardContext,
  boards: readonly Board[],
  only: { cardId?: string; assignee?: string; limit?: number; archived?: boolean | null; search?: { pattern: string; number: number | null; code: string | null } } = {},
) {
  if (boards.length === 0) return [];
  const { data, error } = await ctx.serviceClient.rpc("board_card_faces", {
    p_boards: boards.map((b) => b.id),
    p_card: only.cardId ?? null,
    p_assignee: only.assignee ?? null,
    p_limit: only.limit ?? MAX_BOARD_CARDS + 1,
    p_reader: ctx.callerId,
    p_archived: only.archived === undefined ? false : only.archived,
    p_search: only.search?.pattern ?? null,
    p_number: only.search?.number ?? null,
    p_code: only.search?.code ?? null,
  });
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  const peopleOf = (r: Row) => (Array.isArray(r.people) ? r.people as Row[] : []);
  const archivers = rows.map((r) => r.archived_by).filter((id): id is string => typeof id === "string");
  const names = await buildDisplayNameMap(ctx.serviceClient, [...rows.flatMap((r) => peopleOf(r).map((p) => String(p.id))), ...archivers]);
  const fieldsOf = new Map(boards.map((b) => [b.id, b.fields]));
  return rows.map((r) => ({
    id: String(r.id),
    boardId: String(r.board_id),
    columnId: String(r.column_id),
    // Its number on its board, from 1 in the order the cards were made.
    number: Number(r.number),
    // Its ID: C- and eight characters, its own for good, whatever board it moves to.
    code: String(r.code),
    // Raised by every save of its details and every move to another column; a save can be made against it.
    revision: Number(r.revision ?? 0),
    // Where it sits in its column: only the order means anything, the numbers have gaps.
    position: Number(r.pos),
    // When it entered the column it is in, for the app to set against the column's times.
    enteredAt: r.entered_at,
    title: String(r.title),
    dueDate: r.due_date ?? null,
    status: String(r.status ?? DEFAULT_CARD_STATUS),
    priority: String(r.priority ?? DEFAULT_CARD_PRIORITY),
    assignees: orderAssignees(peopleOf(r).map((p) => ({
      id: String(p.id),
      displayName: names.get(String(p.id)) ?? "Unknown",
      role: String(p.role ?? DEFAULT_CARD_ROLE),
      addedAt: String(p.addedAt),
      countryCode: typeof p.countryCode === "string" ? p.countryCode : null,
    }))),
    labelIds: strings(r.label_ids),
    checklistDone: Number(r.checklist_done ?? 0),
    checklistTotal: Number(r.checklist_total ?? 0),
    commentCount: Number(r.comment_count ?? 0),
    // A comment by someone else that the caller has not read.
    unreadComments: r.unread === true,
    fileCount: Number(r.file_count ?? 0),
    custom: shownAnswers(fieldsOf.get(String(r.board_id)) ?? [], r.custom),
    archivedAtUtc: r.archived_at ?? null,
    // No name on a card the hourly job archived.
    archivedByDisplayName: typeof r.archived_by === "string" ? (names.get(r.archived_by) ?? "Unknown") : null,
  }));
}

type Face = Awaited<ReturnType<typeof readFaces>>[number];

/** Faces from several boards, each with its board's and its column's name and the column's times. Throws on a read error. */
async function placed(ctx: BoardContext, faces: readonly Face[], boards: readonly Board[]) {
  const columnIds = [...new Set(faces.map((f) => f.columnId))];
  const columns = columnIds.length
    ? await ctx.serviceClient.from("board_columns").select("id, name, min_hours, max_hours").in("id", columnIds)
    : { data: [], error: null };
  if (columns.error) throw columns.error;
  const columnOf = new Map(((columns.data ?? []) as Row[]).map((c) => [String(c.id), c]));
  const boardName = new Map(boards.map((b) => [b.id, b.name]));
  return faces.map((f) => ({
    ...f,
    boardName: boardName.get(f.boardId) ?? "",
    columnName: String(columnOf.get(f.columnId)?.name ?? ""),
    minHours: columnOf.get(f.columnId)?.min_hours ?? null,
    maxHours: columnOf.get(f.columnId)?.max_hours ?? null,
  }));
}

/** The boards of a team the caller can see that are not archived. Throws on a read error. */
async function openBoards(ctx: BoardContext, teamId: string): Promise<Board[]> {
  const { data, error } = await ctx.serviceClient.from("boards").select(BOARD_COLUMNS).eq("team_id", teamId).is("archived_at", null).order("name");
  if (error) throw error;
  return (await withLevels(ctx, (data ?? []) as Row[])).filter((b) => b.level !== "none");
}

// ---------------------------------------------------------------- reading comments

const COMMENT_COLUMNS = "id, author, body, created_at, edited_at, resolved_at, resolved_by, parent_id, mentions";
// A card could have 500 comments once, and one from then still shows all the replies it has.
const MOST_REPLIES = 500;

/**
 * One page of a card's comments: its latest threads (a first comment with all its replies), or the ones
 * before `before`, oldest first, and whether there are older ones still. Throws on a read error.
 */
async function readThreads(ctx: BoardContext, cardId: string, before: string | null): Promise<{ rows: Row[]; more: boolean }> {
  const { serviceClient } = ctx;
  let firsts = serviceClient.from("board_card_comments").select(COMMENT_COLUMNS).eq("card_id", cardId).is("parent_id", null);
  if (before) firsts = firsts.lt("created_at", before);
  // Read newest first, one more than a page, to know whether there are more.
  const { data, error } = await firsts.order("created_at", { ascending: false }).order("id").limit(COMMENT_THREADS + 1);
  if (error) throw error;
  const page = threadPage((data ?? []) as Row[]);
  if (page.threads.length === 0) return { rows: [], more: false };
  const replies = await serviceClient.from("board_card_comments").select(COMMENT_COLUMNS)
    .in("parent_id", page.threads.map((t) => String(t.id))).order("created_at").order("id").limit(MOST_REPLIES);
  if (replies.error) throw replies.error;
  // One list, oldest first: a first comment is always older than its replies.
  const rows = [...page.threads, ...((replies.data ?? []) as Row[])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  return { rows, more: page.more };
}

/** The people comments mention whose profile is still here: someone who has gone is left out. Throws on a read error. */
async function mentionedHere(ctx: BoardContext, comments: readonly Row[]): Promise<Set<string>> {
  const mentioned = [...new Set(comments.flatMap((c) => strings(c.mentions)))];
  const here = await selectForIds(mentioned, (chunk) => ctx.serviceClient.from("profiles").select("id").in("id", chunk).order("id"));
  if (here.error) throw here.error;
  return new Set(here.data.map((p) => String(p.id)));
}

/** Comments as the app is sent them. */
function shownComments(comments: readonly Row[], names: ReadonlyMap<string, string>, stillHere: ReadonlySet<string>, callerId: string) {
  const nameOf = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : "Unknown");
  return comments.map((c) => ({
    id: c.id,
    personId: c.author ?? null,
    displayName: nameOf(c.author),
    body: c.body,
    createdAtUtc: c.created_at,
    editedAtUtc: c.edited_at ?? null,
    resolvedAtUtc: c.resolved_at ?? null,
    resolvedByDisplayName: c.resolved_at ? nameOf(c.resolved_by) : null,
    // The first comment of its thread, which is always sent with it; null for a first comment.
    parentId: typeof c.parent_id === "string" ? c.parent_id : null,
    mentions: strings(c.mentions).filter((id) => stillHere.has(id)).map((id) => ({ id, displayName: names.get(id) ?? "Unknown" })),
    mine: c.author === callerId,
  }));
}

/** Everyone a page of comments names: who wrote and resolved them, and who they mention. */
const commentPeople = (comments: readonly Row[], stillHere: ReadonlySet<string>) =>
  [...comments.flatMap((c) => [c.author, c.resolved_by]).filter((id): id is string => typeof id === "string"), ...stillHere];

// ---------------------------------------------------------------- reads

/**
 * GET ?action=card&id=: one card, whole: its face, description, checklist (each item with who it is for and
 * the day it is due), its latest 30 threads of comments (a first comment with all its replies, oldest
 * first, and moreComments when there are older ones for card_comments to give), the files on it the caller
 * may see (and how many they may not), and who made and last changed it. An archived card reads the same.
 */
export async function readCard(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const loaded = await loadCard(ctx, params.get("id"), "view");
  if (loaded instanceof Response) return loaded;
  const { card, board } = loaded;
  const cardId = String(card.id);
  try {
    const [faces, checks, threads, files] = await Promise.all([
      readFaces(ctx, [board], { cardId, archived: null }),
      serviceClient.from("board_card_checks").select("id, text, done, assignee, due_date").eq("card_id", cardId).order("pos").order("id"),
      readThreads(ctx, cardId, null),
      cardFiles(ctx, cardId),
    ]);
    if (checks.error) throw checks.error;
    if (faces.length === 0) return jsonResponse({ error: "Card not found." }, request, 404);
    const items = (checks.data ?? []) as Row[];
    const stillHere = await mentionedHere(ctx, threads.rows);
    const people = [card.created_by, card.updated_by, ...items.map((k) => k.assignee)].filter((id): id is string => typeof id === "string");
    const [names] = await Promise.all([
      buildDisplayNameMap(serviceClient, [...people, ...commentPeople(threads.rows, stillHere)]),
      // Once a while, not on every read: the app reads the card again after each change to it.
      writeAudit(serviceClient, cardEntry(ctx, card, board, "card_viewed")),
    ]);
    const nameOf = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);
    return jsonResponse({
      card: {
        ...faces[0],
        // The caller, as the people on a card are named, so the app can offer Assign to Me.
        me: callerId,
        description: String(card.description ?? ""),
        checklist: items.map((k) => ({
          id: k.id, text: k.text, done: k.done === true,
          assigneeId: k.assignee ?? null, assigneeName: nameOf(k.assignee), dueDate: k.due_date ?? null,
        })),
        comments: shownComments(threads.rows, names, stillHere, callerId),
        moreComments: threads.more,
        files: files.files,
        hiddenFiles: files.hidden,
        createdAtUtc: card.created_at,
        createdByDisplayName: nameOf(card.created_by),
        modifiedAtUtc: card.updated_at ?? null,
        modifiedByDisplayName: nameOf(card.updated_by),
        canComment: reaches(board.level, "comment"),
        canEdit: reaches(board.level, "edit"),
        canManage: board.level === "manage",
      },
    }, request);
  } catch (error) {
    return internalError(request, error, "read card");
  }
}

/**
 * GET ?action=card_comments&id=<card>&before=<createdAtUtc of the oldest thread shown>: the 30 threads
 * before that one, shaped and ordered as the card read gives them, and whether there are older ones still.
 */
export async function readCardComments(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient, callerId } = ctx;
  const loaded = await loadCard(ctx, params.get("id"), "view");
  if (loaded instanceof Response) return loaded;
  const before = parseBefore(params.get("before"));
  if (!before.ok) return jsonResponse({ error: before.error }, request, 400);
  try {
    const threads = await readThreads(ctx, String(loaded.card.id), before.before);
    const stillHere = await mentionedHere(ctx, threads.rows);
    const names = await buildDisplayNameMap(serviceClient, commentPeople(threads.rows, stillHere));
    return jsonResponse({ comments: shownComments(threads.rows, names, stillHere, callerId), moreComments: threads.more }, request);
  } catch (error) {
    return internalError(request, error, "card comments");
  }
}

/**
 * GET ?action=my_cards&teamId=: every card the caller is on, across the boards of a team they can see, that
 * is not in a Done column. Soonest due first, the ones with no due date last. Archived cards and the cards
 * of archived boards are left out.
 */
export async function readMyCards(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, callerId } = ctx;
  const teamId = params.get("teamId");
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  try {
    const boards = await openBoards(ctx, teamId);
    const faces = await readFaces(ctx, boards, { assignee: callerId, limit: MAX_MY_CARDS + 1 });
    // Soonest due first; a day sorts as text, and no day comes last.
    faces.sort((a, b) => String(a.dueDate ?? "9999").localeCompare(String(b.dueDate ?? "9999")) || a.title.localeCompare(b.title));
    return jsonResponse({ cards: await placed(ctx, faces.slice(0, MAX_MY_CARDS), boards), truncated: faces.length > MAX_MY_CARDS }, request);
  } catch (error) {
    return internalError(request, error, "my cards");
  }
}

/**
 * GET ?action=search_cards&teamId=&q=: the cards on the boards of a team the caller can see whose title or
 * description holds what was typed, or whose number is it ("142" or "#142"), or whose ID holds it
 * ("C-7KQ4M9XA", "c-7kq" or "kq4m"). At most 50, shaped as My Cards' are. Archived cards and the cards of archived boards are left out.
 */
export async function readSearchCards(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request } = ctx;
  const teamId = params.get("teamId");
  if (!isUuid(teamId)) return jsonResponse({ error: "A valid team id is required." }, request, 400);
  const search = parseCardSearch(params.get("q"));
  if (!search.ok) return jsonResponse({ error: search.error }, request, 400);
  try {
    const boards = await openBoards(ctx, teamId);
    const faces = await readFaces(ctx, boards, { search, limit: MAX_FOUND_CARDS + 1 });
    return jsonResponse({ cards: await placed(ctx, faces.slice(0, MAX_FOUND_CARDS), boards), truncated: faces.length > MAX_FOUND_CARDS }, request);
  } catch (error) {
    return internalError(request, error, "search cards");
  }
}

/** GET ?action=archived_cards&id=<board>: the board's archived cards as faces, the newest archived first, at most 500. */
export async function readArchivedCards(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request } = ctx;
  const board = await loadBoard(ctx, params.get("id"), "view");
  if (board instanceof Response) return board;
  try {
    const faces = await readFaces(ctx, [board], { archived: true, limit: MAX_ARCHIVED_CARDS + 1 });
    return jsonResponse({ cards: faces.slice(0, MAX_ARCHIVED_CARDS), truncated: faces.length > MAX_ARCHIVED_CARDS }, request);
  } catch (error) {
    return internalError(request, error, "archived cards");
  }
}

/** When each of these people last signed in, by id. It is kept on the login, not the profile. Throws on a read error. */
async function lastSignIns(serviceClient: ServiceClient, ids: readonly string[]): Promise<Map<string, string>> {
  const { data, error } = await selectForIds([...ids], (chunk) => serviceClient.rpc("sign_ins_of", { p_users: chunk }).order("user_id"));
  if (error) throw error;
  return new Map(data.filter((u) => typeof u.last_sign_in_at === "string").map((u) => [String(u.user_id), String(u.last_sign_in_at)]));
}

/**
 * GET ?action=board_people&id=: who a card of the board can be given to or can be mentioned, which is
 * everyone who can see it, each with their own country and when they last signed in. For whoever may at
 * least comment: someone who only reads the board has nobody to name.
 */
export async function readBoardPeople(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const board = await loadBoard(ctx, params.get("id"), "comment");
  if (board instanceof Response) return board;
  try {
    const seen = await boardPeople(serviceClient, board);
    const [countries, signedIn] = await Promise.all([
      selectForIds([...seen.keys()], (chunk) => serviceClient.from("profiles").select("id, country_code").in("id", chunk).order("id")),
      lastSignIns(serviceClient, [...seen.keys()]),
    ]);
    if (countries.error) throw countries.error;
    const countryOf = new Map(countries.data.map((p) => [String(p.id), String(p.country_code ?? "").trim().toUpperCase() || null]));
    const people = [...seen].map(([id, displayName]) => ({
      id, displayName, countryCode: countryOf.get(id) ?? null, lastSignInAt: signedIn.get(id) ?? null,
    }));
    return jsonResponse({ people: people.sort((a, b) => a.displayName.localeCompare(b.displayName)) }, request);
  } catch (error) {
    return internalError(request, error, "board people");
  }
}

// ---------------------------------------------------------------- what a save is checked against

/**
 * A card's answers to its board's fields as sent, checked as a form's are for a card in `columnId`: the
 * answers to keep and the ones among them that must be unique, or the response that refuses them. Whether
 * another card already holds one of those is for the database to say as it saves.
 */
function checkAnswers(ctx: BoardContext, board: Board, columnId: string, sent: unknown, stored: unknown): { values: Record<string, string>; unique: Record<string, string> } | Response {
  const parsed = parseCardAnswers(board.fields, board.fieldRules, columnId, sent, stored);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, ctx.request, 400);
  return { values: parsed.values, unique: uniqueAnswers(board.fields, board.fieldRules, columnId, parsed.values) };
}

/**
 * The response that refuses these people, or null: each must be able to see the board, as the people on a
 * card must. Only the ones named are looked up, never everyone the board reaches.
 */
async function unseenRefusal(ctx: BoardContext, board: Board, ids: readonly string[]): Promise<Response | null> {
  const asked = [...new Set(ids)];
  if (asked.length === 0) return null;
  try {
    const seeing = await boardPeople(ctx.serviceClient, board, asked);
    if (asked.every((id) => seeing.has(id))) return null;
    return jsonResponse({ error: "Everyone on a card must be able to see its board. Add them to the board first." }, ctx.request, 400);
  } catch (error) {
    return internalError(ctx.request, error, "board people");
  }
}

/** One person's name, for a line's detail. */
async function nameOfPerson(ctx: BoardContext, personId: string): Promise<string> {
  return (await buildDisplayNameMap(ctx.serviceClient, [personId])).get(personId) ?? "Unknown";
}

/** The board's labels, by id. Throws on a read error. */
async function labelIdsOf(ctx: BoardContext, boardId: string): Promise<string[]> {
  const { data, error } = await ctx.serviceClient.from("board_labels").select("id").eq("board_id", boardId);
  if (error) throw error;
  return ((data ?? []) as Row[]).map((l) => String(l.id));
}

/**
 * What the database refused a save for, as the app is told it, or null when it was something else. The
 * database checks these with the board held, so two saves at once can't both pass. `about` is the board,
 * the column the card was going to and the answers being saved, for the messages that name them.
 */
async function cardRefusal(
  ctx: BoardContext,
  error: { message?: string } | null,
  about: { board?: Board; columnId?: string; values?: Record<string, string> } = {},
): Promise<Response | null> {
  const told = String(error?.message ?? "");
  const refuse = (message: string, status: number) => jsonResponse({ error: message }, ctx.request, status);
  if (told.includes("column_not_found")) return refuse("That stage is not one of this board's.", 400);
  if (told.includes("card_not_found")) return refuse("Card not found.", 404);
  if (told.includes("board_not_found")) return refuse("Board not found.", 404);
  if (told.includes("card_archived")) return refuse(ARCHIVED_CARD, 409);
  if (told.includes("board_full")) return refuse(`A board can hold at most ${MAX_BOARD_CARDS.toLocaleString("en-GB")} cards. Delete some first.`, 409);
  if (told.includes("card_stale")) return refuse(STALE_CARD, 409);
  if (told.includes("too_many_checks")) return refuse(`A card can have at most ${MAX_CHECK_ITEMS} checklist items.`, 409);
  if (told.includes("too_many_comments")) return refuse(`A card can have at most ${MAX_COMMENTS} comments.`, 409);
  if (told.includes("parent_gone")) return refuse("That comment is not on this card.", 400);
  if (told.includes("column_full")) {
    const { data } = about.columnId
      ? await ctx.serviceClient.from("board_columns").select("name, card_limit").eq("id", about.columnId).maybeSingle()
      : { data: null };
    return refuse(columnFullText(String(data?.name ?? "That stage"), Number(data?.card_limit ?? 0)), 409);
  }
  const taken = /answer_taken:(\S+)/.exec(told);
  if (taken && about.board) return refuse(takenText(about.board.fields, taken[1], about.values ?? {}), 409);
  return null;
}

// ---------------------------------------------------------------- cards

/**
 * POST { boardId, columnId, title, description?, dueDate?, assignees?, assigneeIds?, labelIds?, status?, priority?, custom?, index?,
 * checklist?, fileIds? }: a new card, at the end of its column unless index says where. assignees is
 * [{ id, role? }], a role left out being responsible; the older assigneeIds puts everyone on as responsible.
 * Every field that shows in that column and is required, everywhere or there, needs an answer, whether
 * custom is sent or not. Without a status or a priority it is not_started and medium. checklist is
 * [{ text, assigneeId?, dueDate? }] and fileIds the files to link, checked as attach_files checks them: the
 * card, its checklist and its files are saved together or not at all. A column whose limit holds and is
 * reached refuses the card. Answers with the card's id and its code.
 */
export const createCard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const board = await loadBoard(ctx, payload.boardId, "edit");
  if (board instanceof Response) return board;
  if (!isUuid(payload.columnId)) return jsonResponse({ error: "Invalid stage." }, request, 400);
  const index = parseIndex(payload.index);
  if (!index.ok) return jsonResponse({ error: index.error }, request, 400);
  const checklist = parseChecklist(payload.checklist);
  if (!checklist.ok) return jsonResponse({ error: checklist.error }, request, 400);
  const files = parseNewFileIds(payload.fileIds);
  if (!files.ok) return jsonResponse({ error: files.error }, request, 400);
  try {
    const parsed = parseCard(payload, await labelIdsOf(ctx, board.id), true);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
    const { card } = parsed;
    const itemPeople = checklist.items.map((item) => item.assigneeId).filter((id): id is string => id !== null);
    const unseen = await unseenRefusal(ctx, board, [...(card.assigneeIds ?? []), ...itemPeople]);
    if (unseen) return unseen;
    const columnId = payload.columnId.toLowerCase();
    const sent = payload.custom === undefined ? {} : payload.custom;
    const missing = addRefusal(board.fields, board.fieldRules, sent, columnId);
    if (missing) return jsonResponse({ error: missing }, request, 400);
    const answers = checkAnswers(ctx, board, columnId, sent, {});
    if (answers instanceof Response) return answers;
    const fileIds = await filesToLink(ctx, files.ids);
    if (fileIds instanceof Response) return fileIds;
    const { data, error } = await serviceClient.rpc("create_board_card", {
      p_board: board.id,
      p_column: columnId,
      p_index: index.index,
      p_title: card.title,
      p_description: card.description ?? "",
      p_due: card.dueDate ?? null,
      p_labels: card.labelIds ?? [],
      p_custom: answers.values,
      p_assignees: card.assigneeIds ?? [],
      p_actor: callerId,
      p_max: MAX_BOARD_CARDS,
      p_status: card.status,
      p_priority: card.priority,
      p_roles: card.roles ?? {},
      p_checklist: checklist.items,
      p_files: fileIds,
      p_unique: answers.unique,
    });
    if (error) return (await cardRefusal(ctx, error, { board, columnId, values: answers.values })) ?? internalError(request, error, "create card");
    const column = (await columnNames(ctx, [columnId])).get(columnId);
    // Who it was given to is part of the line: nothing else says who was put on a new card.
    const names = await buildDisplayNameMap(serviceClient, card.assigneeIds ?? []);
    await writeAudit(serviceClient, cardEntry(ctx, { id: data, title: card.title }, board, "card_created",
      cardCreatedText(column ?? null, checklist.items.length, fileIds.length, (card.assigneeIds ?? []).map((id) => names.get(id) ?? "Unknown"))));
    return jsonResponse({ id: data, code: await codeOf(ctx, "board_cards", data), message: "Card added." }, request);
  } catch (error) {
    return internalError(request, error, "create card");
  }
};

/**
 * POST { id, title?, description?, dueDate?, assignees?, assigneeIds?, labelIds?, status?, priority?, custom?, revision?, columnId?, index? }:
 * only what is sent changes. assignees is the people whole, [{ id, role? }]; the older assigneeIds is too,
 * but leaves the role of anyone already on the card as it is. A dueDate of null clears it. Someone already
 * on the card stays even if they no longer see the board; only the people being added must.
 *
 * revision is the one the card had when it was read: sent, and no longer the card's, the save is refused,
 * as someone else changed the card meanwhile. Not sent, the save goes through whatever has happened.
 *
 * columnId, when it is another column, moves the card there in the same save, to index (none is the end).
 * The answers as they will stand are then checked for both columns: nothing the card must have before it
 * leaves the one it is in may be missing, and the one it goes to is checked as a new card's is. The details
 * and the move are saved together or not at all. The card's own column, or none, changes nothing here. A move
 * sets the card's status as move_card's does, unless status is sent too, and the answer gives it ({ status }).
 */
export const updateCard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.id, "edit");
  if (loaded instanceof Response) return loaded;
  const { card: stored, board } = loaded;
  const cardId = String(stored.id);
  const revision = parseRevision(payload.revision);
  if (!revision.ok) return jsonResponse({ error: revision.error }, request, 400);
  const index = parseIndex(payload.index);
  if (!index.ok) return jsonResponse({ error: index.error }, request, 400);
  const from = String(stored.column_id);
  let to: string | null = null;
  if (payload.columnId !== undefined && payload.columnId !== null && payload.columnId !== "") {
    if (!isUuid(payload.columnId)) return jsonResponse({ error: "Invalid stage." }, request, 400);
    if (payload.columnId.toLowerCase() !== from) to = payload.columnId.toLowerCase();
  }
  try {
    const parsed = parseCard(payload, await labelIdsOf(ctx, board.id), false);
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
    const { card } = parsed;
    if (Object.keys(card).length === 0 && payload.custom === undefined && !to) return jsonResponse({ error: "There is nothing to change." }, request, 400);
    let people = { added: [] as string[], removed: [] as string[] };
    let roles: Record<string, string> = {};
    if (card.assigneeIds) {
      const { data, error } = await serviceClient.from("board_card_assignees").select("profile_id, role").eq("card_id", cardId);
      if (error) throw error;
      const current = ((data ?? []) as Row[]).map((a) => String(a.profile_id));
      roles = roleChanges(Object.fromEntries(((data ?? []) as Row[]).map((a) => [String(a.profile_id), String(a.role)])), card.roles ?? {});
      const unseen = await unseenRefusal(ctx, board, joiningAssignees(card.assigneeIds, current));
      if (unseen) return unseen;
      people = listChange(current, card.assigneeIds);
    }
    // Checked for the column the card will be in once this is saved.
    const answers = payload.custom === undefined ? undefined : checkAnswers(ctx, board, to ?? from, payload.custom, stored.custom);
    if (answers instanceof Response) return answers;
    let stages = new Map<string, Stage>();
    if (to) {
      const after = answers?.values ?? stored.custom;
      stages = await stagesOf(ctx, [board.id]);
      const held = leaveRefusal(board.fields, board.fieldRules, after, from, stages.get(from)?.name ?? "Unknown");
      if (held) return jsonResponse({ error: held }, request, 400);
      const missing = addRefusal(board.fields, board.fieldRules, after, to, true);
      if (missing) return jsonResponse({ error: missing }, request, 400);
    }
    const custom = answers?.values;
    const patch: Row = {};
    if (card.title !== undefined) patch.title = card.title;
    if (card.description !== undefined) patch.description = card.description;
    if (card.dueDate !== undefined) patch.due_date = card.dueDate;
    if (card.labelIds !== undefined) patch.label_ids = card.labelIds;
    if (card.status !== undefined) patch.status = card.status;
    if (card.priority !== undefined) patch.priority = card.priority;
    if (custom !== undefined) patch.custom = custom;
    const { error } = await serviceClient.rpc("update_board_card", {
      p_card: cardId,
      p_patch: patch,
      p_assignees: card.assigneeIds ?? null,
      p_actor: callerId,
      p_roles: card.roles ?? {},
      p_revision: revision.revision,
      p_unique: answers?.unique ?? {},
      p_column: to,
      p_index: to ? index.index : null,
    });
    if (error) return (await cardRefusal(ctx, error, { board, columnId: to ?? from, values: custom })) ?? internalError(request, error, "update card");
    // Only what really changed is a line: the app sends the whole card on every save.
    const parts = editedParts(
      { title: String(stored.title), description: String(stored.description ?? ""), dueDate: typeof stored.due_date === "string" ? stored.due_date : null, labelIds: strings(stored.label_ids), custom: stored.custom, status: String(stored.status), priority: String(stored.priority) },
      { ...card, custom },
    );
    const now = { ...stored, title: card.title ?? stored.title };
    if (parts.length > 0) await writeAudit(serviceClient, cardEntry(ctx, now, board, "card_edited", `Changed: ${parts.join(", ")}`));
    // A change of someone's part alone is a line too.
    if (people.added.length + people.removed.length + Object.keys(roles).length > 0) {
      const names = await buildDisplayNameMap(serviceClient, [...people.added, ...people.removed, ...Object.keys(roles)]);
      const nameOf = (id: string) => names.get(id) ?? "Unknown";
      const said = [listChangeText(people, nameOf), roleChangeText(roles, nameOf)].filter(Boolean).join(" ");
      await writeAudit(serviceClient, cardEntry(ctx, now, board, "card_assigned", said));
    }
    // The status the move gave it is part of the move's line; one sent with it is in the edit's.
    const before = String(stored.status);
    const status = card.status ?? (to ? statusAfterMove(before, stages.get(from) ?? null, stages.get(to) ?? null) : before);
    if (to) {
      const moved = `From "${stages.get(from)?.name ?? "Unknown"}" to "${stages.get(to)?.name ?? "Unknown"}"`;
      await writeAudit(serviceClient, cardEntry(ctx, now, board, "card_moved", moved + (card.status === undefined ? statusMovedText(before, status) : "")));
    }
    return jsonResponse({ message: "Card saved.", status }, request);
  } catch (error) {
    return internalError(request, error, "update card");
  }
};

/**
 * POST { id, columnId, index? }: moves a card to a column of its board. index is where it ends up among that
 * column's other cards, from 0; none, or one past the end, is the end. A card can't leave a column for
 * another while a field that must be answered before leaving it has no answer, nor enter one while a field
 * required there has none, nor one whose limit holds and is reached. Into another column the card's status
 * follows: Completed on reaching the Done stage, In Progress on leaving it (a Completed card) or on leaving the
 * board's first stage (a Not Started one), Blocked left alone (card-status.ts). The answer gives it ({ status }).
 */
export const moveCard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.id, "edit");
  if (loaded instanceof Response) return loaded;
  if (!isUuid(payload.columnId)) return jsonResponse({ error: "Invalid stage." }, request, 400);
  const index = parseIndex(payload.index);
  if (!index.ok) return jsonResponse({ error: index.error }, request, 400);
  const { card, board } = loaded;
  const from = String(card.column_id);
  const to = payload.columnId.toLowerCase();
  const stages = from !== to ? await stagesOf(ctx, [board.id]) : new Map<string, Stage>();
  if (from !== to) {
    const name = stages.get(from)?.name ?? "Unknown";
    const held = leaveRefusal(board.fields, board.fieldRules, card.custom, from, name);
    if (held) return jsonResponse({ error: held }, request, 400);
    const missing = addRefusal(board.fields, board.fieldRules, card.custom, to, true);
    if (missing) return jsonResponse({ error: missing }, request, 400);
  }
  const { error } = await serviceClient.rpc("move_board_card", { p_card: card.id, p_column: to, p_index: index.index, p_actor: callerId });
  if (error) return (await cardRefusal(ctx, error, { columnId: to })) ?? internalError(request, error, "move card");
  // A new place in the same column is not a line.
  const before = String(card.status);
  const status = from !== to ? statusAfterMove(before, stages.get(from) ?? null, stages.get(to) ?? null) : before;
  if (from !== to) {
    await writeAudit(serviceClient, cardEntry(ctx, card, board, "card_moved",
      `From "${stages.get(from)?.name ?? "Unknown"}" to "${stages.get(to)?.name ?? "Unknown"}"${statusMovedText(before, status)}`));
  }
  return jsonResponse({ message: "Card moved.", status }, request);
};

/**
 * POST { id }: deletes a card for good, with its checklist, comments and file links. The files stay. An
 * archived card can be deleted too. Only for whoever manages the board: anyone else who may change its
 * cards archives one instead, which can be undone.
 */
export const deleteCard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload } = ctx;
  const loaded = await loadCard(ctx, payload.id, "view", { archivedOk: true });
  if (loaded instanceof Response) return loaded;
  if (loaded.board.level !== "manage") return jsonResponse({ error: MANAGERS_DELETE_CARDS }, request, 403);
  // A delete is in the audit log before it happens.
  const failed = await audited(serviceClient, request, cardEntry(ctx, loaded.card, loaded.board, "card_deleted"), async () => {
    const { error } = await serviceClient.rpc("delete_board_card", { p_card: loaded.card.id });
    return error ? internalError(request, error, "delete card") : null;
  });
  if (failed) return failed;
  return jsonResponse({ message: "Card deleted." }, request);
};

/**
 * POST { id, archived }: archives a card (true) or restores it (false). Archived, it leaves the board, My
 * Cards, searches and counts, and can be read and deleted but not changed. Restored, it goes to the end of
 * the column it was in, or of the board's first column when that one has since been removed. The state it
 * already has changes nothing.
 */
export const archiveCard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.id, "edit", { archivedOk: true });
  if (loaded instanceof Response) return loaded;
  if (typeof payload.archived !== "boolean") return jsonResponse({ error: "archived must be true or false." }, request, 400);
  const { card, board } = loaded;
  const message = payload.archived ? "Card archived." : "Card restored.";
  if (payload.archived === !!card.archived_at) return jsonResponse({ message }, request);
  const { error } = await serviceClient.rpc("archive_board_card", { p_card: card.id, p_archived: payload.archived, p_actor: callerId, p_max: MAX_BOARD_CARDS });
  if (error) return (await cardRefusal(ctx, error)) ?? internalError(request, error, "archive card");
  const column = (await columnNames(ctx, [String(card.column_id)])).get(String(card.column_id));
  await writeAudit(serviceClient, cardEntry(ctx, card, board, payload.archived ? "card_archived" : "card_restored", column ? `${payload.archived ? "From" : "To"} "${column}"` : null));
  return jsonResponse({ message }, request);
};

/** Who is on a card, and who its checklist items are for. Throws on a read error. */
async function peopleOn(ctx: BoardContext, cardId: string): Promise<{ assignees: string[]; itemPeople: string[]; items: number }> {
  const [onCard, checks] = await Promise.all([
    ctx.serviceClient.from("board_card_assignees").select("profile_id").eq("card_id", cardId),
    ctx.serviceClient.from("board_card_checks").select("assignee").eq("card_id", cardId),
  ]);
  if (onCard.error ?? checks.error) throw onCard.error ?? checks.error;
  const items = (checks.data ?? []) as Row[];
  return {
    assignees: ((onCard.data ?? []) as Row[]).map((a) => String(a.profile_id)),
    itemPeople: items.map((k) => k.assignee).filter((id): id is string => typeof id === "string"),
    items: items.length,
  };
}

/**
 * POST { id, checklist? }: a copy of a card, straight after it in its column, called "Copy of <title>". It
 * has the original's description, due date, labels, priority and answers, and the people on it who still
 * see the board; its status starts over, and it has no comments and no files. With checklist true it has
 * the original's checklist, unticked. An answer that must be unique on the board is not copied, as two
 * cards can't hold it. It is a new card: the column's limit, the board's cap and the fields a card needs to
 * be added there all apply. It has a code of its own, sent back with its id.
 */
export const copyCard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.id, "edit");
  if (loaded instanceof Response) return loaded;
  if (payload.checklist !== undefined && typeof payload.checklist !== "boolean") return jsonResponse({ error: "checklist must be true or false." }, request, 400);
  const withChecklist = payload.checklist === true;
  const { card, board } = loaded;
  const cardId = String(card.id);
  const columnId = String(card.column_id);
  const custom = copiedAnswers(board.fields, card.custom);
  const missing = addRefusal(board.fields, board.fieldRules, custom, columnId);
  if (missing) return jsonResponse({ error: missing }, request, 400);
  try {
    const on = await peopleOn(ctx, cardId);
    const seeing = await boardPeople(serviceClient, board, [...new Set([...on.assignees, ...(withChecklist ? on.itemPeople : [])])]);
    const title = copyTitle(String(card.title));
    const { data, error } = await serviceClient.rpc("copy_board_card", {
      p_card: cardId, p_title: title, p_custom: custom, p_people: [...seeing.keys()], p_checklist: withChecklist, p_actor: callerId, p_max: MAX_BOARD_CARDS,
    });
    if (error) return (await cardRefusal(ctx, error, { columnId })) ?? internalError(request, error, "copy card");
    const column = (await columnNames(ctx, [columnId])).get(columnId);
    const names = on.assignees.filter((id) => seeing.has(id)).map((id) => seeing.get(id) ?? "Unknown");
    await writeAudit(serviceClient, cardEntry(ctx, { id: data, title }, board, "card_created",
      cardCreatedText(column ?? null, withChecklist ? on.items : 0, 0, names, Number(card.number), String(card.code))));
    return jsonResponse({ id: data, code: await codeOf(ctx, "board_cards", data), message: "Card copied." }, request);
  } catch (error) {
    return internalError(request, error, "copy card");
  }
};

/**
 * POST { id, boardId, columnId? }: moves a card to another board of the same team, to the end of columnId
 * or of that board's first column. The caller must be able to change the cards of both boards. The card
 * keeps its title, description, due date, status, priority, checklist, comments and files. Its labels are
 * the old board's and are dropped; an answer is kept where the new board has a field under the same key;
 * and someone who can't see the new board comes off the card and off its checklist items. It takes the new
 * board's next number and keeps its code. The new column's limit, the new board's cap and the fields a card needs to enter
 * that column all apply, and it is all saved together or not at all. Its status follows the move as move_card's
 * does, from the stage it left to the one it lands in, and the answer gives it ({ status }).
 */
export const moveCardToBoard = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.id, "edit");
  if (loaded instanceof Response) return loaded;
  const target = await loadBoard(ctx, payload.boardId, "edit");
  if (target instanceof Response) return target;
  const { card, board } = loaded;
  if (target.id === board.id) return jsonResponse({ error: "This card is already on that board." }, request, 400);
  if (target.teamId !== board.teamId) return jsonResponse({ error: "A card can only be moved to a board of the same team." }, request, 400);
  const named = payload.columnId !== undefined && payload.columnId !== null && payload.columnId !== "";
  if (named && !isUuid(payload.columnId)) return jsonResponse({ error: "Invalid stage." }, request, 400);
  try {
    let columnId = named ? String(payload.columnId).toLowerCase() : "";
    if (!named) {
      const { data, error } = await serviceClient.from("board_columns").select("id").eq("board_id", target.id).order("pos").order("id").limit(1);
      if (error) throw error;
      if (!data || data.length === 0) return jsonResponse({ error: "That board has no stages." }, request, 400);
      columnId = String(data[0].id);
    }
    const custom = shownAnswers(target.fields, card.custom);
    const missing = addRefusal(target.fields, target.fieldRules, custom, columnId, true);
    if (missing) return jsonResponse({ error: missing }, request, 400);
    const on = await peopleOn(ctx, String(card.id));
    const seeing = await boardPeople(serviceClient, target, [...new Set([...on.assignees, ...on.itemPeople])]);
    const { error } = await serviceClient.rpc("move_card_to_board", {
      p_card: card.id, p_board: target.id, p_column: columnId, p_custom: custom, p_people: [...seeing.keys()], p_actor: callerId, p_max: MAX_BOARD_CARDS,
      p_unique: uniqueAnswers(target.fields, target.fieldRules, columnId, custom),
    });
    if (error) return (await cardRefusal(ctx, error, { board: target, columnId, values: custom })) ?? internalError(request, error, "move card to board");
    const stages = await stagesOf(ctx, [board.id, target.id]);
    const before = String(card.status);
    const status = statusAfterMove(before, stages.get(String(card.column_id)) ?? null, stages.get(columnId) ?? null);
    // The line is the new board's, where the card now is; the card's own history has it either way.
    await writeAudit(serviceClient, cardEntry(ctx, card, target, "card_moved_board", `From "${board.name}" to "${target.name}"${statusMovedText(before, status)}`));
    return jsonResponse({ message: `Card moved to "${target.name}".`, status }, request);
  } catch (error) {
    return internalError(request, error, "move card to board");
  }
};

// ---------------------------------------------------------------- checklist

/** A checklist item and its card, for a caller who may change the card, or the response that refuses them. */
async function loadCheckItem(ctx: BoardContext, id: unknown): Promise<{ item: Row; cardId: string; card: Row; board: Board } | Response> {
  const { request, serviceClient } = ctx;
  if (!isUuid(id)) return jsonResponse({ error: "Invalid checklist item." }, request, 400);
  const { data, error } = await serviceClient.from("board_card_checks").select("id, card_id, text, done, assignee, due_date").eq("id", id).maybeSingle();
  if (error) return internalError(request, error, "read checklist item");
  const missing = () => jsonResponse({ error: "Checklist item not found." }, request, 404);
  if (!data) return missing();
  const loaded = await loadCard(ctx, data.card_id, "edit");
  if (loaded instanceof Response) return loaded.status === 404 ? missing() : loaded;
  return { item: data as Row, cardId: String(data.card_id), ...loaded };
}

/**
 * POST { cardId, text, assigneeId?, dueDate? }: a new checklist item, at the end, for someone and due on a
 * day if it says. The database counts the card's items as it saves.
 */
export const addCheckItem = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.cardId, "edit");
  if (loaded instanceof Response) return loaded;
  const text = parseCheckText(payload.text);
  if (!text.ok) return jsonResponse({ error: text.error }, request, 400);
  const details = parseCheckDetails(payload);
  if (!details.ok) return jsonResponse({ error: details.error }, request, 400);
  const unseen = await unseenRefusal(ctx, loaded.board, details.assigneeId ? [details.assigneeId] : []);
  if (unseen) return unseen;
  const { data, error } = await serviceClient.rpc("add_board_check", {
    p_card: loaded.card.id, p_text: text.text, p_assignee: details.assigneeId ?? null, p_due: details.dueDate ?? null, p_actor: callerId, p_max: MAX_CHECK_ITEMS,
  });
  if (error) return (await cardRefusal(ctx, error)) ?? internalError(request, error, "add checklist item");
  const forWhom = details.assigneeId ? await nameOfPerson(ctx, details.assigneeId) : null;
  await writeAudit(serviceClient, cardEntry(ctx, loaded.card, loaded.board, "card_checklist_changed", checkAddedText(text.text, forWhom, details.dueDate ?? null)));
  return jsonResponse({ id: data, message: "Item added." }, request);
};

/** POST { id, text?, done?, assigneeId?, dueDate? }: only what is sent changes. An assigneeId or dueDate of null clears it. */
export const updateCheckItem = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCheckItem(ctx, payload.id);
  if (loaded instanceof Response) return loaded;
  const change: Row = {};
  if (payload.text !== undefined) {
    const text = parseCheckText(payload.text);
    if (!text.ok) return jsonResponse({ error: text.error }, request, 400);
    change.text = text.text;
  }
  if (payload.done !== undefined) {
    if (typeof payload.done !== "boolean") return jsonResponse({ error: "done must be true or false." }, request, 400);
    change.done = payload.done;
  }
  const details = parseCheckDetails(payload);
  if (!details.ok) return jsonResponse({ error: details.error }, request, 400);
  const before = {
    text: String(loaded.item.text), done: loaded.item.done === true,
    assigneeId: typeof loaded.item.assignee === "string" ? loaded.item.assignee : null,
    dueDate: typeof loaded.item.due_date === "string" ? loaded.item.due_date : null,
  };
  if (details.assigneeId !== undefined) {
    // Whoever it is already for stays, as someone on a card does: only a new person must see the board.
    const unseen = details.assigneeId && details.assigneeId !== before.assigneeId ? await unseenRefusal(ctx, loaded.board, [details.assigneeId]) : null;
    if (unseen) return unseen;
    change.assignee = details.assigneeId;
    // Who gave it to them, for the news read. The database notes when.
    if (details.assigneeId !== before.assigneeId) change.assigned_by = details.assigneeId ? callerId : null;
  }
  if (details.dueDate !== undefined) change.due_date = details.dueDate;
  if (Object.keys(change).length === 0) return jsonResponse({ error: "There is nothing to change." }, request, 400);
  const { error } = await serviceClient.from("board_card_checks").update(change).eq("id", loaded.item.id);
  if (error) return internalError(request, error, "update checklist item");
  await touchCard(ctx, loaded.cardId);
  const forWhom = details.assigneeId && details.assigneeId !== before.assigneeId ? await nameOfPerson(ctx, details.assigneeId) : undefined;
  const changed = checkChangeText(before, { text: change.text as string | undefined, done: change.done as boolean | undefined, assigneeId: details.assigneeId, dueDate: details.dueDate }, forWhom);
  if (changed) await writeAudit(serviceClient, cardEntry(ctx, loaded.card, loaded.board, "card_checklist_changed", changed));
  return jsonResponse({ message: "Item saved." }, request);
};

/** POST { id }: takes an item off the checklist. */
export const removeCheckItem = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload } = ctx;
  const loaded = await loadCheckItem(ctx, payload.id);
  if (loaded instanceof Response) return loaded;
  // A delete is in the audit log before it happens.
  const failed = await audited(serviceClient, request, cardEntry(ctx, loaded.card, loaded.board, "card_checklist_changed", `Removed "${loaded.item.text}"`), async () => {
    const { error } = await serviceClient.from("board_card_checks").delete().eq("id", loaded.item.id);
    return error ? internalError(request, error, "remove checklist item") : null;
  });
  if (failed) return failed;
  await touchCard(ctx, loaded.cardId);
  return jsonResponse({ message: "Item removed." }, request);
};

/** POST { cardId, ids }: the checklist in a new order: every item's id, first to last. */
export const orderCheckItems = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload } = ctx;
  const loaded = await loadCard(ctx, payload.cardId, "edit");
  if (loaded instanceof Response) return loaded;
  const cardId = String(loaded.card.id);
  const { data, error: readError } = await serviceClient.from("board_card_checks").select("id").eq("card_id", cardId);
  if (readError) return internalError(request, readError, "read checklist");
  const order = parseCheckOrder(payload.ids, ((data ?? []) as Row[]).map((k) => String(k.id)));
  if (!order.ok) return jsonResponse({ error: order.error }, request, 400);
  const { error } = await serviceClient.rpc("order_board_checks", { p_card: cardId, p_ids: order.ids });
  if (error) return internalError(request, error, "order checklist");
  await touchCard(ctx, cardId);
  await writeAudit(serviceClient, cardEntry(ctx, loaded.card, loaded.board, "card_checklist_changed", "Reordered"));
  return jsonResponse({ message: "Checklist saved." }, request);
};

// ---------------------------------------------------------------- comments

const RESOLVED_THREAD = "Reopen this comment before changing it.";

/** Whether a comment is resolved, by id. Throws on a read error. */
async function isResolved(ctx: BoardContext, commentId: string): Promise<boolean> {
  const { data, error } = await ctx.serviceClient.from("board_card_comments").select("resolved_at").eq("id", commentId).maybeSingle();
  if (error) throw error;
  return !!data?.resolved_at;
}

/**
 * POST { cardId, body, parentId?, mentionIds? }: a comment on a card, by the caller, who may at least
 * comment on the board. With parentId it is a reply, kept under that thread's first comment, and not while
 * the thread is resolved. mentionIds is the people it mentions, who must be able to see the board; nobody
 * is told. The database counts the card's comments as it saves.
 */
export const addComment = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.cardId, "comment");
  if (loaded instanceof Response) return loaded;
  const comment = parseComment(payload.body);
  if (!comment.ok) return jsonResponse({ error: comment.error }, request, 400);
  const mentions = parseMentionIds(payload.mentionIds);
  if (!mentions.ok) return jsonResponse({ error: mentions.error }, request, 400);
  const cardId = String(loaded.card.id);
  let parentId: string | null = null;
  if (payload.parentId !== undefined && payload.parentId !== null && payload.parentId !== "") {
    const elsewhere = () => jsonResponse({ error: "That comment is not on this card." }, request, 400);
    if (!isUuid(payload.parentId)) return elsewhere();
    try {
      const { data: parent, error } = await serviceClient.from("board_card_comments").select("id, card_id, parent_id, resolved_at").eq("id", payload.parentId).maybeSingle();
      if (error) throw error;
      if (!parent || parent.card_id !== cardId) return elsewhere();
      parentId = threadOf({ id: String(parent.id), parentId: typeof parent.parent_id === "string" ? parent.parent_id : null });
      if (parentId === parent.id ? !!parent.resolved_at : await isResolved(ctx, parentId)) {
        return jsonResponse({ error: "Reopen this comment before replying." }, request, 409);
      }
    } catch (error) {
      return internalError(request, error, "read comment");
    }
  }
  const unseen = await unseenRefusal(ctx, loaded.board, mentions.ids ?? []);
  if (unseen) return unseen;
  const { data, error } = await serviceClient.rpc("add_board_comment", {
    p_card: cardId, p_author: callerId, p_body: comment.body, p_parent: parentId, p_mentions: mentions.ids ?? [], p_max: MAX_COMMENTS,
  });
  if (error) return (await cardRefusal(ctx, error)) ?? internalError(request, error, "add comment");
  await writeAudit(serviceClient, cardEntry(ctx, loaded.card, loaded.board, "card_commented", parentId ? "Reply" : null));
  return jsonResponse({ id: data, message: "Comment added." }, request);
};

/** A comment and its card, for a caller who must at least view, comment on or edit the board, or the response that refuses them. */
async function loadComment(ctx: BoardContext, id: unknown, need: BoardLevel): Promise<{ comment: Row; card: Row; board: Board } | Response> {
  const { request, serviceClient } = ctx;
  if (!isUuid(id)) return jsonResponse({ error: "Invalid comment." }, request, 400);
  const { data, error } = await serviceClient.from("board_card_comments").select("id, card_id, author, body, resolved_at, parent_id, mentions").eq("id", id).maybeSingle();
  if (error) return internalError(request, error, "read comment");
  const missing = () => jsonResponse({ error: "Comment not found." }, request, 404);
  if (!data) return missing();
  const loaded = await loadCard(ctx, data.card_id, need);
  if (loaded instanceof Response) return loaded.status === 404 ? missing() : loaded;
  return { comment: data as Row, ...loaded };
}

/**
 * POST { id, body, mentionIds? }: changes what a comment says, and who it mentions when mentionIds is sent
 * (an empty list is nobody). Only its author, while they may comment on the board, and not while it, or the
 * first comment of its thread, is resolved.
 */
export const updateComment = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadComment(ctx, payload.id, "view");
  if (loaded instanceof Response) return loaded;
  const { comment, card, board } = loaded;
  if (!mayEditComment(board.level, typeof comment.author === "string" ? comment.author : null, callerId)) {
    const own = comment.author === callerId;
    return jsonResponse({ error: own ? levelRefusal(board.level, "comment") : "You can only edit your own comments." }, request, 403);
  }
  try {
    // A reply is closed with its thread.
    const closed = typeof comment.parent_id === "string" ? await isResolved(ctx, comment.parent_id) : !!comment.resolved_at;
    if (closed) return jsonResponse({ error: RESOLVED_THREAD }, request, 409);
  } catch (error) {
    return internalError(request, error, "read comment");
  }
  const parsed = parseComment(payload.body);
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  const mentions = parseMentionIds(payload.mentionIds);
  if (!mentions.ok) return jsonResponse({ error: mentions.error }, request, 400);
  const before = strings(comment.mentions);
  const sent = mentions.ids;
  const mentionsChanged = sent !== undefined && (sent.length !== before.length || sent.some((id) => !before.includes(id)));
  // The same words and the same people again are not an edit.
  if (parsed.body === comment.body && !mentionsChanged) return jsonResponse({ message: "Comment saved." }, request);
  // Someone mentioned already stays, as someone on a card does: only the new ones must see the board.
  const unseen = await unseenRefusal(ctx, board, (sent ?? []).filter((id) => !before.includes(id)));
  if (unseen) return unseen;
  const { error } = await serviceClient.from("board_card_comments")
    .update({ body: parsed.body, ...(sent ? { mentions: sent } : {}), edited_at: new Date().toISOString() }).eq("id", comment.id);
  if (error) return internalError(request, error, "update comment");
  await touchCard(ctx, String(card.id));
  await writeAudit(serviceClient, cardEntry(ctx, card, board, "card_comment_edited", commentEditedText(typeof comment.parent_id === "string", mentionsChanged)));
  return jsonResponse({ message: "Comment saved." }, request);
};

/**
 * POST { id, resolved }: resolves a thread's first comment (true) or reopens it (false), for anyone who may
 * change the board's cards. The state it already has changes nothing. A reply is never resolved by itself.
 */
export const resolveComment = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadComment(ctx, payload.id, "edit");
  if (loaded instanceof Response) return loaded;
  const { comment, card, board } = loaded;
  if (typeof payload.resolved !== "boolean") return jsonResponse({ error: "resolved must be true or false." }, request, 400);
  if (comment.parent_id) return jsonResponse({ error: "Only the first comment of a thread can be resolved." }, request, 400);
  const message = payload.resolved ? "Comment resolved." : "Comment reopened.";
  if (payload.resolved === !!comment.resolved_at) return jsonResponse({ message }, request);
  const { error } = await serviceClient.from("board_card_comments")
    .update({ resolved_at: payload.resolved ? new Date().toISOString() : null, resolved_by: payload.resolved ? callerId : null }).eq("id", comment.id);
  if (error) return internalError(request, error, "resolve comment");
  await touchCard(ctx, String(card.id));
  const mine = comment.author === callerId ? "Their own comment" : "Someone else's comment";
  await writeAudit(serviceClient, cardEntry(ctx, card, board, payload.resolved ? "card_comment_resolved" : "card_comment_reopened", mine));
  return jsonResponse({ message }, request);
};

/**
 * POST { id }: deletes a comment, and with a thread's first comment its replies. Your own while you may
 * comment on the board, or any on a board you manage.
 */
export const deleteComment = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadComment(ctx, payload.id, "view");
  if (loaded instanceof Response) return loaded;
  const { comment, card, board } = loaded;
  if (!mayDeleteComment(board.level, typeof comment.author === "string" ? comment.author : null, callerId)) {
    const own = comment.author === callerId;
    return jsonResponse({ error: own ? levelRefusal(board.level, "comment") : "You can only delete your own comments." }, request, 403);
  }
  // Counted first, for the log: they go with it.
  const { count, error: countError } = await serviceClient.from("board_card_comments").select("id", { count: "exact", head: true }).eq("parent_id", comment.id);
  if (countError) return internalError(request, countError, "count replies");
  // A delete is in the audit log before it happens.
  const entry = cardEntry(ctx, card, board, "card_comment_deleted", commentDeletedText(comment.author === callerId, count ?? 0));
  const failed = await audited(serviceClient, request, entry, async () => {
    const { error } = await serviceClient.from("board_card_comments").delete().eq("id", comment.id);
    return error ? internalError(request, error, "delete comment") : null;
  });
  if (failed) return failed;
  await touchCard(ctx, String(card.id));
  return jsonResponse({ message: "Comment deleted." }, request);
};

/**
 * POST { cardId }: the caller has read the card's comments, as of now. Anyone who can see the card may say
 * so, on an archived card too. It is theirs alone: no audit line, and nobody else's app is told.
 */
export const markCommentsRead = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.cardId, "view", { archivedOk: true, anyBoard: true });
  if (loaded instanceof Response) return loaded;
  const { error } = await serviceClient.from("board_card_reads")
    .upsert({ card_id: loaded.card.id, profile_id: callerId, read_at: new Date().toISOString() }, { onConflict: "card_id,profile_id" });
  if (error) return internalError(request, error, "mark comments read");
  return jsonResponse({ message: "Comments marked as read." }, request);
};
