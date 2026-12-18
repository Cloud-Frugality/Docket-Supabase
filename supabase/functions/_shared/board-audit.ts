// What the audit log says about a change to a card or a board: which parts changed, in a few words.
// No database here, so the tests run this file.

type Raw = Record<string, unknown>;
const asRow = (value: unknown): Raw => (value && typeof value === "object" && !Array.isArray(value) ? value as Raw : {});
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((item) => b.includes(item));
/** Answers compared by what they hold, whatever order their keys are in. */
const sameAnswers = (a: unknown, b: unknown) => {
  const [x, y] = [asRow(a), asRow(b)];
  const keys = new Set([...Object.keys(x), ...Object.keys(y)]);
  return [...keys].every((key) => (x[key] ?? "") === (y[key] ?? ""));
};

/** A card as it is stored, as far as an edit can change it. */
export interface StoredCard {
  title: string;
  description: string;
  dueDate: string | null;
  labelIds: readonly string[];
  custom: unknown;
  status: string;
  priority: string;
}

/**
 * The parts of a card an edit really changed, for the line's detail: "title (was "Old")", "description",
 * "due date", "labels", "fields", "status (was not_started)", "priority (was medium)". What was sent but is the
 * same as before is not a change.
 */
export function editedParts(
  stored: StoredCard,
  sent: { title?: string; description?: string; dueDate?: string | null; labelIds?: readonly string[]; custom?: unknown; status?: string; priority?: string },
): string[] {
  const parts: string[] = [];
  if (sent.title !== undefined && sent.title !== stored.title) parts.push(`title (was "${stored.title}")`);
  if (sent.description !== undefined && sent.description !== stored.description) parts.push("description");
  if (sent.dueDate !== undefined && sent.dueDate !== stored.dueDate) parts.push("due date");
  if (sent.labelIds !== undefined && !sameSet(sent.labelIds, stored.labelIds)) parts.push("labels");
  if (sent.custom !== undefined && !sameAnswers(sent.custom, stored.custom)) parts.push("fields");
  if (sent.status !== undefined && sent.status !== stored.status) parts.push(`status (was ${stored.status})`);
  if (sent.priority !== undefined && sent.priority !== stored.priority) parts.push(`priority (was ${stored.priority})`);
  return parts;
}

/** Who a whole-list save added and removed. */
export function listChange(before: readonly string[], after: readonly string[]): { added: string[]; removed: string[] } {
  return { added: after.filter((id) => !before.includes(id)), removed: before.filter((id) => !after.includes(id)) };
}

