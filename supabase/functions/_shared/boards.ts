// Boards: who may see and change one, and what a board, its columns, labels, fields and cards may hold.
// No database here, so the tests run this file. The fields are a form's (document-fields.ts).
import { answerShows, MAX_CATEGORY_FIELDS, parseCategoryFields, shapeChange, showWhenRefusal, storedFields, type CategoryField } from "./document-fields.ts";
import { parseFormAnswers } from "./form-fields.ts";
import { isIsoDateString, isUuid } from "./validation.ts";

/** The tones a column or a label can have. The app gives each its own tint. */
export const BOARD_COLOURS = ["grey", "blue", "green", "yellow", "orange", "red", "purple", "teal"] as const;
export type BoardColour = (typeof BOARD_COLOURS)[number];

export const MAX_BOARD_NAME = 100;
export const MAX_COLUMN_NAME = 100;
export const MAX_LABEL_NAME = 50;
export const MAX_CARD_TITLE = 200;
/** A board's and a card's description, and a comment. */
export const MAX_BOARD_TEXT = 4000;
export const MAX_CHECK_TEXT = 200;
export const MAX_BOARDS_A_TEAM = 200;
export const MAX_TEMPLATES_A_TEAM = 50;
export const MAX_COLUMNS = 50;
export const MAX_LABELS = 50;
export const MAX_BOARD_FIELDS = MAX_CATEGORY_FIELDS;
/** The most cards a board holds, and so the most one read gives. */
export const MAX_BOARD_CARDS = 2000;
/** The most cards My Cards lists. */
export const MAX_MY_CARDS = 500;
export const MAX_COLUMN_LIMIT = 999;
/** The longest a column's minimum or maximum time can be: a year of hours. */
export const MAX_COLUMN_HOURS = 8760;
export const MAX_ASSIGNEES = 20;
export const MAX_CHECK_ITEMS = 50;
/** Replies included. It was 500 once: a card from then keeps what it has and takes no more. */
export const MAX_COMMENTS = 150;
/** The most new things, and the most cards coming due, the news read gives. */
export const MAX_CARD_NEWS = 50;
export const MAX_CARD_FILES = 50;
/** The most people one comment mentions. */
export const MAX_MENTIONS = 20;
export const MAX_ACCESS_ENTRIES = 200;
/** The most archived cards one read lists, and the most a search finds. */
export const MAX_ARCHIVED_CARDS = 500;
export const MAX_FOUND_CARDS = 50;
/** How many threads of comments a card read gives at a time. */
export const COMMENT_THREADS = 30;
export const MAX_ARCHIVE_DAYS = 365;

export const BOARDS_OFF = "Boards are switched off for this organisation.";
export const MANAGERS_DELETE_CARDS = "Only this board's managers can delete a card. Archive it instead.";
export const VIEW_ONLY_BOARD = "You can view this board but not change it.";
export const COMMENT_ONLY_BOARD = "You can comment on this board but not change its cards.";
export const MANAGERS_ONLY = "Only the team's admins or a global admin can do that.";
export const ARCHIVED_BOARD = "Restore this board first.";
export const ARCHIVED_CARD = "Restore this card first.";
export const STALE_CARD = "Someone changed this card. Read it again.";

type Raw = Record<string, unknown>;
type Refused = { ok: false; error: string };
const no = (error: string): Refused => ({ ok: false, error });
const asRow = (value: unknown): Raw => (value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {});
/** One line: trimmed, with runs of spaces closed up. */
const line = (value: unknown) => (typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "");
/** Several lines as typed: the line breaks kept, the ends trimmed. */
const lines = (value: unknown) => (typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : "");
const id = (value: unknown) => (isUuid(value) ? value.trim().toLowerCase() : null);

// ---------------------------------------------------------------- who may do what

/** How far someone gets with a board: nothing, reading it, commenting on its cards, changing them, or setting it up. */
export type BoardLevel = "none" | "view" | "comment" | "edit" | "manage";

const RANK: Record<BoardLevel, number> = { none: 0, view: 1, comment: 2, edit: 3, manage: 4 };
/** Whether a level is at least the one an action needs. */
export const reaches = (level: BoardLevel, need: BoardLevel) => RANK[level] >= RANK[need];

/** Why a level is not enough for what is being done. */
export function levelRefusal(level: BoardLevel, need: BoardLevel): string {
  if (need === "manage") return MANAGERS_ONLY;
  return level === "comment" ? COMMENT_ONLY_BOARD : VIEW_ONLY_BOARD;
}

export const ACCESS_KINDS = ["person", "team", "group"] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];

/** One line of a board's list: a person, a team or a group, to view, to comment or to edit. Can edit is Can comment too. */
export interface AccessEntry {
  kind: AccessKind;
  id: string;
  canEdit: boolean;
  canComment: boolean;
}

export interface BoardCaller {
  callerId: string;
  globalAdmin: boolean;
  teamIds: readonly string[];
  adminTeamIds: readonly string[];
  /** The groups (approver groups) they are in. */
  groupIds: readonly string[];
}

/** Whether an entry names the caller: themselves, a team they are in or a group they are in. */
export function entryReaches(entry: AccessEntry, caller: BoardCaller): boolean {
  if (entry.kind === "person") return entry.id === caller.callerId;
  return (entry.kind === "team" ? caller.teamIds : caller.groupIds).includes(entry.id);
}

/**
 * The caller's level on a board. Global admins and the admins of its team manage every board of the team.
 * Anyone else gets the most its list gives them, by name or through a team or group; being in the board's
 * team gives nothing by itself.
 */
export function boardLevel(caller: BoardCaller, teamId: string, entries: readonly AccessEntry[]): BoardLevel {
  if (caller.globalAdmin || caller.adminTeamIds.includes(teamId)) return "manage";
  const mine = entries.filter((entry) => entryReaches(entry, caller));
  if (mine.length === 0) return "none";
  if (mine.some((entry) => entry.canEdit)) return "edit";
  return mine.some((entry) => entry.canComment) ? "comment" : "view";
}

/**
 * Whether a board's client or engagement is one the caller sees, given the ones they do (by the rule the
 * Documents page uses). A board tied to neither is nobody's to hide; one tied to an engagement goes by the
 * engagement, which can be seen without the rest of its client.
 */
