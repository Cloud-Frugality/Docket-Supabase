// Reading the audit log: who may read which lines, what a search may ask for, and the CSV an export gives.
// No database here, so the tests run this file.
import { isIsoDateString, isUuid } from "./validation.ts";

type Raw = Record<string, unknown>;
type Refused = { ok: false; error: string };
const no = (error: string): Refused => ({ ok: false, error });

// ---------------------------------------------------------------- who may read what

/** Whose lines a read asks for: every line, one team's, or one engagement's. */
export type AuditScope = { kind: "all" } | { kind: "team"; id: string } | { kind: "project"; id: string };

/** The caller, as the audit log sees them. Being a global admin is not in here: it opens nothing. */
export interface AuditReader {
  auditor: boolean;
  /** The teams they are team admin of. */
  adminTeamIds: readonly string[];
  /** The engagements they are an owner of. */
  ownedEngagementIds: readonly string[];
}

export const AUDITORS_ONLY = "Only an auditor can read the whole audit log.";
export const TEAM_LOG_REFUSAL = "Only the team's admins or an auditor can read this team's audit log.";
export const PROJECT_LOG_REFUSAL = "Only the engagement's owners, its team's admins or an auditor can read this engagement's audit log.";

/** The scope as sent (`scope` and, for a team or an engagement, its `id`), or why not. */
export function parseScope(scope: unknown, id: unknown): { ok: true; scope: AuditScope } | Refused {
  if (scope === "all") return { ok: true, scope: { kind: "all" } };
  if (scope !== "team" && scope !== "project") return no("scope must be all, team or project.");
  if (!isUuid(id)) return no(scope === "team" ? "A valid team id is required." : "A valid engagement id is required.");
  return { ok: true, scope: { kind: scope, id: id.trim().toLowerCase() } };
}

/**
 * Why the caller may not read a scope, or null. An auditor reads everything. A team's lines are for its
 * admins; an engagement's for its owners and its team's admins (`engagementTeamId`, null when the engagement
 * has gone). A global admin who is none of these reads none of them.
 */
export function scopeRefusal(scope: AuditScope, reader: AuditReader, engagementTeamId: string | null): string | null {
  if (reader.auditor) return null;
  if (scope.kind === "all") return AUDITORS_ONLY;
  if (scope.kind === "team") return reader.adminTeamIds.includes(scope.id) ? null : TEAM_LOG_REFUSAL;
  const allowed = reader.ownedEngagementIds.includes(scope.id) || (engagementTeamId !== null && reader.adminTeamIds.includes(engagementTeamId));
  return allowed ? null : PROJECT_LOG_REFUSAL;
}

/** The spans the dashboard counts over, in days up to today. */
export const DASHBOARD_DAYS = [7, 30, 90, 365] as const;
export const DASHBOARD_SCOPE = "The dashboard is for a team or for everything.";

/** The days a dashboard read asks for (`days`), 30 when it names none, or why not. */
export function parseDashboardDays(raw: unknown): { ok: true; days: number } | Refused {
  if (raw === null || raw === undefined || raw === "") return { ok: true, days: 30 };
  const days = Number(raw);
  return (DASHBOARD_DAYS as readonly number[]).includes(days) ? { ok: true, days } : no("days must be 7, 30, 90 or 365.");
}

/**
 * What a click on the dashboard narrows it to, as dashboard_summary takes it: a person, an action, the day,
 * week or month that starts on `from`, kinds of file by their endings ("" for none), a client, a category
 * ("none" for files without one), a status or an approval.
 */
export interface DashboardFilter {
  person?: string;
  action?: string;
  from?: string;
  endings?: string[];
  client?: string;
  category?: string;
  status?: string;
  approval?: string;
}

/** The most endings one kind of file can name. */
export const MAX_DASHBOARD_ENDINGS = 60;
const DASHBOARD_APPROVALS = ["none", "pending", "approved", "sent_back"];
const DASHBOARD_PICKS: [keyof DashboardFilter, string][] = [
  ["person", "person"], ["action", "action"], ["from", "date"], ["endings", "file type"],
  ["client", "client"], ["category", "category"], ["status", "status"], ["approval", "approval"],
];

/**
 * The dashboard's picks as sent (`person`, `did`, `from`, `endings` as a JSON list, `client`, `category`,
 * `status`, `approval`), or why not. Nothing sent is no filter.
 */
