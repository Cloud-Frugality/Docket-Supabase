// Alerts: what an alert may say, who may set one, when the daily summary is due, and the email each person
// gets. Import-free, so the tests run this file.

export const ALERT_PLACES = ["client", "engagement", "folder"] as const;
export const ALERT_RECIPIENTS = ["person", "team", "group"] as const;
/** Files added (uploaded, copied in, restored), changed (a new version, details, name, place, approval) or removed. */
export const ALERT_CHANGES = ["added", "changed", "removed"] as const;
/** Right away (gathered over the few minutes between runs), or one summary a day. */
export const ALERT_TIMINGS = ["now", "daily"] as const;
/** The hour of the day, in the organisation's zone, the daily summary goes out. */
export const DAILY_HOUR = 7;

export type AlertPlace = (typeof ALERT_PLACES)[number];
export type AlertRecipient = (typeof ALERT_RECIPIENTS)[number];
export type AlertChange = (typeof ALERT_CHANGES)[number];
export type AlertTiming = (typeof ALERT_TIMINGS)[number];

/** The most people, teams and groups one save names. */
export const MAX_ALERT_RECIPIENTS = 50;

export interface AlertTarget {
  kind: AlertRecipient;
  id: string;
}

export interface AlertInput {
  placeKind: AlertPlace;
  placeId: string;
  /** Who gets it: one alert each, all with the same changes and timing. */
  recipients: AlertTarget[];
  changes: AlertChange[];
  timing: AlertTiming;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const oneOf = <T extends string>(list: readonly T[], value: unknown): value is T => typeof value === "string" && (list as readonly string[]).includes(value);

/**
 * Alerts as sent to be saved, or why they can't be: `recipients` ([{ kind, id }]) or one `recipientKind` and
 * `recipientId`. Recipients and changes come once each, changes in the usual order.
 */
export function parseAlertInput(payload: Record<string, unknown>): AlertInput | { error: string } {
  if (!oneOf(ALERT_PLACES, payload.placeKind) || typeof payload.placeId !== "string" || !UUID.test(payload.placeId)) {
    return { error: "Pick a client, engagement or folder for the alert." };
  }
  const sentRecipients: unknown[] = Array.isArray(payload.recipients) ? payload.recipients : [{ kind: payload.recipientKind, id: payload.recipientId }];
  const recipients: AlertTarget[] = [];
  for (const raw of sentRecipients) {
    const r = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    if (!oneOf(ALERT_RECIPIENTS, r.kind) || typeof r.id !== "string" || !UUID.test(r.id)) return { error: "Pick a person, team or group to alert." };
    if (!recipients.some((x) => x.kind === r.kind && x.id === r.id)) recipients.push({ kind: r.kind, id: r.id });
  }
  if (recipients.length === 0) return { error: "Pick a person, team or group to alert." };
  if (recipients.length > MAX_ALERT_RECIPIENTS) return { error: `Alert ${MAX_ALERT_RECIPIENTS} people, teams or groups or fewer at once.` };
  const sent = Array.isArray(payload.changes) ? payload.changes : [];
  const changes = ALERT_CHANGES.filter((c) => sent.includes(c));
  if (changes.length === 0) return { error: "Pick at least one kind of change to be alerted about." };
  const timing = payload.timing ?? "now";
  if (!oneOf(ALERT_TIMINGS, timing)) return { error: "timing must be now or daily." };
  return { placeKind: payload.placeKind, placeId: payload.placeId, recipients, changes, timing };
}

export interface AlertRights {
  /** The alert names the caller themselves. */
  self: boolean;
  /** The caller sees the place. */
  seen: boolean;
  /** The caller may change the place (can_edit), or is its team's admin or a global admin. */
  manages: boolean;
}

/**
 * Why the caller may not set or remove this alert, or null when they may. Anyone who sees a place may alert
 * themselves on it; alerting others, or removing an alert on someone else, is for whoever manages the place.
 */
export function alertRefusal(rights: AlertRights): string | null {
  if (!rights.seen) return "Not found.";
  if (rights.self || rights.manages) return null;
  return "Only someone who can change this place can set alerts for other people, teams or groups. You can set one for yourself.";
}

/** The hour in a time zone at an instant, and the instant that day's hour began, as UTC milliseconds. */
function zoneParts(at: Date, timeZone: string): { y: number; m: number; d: number; h: number; offsetMs: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(at)
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)]),
  ) as Record<string, number>;
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour, offsetMs: asUtc - Math.floor(at.getTime() / 1000) * 1000 };
}

/**
 * The teams whose members an alert's manager is told by name: a team's roster is for its own members and global
 * admins, as the Users and Teams page has it, so managing one place opens no other team's. The rest are named and
 * counted only.
 */
export function rosterTeams(teamIds: readonly string[], caller: { globalAdmin: boolean; teamIds: readonly string[] }): string[] {
  return caller.globalAdmin ? [...teamIds] : teamIds.filter((id) => caller.teamIds.includes(id));
}

/**
 * The moment the latest daily summary was due, at or before `now`: today at DAILY_HOUR in the organisation's
 * zone once that hour has come, else yesterday's. Each summary covers the day up to this moment.
 */