export function homeSeen(
  board: { clientId: string | null; engagementId: string | null },
  seenClients: ReadonlySet<string>,
  seenEngagements: ReadonlySet<string>,
): boolean {
  if (board.engagementId) return seenEngagements.has(board.engagementId);
  return !board.clientId || seenClients.has(board.clientId);
}

/** Who may see a board, as sent: one line each, and the same one twice keeps Can edit and Can comment if either says so. */
export function parseAccessEntries(raw: unknown): { ok: true; entries: AccessEntry[] } | Refused {
  if (raw === undefined || raw === null) return { ok: true, entries: [] };
  if (!Array.isArray(raw)) return no("entries must be a list.");
  const entries: AccessEntry[] = [];
  for (const item of raw) {
    const row = asRow(item);
    const entryId = id(row.id);
    if (!(ACCESS_KINDS as readonly unknown[]).includes(row.kind) || !entryId) return no("Everyone added needs a kind (person, team or group) and a valid id.");
    const same = entries.find((entry) => entry.kind === row.kind && entry.id === entryId);
    const canEdit = row.canEdit === true;
    const canComment = canEdit || row.canComment === true;
    if (same) {
      same.canEdit = same.canEdit || canEdit;
      same.canComment = same.canComment || canComment;
    } else entries.push({ kind: row.kind as AccessKind, id: entryId, canEdit, canComment });
  }
  if (entries.length > MAX_ACCESS_ENTRIES) return no("That is too many people, teams and groups.");
  return { ok: true, entries };
}

/** Editing a comment: only your own, and only while you may comment on the board's cards. */
export function mayEditComment(level: BoardLevel, author: string | null, callerId: string): boolean {
  return reaches(level, "comment") && author === callerId;
}

/** Deleting a comment: your own while you may comment on the board's cards, or anyone's if you manage the board. */
export function mayDeleteComment(level: BoardLevel, author: string | null, callerId: string): boolean {
  return level === "manage" || (reaches(level, "comment") && author === callerId);
}

// ---------------------------------------------------------------- a board's own details

/**
 * A board's name and description as sent. Creating, the name is required; changing, only what is sent comes back.
 */
export function parseBoardDetails(payload: Raw, creating: boolean): { ok: true; name?: string; description?: string } | Refused {
  const details: { ok: true; name?: string; description?: string } = { ok: true };
  if (creating || payload.name !== undefined) {
    const name = line(payload.name);
    if (!name) return no("A board needs a name.");
    if (name.length > MAX_BOARD_NAME) return no(`A board's name must be ${MAX_BOARD_NAME} characters or fewer.`);
    details.name = name;
  }
  if (creating || payload.description !== undefined) {
    const description = lines(payload.description);
    if (description.length > MAX_BOARD_TEXT) return no(`Description must be ${MAX_BOARD_TEXT.toLocaleString("en-GB")} characters or fewer.`);
    details.description = description;
  }
  return details;
}

/**
 * After how many days in the Done column a card is archived by itself, as sent: null (or nothing typed) is
 * never, or why not.
 */
export function parseArchiveDays(raw: unknown): { ok: true; days: number | null } | Refused {
  if (raw === null || raw === "") return { ok: true, days: null };
  const days = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > MAX_ARCHIVE_DAYS) return no(`archiveDoneDays must be a whole number from 1 to ${MAX_ARCHIVE_DAYS}, or empty.`);
  return { ok: true, days };
}

/** A template's name, or why not. */
export function parseTemplateName(raw: unknown): { ok: true; name: string } | Refused {
  const name = line(raw);
  if (!name) return no("A template needs a name.");
  if (name.length > MAX_BOARD_NAME) return no(`A template's name must be ${MAX_BOARD_NAME} characters or fewer.`);
  return { ok: true, name };
}

// ---------------------------------------------------------------- columns and labels

export interface BoardColumn {
  id: string;
  name: string;
  colour: BoardColour;
  /** Cards here are finished. At most one column of a board. */
  done: boolean;
  /** The most cards it should hold; null for none. The app shows it, and it is only enforced while limitHolds. */
  limit: number | null;
  /** The limit is a rule: a card can't be added or moved in once the column holds that many. */
  limitHolds: boolean;
  /** The least and the most hours a card should stay here, which the app marks and nothing enforces; null for none. */
  minHours: number | null;
  maxHours: number | null;
}

export interface BoardLabel {
  id: string;
  name: string;
  colour: BoardColour;
}

/** What a new board has when nothing else is asked for. */
export const DEFAULT_COLUMNS: readonly Omit<BoardColumn, "id">[] = [
  { name: "To Do", colour: "grey", done: false, limit: null, limitHolds: false, minHours: null, maxHours: null },
  { name: "In Progress", colour: "blue", done: false, limit: null, limitHolds: false, minHours: null, maxHours: null },
  { name: "Done", colour: "green", done: true, limit: null, limitHolds: false, minHours: null, maxHours: null },
];

/** The labels a new board starts with, to mark how much a card matters. A template or a copy brings its own. */
export const DEFAULT_LABELS: readonly Omit<BoardLabel, "id">[] = [
  { name: "Critical", colour: "red" },
  { name: "High", colour: "orange" },
  { name: "Medium", colour: "yellow" },
  { name: "Low", colour: "green" },
];

/** A colour as sent: grey when none is, null when it is not one of ours. */
function colourOf(raw: unknown): BoardColour | null {
  if (raw === undefined || raw === null || raw === "") return "grey";
  return (BOARD_COLOURS as readonly unknown[]).includes(raw) ? raw as BoardColour : null;
}

/** The id a column or label is saved under: its own when the board has it, a new one when none is sent. */
function rowId(raw: unknown, existing: readonly string[], taken: readonly string[], newId: () => string): string | null {
  if (raw === undefined || raw === null || raw === "") return newId();
  const sent = id(raw);
  return sent && existing.includes(sent) && !taken.includes(sent) ? sent : null;
}

/** A time in hours as sent: null for none, undefined when it is not a whole number in range. */
function hoursOf(raw: unknown): number | null | undefined {
  if (raw === undefined || raw === null || raw === "") return null;
  const hours = typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
  return Number.isInteger(hours) && hours >= 1 && hours <= MAX_COLUMN_HOURS ? hours : undefined;
}

/**
 * The least and the most hours a card should stay in a column, as sent, or why not. Either may be empty.
 * `of` names the column in the message when several are being saved.
 */