export function parseDashboardFilter(raw: Raw): { ok: true; filter: DashboardFilter } | Refused {
  const sent = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string).trim() : "");
  const filter: DashboardFilter = {};
  for (const key of ["person", "client"] as const) {
    const id = sent(key);
    if (!id) continue;
    if (!isUuid(id)) return no(`${key} must be an id.`);
    filter[key] = id.toLowerCase();
  }
  const did = sent("did");
  if (did) {
    if (!/^[a-z][a-z0-9_]{0,59}$/.test(did)) return no("did must be an action.");
    filter.action = did;
  }
  const from = sent("from");
  if (from) {
    if (!isIsoDateString(from)) return no("from must be a date, as 2026-12-31.");
    filter.from = from;
  }
  const category = sent("category");
  if (category) {
    if (category !== "none" && !isUuid(category)) return no("category must be an id, or none.");
    filter.category = category.toLowerCase();
  }
  const status = sent("status");
  if (status) {
    if (status.length > 60) return no("status is too long.");
    filter.status = status;
  }
  const approval = sent("approval");
  if (approval) {
    if (!DASHBOARD_APPROVALS.includes(approval)) return no("approval must be none, pending, approved or sent_back.");
    filter.approval = approval;
  }
  const endings = sent("endings");
  if (endings) {
    let list: unknown;
    try {
      list = JSON.parse(endings);
    } catch {
      list = null;
    }
    const fits = Array.isArray(list) && list.length > 0 && list.length <= MAX_DASHBOARD_ENDINGS &&
      list.every((e) => typeof e === "string" && e.length <= 100);
    if (!fits) return no(`endings must be a list of up to ${MAX_DASHBOARD_ENDINGS} file endings.`);
    filter.endings = (list as string[]).map((e) => e.toLowerCase());
  }
  return { ok: true, filter };
}

/** What a dashboard read was narrowed by, for its line in the log: "", or ", narrowed by person and client". */
export function dashboardFilterText(filter: DashboardFilter): string {
  const by = DASHBOARD_PICKS.filter(([key]) => filter[key] !== undefined).map(([, word]) => word);
  if (by.length === 0) return "";
  return ", narrowed by " + (by.length === 1 ? by[0] : `${by.slice(0, -1).join(", ")} and ${by[by.length - 1]}`);
}

/** What one item's own history can be read for. */
export const HISTORY_KINDS = ["file", "card", "client", "engagement"] as const;
export const CLIENT_HISTORY_REFUSAL = "Only the client's team admins or an auditor can read this client's history.";

/**
 * Why the caller may not read a client's or an engagement's own history, or null. It is part of that team's or
 * that engagement's log, so it goes by the same rule (`teamId` is the record's team, null when it has gone).
 * A file's or a card's goes by whether the caller can see it, which the function checks.
 */
export function recordHistoryRefusal(kind: "client" | "engagement", id: string, reader: AuditReader, teamId: string | null): string | null {
  if (kind === "engagement") return scopeRefusal({ kind: "project", id }, reader, teamId);
  if (reader.auditor) return null;
  return teamId !== null && reader.adminTeamIds.includes(teamId) ? null : CLIENT_HISTORY_REFUSAL;
}

// ---------------------------------------------------------------- what a search asks for

export interface AuditFilters {
  /** Whole days, as 2026-01-31; either end may be open. */
  from: string | null;
  to: string | null;
  actorIds: string[] | null;
  actions: string[] | null;
  kinds: string[] | null;
  search: string | null;
}

export const MAX_FILTER_VALUES = 100;
export const MAX_AUDIT_SEARCH = 200;
export const DEFAULT_AUDIT_PAGE = 100;
export const MAX_AUDIT_PAGE = 200;
/** The most lines one item's own history gives. */
export const MAX_ITEM_ENTRIES = 500;
/** The most lines an export holds. */
export const MAX_EXPORT_ROWS = 20_000;
/** The most people the filter offers. */
export const MAX_AUDIT_PEOPLE = 1000;

const NAME = /^[a-z][a-z0-9_]{0,59}$/;

/** A list as sent: one string with commas, or a list of strings. Null when nothing is asked for; false when it is not a list. */
function listOf(raw: unknown): string[] | null | false {
  if (raw === undefined || raw === null || raw === "") return null;
  const items = typeof raw === "string" ? raw.split(",") : Array.isArray(raw) ? raw : false;
  if (items === false || items.some((item) => typeof item !== "string")) return false;
  const values = [...new Set((items as string[]).map((item) => item.trim()).filter(Boolean))];
  return values.length ? values : null;
}