/** A list change in words, "Added: A, B. Removed: C.", or null when nothing changed. */
export function listChangeText(change: { added: readonly string[]; removed: readonly string[] }, nameOf: (id: string) => string): string | null {
  const names = (ids: readonly string[]) => ids.map(nameOf).sort((a, b) => a.localeCompare(b)).join(", ");
  const parts = [
    change.added.length ? `Added: ${names(change.added)}.` : "",
    change.removed.length ? `Removed: ${names(change.removed)}.` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

/**
 * The people who stay on a card and whose part in it a save changed, by id with the new role. Someone the
 * save gives no role keeps theirs, and someone new to the card is an addition, not a change.
 */
export function roleChanges(before: Readonly<Record<string, string>>, sent: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(sent).filter(([id, role]) => before[id] !== undefined && before[id] !== role));
}

/** Changed roles in words, "Role changed: Asha to accountable, Zane to informed.", or null when none did. */
export function roleChangeText(changes: Readonly<Record<string, string>>, nameOf: (id: string) => string): string | null {
  const said = Object.entries(changes).map(([id, role]) => `${nameOf(id)} to ${role}`).sort((a, b) => a.localeCompare(b));
  return said.length ? `Role changed: ${said.join(", ")}.` : null;
}

/** A checklist item as it is stored, as far as a change can touch it. */
export interface StoredCheck {
  text: string;
  done: boolean;
  assigneeId?: string | null;
  dueDate?: string | null;
}

/**
 * What a change to a checklist item did, or null when it changed nothing: 'Ticked "Book the room"',
 * '"Book the room": assigned to Ana, due 2026-12-20', '"Book the room": no longer assigned, no due date'.
 * `assigneeName` is whoever it is being given to.
 */
export function checkChangeText(
  before: StoredCheck,
  change: { text?: string; done?: boolean; assigneeId?: string | null; dueDate?: string | null },
  assigneeName = "Unknown",
): string | null {
  const parts: string[] = [];
  const text = change.text ?? before.text;
  if (change.text !== undefined && change.text !== before.text) parts.push(`Renamed "${before.text}" to "${change.text}"`);
  if (change.done !== undefined && change.done !== before.done) parts.push(`${change.done ? "Ticked" : "Unticked"} "${text}"`);
  const set: string[] = [];
  if (change.assigneeId !== undefined && change.assigneeId !== (before.assigneeId ?? null)) {
    set.push(change.assigneeId ? `assigned to ${assigneeName}` : "no longer assigned");
  }
  if (change.dueDate !== undefined && change.dueDate !== (before.dueDate ?? null)) {
    set.push(change.dueDate ? `due ${change.dueDate}` : "no due date");
  }
  if (set.length) parts.push(`"${text}": ${set.join(", ")}`);
  return parts.length ? parts.join(". ") : null;
}

/** A new checklist item in words: 'Added "Book the room"', and who it is for and when it is due if it says. */
export function checkAddedText(text: string, assigneeName: string | null, dueDate: string | null): string {
  const set = [assigneeName ? `assigned to ${assigneeName}` : "", dueDate ? `due ${dueDate}` : ""].filter(Boolean);
  return `Added "${text}"${set.length ? `: ${set.join(", ")}` : ""}`;
}

/** An edited comment in words, never what it says: "Comment edited", "Reply edited; mentions changed". */
export function commentEditedText(reply: boolean, mentionsChanged: boolean): string {
  return `${reply ? "Reply" : "Comment"} edited${mentionsChanged ? "; mentions changed" : ""}`;
}

/** A deleted comment in words: whose it was, and how many replies went with it. */
export function commentDeletedText(own: boolean, replies: number): string {
  const whose = own ? "Their own comment" : "Someone else's comment";
  return replies > 0 ? `${whose}, with ${replies} ${replies === 1 ? "reply" : "replies"}` : whose;
}

/** Who a board's list names, counted: "2 people, 1 team, 0 groups; 1 can edit, 1 can comment". Can comment counts the ones who can't edit. */
export function accessCounts(entries: readonly { kind: string; canEdit: boolean; canComment?: boolean }[]): string {
  const count = (kind: string) => entries.filter((entry) => entry.kind === kind).length;
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const people = count("person");
  const edit = entries.filter((entry) => entry.canEdit).length;
  const comment = entries.filter((entry) => entry.canComment && !entry.canEdit).length;
  return `${people} ${people === 1 ? "person" : "people"}, ${plural(count("team"), "team")}, ${plural(count("group"), "group")}; ${edit} can edit, ${comment} can comment`;
}

/** Names as a sentence lists them: "Ann", "Ann and Ben", "Ann, Ben and Cy". */
const named = (names: readonly string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

/**
 * A new card in words: 'In "To Do", for Ann Lee and Ben Okafor, 3 checklist items, 1 file', or null when
 * there is nothing to say. `people` is who was put on it, by name. Files are counted, never named. A copy
 * starts with the number of the card it was made from, and its ID when given: 'Copy of card 12 (C-7KQ4M9XA), in "To Do"'.
 */
export function cardCreatedText(column: string | null, checkItems: number, files: number, people: readonly string[] = [], copyOf: number | null = null, copyCode: string | null = null): string | null {
  const sorted = [...people].sort((a, b) => a.localeCompare(b));
  const parts = [
    copyOf === null ? "" : `Copy of card ${copyOf}${copyCode ? ` (${copyCode})` : ""}`,
    column ? `${copyOf === null ? "In" : "in"} "${column}"` : "",
    sorted.length ? `for ${named(sorted)}` : "",
    checkItems > 0 ? `${checkItems} checklist ${checkItems === 1 ? "item" : "items"}` : "",
    files > 0 ? `${files} ${files === 1 ? "file" : "files"}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}