export function parseColumnTimes(minRaw: unknown, maxRaw: unknown, of = ""): { ok: true; minHours: number | null; maxHours: number | null } | Refused {
  const minHours = hoursOf(minRaw);
  const maxHours = hoursOf(maxRaw);
  if (minHours === undefined) return no(`The minimum time${of} must be a whole number of hours from 1 to ${MAX_COLUMN_HOURS}, or empty.`);
  if (maxHours === undefined) return no(`The maximum time${of} must be a whole number of hours from 1 to ${MAX_COLUMN_HOURS}, or empty.`);
  if (minHours !== null && maxHours !== null && maxHours < minHours) return no(`The maximum time${of} can't be shorter than the minimum.`);
  return { ok: true, minHours, maxHours };
}

/**
 * A board's columns as sent, whole and in order, or why they can't be saved. `existing` is the ids the board
 * has now: a column without an id is new and is given one, and `removed` is the ones left out. `before` is
 * the columns as they stand: one that stays keeps its times, its colour and whether its limit holds unless
 * they are sent. A colour is not asked for: a new column without one is grey.
 */
export function parseColumns(
  raw: unknown,
  existing: readonly string[],
  newId: () => string,
  before: readonly (Pick<BoardColumn, "id" | "minHours" | "maxHours"> & Partial<Pick<BoardColumn, "colour" | "limitHolds">>)[] = [],
): { ok: true; columns: BoardColumn[]; removed: string[] } | Refused {
  if (!Array.isArray(raw) || raw.length === 0) return no("A board needs at least one stage.");
  if (raw.length > MAX_COLUMNS) return no(`A board can have at most ${MAX_COLUMNS} stages.`);
  const columns: BoardColumn[] = [];
  for (const item of raw) {
    const row = asRow(item);
    const name = line(row.name);
    if (!name) return no("Give every stage a name.");
    if (name.length > MAX_COLUMN_NAME) return no(`A stage's name must be ${MAX_COLUMN_NAME} characters or fewer.`);
    if (columns.some((c) => c.name.toLowerCase() === name.toLowerCase())) return no(`Two stages are named "${name}".`);
    let limit: number | null = null;
    if (row.limit !== undefined && row.limit !== null && row.limit !== "") {
      limit = Number(row.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_COLUMN_LIMIT) return no(`The card limit of "${name}" is a whole number from 1 to ${MAX_COLUMN_LIMIT}.`);
    }
    const columnId = rowId(row.id, existing, columns.map((c) => c.id), newId);
    if (!columnId) return no("A stage sent is not one of this board's. Read the board again.");
    const was = before.find((c) => c.id === columnId);
    const colour = row.colour === undefined || row.colour === null || row.colour === "" ? (was?.colour ?? "grey") : colourOf(row.colour);
    if (!colour) return no(`"${name}" has a colour that isn't known. It is one of: ${BOARD_COLOURS.join(", ")}.`);
    if (row.limitHolds !== undefined && row.limitHolds !== null && typeof row.limitHolds !== "boolean") return no(`limitHolds of "${name}" must be true or false.`);
    const limitHolds = typeof row.limitHolds === "boolean" ? row.limitHolds : (was?.limitHolds ?? false);
    const times = parseColumnTimes(
      row.minHours === undefined ? was?.minHours : row.minHours,
      row.maxHours === undefined ? was?.maxHours : row.maxHours,
      ` of "${name}"`,
    );
    if (!times.ok) return times;
    columns.push({ id: columnId, name, colour, done: row.done === true, limit, limitHolds, minHours: times.minHours, maxHours: times.maxHours });
  }
  if (columns.filter((c) => c.done).length > 1) return no("Only one stage can be the Done stage.");
  return { ok: true, columns, removed: existing.filter((columnId) => !columns.some((c) => c.id === columnId)) };
}

/**
 * Where the cards of the removed columns go: `{ removed id: kept id }`, or why the save is refused. A removed
 * column with no cards needs nothing; one with cards must name a column the board had before and still has.
 */
export function columnMoves(
  removed: readonly { id: string; name: string; cards: number }[],
  kept: readonly string[],
  raw: unknown,
): { ok: true; moves: Record<string, string> } | Refused {
  const sent = asRow(raw);
  const moves: Record<string, string> = {};
  for (const column of removed) {
    if (column.cards === 0) continue;
    const target = id(sent[column.id]);
    if (!target || !kept.includes(target)) {
      const cards = column.cards === 1 ? "1 card" : `${column.cards} cards`;
      return no(`"${column.name}" has ${cards}. Choose the stage they move to before it is removed.`);
    }
    moves[column.id] = target;
  }
  return { ok: true, moves };
}

/** What someone is told when a column whose limit holds is full. */
export const columnFullText = (name: string, limit: number) => `"${name}" holds at most ${limit} ${limit === 1 ? "card" : "cards"}.`;

/** A board's labels as sent, whole and in order, or why they can't be saved. One without an id is new. */
export function parseLabels(
  raw: unknown,
  existing: readonly string[],
  newId: () => string,
): { ok: true; labels: BoardLabel[] } | Refused {
  if (raw === undefined || raw === null) return { ok: true, labels: [] };
  if (!Array.isArray(raw)) return no("labels must be a list.");
  if (raw.length > MAX_LABELS) return no(`A board can have at most ${MAX_LABELS} labels.`);
  const labels: BoardLabel[] = [];
  for (const item of raw) {
    const row = asRow(item);
    const name = line(row.name);
    if (!name) return no("Give every label a name.");
    if (name.length > MAX_LABEL_NAME) return no(`A label's name must be ${MAX_LABEL_NAME} characters or fewer.`);
    if (labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) return no(`Two labels are named "${name}".`);
    const colour = colourOf(row.colour);
    if (!colour) return no(`"${name}" has a colour that isn't known. It is one of: ${BOARD_COLOURS.join(", ")}.`);
    const labelId = rowId(row.id, existing, labels.map((l) => l.id), newId);
    if (!labelId) return no("A label sent is not one of this board's. Read the board again.");
    labels.push({ id: labelId, name, colour });
  }
  return { ok: true, labels };
}

// ---------------------------------------------------------------- fields

/**
 * A board's extra fields as sent, checked as a form's are, or why they can't be saved. A field may wait on
 * another of the board's; a board has no fields of its own to wait on. One already saved keeps its shape,
 * as the cards' answers are kept in it.
 */