/** A search's filters as sent (`from`, `to`, `actorIds`, `actions`, `kinds`, `search`), or why not. */
export function parseAuditFilters(raw: Raw): { ok: true; filters: AuditFilters } | Refused {
  const day = (key: string): string | null | false => {
    const value = raw[key];
    if (value === undefined || value === null || value === "") return null;
    return isIsoDateString(value) ? value.trim() : false;
  };
  const from = day("from");
  const to = day("to");
  if (from === false || to === false) return no("from and to must be days, as 2026-01-31.");
  if (from && to && from > to) return no("from must not be after to.");

  const actorIds = listOf(raw.actorIds);
  if (actorIds === false || (actorIds ?? []).some((id) => !isUuid(id))) return no("actorIds must be a list of people.");
  const actions = listOf(raw.actions);
  if (actions === false || (actions ?? []).some((name) => !NAME.test(name))) return no("actions must be a list of action names.");
  const kinds = listOf(raw.kinds);
  if (kinds === false || (kinds ?? []).some((name) => !NAME.test(name))) return no("kinds must be a list of kinds.");
  if ([actorIds, actions, kinds].some((list) => (list ?? []).length > MAX_FILTER_VALUES)) {
    return no(`Choose ${MAX_FILTER_VALUES} or fewer of each filter.`);
  }

  if (raw.search !== undefined && raw.search !== null && typeof raw.search !== "string") return no("search must be text.");
  const search = typeof raw.search === "string" ? raw.search.trim() : "";
  if (search.length > MAX_AUDIT_SEARCH) return no(`search must be ${MAX_AUDIT_SEARCH} characters or fewer.`);

  return { ok: true, filters: { from, to, actorIds: actorIds?.map((id) => id.toLowerCase()) ?? null, actions, kinds, search: search || null } };
}

/** How many lines a page holds: 100 unless asked, 200 at most. */
export function parseLimit(raw: unknown): number {
  const asked = Number.parseInt(String(raw ?? ""), 10);
  return Number.isInteger(asked) && asked >= 1 ? Math.min(asked, MAX_AUDIT_PAGE) : DEFAULT_AUDIT_PAGE;
}

/** Where the next page starts: the last line of this one, by its time and id. */
export interface AuditCursor {
  at: string;
  id: number;
}

/** A page's last line as the cursor the app sends back for the next, before it is signed. */
export function cursorOf(line: Raw): string {
  // Z, not +00:00: a plus in a query string is too easily read as a space.
  return `${String(line.at).replace("+00:00", "Z")}~${line.id}`;
}

/** The cursor as sent: null when there is none, false when it is not one of ours. `signature` is null when unsigned. */
export function parseCursor(raw: unknown): (AuditCursor & { signature: string | null }) | null | false {
  if (raw === undefined || raw === null || raw === "") return null;
  const match = typeof raw === "string"
    ? /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))~(\d{1,18})(?:~([0-9a-f]{64}))?$/.exec(raw.trim())
    : null;
  return match ? { at: match[1], id: Number(match[2]), signature: match[3] ?? null } : false;
}

// A cursor is signed for the search it pages through, so only the first page of a search goes without one, and
// that page is the one written to the log. A made-up cursor would otherwise read the newest lines unrecorded.
const hmacKey = (secret: string, use: KeyUsage) =>
  crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [use]);
const signed = (search: string, at: string, id: number) => new TextEncoder().encode(`${search}\n${at}~${id}`);

