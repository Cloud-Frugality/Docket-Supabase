// What a file may be renamed to. Kept apart so it can be tested without a database.

const BAD = /[\\/:*?"<>|]/;

/** The ending, lower case and with its dot, or "" for none. */
function endingOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

/** null when `next` is a name the file may take, else why not. */
export function renameRefusal(current: string, next: string): string | null {
  if (!next) return "A file name is required.";
  if (next.length > 255) return "That file name is too long.";
  if (BAD.test(next) || [...next].some((c) => c.charCodeAt(0) < 32)) {
    return 'That file name has a character that cannot be used (\\ / : * ? " < > |).';
  }
  if (/[. ]$/.test(next)) return "A file name can't end with a dot or a space.";
  // The kind of file is read from its ending and it is stored as that kind, so the ending stays.
  if (endingOf(next) !== endingOf(current)) return `A file keeps its type when it is renamed, so the name must still end in ${endingOf(current) || "no ending"}.`;
  if (next.slice(0, next.length - endingOf(next).length).trim() === "") return "A file name is required.";
  return null;
}
