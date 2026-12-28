// Server-side RBAC. Every business function calls requirePermission right
// after assertAuthorizedCaller; the functions are the security boundary, so
// this is what makes access roles real.
//
// Each enabled role grants a level per entity and action (0 None, 1 Own,
// 2 All), and a user's level is the max across their roles. The level comes
// back with the verdict so a function can scope its records. Own means:
// clients you created, engagements a team of yours owns, files you uploaded.
//
// Import-free apart from the structural ServiceClient type, so the tests run
// this file.

import type { ServiceClient } from "./service-client.ts";

export type AccessAction = "read" | "write" | "delete";

/** The rungs a permission cell can hold (0 = none). */
export const LEVEL_OWN = 1;
export const LEVEL_ALL = 2;

const LEVEL_COLUMN = {
  read: "read_level",
  write: "write_level",
  delete: "delete_level",
} as const;

// How a denial reads to the user, per action.
const ACTION_VERB: Record<AccessAction, string> = {
  read: "view",
  write: "make changes to",
  delete: "delete from",
};

export interface PermissionRow {
  read_level: number;
  write_level: number;
  delete_level: number;
}

/** The effective level for one action across every enabled role the user
 *  holds: the max. */
export function maxLevel(rows: PermissionRow[], action: AccessAction): number {
  let max = 0;
  for (const row of rows) {
    const value = row?.[LEVEL_COLUMN[action]];
    const level = typeof value === "number" ? value : 0;
    if (level > max) max = level;
  }
  return max;
}

/**
 * The level comes back with the verdict because Own and All both answer "may
 * you?" but differ on "which ones?". Gate on `.ok`, scope on `.level`.
 */
export type PermissionResult =
  | { ok: true; level: number }
  | { ok: false; status: 403; error: string };

/**
 * Whether a record is the caller's own.
 *
 * The owner wins, because ownership transfers when work is reassigned and
 * creation doesn't. The creator is the fallback when nobody owns it, because
 * owner fields are optional and a record shouldn't vanish from its creator's
 * view just because they forgot to set one.
 *
 * `ownerUserId` is the owner's profile id, which is their login id.
 */
export function isOwnRecord(
  ownerUserId: string | null,
  createdBy: string | null,
  callerId: string,
): boolean {
  if (ownerUserId) return ownerUserId === callerId;
  return !!createdBy && createdBy === callerId;
}

/** What every request asks about its caller, read in one round trip (the
 *  `caller_context` SQL function): their level on each entity, their teams,
 *  the organisation's settings and what they are added to or shared. */
export interface CallerContext {
  globalAdmin: boolean;
  teams: { teamId: string; role: string }[];
  levels: Record<string, PermissionRow>;
  organisation: Record<string, unknown> | null;
  /** The clients, engagements, folders and files the caller is added to, and the ones shared with them that have not run out. */
  reachIds: string[];
}

/**
 * How long a caller's context is kept by this instance of the function, at most. A kept one is also used only
 * while the caller's rights version (`caller_gate`'s `rights`, read at the start of every request) is still the
 * one it was read under: anything that changes what `caller_context` says about someone moves their version on,
 * so a role, team or share taken away in another instance is seen at that instance's next request. The few
 * seconds still bound what no version tracks (an access that runs out by its date), and cover the several
 * checks one request makes and the burst of reads the app sends as a window is drawn.
 */
export const CONTEXT_SECONDS = 5;
const contexts = new Map<string, { until: number; rights: number; context: CallerContext }>();
// Counts the forgets, so a read that started before one can't put its older answer back after it.
let generation = 0;
// The highest rights version each caller's gate has shown this instance. Versions only rise, so keeping the
// highest means a gate answer that arrives late can't bring back an older one.
const rightsSeen = new Map<string, number>();

/**
 * Notes the rights version the gate read for a caller (`caller_gate`'s `rights`). Called by the gate on every
 * request. A database without versions sends none, and then nothing is kept for that caller.
 */
export function noteRights(callerId: string, rights: unknown): void {
  if (typeof rights !== "number" || !Number.isFinite(rights)) {
    rightsSeen.delete(callerId);
    return;
  }
  rightsSeen.set(callerId, Math.max(rights, rightsSeen.get(callerId) ?? rights));
}

/** Forgets every kept context, so the next read asks the database: before a change, and in the tests. */
export function forgetCallerContexts(): void {
  contexts.clear();
  generation++;
}

