// Check out: someone says they are editing a file, so nobody else adds a
// version over their work. No database here, so the tests run this file.

/** How long a check-out holds before it lapses on its own. */
export const CHECKOUT_HOURS = 8;
/** The longest note a check-out takes. */
export const MAX_CHECKOUT_NOTE = 1000;

/** A file's check-out row, as stored. */
export interface Checkout {
  by: string;
  byName: string;
  /** When it was checked out, as an ISO instant. */
  at: string;
}

/** The moment before which a check-out has lapsed. */
export function checkoutCutoff(now: Date): string {
  return new Date(now.getTime() - CHECKOUT_HOURS * 60 * 60 * 1000).toISOString();
}

/** The check-out if it still holds, else null: one older than eight hours counts as none. */
export function liveCheckout(row: Checkout | null, now: Date): Checkout | null {
  if (!row) return null;
  const at = Date.parse(row.at);
  return Number.isFinite(at) && at > Date.parse(checkoutCutoff(now)) ? row : null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A moment as the organisation prints it: its date format (one of
 * DATE_FORMATS) in its time zone, then the time on a 24-hour clock.
 */
export function printDateTime(iso: string, timeZone: string, dateFormat: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const [year, month, day] = [get("year"), get("month"), get("day")];
  const date = dateFormat
    .replace("yyyy", year)
    .replace("MMM", MONTHS[Number(month) - 1] ?? month)
    .replace("MM", month)
    .replace("dd", day);
  return `${date} ${get("hour")}:${get("minute")}`;
}

/** What stops anyone but the holder adding a version or checking it out. */
export function checkedOutMessage(checkout: Checkout, timeZone: string, dateFormat: string): string {
  return `${checkout.byName} is editing this file (since ${printDateTime(checkout.at, timeZone, dateFormat)}).`;
}

/**
 * Why the caller can't check this file out or add a version, or null: only
 * the holder of a live check-out may. The holder checking it out again just
 * starts the eight hours again.
 */
export function checkOutRefusal(callerId: string, live: Checkout | null, timeZone: string, dateFormat: string): string | null {
  return live && live.by !== callerId ? checkedOutMessage(live, timeZone, dateFormat) : null;
}

/**
 * Why the caller can't check this file in, or null. The holder may, and so
 * may the file's team admins and global admins, to clear one left behind.
 */
export function checkInRefusal(
  input: { callerId: string; globalAdmin: boolean; teamAdmin: boolean },
  live: Checkout,
  timeZone: string,
  dateFormat: string,
): string | null {
  if (live.by === input.callerId || input.globalAdmin || input.teamAdmin) return null;
  return `${checkedOutMessage(live, timeZone, dateFormat)} Only they or an admin of its team can check it in.`;
}

/** A check-out's note, trimmed, or the reason it is refused. Empty is none. */
export function parseCheckoutNote(raw: unknown): { value: string | null } | { error: string } {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== "string") return { error: "The note must be text." };
  const note = raw.trim();
  if (note.length > MAX_CHECKOUT_NOTE) return { error: `The note must be ${MAX_CHECKOUT_NOTE} characters or fewer.` };
  return { value: note || null };
}

/** The two marks the list gives a file about its check-out. */
export function checkoutMarks(callerId: string, live: Checkout | null): { checkedOutBy: string | null; checkedOutByMe: boolean } {
  return { checkedOutBy: live?.byName ?? null, checkedOutByMe: live?.by === callerId };
}

/**
 * Why the caller can't check a file out, by their access role, or null. It is for whoever can add a
 * version, which goes through the file's client or engagement: write on it, and at Own one that is
 * theirs (a client they created, an engagement of a team of theirs).
 */
export function checkOutRightRefusal(recordWriteLevel: number, recordIsTheirs: boolean): string | null {
  return recordWriteLevel >= 2 || (recordWriteLevel > 0 && recordIsTheirs)
    ? null
    : "Only someone who can add a version to this file can check it out.";
}
