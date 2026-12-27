// Reads the MFA level (aal) claim from a JWT. Only call this on a token that's
// already been validated (assertAuthorizedCaller calls getUser first); it just
// decodes the payload. Import-free so the tests run this exact file.

/** The `aal` claim from a JWT's payload, or "aal1" if absent/unreadable. */
export function readAal(token: string): string {
  try {
    const payload = token.split(".")[1];
    if (!payload) return "aal1";
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const claims = JSON.parse(atob(padded)) as { aal?: unknown };
    return typeof claims.aal === "string" ? claims.aal : "aal1";
  } catch {
    // Fail closed: an unreadable token counts as the lowest level, so it's
    // rejected rather than waved through.
    return "aal1";
  }
}

/** The session a token belongs to (its session_id claim), or "" when it names none. */
export function readSessionId(token: string): string {
  try {
    const payload = token.split(".")[1] ?? "";
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const claims = JSON.parse(atob(padded)) as { session_id?: unknown };
    return typeof claims.session_id === "string" ? claims.session_id : "";
  } catch {
    return "";
  }
}

/**
 * Whether a profile's status lets its owner in. Anything but active is out: a
 * disabled person, and a token whose profile has gone.
 */
export function isActiveStatus(status: unknown): boolean {
  return status === "active";
}

/** True when the token has completed MFA (reached AAL2). */
export function isAal2(token: string): boolean {
  return readAal(token) === "aal2";
}

/** Docket has switched the organisation off (caller_gate's suspended): every caller is refused, with this. */
export const SUSPENDED = { error: "Docket is switched off for your organisation. Contact Docket to switch it on again.", code: "organisation_suspended" };