export function parseBoardFields(raw: unknown, before: readonly CategoryField[]): { ok: true; fields: CategoryField[] } | Refused {
  if (Array.isArray(raw) && raw.length > MAX_BOARD_FIELDS) return no(`A board can have at most ${MAX_BOARD_FIELDS} fields.`);
  const parsed = parseCategoryFields(raw);
  if (!parsed.ok) return parsed;
  const refused = showWhenRefusal(parsed.fields) ?? shapeChange(before, parsed.fields);
  return refused ? no(refused) : parsed;
}

/**
 * The answers a copy of a card starts with: the original's, without the ones that must be the only one of
 * their kind on the board, which a copy can't share.
 */
export function copiedAnswers(fields: readonly CategoryField[], stored: unknown): Record<string, string> {
  const answers = shownAnswers(fields, stored);
  for (const field of fields) {
    if (field.unique) delete answers[field.key];
  }
  return answers;
}

/** A copy's title: "Copy of <title>", cut to the longest a title can be. */
export function copyTitle(title: string): string {
  return `Copy of ${title}`.slice(0, MAX_CARD_TITLE).trimEnd();
}

/**
 * The time the news read is asked from, as sent, or null when there is none or it is not a time. As sent,
 * to the microsecond the database keeps: it is the `nowUtc` an earlier read gave.
 */
export function parseSince(raw: unknown): string | null {
  // A plus sign the app did not escape arrives as a space.
  const sent = typeof raw === "string" ? raw.trim().replace(/ (\d{2}:\d{2})$/, "+$1") : "";
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(sent) && !Number.isNaN(Date.parse(sent)) ? sent : null;
}

/** The caller's day as sent (YYYY-MM-DD), or `fallback` when there is none or it is not a day. */
export function parseToday(raw: unknown, fallback: string): string {
  return isIsoDateString(raw) ? raw.trim() : fallback;
}

/** A card's answers as the app is sent them: only the ones to fields the board still has. */
export function shownAnswers(fields: readonly CategoryField[], stored: unknown): Record<string, string> {
  const answers: Record<string, string> = {};
  const kept = asRow(stored);
  for (const field of fields) {
    const value = kept[field.key];
    if (typeof value === "string" && value) answers[field.key] = value;
  }
  return answers;
}

// ---------------------------------------------------------------- a field's columns

/**
 * Where one field counts: the columns it shows in (none listed is every column), the columns it is required
 * in as a required field is everywhere, and the columns a card can't leave until it has an answer (none
 * listed is never; leaveAll is every column, the ones added later included). Hidden, it shows in no column,
 * as no columns listed means all of them.
 */
export interface FieldRule {
  columns?: string[];
  add?: string[];
  leave?: string[];
  leaveAll?: true;
  hidden?: true;
}
/** A board's rules, by field key. A field with nothing set has no entry. */
export type FieldRules = Record<string, FieldRule>;

/** The same, as a template keeps them: a column by its place in the board, from 0, as it has no id there. */
export interface TemplateRule {
  columns?: number[];
  add?: number[];
  leave?: number[];
  leaveAll?: true;
  hidden?: true;
}
export type TemplateRules = Record<string, TemplateRule>;

/** One rule with each of its lists passed through `pick`, the empty ones left out; null when nothing is left. */
function ruleOf<To>(raw: unknown, pick: (list: unknown) => To[]): { columns?: To[]; add?: To[]; leave?: To[]; leaveAll?: true; hidden?: true } | null {
  const row = asRow(raw);
  // Hidden, it shows in no column, so its lists mean nothing.
  if (row.hidden === true) return { hidden: true };
  const columns = pick(row.columns);
  const add = pick(row.add);
  // Every column says it all, so the list is not kept beside it.
  const leaveAll = row.leaveAll === true;
  const leave = leaveAll ? [] : pick(row.leave);
  if (columns.length === 0 && add.length === 0 && leave.length === 0 && !leaveAll) return null;
  return {
    ...(columns.length ? { columns } : {}), ...(add.length ? { add } : {}), ...(leave.length ? { leave } : {}),
    ...(leaveAll ? { leaveAll: true as const } : {}),
  };
}

/**
 * A board's rules as stored, read forgivingly: only for the fields it has now and, when `columnIds` is
 * given, only naming columns it still has.
 */
export function storedFieldRules(raw: unknown, fields: readonly CategoryField[], columnIds?: readonly string[]): FieldRules {
  const stored = asRow(raw);
  const pick = (list: unknown) =>
    (Array.isArray(list) ? [...new Set(list.map(id))] : []).filter((c): c is string => c !== null && (!columnIds || columnIds.includes(c)));
  const rules: FieldRules = {};
  for (const field of fields) {
    const rule = ruleOf(stored[field.key], pick);
    if (rule) rules[field.key] = rule;
  }
  return rules;
}

/**
 * A board's rules as sent with its fields, or why they can't be saved: every key one of `fields`, every
 * column one of the board's.
 */
export function parseFieldRules(
  raw: unknown,
  fields: readonly CategoryField[],
  columnIds: readonly string[],
): { ok: true; rules: FieldRules } | Refused {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return no("rules must be an object of field keys and their stages.");
  const sent = raw as Raw;
  if (Object.keys(sent).some((key) => !fields.some((f) => f.key === key))) return no("A rule sent is for a field that is not one of this board's.");
  for (const field of fields) {
    const rule = sent[field.key];
    if (rule === undefined || rule === null) continue;
    if (typeof rule !== "object" || Array.isArray(rule)) return no(`The rule for "${field.label}" must be an object with columns and leave.`);
    const hidden = (rule as Raw).hidden;
    if (hidden !== undefined && hidden !== null && typeof hidden !== "boolean") return no(`The hidden setting of "${field.label}" must be true or false.`);
    const leaveAll = (rule as Raw).leaveAll;
    if (leaveAll !== undefined && leaveAll !== null && typeof leaveAll !== "boolean") return no(`The leaveAll setting of "${field.label}" must be true or false.`);
    for (const list of [(rule as Raw).columns, (rule as Raw).add, (rule as Raw).leave]) {
      if (list === undefined || list === null) continue;
      if (!Array.isArray(list)) return no(`The stages of "${field.label}" must be a list.`);
      if (list.some((c) => !columnIds.includes(id(c) ?? ""))) return no(`"${field.label}" names a stage that is not one of this board's. Read the board again.`);
    }
  }
  return { ok: true, rules: storedFieldRules(sent, fields, columnIds) };
}

