// The Insights page's reads beyond the dashboard's picks: the span it counts over (the last so many days or two
// days picked), the cards a part of a chart lists, and where an audit line's item is now. No database here, so
// the tests run this file.
import { isIsoDateString, isUuid } from "./validation.ts";

type Raw = Record<string, unknown>;
type Refused = { ok: false; error: string };
const no = (error: string): Refused => ({ ok: false, error });

/** The longest span two days picked may cover. */
export const MAX_DASHBOARD_RANGE = 366;
const DAYS = [7, 30, 90, 365];

/**
 * What the dashboard counts over: the last `days` up to today (`start` and `end` null), or the days from `start`
 * to `end`, both included.
 */
export interface DashboardSpan {
  days: number;
  start: string | null;
  end: string | null;
}

const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;

/**
 * The span a dashboard read asks for: `start` and `end` (two days, as 2026-11-30) when both are sent, else
 * `days` (7, 30, 90 or 365, 30 when none is named), or why not. `from` is taken: it is the day, week or month
 * picked on the chart.
 */
export function parseDashboardSpan(raw: Raw): { ok: true; span: DashboardSpan } | Refused {
  const start = typeof raw.start === "string" ? raw.start.trim() : "";
  const end = typeof raw.end === "string" ? raw.end.trim() : "";
  if (start || end) {
    if (!isIsoDateString(start) || !isIsoDateString(end)) return no("start and end must both be days, as 2026-11-30.");
    if (start > end) return no("start must not be after end.");
    const days = dayNumber(end) - dayNumber(start) + 1;
    if (days > MAX_DASHBOARD_RANGE) return no(`Pick ${MAX_DASHBOARD_RANGE} days or fewer.`);
    return { ok: true, span: { days, start, end } };
  }
  const sent = raw.days;
  if (sent === undefined || sent === null || sent === "") return { ok: true, span: { days: 30, start: null, end: null } };
  const days = Number(sent);
  return DAYS.includes(days) ? { ok: true, span: { days, start: null, end: null } } : no("days must be 7, 30, 90 or 365.");
}

/** The span as the line that says the dashboard was read puts it: "the last 30 days", "2026-11-01 to 2026-11-30". */
export function spanText(span: DashboardSpan): string {
  return span.start && span.end ? `${span.start} to ${span.end}` : `the last ${span.days} days`;
}

/**
 * The lists of cards the Insights page opens from its card numbers and charts: every open card, the ones given to
 * nobody, the blocked, by when they are due, the ones finished in the span, and the open ones by how long they
 * have been open (`age0` under a week to `age4` over two months).
 */
export const CARD_LISTS = ["open", "unassigned", "blocked", "overdue", "soon", "later", "nodue", "finished", "age0", "age1", "age2", "age3", "age4"] as const;
export type CardList = (typeof CARD_LISTS)[number];

/** The most cards one list gives. */
export const MAX_CARD_LIST = 200;

/** The list asked for (`which`), or why not. */
export function parseCardList(raw: unknown): { ok: true; which: CardList } | Refused {
  return (CARD_LISTS as readonly unknown[]).includes(raw) ? { ok: true, which: raw as CardList } : no("which must name a list of cards.");
}

/**
 * Unusual activity: someone whose files opened in the span (a download, a preview and an assistant's read all count) are at least this many times
 * their own usual, which is their last 90 days before it, scaled to the span's length.
 */
export const UNUSUAL_TIMES = 5;
/** Fewer opens than this are never unusual, so a first week's handful of files doesn't stand out. */
export const UNUSUAL_LEAST = 20;

/** Whether `opened` in a span of `days` stands out against `before90`, the 90 days before it. */
export function isUnusual(opened: number, before90: number, days: number): boolean {
  const usual = (before90 * days) / 90;
  return opened >= UNUSUAL_LEAST && opened >= UNUSUAL_TIMES * Math.max(usual, 1);
}

/** Where an audit line's item is now, so the app can go to it; `gone` when it has been deleted or archived since. */
export interface ItemNow {
  gone: boolean;
  /** A file's record now: client or engagement, with its id and folder, and its family, which finds its latest version. */
  record?: "client" | "engagement";
  recordId?: string;
  folderId?: string | null;
  familyId?: string | null;
  /** A card's board. */
  boardId?: string;
}

/**
 * Where a line's item is now, from the row it was found by (null when there is none any more): a file's from
 * `files` (id, client_id, engagement_id, folder_id, archived_at; a file's id is its family), a card's from `board_cards` with its board's
 * archived_at, a client's or engagement's from its own table. Anything else has nowhere to go: null.
 */
export function itemNow(kind: string, row: Raw | null | undefined): ItemNow | null {
  const id = (value: unknown) => (typeof value === "string" && isUuid(value) ? value : null);
  if (!["file", "card", "client", "engagement"].includes(kind)) return null;
  if (!row) return { gone: true };
  const archived = row.archived_at !== null && row.archived_at !== undefined;
  if (kind === "file") {
    const engagement = id(row.engagement_id);
    const client = id(row.client_id);
    if (!engagement && !client) return { gone: true };
    return { gone: archived, record: engagement ? "engagement" : "client", recordId: (engagement ?? client)!, folderId: id(row.folder_id), familyId: id(row.id) };
  }
  if (kind === "card") {
    const board = id(row.board_id);
    return board ? { gone: archived || row.board_archived === true, boardId: board } : { gone: true };
  }
  return { gone: archived };
}
