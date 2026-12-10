// The organisation's calendar day, in its time zone (organisations.time_zone).
// Using the UTC clock made dates wrong just after midnight. public.app_today()
// in the database reads the same setting. Import-free so the tests run this
// exact file.

/** The zone before anyone sets one. */
export const APP_TIME_ZONE = "Africa/Johannesburg";

/** Today in the given zone, as yyyy-mm-dd. */
export function appToday(now: Date = new Date(), timeZone: string = APP_TIME_ZONE): string {
  // en-CA formats as yyyy-mm-dd; the parts are read rather than trusting that.
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** Whether a name is a time zone, as a reader's PC sends its own (Africa/Johannesburg, UTC). */
export function isTimeZone(name: string): boolean {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The day before appToday, as yyyy-mm-dd. */
export function appYesterday(now: Date = new Date(), timeZone: string = APP_TIME_ZONE): string {
  const today = Date.parse(`${appToday(now, timeZone)}T00:00:00Z`);
  return new Date(today - 86_400_000).toISOString().slice(0, 10);
}

/** The moment a calendar day (yyyy-mm-dd) begins in the given zone, as a UTC instant. */
export function zoneDayStart(day: string, timeZone: string = APP_TIME_ZONE): string {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  // How far the zone's clock is ahead of UTC at one moment.
  const ahead = (at: number) => {
    const parts = format.formatToParts(new Date(at));
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - at;
  };
  const midnight = Date.parse(`${day}T00:00:00Z`);
  // Asked twice: the first answer can sit on the other side of a clock change.
  return new Date(midnight - ahead(midnight - ahead(midnight))).toISOString();
}
