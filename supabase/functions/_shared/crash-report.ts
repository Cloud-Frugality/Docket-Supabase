// A crash the app sends, checked and split into what the crash list shows.
// No database here, so the tests run this file.

export const MAX_CRASH_MESSAGE = 1000;
export const MAX_CRASH_STACK = 4000;

export interface CrashReport {
  errorType: string;
  message: string;
  stack: string;
  appVersion: string;
  windowsVersion: string;
}

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/**
 * What a crash report carries, or why it is refused. The app may send the
 * error's type and the versions on their own; older copies send the message
 * as "Type: message" and the versions in a user agent of
 * "Docket for Windows <version>; <Windows>", which are read apart here.
 */
export function parseCrash(payload: Record<string, unknown>): { value: CrashReport } | { error: string } {
  let message = text(payload.message);
  if (!message) return { error: "message is required." };
  let errorType = text(payload.type);
  if (!errorType) {
    const typed = /^([A-Za-z_][\w.`]*): ([\s\S]*)$/.exec(message);
    if (typed) [errorType, message] = [typed[1], typed[2].trim()];
  }
  const agent = /^Docket for Windows ([^;]+); (.+)$/.exec(text(payload.userAgent));
  return {
    value: {
      errorType: errorType.slice(0, 200),
      message: message.slice(0, MAX_CRASH_MESSAGE),
      stack: text(payload.stack).slice(0, MAX_CRASH_STACK),
      appVersion: (text(payload.appVersion) || agent?.[1]?.trim() || "").slice(0, 100),
      windowsVersion: (text(payload.windowsVersion) || agent?.[2]?.trim() || "").slice(0, 200),
    },
  };
}
