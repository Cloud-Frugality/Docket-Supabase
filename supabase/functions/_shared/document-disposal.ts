// Disposal at the end of retention. No database here, so the tests run this
// file.
//
// Approving a file stamps the day it may first be deleted. Once that day has
// come the file is due: someone who manages documents reviews it and either
// destroys it, with a reason that is kept for good, or keeps it longer.

export const MAX_DISPOSAL_REASON = 500;

interface Kept {
  onHold: boolean;
  /** The first day it may be deleted; null when it was never retained. */
  retainUntil: string | null;
}

/** The latest day any version is retained until: the file's retention, as a newer unapproved version has none of its own. */
export function latestRetention(versions: readonly Kept[]): string | null {
  return versions.map((v) => v.retainUntil).filter((d): d is string => !!d).sort().pop() ?? null;
}

/**
 * Why a file can't be disposed of today, or null when it can. `versions` is
 * every version of it, since they all go together.
 */
export function disposalRefusal(
  file: Kept & { archived: boolean; isLatest: boolean },
  versions: readonly Kept[],
  today: string,
): string | null {
  if (file.archived) return "This file has been removed. Delete it from the Recycle Bin instead.";
  if (!file.isLatest) return "Dispose of the latest version; the older ones go with it.";
  const latest = latestRetention([file, ...versions]);
  if (!latest) return "This file has no retention period, so there is nothing to dispose of. Remove it instead.";
  if ([file, ...versions].some((v) => v.onHold)) return "This file, or a version of it, is on hold and can't be disposed of.";
  if (latest > today) return `This file is retained until ${latest} and can't be disposed of before then.`;
  return null;
}

/**
 * Whose disposal lines the caller reads: null for every line (a global admin),
 * else only their teams'. A line with no team is from before teams were kept
 * on the record, and is a global admin's alone.
 */
export function disposalTeams(caller: { globalAdmin: boolean; teamIds: readonly string[] }): readonly string[] | null {
  return caller.globalAdmin ? null : caller.teamIds;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
// A real day: the date it parses to is written the same, so 30 February isn't taken for 2 March.
const isDay = (value: string) => {
  if (!ISO_DATE.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

/** Why a file's retention can't be moved to this day, or null when it can. */
export function extensionRefusal(file: { archived: boolean; retainUntil: string | null }, next: unknown, today: string): string | null {
  if (file.archived) return "This file has been removed.";
  if (!file.retainUntil) return "This file has no retention period to extend.";
  if (typeof next !== "string" || !isDay(next)) return "Pick the day to keep it until.";
  if (next <= today) return "Keep it until a day after today.";
  if (next <= file.retainUntil) return "Retention can only be made longer.";
  return null;
}