/** Whether a field shows on the cards of a column. */
export function showsIn(rules: FieldRules, key: string, columnId: string): boolean {
  if (rules[key]?.hidden) return false;
  const columns = rules[key]?.columns ?? [];
  return columns.length === 0 || columns.includes(columnId);
}

/** Whether a field must be answered before a card leaves a column: in every column, or in that one. */
export function heldIn(rules: FieldRules, key: string, columnId: string): boolean {
  return rules[key]?.leaveAll === true || (rules[key]?.leave ?? []).includes(columnId);
}

/** Whether a field must be answered on the cards of a column: required everywhere, or in that column. */
export function requiredIn(field: CategoryField, rules: FieldRules, columnId: string): boolean {
  return field.required || (rules[field.key]?.add ?? []).includes(columnId);
}

export const COLUMN_STATES = ["hidden", "shown", "add", "leave"] as const;
export type ColumnState = (typeof COLUMN_STATES)[number];

/**
 * Some fields' settings in one column, as sent (`{ field key: hidden, shown, add or leave }`), worked into
 * the board's fields and rules, or why not. Every other column is left as it was: a required field named
 * stops being required everywhere and is required in each column it showed in instead.
 */
export function setColumnStates(
  fields: readonly CategoryField[],
  rules: FieldRules,
  columnIds: readonly string[],
  columnId: unknown,
  states: unknown,
): { ok: true; fields: CategoryField[]; rules: FieldRules } | Refused {
  if (states === null || typeof states !== "object" || Array.isArray(states)) return no("fields must be an object of field keys and their settings.");
  const column = id(columnId);
  if (!column || !columnIds.includes(column)) return no("That stage is not one of this board's. Read the board again.");
  const sent = states as Raw;
  if (Object.keys(sent).some((key) => !fields.some((f) => f.key === key))) return no("A field sent is not one of this board's.");
  if (Object.values(sent).some((state) => !(COLUMN_STATES as readonly unknown[]).includes(state))) return no("A field's setting must be hidden, shown, add or leave.");

  const now = storedFieldRules(rules, fields, columnIds);
  // A list with this column put in or taken out, in the order of the board.
  const withColumn = (list: readonly string[] = [], here: boolean) => columnIds.filter((c) => (c === column ? here : list.includes(c)));
  const next: Record<string, unknown> = { ...now };
  for (const field of fields) {
    const state = sent[field.key];
    if (state === undefined) continue;
    const showed = columnIds.filter((c) => showsIn(now, field.key, c));
    const shows = withColumn(showed, state !== "hidden");
    next[field.key] = {
      hidden: shows.length === 0,
      // Every column is kept as none listed, so a column added later shows it too.
      columns: shows.length === columnIds.length ? [] : shows,
      add: withColumn(field.required ? showed : now[field.key]?.add, state === "add"),
      // Held in every column, it stays so only if it is held here too; otherwise the other columns are listed.
      leaveAll: now[field.key]?.leaveAll === true && state === "leave",
      leave: withColumn(now[field.key]?.leaveAll ? columnIds : now[field.key]?.leave, state === "leave"),
    };
  }
  const changed = fields.map((f) => (f.required && sent[f.key] !== undefined ? { ...f, required: false } : f));
  return { ok: true, fields: changed, rules: storedFieldRules(next, changed, columnIds) };
}

/** A board's rules for a template or a copy: each column by its place. */
export function templateRules(rules: FieldRules, columnIds: readonly string[]): TemplateRules {
  const pick = (list: unknown) => (Array.isArray(list) ? list.map((c) => columnIds.indexOf(c)).filter((at) => at >= 0) : []);
  const kept: TemplateRules = {};
  for (const [key, rule] of Object.entries(rules)) {
    const placed = ruleOf(rule, pick);
    if (placed) kept[key] = placed;
  }
  return kept;
}

/** A template's rules for the board made from it: `columnIds` is the new board's columns, in order. Read forgivingly. */
export function rulesFromTemplate(raw: unknown, fields: readonly CategoryField[], columnIds: readonly string[]): FieldRules {
  const stored = asRow(raw);
  const pick = (list: unknown) =>
    (Array.isArray(list) ? [...new Set(list)] : []).filter((at) => Number.isInteger(at) && at >= 0 && at < columnIds.length).map((at) => columnIds[at as number]);
  const rules: FieldRules = {};
  for (const field of fields) {
    const rule = ruleOf(stored[field.key], pick);
    if (rule) rules[field.key] = rule;
  }
  return rules;
}

/** Names as a sentence lists them: "A", "A" and "B", "A", "B" and "C". In quotation marks, as typed names are. */
function listed(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  return quoted.length < 2 ? quoted.join("") : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
}

/**
 * The fields of a card in a column that match `counts`, show in that column, are not hidden by the field
 * they wait on and have no answer. A field waited on that has gone, or that leads back round, shows.
 */
function unanswered(
  fields: readonly CategoryField[],
  rules: FieldRules,
  answers: unknown,
  columnId: string,
  counts: (field: CategoryField) => boolean,
): CategoryField[] {
  const given = asRow(answers);
  const answer = (key: string) => (typeof given[key] === "number" ? String(given[key]) : typeof given[key] === "string" ? (given[key] as string).trim() : "");
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const visible = (field: CategoryField, trail: readonly string[]): boolean => {
    const other = field.showWhen ? byKey.get(field.showWhen.key) : undefined;
    if (!other || trail.includes(other.key)) return true;
    return visible(other, [...trail, field.key]) && answerShows(other, answer(other.key), field.showWhen!.values);
  };
  return fields.filter((f) => counts(f) && showsIn(rules, f.key, columnId) && visible(f, []) && !answer(f.key));
}

/**
 * Why a card can't be added to a column with these answers, or null: every field required there that shows
 * there needs one. `moving` is a card that is already on the board and is being moved in.
 */
export function addRefusal(fields: readonly CategoryField[], rules: FieldRules, answers: unknown, columnId: string, moving = false): string | null {
  const missing = unanswered(fields, rules, answers, columnId, (f) => requiredIn(f, rules, columnId));
  return missing.length ? `Fill in ${listed(missing.map((f) => f.label))} ${moving ? "to move this card here" : "to add this card"}.` : null;
}

