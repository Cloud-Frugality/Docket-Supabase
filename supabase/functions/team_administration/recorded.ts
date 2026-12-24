import type { AdminEventInput } from "../_shared/admin-events.ts";
import { auditedChange } from "../_shared/audit-guard.ts";
import type { TeamContext } from "./context.ts";

/** A change to who is in a team or a group, or a delete: in the audit log before it is made (auditedChange), by the caller. */
export const recorded = (ctx: TeamContext, event: Omit<AdminEventInput, "actor">, act: (event: AdminEventInput) => Promise<Response | null>): Promise<Response | null> => {
  const full: AdminEventInput = { ...event, actor: ctx.callerId };
  return auditedChange(ctx.serviceClient, ctx.request, full, () => act(full));
};
