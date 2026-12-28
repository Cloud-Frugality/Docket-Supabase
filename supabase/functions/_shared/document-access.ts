// Who may lock an item, add people to it and share it, and what someone at
// Documents Own reaches. Who SEES what is decided in SQL (private.sees, behind
// register_for, places_for and the lists); this is the rest. Import-free, so the tests run this file.

export const ACCESS_KINDS = ["client", "engagement", "folder", "file"] as const;
export type AccessKind = (typeof ACCESS_KINDS)[number];

/** The most people one item can have added in one save. */
export const MAX_PEOPLE = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value);
// Ids are compared as text ("is this the caller?"), so each is kept as the database writes it: lower case.
const idOrNull = (value: unknown): string | null => (isId(value) ? value.toLowerCase() : null);

/** An item as a request names it: for a file, its family and which table it is in. */
export interface AccessTarget {
  kind: AccessKind;
  id: string;
  record: "client" | "engagement" | null;
}

export function parseAccessTarget(raw: { kind?: unknown; id?: unknown; record?: unknown }): AccessTarget | { error: string } {
  if (!(ACCESS_KINDS as readonly unknown[]).includes(raw.kind) || !isId(raw.id)) return { error: "Invalid item." };
  const kind = raw.kind as AccessKind;
  const id = raw.id.toLowerCase();
  if (kind !== "file") return { kind, id, record: null };
  if (raw.record !== "client" && raw.record !== "engagement") return { error: "Invalid item." };
  return { kind, id, record: raw.record };
}

/** A row of an item's access list: a person or a team, Can edit or not, and until when (null for good). */
export interface AccessPerson {
  personId: string | null;
  teamId: string | null;
  canEdit: boolean;
  expiresAt: string | null;
}

/** What names a row: the person or the team it is for. */
export const accessKey = (row: { personId: string | null; teamId: string | null }): string =>
  row.personId ? `p:${row.personId}` : `t:${row.teamId}`;

/**
 * The list to save, one row a person or team; the same one twice keeps Can edit if either says so, and the
 * later end (for good beating any day). An end is a day (kept as its last moment, UTC) or a time; one already
 * past is kept, as it opens nothing, so a list with someone who has run out can be saved again.
 */