/**
 * Why a card can't leave a column for another, or null: every field that must be answered before leaving it,
 * and that shows there, needs an answer.
 */
export function leaveRefusal(fields: readonly CategoryField[], rules: FieldRules, answers: unknown, fromColumnId: string, columnName: string): string | null {
  const missing = unanswered(fields, rules, answers, fromColumnId, (f) => heldIn(rules, f.key, fromColumnId));
  return missing.length ? `Fill in ${listed(missing.map((f) => f.label))} before moving this card out of "${columnName}".` : null;
}

/**
 * A card's answers as sent, checked as a form's are, for a card in `columnId`. A field that does not show
 * in that column keeps the answer it has: it is not asked for, checked or cleared.
 */
export function parseCardAnswers(
  fields: readonly CategoryField[],
  rules: FieldRules,
  columnId: string,
  sent: unknown,
  stored: unknown,
): { ok: true; values: Record<string, string> } | Refused {
  if (!sent || typeof sent !== "object" || Array.isArray(sent)) return parseFormAnswers(fields, sent, stored);
  // A field can be required in this column alone.
  fields = fields.map((f) => ({ ...f, required: requiredIn(f, rules, columnId) }));
  const kept = asRow(stored);
  const elsewhere = fields.filter((f) => !showsIn(rules, f.key, columnId)).map((f) => f.key);
  const raw: Raw = { ...(sent as Raw) };
  for (const key of elsewhere) raw[key] = kept[key];
  const parsed = parseFormAnswers(fields, raw, stored, {}, new Set(elsewhere));
  if (!parsed.ok) return parsed;
  // Kept even when the field it waits on would hide it: this save is not about that field.
  for (const key of elsewhere) {
    if (typeof kept[key] === "string" && kept[key]) parsed.values[key] = kept[key] as string;
    else delete parsed.values[key];
  }
  return parsed;
}

/**
 * The answers that must be the only one of their kind on the board, by field key: the ones to unique fields
 * that show in the card's column. The database checks them as it saves, so two saves at once can't both pass.
 */
export function uniqueAnswers(fields: readonly CategoryField[], rules: FieldRules, columnId: string, values: Readonly<Record<string, string>>): Record<string, string> {
  const unique: Record<string, string> = {};
  for (const field of fields) {
    // A field that doesn't show in the column keeps its answer unchecked.
    if (field.unique && values[field.key] && showsIn(rules, field.key, columnId)) unique[field.key] = values[field.key];
  }
  return unique;
}

/** What someone is told when another card already holds an answer that must be unique. */
export function takenText(fields: readonly CategoryField[], key: string, values: Readonly<Record<string, string>>): string {
  return `"${fields.find((f) => f.key === key)?.label ?? key}" must be unique, and "${values[key] ?? ""}" is already used.`;
}

// ---------------------------------------------------------------- templates and copies

/** What a template keeps of a board: its columns and labels without their ids, its fields, and their rules by column place. */
export interface BoardTemplate {
  columns: Omit<BoardColumn, "id">[];
  labels: Omit<BoardLabel, "id">[];
  fields: CategoryField[];
  rules: TemplateRules;
}

/** A board's set-up without its ids, for a template or a copy: a new board gives everything ids of its own. */
export function templateOf(
  columns: readonly BoardColumn[],
  labels: readonly BoardLabel[],
  fields: readonly CategoryField[],
  rules: FieldRules = {},
): BoardTemplate {
  return {
    columns: columns.map(({ name, colour, done, limit, limitHolds, minHours, maxHours }) => ({ name, colour, done, limit, limitHolds, minHours, maxHours })),
    labels: labels.map(({ name, colour }) => ({ name, colour })),
    fields: [...fields],
    rules: templateRules(rules, columns.map((c) => c.id)),
  };
}

/**
 * A template as stored, read forgivingly: what no longer fits today's rules is left out, and one with no
 * column that can be read starts as a new board does.
 */
export function storedTemplate(raw: { columns?: unknown; labels?: unknown; fields?: unknown; field_rules?: unknown }): BoardTemplate {
  const withoutIds = (rows: unknown) => (Array.isArray(rows) ? rows.map((row) => ({ ...asRow(row), id: undefined })) : rows);
  // The ids are dropped again by templateOf, so any will do.
  const columns = parseColumns(withoutIds(raw.columns), [], () => "new");
  const labels = parseLabels(withoutIds(raw.labels), [], () => "new");
  const fields = storedFields(raw.fields);
  const template = templateOf(columns.ok ? columns.columns : DEFAULT_COLUMNS.map((c) => ({ ...c, id: "" })), labels.ok ? labels.labels : [], fields);
  // The rules name columns by place, so they mean nothing over columns that could not be read.
  const places = template.columns.map((_, at) => String(at));
  if (columns.ok) template.rules = templateRules(rulesFromTemplate(raw.field_rules, fields, places), places);
  return template;
}

// ---------------------------------------------------------------- cards

/** How far along a card is. Its own, whatever column the card is in: moving it to the Done column changes nothing here. */
export const CARD_STATUSES = ["not_started", "in_progress", "blocked", "completed"] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];
export const DEFAULT_CARD_STATUS: CardStatus = "not_started";

/** How much a card matters. */
export const CARD_PRIORITIES = ["low", "medium", "important", "urgent"] as const;
export type CardPriority = (typeof CARD_PRIORITIES)[number];
export const DEFAULT_CARD_PRIORITY: CardPriority = "medium";

export const isCardStatus = (value: unknown): value is CardStatus => (CARD_STATUSES as readonly unknown[]).includes(value);
export const isCardPriority = (value: unknown): value is CardPriority => (CARD_PRIORITIES as readonly unknown[]).includes(value);

/** The part a person on a card has in it. Any number may be responsible, none included. */
export const CARD_ROLES = ["responsible", "accountable", "consulted", "informed", "involved"] as const;
export type CardRole = (typeof CARD_ROLES)[number];
export const DEFAULT_CARD_ROLE: CardRole = "responsible";

export const isCardRole = (value: unknown): value is CardRole => (CARD_ROLES as readonly unknown[]).includes(value);

/**
 * The people on a card in the order it shows them: whoever is responsible first, then the rest, each lot by
 * when they were added and then by name.
 */
