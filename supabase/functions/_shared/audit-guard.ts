// What must be in the audit log before it happens: a change to who may see or do something, a delete, an
// export of the log. There is no transaction shared with the database from here, so the line is written
// first and the action is refused if it can't be; an action that then fails gets a second line saying so.
import { jsonResponse } from "./http.ts";
import type { ServiceClient } from "./service-client.ts";
import { failedOf, writeAudit, type AuditEntry } from "./audit.ts";
import { adminEntry, logAdminEvent, type AdminEventInput } from "./admin-events.ts";

export const NOT_RECORDED = "This could not be recorded in the audit log, so it was not done. Please try again.";

/**
 * Writes the line, then runs the action. `act` answers null when it worked, or the response that says why
 * not. Returns null when the action is done, else the response to send: the refusal when the line could not
 * be written (nothing was done), or the action's own failure, after a second line (`<action>_failed`).
 */
export async function audited<A extends string>(
  serviceClient: Pick<ServiceClient, "rpc">,
  request: Request,
  entry: AuditEntry<A>,
  act: () => Promise<Response | null>,
): Promise<Response | null> {
  if (!(await writeAudit(serviceClient, entry))) return jsonResponse({ error: NOT_RECORDED }, request, 500);
  const fail = (why: string) => writeAudit(serviceClient, { ...entry, action: failedOf(entry.action), detail: `It was not done: ${why}` });
  let failed: Response | null;
  try {
    failed = await act();
  } catch (error) {
    await fail("an unexpected error");
    throw error;
  }
  if (failed) {
    const body = await failed.clone().json().catch(() => null);
    await fail(typeof body?.error === "string" ? body.error : `status ${failed.status}`);
  }
  return failed;
}

/**
 * An admin change that must be recorded first: its line goes in the audit log, the change is made, and then
 * the admin history gets its own. `act` may fill in what is only known afterwards (a new row's id) on the
 * event it was given. Returns as audited does.
 */
export async function auditedChange(
  serviceClient: Pick<ServiceClient, "from" | "rpc">,
  request: Request,
  event: AdminEventInput,
  act: () => Promise<Response | null>,
): Promise<Response | null> {
  const failed = await audited(serviceClient, request, adminEntry(event), act);
  if (!failed) await logAdminEvent(serviceClient, { ...event, audited: true });
  return failed;
}
