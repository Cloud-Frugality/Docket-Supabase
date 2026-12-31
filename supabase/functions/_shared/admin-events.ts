// The admin history: who changed access, people, teams and settings. One line
// per change in admin_events, which is never edited. Nothing reads it from the
// app yet. Import-free apart from a type, so the tests run this file.
import type { ServiceClient } from "./service-client.ts";
import { detailText, writeAudit, type AuditEntry } from "./audit.ts";

export const ADMIN_EVENTS = [
  // Who may see a client, engagement or folder (a file's are in its own history too).
  "access_set",
  "share_added",
  "share_removed",
  "role_created",
  "role_updated",
  "role_enabled",
  "role_disabled",
  "role_deleted",
  "person_invited",
  "invite_resent",
  "person_roles_changed",
  "person_disabled",
  "person_enabled",
  "person_mfa_reset",
  "person_deleted",
  "team_created",
  "team_updated",
  "team_deleted",
  "team_members_saved",
  "person_teams_changed",
  "team_settings_saved",
  "approver_group_saved",
  "approver_group_deleted",
  "approval_rule_set",
  "approval_rule_removed",
  "organisation_updated",
  "upload_checks_saved",
  // Extra storage turned on or off, or its most changed: agreeing to pay for it.
  "extra_storage_saved",
  // The lists global admins keep: target_kind says which one.
  "setting_saved",
  "setting_deleted",
  "client_deleted",
  // A client or engagement archived, or brought back.
  "client_archived",
  "client_restored",
  "engagement_archived",
  "engagement_restored",
  // A hold on a whole client or engagement.
  "place_hold_set",
  "place_hold_lifted",
  // The extra fields on a form, the organisation's or one team's.
  "form_fields_saved",
  // Someone reached the hourly ceiling on downloads: worth a look, as it is far more than a day's work.
  "download_ceiling_reached",
] as const;
export type AdminEvent = (typeof ADMIN_EVENTS)[number];

export interface AdminEventInput {
  actor: string;
  action: AdminEvent;
  /** What was changed: "client", "role", "person", "team", "organisation" and so on. */
  targetKind: string;
  targetId?: string | null;
  /** The team it belongs to, when it has one. */
  teamId?: string | null;
  /** Ids, names and old and new values. Never a secret. */
  detail?: Record<string, unknown> | null;
  /** The caller wrote the audit log's line itself, before acting. */
  audited?: boolean;
}

/** An admin history line as the audit log keeps it: named by the detail's `name`, the rest of the detail as text. */
export function adminEntry(event: AdminEventInput): AuditEntry<AdminEvent> {
  return {
    actor: event.actor,
    action: event.action,
    kind: event.targetKind,
    targetId: event.targetId ?? null,
    targetName: typeof event.detail?.name === "string" ? event.detail.name : null,
    detail: detailText(event.detail),
    teamId: event.teamId ?? null,
  };
}

/**
 * The keys whose value differs between `before` and `after`, each as from and
 * to, so a line says what a save changed and nothing else. A key only one
 * side has reads as null on the other.
 */
export function changedKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const changed: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const from = before[key] ?? null;
    const to = after[key] ?? null;
    // Lists and objects are compared by what they hold.
    if (JSON.stringify(from) !== JSON.stringify(to)) changed[key] = { from, to };
  }
  return changed;
}

/**
 * Adds one line to the admin history. What happened has already happened, so
 * a failure here is logged and never undoes it.
 */
/** The line written when someone reaches the hourly ceiling on downloads. */
export function downloadCeilingReached(serviceClient: Pick<ServiceClient, "from" | "rpc">, callerId: string, limit: number): () => Promise<void> {
  return () => logAdminEvent(serviceClient, { actor: callerId, action: "download_ceiling_reached", targetKind: "person", targetId: callerId, detail: { limit, per: "hour" } });
}

export async function logAdminEvent(serviceClient: Pick<ServiceClient, "from" | "rpc">, event: AdminEventInput): Promise<void> {
  // The audit log gets the same line.
  if (!event.audited) await writeAudit(serviceClient, adminEntry(event));
  try {
    const { error } = await serviceClient.from("admin_events").insert({
      actor: event.actor,
      action: event.action,
      target_kind: event.targetKind,
      target_id: event.targetId ?? null,
      team_id: event.teamId ?? null,
      detail: event.detail ?? null,
    });
    if (error) throw error;
  } catch (error) {
    console.error("admin history", event.action, error);
  }
}