/** The next page's cursor, signed for this search. Unsigned without a secret, so every page is then logged. */
export async function signedCursor(secret: string, search: string, line: Raw): Promise<string> {
  const plain = cursorOf(line);
  if (!secret) return plain;
  const [at, id] = plain.split("~");
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, "sign"), signed(search, at, Number(id))));
  return `${plain}~${[...mac].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** Whether a cursor was given out by this server for this search; a page from any other is a first page. */
export async function cursorIsOurs(secret: string, search: string, cursor: AuditCursor & { signature: string | null }): Promise<boolean> {
  if (!secret || !cursor.signature) return false;
  const mac = Uint8Array.from(cursor.signature.match(/../g) ?? [], (h) => parseInt(h, 16));
  return await crypto.subtle.verify("HMAC", await hmacKey(secret, "verify"), mac, signed(search, cursor.at, cursor.id));
}

/** What was searched for, for the line that says the log was read or exported. */
export function searchText(scope: string, filters: AuditFilters): string {
  const parts = [
    scope,
    filters.from ? `From ${filters.from}` : "",
    filters.to ? `To ${filters.to}` : "",
    filters.actorIds ? `People: ${filters.actorIds.length}` : "",
    filters.actions ? `Actions: ${filters.actions.join(", ")}` : "",
    filters.kinds ? `Kinds: ${filters.kinds.join(", ")}` : "",
    filters.search ? `Search: "${filters.search}"` : "",
  ];
  return parts.filter(Boolean).join(". ");
}

// ---------------------------------------------------------------- a line as the app is sent it

/** The names of the places lines name, by id, looked up when the log is read. One that has gone has no name. */
export interface PlaceNames {
  teams: ReadonlyMap<string, string>;
  clients: ReadonlyMap<string, string>;
  engagements: ReadonlyMap<string, string>;
  boards: ReadonlyMap<string, string>;
}

const idOf = (value: unknown) => (typeof value === "string" ? value : null);
const nameIn = (names: ReadonlyMap<string, string>, id: string | null) => (id ? (names.get(id) ?? null) : null);

/** An audit_log row as the app is sent it. */
export function entryOf(row: Raw, names: PlaceNames) {
  const [teamId, clientId, engagementId, boardId] = [idOf(row.team_id), idOf(row.client_id), idOf(row.engagement_id), idOf(row.board_id)];
  return {
    id: Number(row.id),
    atUtc: String(row.at),
    // Null is one of the nightly jobs, which nobody did.
    actorId: idOf(row.actor),
    actorName: typeof row.actor_name === "string" ? row.actor_name : null,
    action: String(row.action),
    targetKind: String(row.target_kind),
    targetId: idOf(row.target_id),
    targetName: String(row.target_name ?? ""),
    teamId,
    teamName: nameIn(names.teams, teamId),
    clientId,
    clientName: nameIn(names.clients, clientId),
    engagementId,
    engagementName: nameIn(names.engagements, engagementId),
    boardId,
    boardName: nameIn(names.boards, boardId),
    detail: typeof row.detail === "string" ? row.detail : null,
    imported: row.imported === true,
  };
}
export type AuditLine = ReturnType<typeof entryOf>;

// ---------------------------------------------------------------- the export

export const CSV_HEADER = ["When (UTC)", "Who", "Action", "Kind", "Item", "Team", "Client", "Project", "Board", "Detail"] as const;

/**
 * One cell of the CSV. A spreadsheet runs a cell that starts with =, +, - or @ as a formula (a tab or a
 * return before it too, spaces before it or not), so those get an apostrophe in front; commas, quotes and line
 * breaks are quoted. Excel splits a CSV on the PC's list separator, a semicolon wherever the decimal mark is a
 * comma, and there a quote that doesn't start the cell holds nothing together: so every part of a value after a
 * semicolon, comma, tab or line break that starts like a formula gets its apostrophe too.
 */
export function csvCell(value: string): string {
  const parts = value.replace(/([;,\t\r\n])([ "]*)(?=[=+\-@\t\r])/g, "$1$2'");
  const safe = /^ *[=+\-@\t\r]/.test(parts) ? `'${parts}` : parts;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** An action or kind as a person reads it: "card_moved" is "Card moved". */
export function plainName(name: string): string {
  const words = name.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A line's time for the CSV: 2026-12-12 14:03:22, in UTC. */
export function csvWhen(atUtc: string): string {
  const at = new Date(atUtc);
  return Number.isNaN(at.getTime()) ? atUtc : at.toISOString().slice(0, 19).replace("T", " ");
}

/** The whole CSV: the header, then a row a line, newest first as they were read. */
export function csvOf(lines: readonly AuditLine[]): string {
  const rows = lines.map((line) => [
    csvWhen(line.atUtc),
    line.actorName ?? (line.actorId ? "Unknown" : "Docket (automatic)"),
    plainName(line.action),
    plainName(line.targetKind),
    line.targetName,
    line.teamName ?? "",
    line.clientName ?? "",
    line.engagementName ?? "",
    line.boardName ?? "",
    line.detail ?? "",
  ]);
  return [[...CSV_HEADER], ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
