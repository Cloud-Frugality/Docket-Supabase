// Docket for assistants: the rules that decide whether an app such as Claude or Copilot may act for someone.
// Supabase Auth's OAuth server issues the tokens, always at aal1, so the MFA proof is Docket's own ledger
// (assistant_approvals): an approval made through connection_administration, which needs aal2. A token is
// taken only when its session is bound to one of those. Import-free, so the tests run this file.

/** The organisation's switch: no assistant gets in when off. */
export const ASSISTANT_SETTINGS = ["off", "on"] as const;
export type AssistantSetting = (typeof ASSISTANT_SETTINGS)[number];

/** The switch as stored; anything but on is off. */
export function assistantSetting(value: unknown): AssistantSetting {
  return value === "on" ? "on" : "off";
}

/**
 * What assistants may do once on, each ticked on its own. None of them deletes, archives, approves, or changes
 * access, settings or people, whatever is ticked: there are no tools for those. people.see and audit.read only read.
 */
export const ASSISTANT_ABILITIES = [
  "files.find",
  "files.read",
  "files.upload",
  "files.details",
  "files.organise",
  "places.see",
  "places.folders",
  "places.records",
  "places.edit",
  "boards.see",
  "boards.comment",
  "boards.cards",
  "boards.create",
  "boards.manage",
  "people.see",
  "audit.read",
] as const;
export type AssistantAbility = (typeof ASSISTANT_ABILITIES)[number];

export const isAssistantAbility = (value: unknown): value is AssistantAbility => (ASSISTANT_ABILITIES as readonly unknown[]).includes(value);

/** The abilities as stored, the known ones only, once each and in the list's order. */
export function storedAbilities(raw: unknown): AssistantAbility[] {
  const kept = Array.isArray(raw) ? raw : [];
  return ASSISTANT_ABILITIES.filter((ability) => kept.includes(ability));
}

/** The abilities as sent to be saved: a list of the keys above. One Docket doesn't know is refused, not dropped. */
export function parseAbilities(raw: unknown, field = "assistantAbilities"): { ok: true; abilities: AssistantAbility[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: `${field} must be a list.` };
  const unknown = raw.filter((ability) => !isAssistantAbility(ability));
  if (unknown.length > 0) {
    const named = unknown.slice(0, 3).map((ability) => (typeof ability === "string" ? `"${ability.slice(0, 40)}"` : "a value that isn't text")).join(", ");
    return { ok: false, error: `${named} ${unknown.length === 1 ? "is not an ability" : "are not abilities"} Docket knows. Use: ${ASSISTANT_ABILITIES.join(", ")}.` };
  }
  return { ok: true, abilities: storedAbilities(raw) };
}

export const NOT_A_WEB_PAGE = "That app's return address isn't a web page.";
export const REQUEST_GONE = "This request has run out. Start connecting again from the app.";

/** The longest app name kept, shown or written to the log. */
export const APP_NAME_LIMIT = 100;

/**
 * An app's name as it registered itself, made fit to show and log: anyone can register an app and call it
 * anything, so line breaks, hidden characters and quotation marks become a space (they could fake lines in the
 * log or close the quotes it is shown in), and a long one is cut, never through a character made of two.
 */
export function appName(raw: unknown): string {
  const plain = String(raw ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s"\u201C\u201D\u201E\u201F]+/gu, " ")
    .trim();
  if (plain.length === 0) return "An app";
  const chars = Array.from(plain);
  return chars.length <= APP_NAME_LIMIT ? plain : chars.slice(0, APP_NAME_LIMIT - 1).join("").trimEnd() + "\u2026";
}

/** A session must start within this long after the approval it is bound to. */
export const APPROVAL_WINDOW_MINUTES = 15;
/** A connection lasts this long from its approval, then the app has to ask again. */
/** Docket's sessions end 14 days after sign-in (caller_gate), so a connection's does too. */
export const CONNECTION_DAYS = 14;

/**
 * Whether a session could have come from an approval: made no earlier than the approval and no more than
 * 15 minutes after it. The database binds a session only to the approval of the request it came from; this
 * checks it was a fresh one too.
 */
export function withinApprovalWindow(approvedAt: string, sessionCreatedAt: string): boolean {
  const approved = Date.parse(approvedAt);
  const created = Date.parse(sessionCreatedAt);
  if (Number.isNaN(approved) || Number.isNaN(created)) return false;
  return approved <= created && created - approved <= APPROVAL_WINDOW_MINUTES * 60_000;
}

/** Whether a connection approved then has run its 14 days. An unreadable time counts as run out. */
export function connectionExpired(approvedAt: string, now: Date): boolean {
  const approved = Date.parse(approvedAt);
  return Number.isNaN(approved) || now.getTime() >= approved + CONNECTION_DAYS * 86_400_000;
}

/**
 * Whether a token's claims are an OAuth app's: it names the app (client_id) and was signed in to through
 * the OAuth server. The app's own tokens have neither and are refused here, as OAuth tokens are everywhere else.
 */
export function isAssistantToken(claims: unknown): claims is { sub: string; client_id: string; session_id: string } {
  if (!claims || typeof claims !== "object") return false;
  const c = claims as Record<string, unknown>;
  if (typeof c.sub !== "string" || !c.sub) return false;
  if (typeof c.client_id !== "string" || !c.client_id) return false;
  if (typeof c.session_id !== "string" || !c.session_id) return false;
  const amr = Array.isArray(c.amr) ? c.amr : [];
  return amr.some((entry) => {
    const method = entry && typeof entry === "object" ? (entry as Record<string, unknown>).method : entry;
    return typeof method === "string" && method.startsWith("oauth_provider");
  });
}

export const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{1,128}$/;

export function isAuthorizationId(value: unknown): value is string {
  return typeof value === "string" && AUTHORIZATION_ID.test(value);
}

/** Where the consent link sends the browser: the Windows app, which asks the person. Null for a bad id. */
export function consentLocation(authorizationId: string | null): string | null {
  return isAuthorizationId(authorizationId) ? `docket://consent?authorization_id=${authorizationId}` : null;
}

/**
 * Whether an app's return address is a web page the browser may be sent to: https anywhere, or http on
 * this computer only. Anyone can register an app with any address, and the Windows app opens it.
 */
export function isWebAddress(uri: unknown): boolean {
  if (typeof uri !== "string") return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return url.hostname !== "";
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

/** The host of an address, for the person to recognise the app by; "" when it has none. */
export function redirectHost(uri: unknown): string {
  if (typeof uri !== "string") return "";
  try {
    return new URL(uri).host;
  } catch {
    return "";
  }
}

/** The first of an app's return addresses, stored as a list or as one string with commas or spaces. */
export function firstRedirectUri(raw: unknown): string {
  const all = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,]+/) : [];
  const first = all.find((uri) => typeof uri === "string" && uri.trim() !== "");
  return typeof first === "string" ? first.trim() : "";
}

/** The addresses the MCP server is known by, from the project's own. */
export function mcpAddresses(supabaseUrl: string) {
  const base = supabaseUrl.replace(/\/+$/, "");
  const resource = `${base}/functions/v1/mcp`;
  return {
    resource,
    metadata: `${resource}/.well-known/oauth-protected-resource`,
    authorizationServer: `${base}/auth/v1`,
  };
}
