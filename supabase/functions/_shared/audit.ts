// The audit log: one permanent line in audit_log for everything done in Docket. A file's history and the
// admin history write here too (logDocumentEvent and logAdminEvent), under the names they already use; the
// names below are the ones only the audit log has. Import-free apart from a type, so the tests run this file.
import type { ServiceClient } from "./service-client.ts";

export const AUDIT_ONLY_ACTIONS = [
  // A file previewed rather than opened.
  "viewed",
  "folder_deleted",
  // A folder moved to another client or engagement, its files with it.
  "folder_moved",
  // A client big enough to be deleted in the background: client_deleted follows when it has gone.
  "client_delete_started",
  "card_viewed",
  "card_created",
  "card_edited",
  "card_moved",
  "card_moved_board",
  "card_assigned",
  "card_checklist_changed",
  "card_commented",
  "card_comment_deleted",
  "card_comment_edited",
  "card_comment_resolved",
  "card_comment_reopened",
  "card_file_attached",
  "card_file_detached",
  "card_deleted",
  "card_archived",
  "card_restored",
  "board_created",
  "board_updated",
  "board_columns_saved",
  "board_labels_saved",
  "board_fields_saved",
  "board_access_set",
  "board_deleted",
  "board_archived",
  "board_restored",
  "board_template_saved",
  "board_template_renamed",
  "board_template_deleted",
  // The log itself.
  "audit_viewed",
  "audit_exported",
  "auditors_set",
  "project_owners_set",
  // An assistant (Claude, Copilot and the like) connected or taken off, what it searched for, and each change
  // it made for the person (beside the change's own line, on the thing it changed). A person's own say in what
  // assistants may do for them is assistant_settings_saved.
  "assistant_connected",
  "assistant_disconnected",
  "assistant_searched",
  "assistant_changed",
  "assistant_settings_saved",
] as const;
export type AuditOnlyAction = (typeof AUDIT_ONLY_ACTIONS)[number];

/** What a line is about, where the functions here name it. The admin history brings more (role, person, approver_group and so on). */
export const AUDIT_KINDS = ["file", "card", "board", "board_template", "client", "engagement", "folder", "audit_log", "auditor", "assistant"] as const;

/** The name of the line written when something that had to be recorded first then failed. */
export const failedOf = (action: string) => `${action}_failed`;

/** Looking at something is written once a while, not every time: the app reads a card again after every tick of its checklist. */
export const QUIET_ACTIONS: readonly string[] = ["viewed", "opened", "card_viewed"];
export const QUIET_SECONDS = 300;
/** How long after a line the same person's same line on the same thing is left out; 0 for anything but looking. */
export const quietSeconds = (action: string) => (QUIET_ACTIONS.includes(action) ? QUIET_SECONDS : 0);

export const MAX_AUDIT_NAME = 300;
export const MAX_AUDIT_DETAIL = 500;

/**
 * Text cut to at most `max` UTF-16 units without leaving half of a character behind: Postgres refuses a lone
 * surrogate, and the line would be lost with it. One already alone in the text becomes U+FFFD for the same reason.
 */
export function cutText(text: string, max: number): string {
  const whole = text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
  return whole.length > max ? whole.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") : whole;
}

export interface AuditEntry<A extends string = AuditOnlyAction> {
  /** Null for the nightly jobs. */
  actor: string | null;
  action: A;
  /** What it was done to: "file", "card", "board" and so on. */
  kind: string;
  targetId?: string | null;
  /** What it was called then. */
  targetName?: string | null;
  /** Short, and never a secret. */
  detail?: string | null;
  // Where it was. What is left out is worked out in the database from the target, where it can be.
  teamId?: string | null;
  clientId?: string | null;
  engagementId?: string | null;
  boardId?: string | null;
}

/** The admin history's detail (ids, names, old and new values) as one short line: "name: Acme; files: 3". */
export function detailText(detail: Record<string, unknown> | null | undefined): string | null {
  if (!detail) return null;
  const parts = Object.entries(detail)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  return parts.length ? cutText(parts.join("; "), MAX_AUDIT_DETAIL) : null;
}

/** A list of names for a line's detail: `"a.pdf", "b.docx"`. */
export const quoted = (names: readonly string[]) => names.map((name) => `"${name}"`).join(", ");

/**
 * Adds one line to the audit log. True when it was written, or left out on purpose because the same person
 * looked at the same thing a moment ago; false when it could not be written. It never throws: what the
 * caller does about a false is the caller's (most carry on; see audit-guard.ts for the ones that must not).
 */
export async function writeAudit<A extends string = AuditOnlyAction>(serviceClient: Pick<ServiceClient, "rpc">, entry: AuditEntry<A>): Promise<boolean> {
  try {
    const { error } = await serviceClient.rpc("write_audit", {
      p_actor: entry.actor,
      p_action: entry.action,
      p_kind: entry.kind,
      p_target: entry.targetId ?? null,
      p_name: cutText(entry.targetName ?? "", MAX_AUDIT_NAME),
      p_detail: entry.detail ? cutText(entry.detail, MAX_AUDIT_DETAIL) : null,
      p_team: entry.teamId ?? null,
      p_client: entry.clientId ?? null,
      p_engagement: entry.engagementId ?? null,
      p_board: entry.boardId ?? null,
      p_quiet_seconds: quietSeconds(entry.action),
    });
    if (error) throw error;
    return true;
  } catch (error) {
    console.error("audit log", entry.action, error);
    return false;
  }
}