export function orderAssignees<T extends { role: string; addedAt: string; displayName: string }>(people: readonly T[]): T[] {
  const first = (person: T) => (person.role === DEFAULT_CARD_ROLE ? 0 : 1);
  return [...people].sort((a, b) =>
    first(a) - first(b) || Date.parse(a.addedAt) - Date.parse(b.addedAt) || a.displayName.localeCompare(b.displayName));
}

/** What a card save sent. A key not sent is absent, and left as it is. */
export interface CardInput {
  title?: string;
  description?: string;
  /** Null clears it. */
  dueDate?: string | null;
  assigneeIds?: string[];
  /**
   * The part of each person `assignees` named, by id. A person in assigneeIds with none here is responsible
   * when new to the card, and keeps the role they have when already on it.
   */
  roles?: Record<string, CardRole>;
  labelIds?: string[];
  status?: CardStatus;
  priority?: CardPriority;
}

/** A list of ids as sent, each once, or null when it is not one. */
function idList(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const ids = raw.map(id);
  return ids.some((value) => value === null) ? null : [...new Set(ids as string[])];
}

/**
 * A card as sent, or why it can't be saved. Creating, the title is required and the rest starts empty, with
 * the usual status and priority; changing, only what is sent is read. `labelIds` is the board's labels. The
 * people come as `assignees` ([{ id, role }], a role left out being responsible) or as the older
 * `assigneeIds`, which says nothing of roles; when both are sent, `assignees` is the one read.
 */
export function parseCard(payload: Raw, labelIds: readonly string[], creating: boolean): { ok: true; card: CardInput } | Refused {
  const card: CardInput = {};
  if (creating || payload.title !== undefined) {
    const title = line(payload.title);
    if (!title) return no("A card needs a title.");
    if (title.length > MAX_CARD_TITLE) return no(`A card's title must be ${MAX_CARD_TITLE} characters or fewer.`);
    card.title = title;
  }
  if (creating || payload.description !== undefined) {
    const description = lines(payload.description);
    if (description.length > MAX_BOARD_TEXT) return no(`Description must be ${MAX_BOARD_TEXT.toLocaleString("en-GB")} characters or fewer.`);
    card.description = description;
  }
  if (creating || payload.dueDate !== undefined) {
    const sent = payload.dueDate;
    if (sent === undefined || sent === null || sent === "") card.dueDate = null;
    else if (isIsoDateString(sent)) card.dueDate = sent.trim();
    else return no("The due date must be a date.");
  }
  if (payload.assignees !== undefined && payload.assignees !== null) {
    if (!Array.isArray(payload.assignees)) return no("assignees must be a list of people.");
    const roles: Record<string, CardRole> = {};
    for (const item of payload.assignees) {
      const row = asRow(item);
      const person = id(row.id);
      if (!person) return no("assignees must be a list of people.");
      if (person in roles) return no("A person can be on a card only once.");
      const role = row.role ?? DEFAULT_CARD_ROLE;
      if (!isCardRole(role)) return no("role must be responsible, accountable, consulted, informed or involved.");
      roles[person] = role;
    }
    if (Object.keys(roles).length > MAX_ASSIGNEES) return no(`A card can have at most ${MAX_ASSIGNEES} people on it.`);
    card.assigneeIds = Object.keys(roles);
    card.roles = roles;
  } else if (creating || payload.assigneeIds !== undefined) {
    const people = idList(payload.assigneeIds ?? []);
    if (!people) return no("assigneeIds must be a list of people.");
    if (people.length > MAX_ASSIGNEES) return no(`A card can have at most ${MAX_ASSIGNEES} people on it.`);
    card.assigneeIds = people;
  }
  if (creating || payload.labelIds !== undefined) {
    const labels = idList(payload.labelIds ?? []);
    if (!labels) return no("labelIds must be a list of labels.");
    if (labels.some((label) => !labelIds.includes(label))) return no("A label on the card is not one of this board's.");
    card.labelIds = labels;
  }
  // A card always has both, so null is read as not sent.
  const status = payload.status ?? undefined;
  if (status !== undefined && !isCardStatus(status)) return no("status must be not_started, in_progress, blocked or completed.");
  if (creating || status !== undefined) card.status = status ?? DEFAULT_CARD_STATUS;
  const priority = payload.priority ?? undefined;
  if (priority !== undefined && !isCardPriority(priority)) return no("priority must be low, medium, important or urgent.");
  if (creating || priority !== undefined) card.priority = priority ?? DEFAULT_CARD_PRIORITY;
  return { ok: true, card };
}

/**
 * Where in its column a card goes, from 0: null (nothing sent) is the end. The database puts anything past
 * the end at the end, so a list that has changed since the app drew it still takes the card.
 */
export function parseIndex(raw: unknown): { ok: true; index: number | null } | Refused {
  if (raw === undefined || raw === null || raw === "") return { ok: true, index: null };
  const index = Number(raw);
  if (typeof raw === "boolean" || !Number.isInteger(index) || index < 0 || index > 1_000_000) return no("index must be a whole number from 0.");
  return { ok: true, index };
}

/**
 * The revision a card save was made against, as sent: null when none was, which saves whatever has happened
 * since, as before there were revisions.
 */
export function parseRevision(raw: unknown): { ok: true; revision: number | null } | Refused {
  if (raw === undefined || raw === null || raw === "") return { ok: true, revision: null };
  const revision = Number(raw);
  if (typeof raw === "boolean" || !Number.isInteger(revision) || revision < 0) return no("revision must be a whole number.");
  return { ok: true, revision };
}

/** The people a card save adds. Only they must be able to see the board: someone on the card already stays. */
export function joiningAssignees(sent: readonly string[], current: readonly string[]): string[] {
  return sent.filter((person) => !current.includes(person));
}

/** A checklist item's text, or why not. */
export function parseCheckText(raw: unknown): { ok: true; text: string } | Refused {
  const text = line(raw);
  if (!text) return no("A checklist item needs some text.");
  if (text.length > MAX_CHECK_TEXT) return no(`A checklist item must be ${MAX_CHECK_TEXT} characters or fewer.`);
  return { ok: true, text };
}

/**
 * Who a checklist item is for and the day it is due, as sent, or why not. Only what is sent comes back; null
 * (or nothing typed) clears it.
 */
