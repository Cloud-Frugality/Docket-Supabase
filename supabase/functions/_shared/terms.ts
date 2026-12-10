// The organisation's own words for a client, an engagement and a folder. Pure, so the
// tests run this file. Mirrored for the screens in the Windows app.

export const TERM_KEYS = ["client", "clients", "engagement", "engagements", "folder", "folders"] as const;
export type TermKey = (typeof TERM_KEYS)[number];
export type Terms = Record<TermKey, string>;

export const DEFAULT_TERMS: Terms = {
  client: "Client",
  clients: "Clients",
  engagement: "Project",
  engagements: "Projects",
  folder: "Folder",
  folders: "Folders",
};

export const MAX_TERM = 30;

/** A word to save, or why it can't be: letters and single spaces, kept as typed. */
export function cleanTerm(value: unknown): { value: string } | { error: string } {
  const term = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!term) return { error: "Each word needs at least one letter." };
  if (term.length > MAX_TERM) return { error: `Each word must be ${MAX_TERM} characters or fewer.` };
  if (!/^\p{L}[\p{L} ]*$/u.test(term)) return { error: "Words can only hold letters and spaces." };
  return { value: term };
}

/**
 * The icons an organisation may pick for its three levels: codes in Windows' Segoe Fluent Icons font, which the
 * app draws them from. The app keeps the same list, in this order.
 */
export const LEVEL_ICONS = [
  "E77B", "E716", "E731", "EC07", "E825", "E80F", "E909", "E7BE", "E8D4", "E82D",
  "E8F1", "E7C1", "E821", "F158", "E74C", "E8A5", "E9D5", "E8EF", "E719", "E81E",
  "E707", "EA86", "E9F9", "F0E3", "EB95", "E8D7", "E8EC", "E7EE", "E8B8", "E913",
  "E8B7", "E838", "E8D5", "EC50", "E7B8", "E8FD", "E80A", "E787", "F003", "E95E",
  "EB3C", "E7F4", "E8B9",
] as const;

export const LEVEL_ICON_KEYS = ["client", "engagement", "folder"] as const;

/** An icon to keep, or null when it isn't one of the list. */
export function cleanLevelIcon(value: unknown): string | null {
  return typeof value === "string" && (LEVEL_ICONS as readonly string[]).includes(value.toUpperCase()) ? value.toUpperCase() : null;
}
