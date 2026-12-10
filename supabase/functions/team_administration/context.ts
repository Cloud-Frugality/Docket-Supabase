import type { ServiceClient } from "../_shared/service-client.ts";
import { LEVEL_ALL, callerLevel } from "../_shared/permissions.ts";
import { type AdminEventInput } from "../_shared/admin-events.ts";
import { type TeamRole } from "../_shared/team-rules.ts";

// Organisation and teams
// Teams decide which team-owned records a person sees; access roles decide
// what they may do. A global admin is anyone with Users & Access Roles write;
// team admin is per team, on the membership row. There's one organisations
// row. The organisation's reference lists (engagement types) live here too.
export const ADMIN_ENTITY = "Users & Access Roles";

// All, not Own, as callerTeams has it: a stray Own must not make an admin.
export async function isGlobalAdmin(serviceClient: ServiceClient, callerId: string): Promise<boolean> {
  return (await callerLevel(serviceClient, callerId, ADMIN_ENTITY, "write")) >= LEVEL_ALL;
}

/** The caller's role in one team, or null when they're not in it. */
export async function roleInTeam(serviceClient: ServiceClient, teamId: string, userId: string): Promise<TeamRole | null> {
  const { data } = await serviceClient
    .from("team_members").select("role").eq("team_id", teamId).eq("user_id", userId).maybeSingle();
  return (data?.role as TeamRole | undefined) ?? null;
}

export async function theOrganisation(serviceClient: ServiceClient) {
  return await serviceClient
    .from("organisations")
    .select("id, name, default_country_code, lock_country, time_zone, date_format, clients_enabled, engagements_enabled, folders_enabled, allow_self_approval, folders_deleted_with_files, bin_retention_days, opened_events_keep_months, upload_types, upload_max_mb, upload_checks_off, client_term, clients_term, engagement_term, engagements_term, folder_term, folders_term, client_icon, engagement_icon, folder_icon")
    .order("created_at")
    .limit(1)
    .single();
}

/** What every handler here is given: the request, who is calling and what they sent. */
export interface TeamContext {
  request: Request;
  serviceClient: ServiceClient;
  callerId: string;
  globalAdmin: boolean;
  /** The request's body; empty for a read. */
  payload: Record<string, unknown>;
  /** One line of admin history, by the caller. */
  history: (event: Omit<AdminEventInput, "actor">) => Promise<void>;
}

export const GLOBAL_ONLY = "Only a global admin can do that.";
// A global admin may name any team, so one that isn't there is said plainly, not left to the database.
export const teamExists = async (ctx: TeamContext, teamId: string) =>
  !!(await ctx.serviceClient.from("teams").select("id").eq("id", teamId).maybeSingle()).data;
