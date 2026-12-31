// How much an organisation may store, how near it is, and whether something new may go in. No imports, so the
// tests read it directly. Bytes are counted in decimal gigabytes, as Supabase bills them.

export const GB = 1_000_000_000;
// Over its limit, an organisation keeps adding for this long before new files stop.
export const GRACE_DAYS = 14;
// Someone who leaves keeps counting towards the allowance this long, so tidying people up doesn't tip it over.
export const KEEP_PEOPLE_DAYS = 30;
// Extra storage is bought in blocks of this size.
export const EXTRA_BLOCK_GB = 100;
export const EXTRA_MAX_GB = 100_000;
// The admins are emailed when the grace period has this long to run.
export const ENDING_DAYS = 3;

/** What the server knows about its storage, from `storage_facts()`. */
export interface StorageFacts {
  used: number;
  // Null for an organisation Docket gives no allowance (one on its own Supabase).
  perPersonGb: number | null;
  people: number;
  adjustGb: number;
  extraOn: boolean;
  extraMaxGb: number;
  fullSince: string | null;
}

// From least to most urgent. `extra` is in use of the extra storage bought, which is billed.
export const STORAGE_LEVELS = ["none", "ok", "nearly", "extra", "nearly_full", "grace", "ending", "full"] as const;
export type StorageLevel = typeof STORAGE_LEVELS[number];

export interface StorageState {
  level: StorageLevel;
  used: number;
  allowance: number | null;
  // The allowance and any extra storage switched on: past this, the grace period starts.
  limit: number | null;
  graceEnds: string | null;
}

/** The organisation's allowance in bytes, or null when Docket gives it none. */
export function allowanceOf(facts: StorageFacts): number | null {
  if (facts.perPersonGb === null) return null;
  return Math.max(0, (facts.perPersonGb * facts.people + facts.adjustGb) * GB);
}

/** The allowance with any extra storage switched on. */
export function limitOf(facts: StorageFacts): number | null {
  const allowance = allowanceOf(facts);
  if (allowance === null) return null;
  return allowance + (facts.extraOn ? facts.extraMaxGb * GB : 0);
}

const graceEnd = (fullSince: string) => new Date(Date.parse(fullSince) + GRACE_DAYS * 86_400_000);

/** Where the organisation stands. The grace period counts only while it is still over its limit. */
export function storageState(facts: StorageFacts, now: Date): StorageState {
  const allowance = allowanceOf(facts);
  const limit = limitOf(facts);
  const base = { used: facts.used, allowance, limit };
  if (allowance === null || limit === null) return { ...base, level: "none", graceEnds: null };
  if (facts.used > limit) {
    // Over, but nothing has tried to add since: the grace period starts with the next upload or tonight's count.
    if (!facts.fullSince) return { ...base, level: "grace", graceEnds: graceEnd(now.toISOString()).toISOString() };
    const ends = graceEnd(facts.fullSince);
    const level = now >= ends ? "full" : ends.getTime() - now.getTime() <= ENDING_DAYS * 86_400_000 ? "ending" : "grace";
    return { ...base, level, graceEnds: ends.toISOString() };
  }
  if (facts.extraOn && facts.used > allowance) return { ...base, level: facts.used >= limit * 0.9 ? "nearly_full" : "extra", graceEnds: null };
  const share = limit === 0 ? 1 : facts.used / limit;
  return { ...base, level: share >= 0.9 ? "nearly_full" : share >= 0.8 ? "nearly" : "ok", graceEnds: null };
}

export const STORAGE_FULL_CODE = "storage_full";

/**
 * Whether `adding` bytes may go in. Over the limit the first time starts the grace period (`startsGrace`); once
 * it has run out, nothing more goes in until there is room. Opening, downloading and deleting are never asked.
 */