export function dailyCut(now: Date, timeZone: string, hour = DAILY_HOUR): Date {
  let zoneName = timeZone;
  let zone: ReturnType<typeof zoneParts>;
  try {
    zone = zoneParts(now, zoneName);
  } catch {
    zoneName = "UTC";
    zone = zoneParts(now, zoneName);
  }
  // The hour on a day counted from today, by the zone's clock on that day: when the clocks change, the
  // day before is not 24 hours back. Asked twice, as the first answer can sit on the other side of the change.
  const hourOn = (daysOn: number) => {
    const wall = Date.UTC(zone.y, zone.m - 1, zone.d + daysOn, hour);
    const first = wall - zoneParts(new Date(wall), zoneName).offsetMs;
    return wall - zoneParts(new Date(first), zoneName).offsetMs;
  };
  const today = hourOn(0);
  return new Date(today <= now.getTime() ? today : hourOn(-1));
}

/** One change a person is told about, as alert_digest gives it. */
export interface DigestRow {
  person: string;
  email: string;
  person_name: string;
  action: string;
  change: string;
  file_name: string;
  actor_name: string;
  happened_at: string;
  place_kind: string;
  place_id: string;
  place_name: string;
  client_name: string;
  record: string;
  record_id: string;
  document_id: string;
}

/** The rows for each person, in the order they came. */
export function byPerson(rows: readonly DigestRow[]): Map<string, DigestRow[]> {
  const people = new Map<string, DigestRow[]>();
  for (const row of rows) {
    const theirs = people.get(row.person);
    if (theirs) theirs.push(row);
    else people.set(row.person, [row]);
  }
  return people;
}

// What happened, as the email says it.
const ACTION_WORDS: Record<string, string> = {
  uploaded: "Added",
  copied: "Copied here",
  restored: "Restored",
  version_added: "New version",
  details_changed: "Details changed",
  renamed: "Renamed",
  moved: "Moved here",
  // Told to the place a file was moved out of.
  moved_away: "Moved away",
  approved: "Approved",
  sent_back: "Sent back",
  checked_in: "Checked in",
  removed: "Deleted",
  deleted: "Deleted for good",
  disposed: "Disposed of",
};

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The link that opens a file in Docket on Windows. */
export const fileLink = (row: Pick<DigestRow, "record" | "document_id" | "record_id">) =>
  `docket://open?record=${encodeURIComponent(row.record)}&id=${encodeURIComponent(row.document_id)}&recordId=${encodeURIComponent(row.record_id)}`;

/**
 * One person's email: the changes grouped by the place their alert is on, each with what happened, who did
 * it and when (in the organisation's zone), and a link that opens the file in Docket.
 */
export function digestEmail(rows: readonly DigestRow[], timing: string, timeZone: string): { subject: string; html: string; text: string } {
  const when = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const places = new Map<string, DigestRow[]>();
  for (const row of rows) {
    const key = `${row.place_kind}:${row.place_id}`;
    const list = places.get(key);
    if (list) list.push(row);
    else places.set(key, [row]);
  }
  const placeName = (row: DigestRow) => (row.place_kind === "client" || !row.client_name || row.client_name === row.place_name ? row.place_name : `${row.client_name}: ${row.place_name}`);
  const count = rows.length === 1 ? "1 change" : `${rows.length} changes`;
  const only = places.size === 1 ? placeName(rows[0]) : `${places.size} places`;
  const subject = timing === "daily" ? `Docket daily summary: ${count} in ${only}` : `Docket: ${count} in ${only}`;

  const textParts: string[] = [];
  const htmlParts: string[] = [];
  for (const list of places.values()) {
    textParts.push(placeName(list[0]));
    htmlParts.push(`<h3 style="font:600 15px Segoe UI,Arial,sans-serif;margin:20px 0 6px">${escapeHtml(placeName(list[0]))}</h3>`);
    htmlParts.push('<table style="border-collapse:collapse;font:13px Segoe UI,Arial,sans-serif;width:100%">');
    for (const row of list) {
      const what = ACTION_WORDS[row.action] ?? row.action;
      const at = when.format(new Date(row.happened_at));
      textParts.push(`  ${what}: ${row.file_name}, by ${row.actor_name}, ${at}`);
      htmlParts.push(
        `<tr><td style="padding:6px 8px;border-bottom:1px solid #e5e5e5;white-space:nowrap;color:#555">${escapeHtml(what)}</td>` +
          `<td style="padding:6px 8px;border-bottom:1px solid #e5e5e5"><a href="${escapeHtml(fileLink(row))}" style="color:#0f548c">${escapeHtml(row.file_name)}</a></td>` +
          `<td style="padding:6px 8px;border-bottom:1px solid #e5e5e5;color:#555">${escapeHtml(row.actor_name)}</td>` +
          `<td style="padding:6px 8px;border-bottom:1px solid #e5e5e5;color:#555;white-space:nowrap">${escapeHtml(at)}</td></tr>`,
      );
    }
    htmlParts.push("</table>");
    textParts.push("");
  }
  const footer = "You get this because an alert is set on these places in Docket. Open Docket and right-click the place, then Alerts, to change or stop it.";
  const html =
    `<div style="font:13px Segoe UI,Arial,sans-serif;color:#111">` +
    `<p>${timing === "daily" ? "Here is what changed in the last day." : "Here is what just changed."} A file's name opens it in Docket.</p>` +
    htmlParts.join("") +
    `<p style="color:#777;font-size:12px;margin-top:24px">${escapeHtml(footer)}</p></div>`;
  return { subject, html, text: `${textParts.join("\n")}\n${footer}\n` };
}
