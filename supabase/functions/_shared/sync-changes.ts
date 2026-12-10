// What changed since a point in the sync log, for a folder sync (the Windows
// app's File Explorer folder): which parents to look at again, or that
// everything should be. No database here, so the tests run this file.

/** The most log lines one read takes; past that, everything is looked at again. */
export const MAX_CHANGE_LINES = 500;

export interface SyncLine {
  id: number;
  kind: string;
  action: string;
  parent_id: string | null;
}

export interface ChangeSummary {
  /** Where the read stopped: pass it back as `since` next time. The handler puts sync_changes' own mark here. */
  latest: number;
  /** True when what changed can't be pinned to places, so every open folder should be read again. */
  full: boolean;
  /** The teams, clients, engagements and folders whose own lists changed. Empty when `full`. */
  parents: string[];
}

// Who sees what changed (a lock, a share, a membership), or something moved: its old place isn't in the log,
// so there is no telling which lists it left.
const everywhere = (line: SyncLine) =>
  line.kind === "access" || line.kind === "share" || line.kind === "member" || line.action === "moved" || line.action === "locked" || !line.parent_id;

/**
 * The lines after `since`, oldest first, as what to look at again. One more
 * line than `limit` means there were too many to go through.
 */
export function summariseChanges(lines: readonly SyncLine[], since: number, limit: number = MAX_CHANGE_LINES): ChangeSummary {
  const latest = lines.reduce((max, line) => Math.max(max, line.id), since);
  if (lines.length > limit || lines.some(everywhere)) return { latest, full: true, parents: [] };
  return { latest, full: false, parents: [...new Set(lines.map((line) => String(line.parent_id)))] };
}

/** `since` as sent: a line's id, or null when there is none to start from. */
export function parseSince(raw: string | null): number | null {
  if (raw === null || !/^\d{1,15}$/.test(raw)) return null;
  return Number(raw);
}
