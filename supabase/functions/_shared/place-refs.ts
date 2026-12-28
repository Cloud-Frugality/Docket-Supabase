// The places a history line names (where a file was copied or moved to or from, the folder it went with). A line
// stays with its file, and the file's readers are not the place's: a file in an open folder can be copied into a
// restricted one, or moved out of one. So a line keeps a place by its id, and each reader is given the place's name
// only where they see it (clients_for, engagements_for, folders_for), and "a place you can't see" otherwise.
import type { ServiceClient } from "./service-client.ts";
import { selectForIds } from "./paging.ts";

export const PLACE_KINDS = ["client", "engagement", "folder"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];

/** What a reader is told instead of the name of a place they don't see. */
export const UNSEEN_PLACE = "a place you can't see";
/** What someone who sees everything is told of a place that has since gone. */
export const GONE_PLACE = "a place that has gone";

/** A place as a line keeps it: its kind and id, never its name. */
export const placeRef = (kind: PlaceKind, id: string) => `{{${kind}:${id}}}`;

const REF = /\{\{(client|engagement|folder):([0-9a-fA-F-]{36})\}\}/g;
const HAS_REF = /\{\{(?:client|engagement|folder):[0-9a-fA-F-]{36}\}\}/;
const keyOf = (kind: string, id: string) => `${kind}:${id.toLowerCase()}`;

/** The places a line's detail names by id. */
export function placeRefsIn(detail: string | null): { kind: PlaceKind; id: string }[] {
  if (!detail) return [];
  return [...detail.matchAll(REF)].map((m) => ({ kind: m[1] as PlaceKind, id: m[2].toLowerCase() }));
}

/**
 * Lines written before places were kept by id, which name them in quotation marks: a copy's, a move's and a
 * folder's. Every quoted part of them is a place's name.
 */
const LEGACY_LINES: Record<string, (detail: string) => boolean> = {
  moved: () => true,
  copied: () => true,
  removed: (detail) => detail.startsWith("With the folder "),
  folder_moved: () => true,
};
const isLegacy = (action: string, detail: string) => !HAS_REF.test(detail) && (LEGACY_LINES[action]?.(detail) ?? false);

/** The names an older line quotes, for asking which of them the reader sees. */
export function legacyNamesIn(action: string, detail: string | null): string[] {
  if (!detail || !isLegacy(action, detail)) return [];
  return [...detail.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

/** What one reader sees of the places lines name. */
export interface PlaceSight {
  /** Someone who reads everything (an auditor): every name, and a place that has gone said so. */
  all: boolean;
  /** The places named by id that the reader sees, by `kind:id`, with their names now. */
  seen: ReadonlyMap<string, string>;
  /** Of the names older lines quote, the ones the reader sees a place by. */
  seenNames: ReadonlySet<string>;
}

/** A line's detail as one reader is told it. */
export function shownDetail(action: string, detail: string | null, sight: PlaceSight): string | null {
  if (!detail) return detail ?? null;
  if (isLegacy(action, detail)) {
    if (sight.all) return detail;
    // A quotation mark inside a name would leave part of it outside the quotes: say nothing of where.
    if ((detail.match(/"/g) ?? []).length % 2 !== 0) return null;
    return detail.replace(/"([^"]*)"/g, (whole, name: string) => (sight.seenNames.has(name) ? whole : UNSEEN_PLACE));
  }
  const shown = detail.replace(REF, (_whole, kind: string, id: string) => {
    const name = sight.seen.get(keyOf(kind, id));
    if (name !== undefined) return `"${name}"`;
    return sight.all ? GONE_PLACE : UNSEEN_PLACE;
  });
  // A client and its folder, both hidden, are one place they can't see.
  return shown.replaceAll(`${UNSEEN_PLACE}, ${UNSEEN_PLACE}`, UNSEEN_PLACE).replaceAll(`${GONE_PLACE}, ${GONE_PLACE}`, GONE_PLACE);
}

// What each kind of place is read from, as everyone (`all`) or through the reader's sight.
const TABLES: Record<PlaceKind, { table: string; sees: string }> = {
  client: { table: "clients", sees: "clients_for" },
  engagement: { table: "engagements", sees: "engagements_for" },
  folder: { table: "document_folders", sees: "folders_for" },
};

/**
 * What a reader sees of the places these lines name. `viewer.all` is for someone who reads everything (an
 * auditor), who is told every name; anyone else only the names of places they see. Throws on a read error.
 */
export async function placeSight(
  serviceClient: ServiceClient,
  viewer: { callerId: string; all: boolean },
  lines: readonly { action: string; detail: string | null }[],
): Promise<PlaceSight> {
  const seen = new Map<string, string>();
  const seenNames = new Set<string>();
  const refs = lines.flatMap((l) => placeRefsIn(l.detail));
  // A name with a backslash or quotation mark can't be asked for safely in a filter, so it is said as unseen.
  const names = viewer.all ? [] : [...new Set(lines.flatMap((l) => legacyNamesIn(l.action, l.detail)))].filter((n) => n && !/["\\]/.test(n));
  const source = (kind: PlaceKind) =>
    viewer.all ? serviceClient.from(TABLES[kind].table).select("id, name") : serviceClient.rpc(TABLES[kind].sees, { p_user: viewer.callerId }).select("id, name");
  await Promise.all(PLACE_KINDS.map(async (kind) => {
    const ids = [...new Set(refs.filter((r) => r.kind === kind).map((r) => r.id))];
    if (ids.length > 0) {
      const { data, error } = await selectForIds(ids, (chunk) => source(kind).in("id", chunk).order("id"));
      if (error) throw error;
      for (const row of data) seen.set(keyOf(kind, String(row.id)), String(row.name));
    }
    if (names.length > 0) {
      const { data, error } = await selectForIds(names, (chunk) => source(kind).in("name", chunk).order("id"));
      if (error) throw error;
      for (const row of data) seenNames.add(String(row.name));
    }
  }));
  return { all: viewer.all, seen, seenNames };
}
