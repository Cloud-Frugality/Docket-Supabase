// A person's working details: phone, country, approval delegate and
// signing authority. Only imports import-free modules so
// the tests run this file. The caller checks that the ids it's given exist.
import { isCountryCode, isUuid } from "./validation.ts";

const E164_RE = /^\+[1-9][0-9]{7,14}$/;
export const MAX_SIGNING_LIMIT = 1_000_000_000_000;

export interface PersonDetails {
  phone: string;
  country_code: string;
  delegate_id: string | null;
}

/**
 * The details any Users write may change (people can set their own). Only
 * the keys in the payload change. `personId` is who's being changed, so they
 * can't be their own delegate.
 */
export function normalizePersonDetails(
  payload: Record<string, unknown>,
  personId: string | null,
): { value: Partial<PersonDetails> } | { error: string } {
  const text = (key: string) => (typeof payload[key] === "string" ? (payload[key] as string).trim() : "");
  const id = (key: string): string | null | false => {
    const v = payload[key];
    if (v === null || v === "" || v === undefined) return null;
    // Lower case, as ids come from the database, so it compares with them.
    return isUuid(v) ? v.trim().toLowerCase() : false;
  };
  const value: Partial<PersonDetails> = {};
  if ("phone" in payload) {
    const phone = text("phone");
    if (phone && !E164_RE.test(phone)) return { error: "The phone number is not a valid international number." };
    value.phone = phone;
  }
  if ("countryCode" in payload) {
    const country = text("countryCode").toUpperCase();
    if (country && !isCountryCode(country)) return { error: "countryCode must be two letters." };
    value.country_code = country;
  }
  if ("delegateId" in payload) {
    const delegate = id("delegateId");
    if (delegate === false) return { error: "Invalid delegate." };
    if (delegate && delegate === personId) return { error: "A person cannot be their own delegate." };
    value.delegate_id = delegate;
  }
  return { value };
}

/**
 * Whether a save changes somebody else's approval delegate. A delegate decides
 * approvals in that person's place, so naming one for another person needs the
 * account grant, as signing authority does. Anyone may change their own, and
 * sending back the delegate a person already has changes nothing.
 */
export function changesOthersDelegate(input: {
  callerId: string;
  personId: string | null;
  current: string | null;
  next: string | null;
}): boolean {
  return input.personId !== input.callerId && input.next !== input.current;
}

/** Signing authority, for the keys in the payload. Only someone with Users &
 *  Access Roles write sends these. No signing means no limit. */
export function normalizeSigning(
  payload: Record<string, unknown>,
): { value: { can_sign?: boolean; signing_limit?: number | null } } | { error: string } {
  const value: { can_sign?: boolean; signing_limit?: number | null } = {};
  if ("canSign" in payload) value.can_sign = payload.canSign === true;
  if ("signingLimit" in payload) {
    const raw = payload.signingLimit;
    if (raw === null || raw === "" || raw === undefined) value.signing_limit = null;
    else {
      const n = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(n) || n <= 0 || n > MAX_SIGNING_LIMIT) {
        return { error: "The signing limit must be a positive amount, or blank for no limit." };
      }
      value.signing_limit = Math.round(n * 100) / 100;
    }
  }
  if (value.can_sign === false) value.signing_limit = null;
  return { value };
}

/**
 * What to answer when the login service will not send an invitation, or null
 * when the failure is not the caller's to fix: it spaces out emails to one
 * address, and it has the last word on what an email address is.
 */
export function inviteRefusal(error: { status?: unknown; message?: unknown }): { status: number; error: string } | null {
  const message = String(error.message ?? "");
  if (error.status === 429 || /seconds|rate limit/i.test(message)) {
    return { status: 429, error: "An invitation was sent a moment ago. Wait a minute and try again." };
  }
  if (error.status === 400 || /invalid.*(email|format)|validate email/i.test(message)) {
    return { status: 400, error: "That email address was not accepted. Check it and try again." };
  }
  return null;
}

/** Whether the payload touches signing authority (which needs the account
 *  grant). */
export function touchesSigning(payload: Record<string, unknown>): boolean {
  return "canSign" in payload || "signingLimit" in payload;
}

/**
 * A person's access roles, Access Expires date and last sign-in, for the
 * people list: only someone with Users & Access Roles read is sent them, as
 * the person panel and the save already assume. Others get empty ones.
 */
export function accountDetails(
  accountReadLevel: number,
  details: { roleIds: string[]; expiresAt: string | null; lastSignInAtUtc: string | null },
): { roleIds: string[]; expiresAt: string | null; lastSignInAtUtc: string | null } {
  return accountReadLevel > 0 ? details : { roleIds: [], expiresAt: null, lastSignInAtUtc: null };
}