/**
 * The caller's context, kept for a few seconds while their rights version holds. Null when it can't be read; the callers fail closed.
 * `fresh` asks the database whatever is kept: every request that changes something passes it (or forgets
 * first), so someone just demoted can't use the old rights to give themselves lasting ones.
 */
export async function callerContext(serviceClient: Pick<ServiceClient, "rpc">, callerId: string, fresh = false): Promise<CallerContext | null> {
  if (fresh) forgetCallerContexts();
  // Taken before the read, so the version kept with the answer is never newer than what it read.
  const rights = rightsSeen.get(callerId);
  const kept = contexts.get(callerId);
  if (kept && kept.until > Date.now() && kept.rights === rights) return kept.context;
  const asked = generation;
  const { data, error } = await serviceClient.rpc("caller_context", { p_user: callerId });
  if (error || !data || typeof data !== "object") {
    // Visible in function logs; the caller just sees a denial (fail closed).
    if (error) console.error("caller_context failed:", error.message ?? error);
    return null;
  }
  const raw = data as Record<string, unknown>;
  const levels: Record<string, PermissionRow> = {};
  for (const [entity, value] of Object.entries((raw.levels ?? {}) as Record<string, Record<string, unknown>>)) {
    levels[entity] = { read_level: Number(value?.read ?? 0), write_level: Number(value?.write ?? 0), delete_level: Number(value?.delete ?? 0) };
  }
  const access = (raw.access ?? {}) as Record<string, unknown>;
  const ids = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
  const context: CallerContext = {
    globalAdmin: raw.globalAdmin === true,
    teams: (Array.isArray(raw.teams) ? raw.teams : []).map((t: Record<string, unknown>) => ({ teamId: String(t.teamId), role: String(t.role) })),
    levels,
    organisation: raw.organisation && typeof raw.organisation === "object" ? raw.organisation as Record<string, unknown> : null,
    reachIds: [...new Set([...ids(access.addedIds), ...ids(access.sharedIds)])],
  };
  // With no version from the gate there is no telling when the rights change, so nothing is kept.
  if (asked === generation && rights !== undefined) contexts.set(callerId, { until: Date.now() + CONTEXT_SECONDS * 1000, rights, context });
  return context;
}

/** The caller's level for (entity, action), from their context. Fails closed:
 *  no roles, disabled roles, a read error or a bad value all mean level 0. */
export async function callerLevel(
  serviceClient: Pick<ServiceClient, "rpc">,
  callerId: string,
  entity: string,
  action: AccessAction,
): Promise<number> {
  const context = await callerContext(serviceClient, callerId);
  const row = context?.levels[entity];
  return row ? maxLevel([row], action) : 0;
}

/** Who the caller is in the team structure. It lives here because every
 *  function bundles this file: a type-only import from elsewhere is erased
 *  by the bundler and reads as drift on deploy. */
export interface CallerTeams {
  /** Holds Users & Access Roles write: every team rule passes. */
  globalAdmin: boolean;
  teamIds: readonly string[];
  /** The teams the caller is team admin of. */
  adminTeamIds: readonly string[];
}

/**
 * The caller's teams, for the team rules on top of the access roles. A global
 * admin is anyone with Users & Access Roles write at All. Fails closed: an
 * unreadable context means no teams. `fresh` reads them from the database, as
 * anything that changes who has access must.
 */
export async function callerTeams(
  serviceClient: Pick<ServiceClient, "rpc">,
  callerId: string,
  fresh = false,
): Promise<CallerTeams> {
  const context = await callerContext(serviceClient, callerId, fresh);
  const teams = context?.teams ?? [];
  return {
    globalAdmin: context?.globalAdmin === true,
    teamIds: teams.map((t) => t.teamId),
    adminTeamIds: teams.filter((t) => t.role === "team_admin").map((t) => t.teamId),
  };
}

/** The gate the functions call: ok at Own or All, else a 403 payload for the
 *  caller to wrap in its jsonResponse. */
export async function requirePermission(
  serviceClient: Pick<ServiceClient, "rpc">,
  callerId: string,
  entity: string,
  action: AccessAction,
): Promise<PermissionResult> {
  const level = await callerLevel(serviceClient, callerId, entity, action);
  if (level > 0) return { ok: true, level };
  return { ok: false, status: 403, error: `You don't have permission to ${ACTION_VERB[action]} ${entity}.` };
}