export function mayAdd(facts: StorageFacts, adding: number, now: Date): { ok: true; startsGrace: boolean } | { ok: false; error: string } {
  const limit = limitOf(facts);
  if (limit === null || facts.used + Math.max(0, adding) <= limit) return { ok: true, startsGrace: false };
  if (!facts.fullSince) return { ok: true, startsGrace: true };
  if (now < graceEnd(facts.fullSince)) return { ok: true, startsGrace: false };
  return {
    ok: false,
    error: facts.extraOn
      ? "Your organisation has used all its storage, extra storage included, so nothing new can be added. Delete files you no longer need or empty the Recycle Bin, or ask an administrator to raise the extra storage in Settings."
      : "Your organisation has used all its storage, so nothing new can be added. Delete files you no longer need or empty the Recycle Bin, or ask an administrator to turn on extra storage in Settings.",
  };
}

/** How many gigabytes of extra storage may be set: whole blocks, from one block up. Null for anything else. */
export function extraMaxGb(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < EXTRA_BLOCK_GB || value > EXTRA_MAX_GB || value % EXTRA_BLOCK_GB !== 0) return null;
  return value;
}

// What a download link was asked for. Anything else is counted as opened.
export const DOWNLOAD_PURPOSES = ["open", "download", "zip", "drive", "preview", "assistant", "check"] as const;
export type DownloadPurpose = typeof DOWNLOAD_PURPOSES[number];

export const downloadPurpose = (value: unknown): DownloadPurpose =>
  (DOWNLOAD_PURPOSES as readonly unknown[]).includes(value) ? value as DownloadPurpose : "open";

// The levels the admins are emailed about, in order. Rising past one sends it; falling back lets it be sent again.
const NOTICED: readonly StorageLevel[] = ["nearly", "extra", "nearly_full", "grace", "ending", "full"];

/** The level to email the admins about now, given the one they were last told about; null for nothing new. */
export function noticeDue(level: StorageLevel, told: StorageLevel | null): StorageLevel | null {
  const rank = (l: StorageLevel | null) => (l === null ? -1 : STORAGE_LEVELS.indexOf(l));
  if (!NOTICED.includes(level)) return null;
  return rank(level) > rank(told) ? level : null;
}

/** The size as people read it: 512 MB, 1.2 GB, 240 GB, 1.5 TB. */
export function sizeText(bytes: number): string {
  if (bytes >= 1000 * GB) return `${(bytes / (1000 * GB)).toFixed(1).replace(/\.0$/, "")} TB`;
  if (bytes >= GB) return `${bytes >= 100 * GB ? Math.round(bytes / GB) : (bytes / GB).toFixed(1).replace(/\.0$/, "")} GB`;
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/** The email the admins get for a level. `day` is the grace period's end as the organisation writes dates. */
export function storageNotice(level: StorageLevel, state: StorageState, day: string | null): { subject: string; text: string } | null {
  const used = sizeText(state.used);
  const limit = state.limit === null ? "" : sizeText(state.limit);
  const room = "Delete files you no longer need or empty the Recycle Bin, or turn on extra storage in Docket's Settings, under Storage.";
  switch (level) {
    case "nearly":
      return { subject: "Docket storage is 80% used", text: `Your organisation has used ${used} of its ${limit} of storage. ${room}` };
    case "nearly_full":
      return { subject: "Docket storage is 90% used", text: `Your organisation has used ${used} of its ${limit} of storage. ${room}` };
    case "extra":
      return {
        subject: "Docket is using your extra storage",
        text: `Your organisation has used ${used}, more than its allowance of ${sizeText(state.allowance ?? 0)}. The extra storage you turned on is now in use and is billed at $10 a month for each 100 GB.`,
      };
    case "grace":
      return {
        subject: "Docket storage is full",
        text: `Your organisation has used ${used} of its ${limit} of storage. New files can still be added until ${day}; after that, uploads stop until there is room. Opening, downloading and deleting files always work. ${room}`,
      };
    case "ending":
      return {
        subject: "Docket uploads stop soon",
        text: `Your organisation's storage is still full (${used} of ${limit}). New files can be added until ${day}; after that, uploads stop until there is room. ${room}`,
      };
    case "full":
      return {
        subject: "Docket uploads have stopped",
        text: `Your organisation's storage is full (${used} of ${limit}), so new files can't be added. Opening, downloading and deleting files still work. ${room}`,
      };
    default:
      return null;
  }
}