export function parseAccessPeople(raw: unknown): AccessPerson[] | { error: string } {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return { error: "people must be a list." };
  const byKey = new Map<string, AccessPerson>();
  for (const entry of raw) {
    const row = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const personId = idOrNull(row.personId);
    const teamId = idOrNull(row.teamId);
    if ((personId === null) === (teamId === null)) return { error: "Each row needs one valid personId or teamId." };
    let expiresAt: string | null = null;
    if (row.expiresAt !== undefined && row.expiresAt !== null && row.expiresAt !== "") {
      const text = typeof row.expiresAt === "string" ? row.expiresAt.trim() : "";
      const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T23:59:59.999Z`) : new Date(text);
      if (text === "" || Number.isNaN(at.getTime())) return { error: "An end date must be a date." };
      expiresAt = at.toISOString();
    }
    const key = accessKey({ personId, teamId });
    const was = byKey.get(key);
    byKey.set(key, {
      personId,
      teamId,
      canEdit: was?.canEdit === true || row.canEdit === true,
      expiresAt: was === undefined ? expiresAt : was.expiresAt === null || expiresAt === null ? null : was.expiresAt > expiresAt ? was.expiresAt : expiresAt,
    });
  }
  if (byKey.size > MAX_PEOPLE) return { error: "That is too many people and teams." };
  return [...byKey.values()];
}

export const PAST_END = "An end date can't be in the past.";

/**
 * An end newly set, or moved, to a day already over is refused; one that was already past and is sent back
 * as it was is kept. A day's grace, as the day is the PC's own and is kept as its last moment in UTC.
 */
export function pastEndRefusal(before: readonly AccessPerson[], after: readonly AccessPerson[], now: Date): string | null {
  const was = new Map(before.map((row) => [accessKey(row), row]));
  const day = (end: string | null) => (end === null ? null : end.slice(0, 10));
  const oldest = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  for (const row of after) {
    if (row.expiresAt === null || row.expiresAt >= oldest) continue;
    const old = was.get(accessKey(row));
    if (!old || day(old.expiresAt) !== day(row.expiresAt)) return PAST_END;
  }
  return null;
}

/**
 * What an item's access looked like when it was read, as one short word to send back with a save: a list
 * someone else has changed meanwhile is refused, not written over.
 */
export function accessStamp(restricted: boolean, rows: readonly AccessPerson[]): string {
  const text = [restricted ? "r" : "o", ...rows.map((r) => `${accessKey(r)}|${r.canEdit ? 1 : 0}|${r.expiresAt ?? ""}`).sort()].join("\n");
  // Only told apart, never trusted: a plain 53-bit hash is enough.
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export const LIST_CHANGED = "Someone else has changed who has access since you opened this. Close it and open it again to see their changes, then make yours.";

/** The rows a save adds, or changes, as Can view: what must not take editing away from someone who has it. */
export function newViewRows(before: readonly AccessPerson[], after: readonly AccessPerson[]): AccessPerson[] {
  const was = new Map(before.map((row) => [accessKey(row), row]));
  return after.filter((row) => !row.canEdit && was.get(accessKey(row))?.canEdit !== false);
}

export const wouldLoseEditing = (name: string) =>
  `${name} can already edit this. Can View here would take that away, so only the team's admins or a global admin can set it.`;

/**
 * The rows with none lasting longer than `until`, the end of the giver's own access (null for no end): someone
 * let in until Friday can't let others in for good. Only what they give now is cut, never a row left as it was.
 */
export function endNoLaterThan(until: string | null, before: readonly AccessPerson[], after: readonly AccessPerson[]): AccessPerson[] {
  if (until === null) return [...after];
  const was = new Map(before.map((row) => [accessKey(row), row]));
  return after.map((row) => {
    const old = was.get(accessKey(row));
    if (old && old.canEdit === row.canEdit && old.expiresAt === row.expiresAt) return row;
    return row.expiresAt === null || row.expiresAt > until ? { ...row, expiresAt: until } : row;
  });
}

export const LEAVES_RESTRICTION = "leaves_restriction";
export const LEAVING_RESTRICTION = "This is in a restricted place, and everyone in the team could see it where it is going. Move it in Docket, which asks first.";

/**
 * Whether a move takes something out from under a restriction to where nothing restricts it. A restriction on
 * the thing itself goes with it, so only one above counts.
 */
export function leavesRestriction(item: { id: string; lockRoot: string | null }, destinationLocked: boolean): boolean {
  if (destinationLocked || item.lockRoot === null) return false;
  // `lockRoot` is the nearest restriction: on the thing itself, it still has its own.
  return item.lockRoot !== item.id;
}

export const MANAGERS_ONLY = "Only the team's admins or a global admin can restrict this or change who has access. A file's uploader can for their own file, until an admin has.";
export const VIEW_ROWS_ONLY = "You can give people and teams Can View access, and change or take back what you gave. Anything else is for the team's admins or a global admin.";
export const RESTRICTED_LIST = "Only the team's admins or a global admin can change who has access to something restricted.";

/**
 * Why a save of an item's access is refused, or null. Whoever manages it (its team's admins, global admins,
 * a file's uploader until an admin has) may do anything. Someone who can only edit it may give Can view
 * rows and change or take back the rows they gave, where nothing is restricted; never the restriction,
 * Can edit, someone else's row, or themselves.
 */
export function accessChangeRefusal(input: {
  manager: boolean;
  /** Can edit the item and has Documents write. */
  mayAdd: boolean;
  /** Restricted here or above. */
  locked: boolean;
  callerId: string;
  restrictedNow: boolean;
  restrictedWanted: boolean;
  before: readonly (AccessPerson & { addedBy: string | null })[];
  after: readonly AccessPerson[];
}): string | null {
  if (input.manager) return null;
  if (!input.mayAdd) return MANAGERS_ONLY;
  if (input.restrictedNow !== input.restrictedWanted) return MANAGERS_ONLY;
  if (input.locked) return RESTRICTED_LIST;
  const was = new Map(input.before.map((row) => [accessKey(row), row]));
  const day = (end: string | null) => (end === null ? null : end.slice(0, 10));
  for (const row of input.after) {
    const old = was.get(accessKey(row));
    was.delete(accessKey(row));
    if (old && old.canEdit === row.canEdit && day(old.expiresAt) === day(row.expiresAt)) continue;
    if (row.canEdit || row.personId === input.callerId) return VIEW_ROWS_ONLY;
    if (old && old.addedBy !== input.callerId) return VIEW_ROWS_ONLY;
  }
  // What is left was taken off.
  for (const old of was.values()) if (old.addedBy !== input.callerId) return VIEW_ROWS_ONLY;
  return null;
}

/**
 * Locking an item and adding people to it is for global admins and the item's
 * team admins; a file's uploader may do it for their own file, while they can
 * still edit it and nothing above it is restricted (`uploadedByCaller` says all that).
 */
export function mayManageAccess(input: {
  globalAdmin: boolean;
  adminTeamIds: readonly string[];
  teamId: string | null;
  uploadedByCaller: boolean;
}): boolean {
  return input.globalAdmin || (!!input.teamId && input.adminTeamIds.includes(input.teamId)) || input.uploadedByCaller;
}

export const OWN_FILES_ONLY = "You can only change who has access to files you uploaded.";

/**
 * At Documents write Own, sharing, locking and adding people are for the
 * files you uploaded: never a client, engagement or folder, and never someone
 * else's file. `writeLevel` is 0 none, 1 Own, 2 All; only Own is narrowed here.
 * The item's team admins and global admins keep its locks whatever their role.
 */
export function ownWriteRefusal(writeLevel: number, kind: AccessKind, uploadedByCaller: boolean, admin: boolean): string | null {
  if (writeLevel !== 1 || admin) return null;
  return kind === "file" && uploadedByCaller ? null : OWN_FILES_ONLY;
}

export const VIEW_ONLY = "You can view this file but not change it.";

/** What a file's history says when its access changes. */
export function accessSummary(restricted: boolean, people: number, teams: number): string {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const listed = [people > 0 ? count(people, "person", "people") : "", teams > 0 ? count(teams, "team", "teams") : ""].filter(Boolean).join(" and ");
  return `${restricted ? "Restricted" : "Open to the team"}, ${listed || "nobody"} listed`;
}

/**
 * Whether a file or place is in what the caller reaches by being added or
 * shared (unexpired): its path, from the client down to itself, names one of
 * them. `reachIds` comes from the caller's context.
 */
export function pathInReach(path: unknown, reachIds: readonly string[]): boolean {
  return Array.isArray(path) && path.some((id) => reachIds.includes(String(id)));
}

/**
 * Why the caller can't use a client, engagement or folder, or null. One they
 * don't see reads as not there; changing it needs Can edit, which their
 * access role still caps.
 */
export function placeRefusal(
  place: { seen: boolean; canEdit: boolean } | null,
  intent: "read" | "write",
  label: string,
): { status: 403 | 404; error: string } | null {
  if (!place?.seen) return { status: 404, error: `${label[0].toUpperCase()}${label.slice(1)} not found.` };
  if (intent === "write" && !place.canEdit) return { status: 403, error: `You can't make changes to this ${label}.` };
  return null;
}