export function parseCheckDetails(payload: Raw): { ok: true; assigneeId?: string | null; dueDate?: string | null } | Refused {
  const details: { ok: true; assigneeId?: string | null; dueDate?: string | null } = { ok: true };
  const empty = (value: unknown) => value === null || value === "";
  if (payload.assigneeId !== undefined) {
    const person = empty(payload.assigneeId) ? null : id(payload.assigneeId);
    if (!empty(payload.assigneeId) && !person) return no("assigneeId must be a person.");
    details.assigneeId = person;
  }
  if (payload.dueDate !== undefined) {
    if (empty(payload.dueDate)) details.dueDate = null;
    else if (isIsoDateString(payload.dueDate)) details.dueDate = payload.dueDate.trim();
    else return no("The due date must be a date.");
  }
  return details;
}

/** One item of the checklist a new card starts with. */
export interface NewCheckItem {
  text: string;
  assigneeId: string | null;
  dueDate: string | null;
}

/** The checklist a new card starts with, as sent ([{ text, assigneeId?, dueDate? }]), in order, or why not. None sent is none. */
export function parseChecklist(raw: unknown): { ok: true; items: NewCheckItem[] } | Refused {
  if (raw === undefined || raw === null) return { ok: true, items: [] };
  if (!Array.isArray(raw)) return no("checklist must be a list of items.");
  if (raw.length > MAX_CHECK_ITEMS) return no(`A card can have at most ${MAX_CHECK_ITEMS} checklist items.`);
  const items: NewCheckItem[] = [];
  for (const item of raw) {
    const row = asRow(item);
    const text = parseCheckText(row.text);
    if (!text.ok) return text;
    const details = parseCheckDetails(row);
    if (!details.ok) return details;
    items.push({ text: text.text, assigneeId: details.assigneeId ?? null, dueDate: details.dueDate ?? null });
  }
  return { ok: true, items };
}

/**
 * The people a comment mentions, as sent: ids, each once, or why not. Nothing sent is no `ids` at all, which
 * leaves a comment's mentions as they are; an empty list mentions nobody.
 */
export function parseMentionIds(raw: unknown): { ok: true; ids?: string[] } | Refused {
  if (raw === undefined || raw === null) return { ok: true };
  const ids = idList(raw);
  if (!ids) return no("mentionIds must be a list of people.");
  if (ids.length > MAX_MENTIONS) return no(`A comment can mention at most ${MAX_MENTIONS} people.`);
  return { ok: true, ids };
}

/**
 * The comment a reply is kept under: the first comment of the thread it answers. Threads are one level deep,
 * so a reply to a reply goes under that reply's own parent.
 */
export function threadOf(comment: { id: string; parentId: string | null }): string {
  return comment.parentId ?? comment.id;
}

/**
 * One page of a card's threads: `newest` is the threads' first comments read newest first, one more than a
 * page when there are more. The page comes back oldest first, as the card shows them.
 */
export function threadPage<T>(newest: readonly T[], size = COMMENT_THREADS): { threads: T[]; more: boolean } {
  return { threads: newest.slice(0, size).reverse(), more: newest.length > size };
}

/** The time a page of threads ends before, as sent, or why not. */
export function parseBefore(raw: unknown): { ok: true; before: string } | Refused {
  const sent = typeof raw === "string" ? raw.trim() : "";
  if (!sent || Number.isNaN(Date.parse(sent))) return no("before must be the time of the oldest comment shown.");
  // As sent, to the microsecond the database keeps.
  return { ok: true, before: sent };
}

/** A comment, or why not. */
export function parseComment(raw: unknown): { ok: true; body: string } | Refused {
  const body = lines(raw);
  if (!body) return no("A comment needs some text.");
  if (body.length > MAX_BOARD_TEXT) return no(`A comment must be ${MAX_BOARD_TEXT.toLocaleString("en-GB")} characters or fewer.`);
  return { ok: true, body };
}

/**
 * A checklist's new order as sent: every item's id, each once and none missing, or why not. The list may
 * have changed under whoever is arranging it.
 */
export function parseCheckOrder(raw: unknown, current: readonly string[]): { ok: true; ids: string[] } | Refused {
  const ids = idList(raw);
  if (!ids) return no("ids must be a list of checklist items.");
  if (ids.length !== current.length || ids.some((item) => !current.includes(item))) {
    return no("The checklist has changed. Read the card again.");
  }
  return { ok: true, ids };
}

/**
 * What a search of cards looks for, as typed, or why not: the words anywhere in a title or a description
 * (as a pattern, with % and _ read as themselves), and a card's number when that is what was typed
 * ("142" or "#142").
 */
export function parseCardSearch(raw: unknown): { ok: true; pattern: string; number: number | null; code: string | null } | Refused {
  const q = line(raw);
  if (q.length < 2) return no("Type at least 2 characters to search.");
  if (q.length > 200) return no("That is too much to search for.");
  const digits = /^#?(\d{1,9})$/.exec(q);
  // A card's ID or a piece of it, in the characters an ID is made of: anywhere in it, or from its start when C- was typed.
  const id = /^(c-)?([2-9a-hjkmnp-z]{1,8})$/i.exec(q);
  const code = id ? (id[1] ? `C-${id[2].toUpperCase()}%` : `%${id[2].toUpperCase()}%`) : null;
  return { ok: true, pattern: `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, number: digits ? Number(digits[1]) : null, code };
}

/** The files a new card starts with, as sent: ids, each once, or why not. None sent is none. */
export function parseNewFileIds(raw: unknown): { ok: true; ids: string[] } | Refused {
  if (raw === undefined || raw === null) return { ok: true, ids: [] };
  const ids = idList(raw);
  if (!ids) return no("fileIds must be a list of files.");
  if (ids.length > MAX_CARD_FILES) return no(`A card can have at most ${MAX_CARD_FILES} files.`);
  return { ok: true, ids };
}

/** How many files, in words: "1 file", "3 files". Never their names: someone reading a card's history may not see them. */
export const filesText = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

/** The files to attach as sent: ids, each once, or why not. */
export function parseFileIds(raw: unknown): { ok: true; ids: string[] } | Refused {
  const ids = idList(raw);
  if (!ids || ids.length === 0) return no("documentIds must be a list of files.");
  if (ids.length > MAX_CARD_FILES) return no(`Attach ${MAX_CARD_FILES} files or fewer at once.`);
  return { ok: true, ids };
}
