import { internalError, jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { RATE_LIMIT_RESPONSE, takeHeavyReadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { logAdminEvent, type AdminEventInput } from "../_shared/admin-events.ts";
import { BOARDS_OFF, type BoardCaller } from "../_shared/boards.ts";
import { boardsEnabled, callerOf } from "./context.ts";
import { HEAVY_READS, MUTATIONS, READS } from "./actions.ts";

// Boards: the entry. It checks who is calling and that the organisation has boards switched on, then hands
// the request to the handler for its read or its change (actions.ts). Boards are not an access-role entity:
// who may do what is each board's own list, with its team's admins and the global admins over it
// (boards.ts), and every handler reads the board with the caller's level before it does anything. The
// handlers are beside this file: setup.ts (boards, columns, labels, fields, access, templates), cards.ts,
// news.ts and files.ts.

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
    let on: boolean;
    let caller: BoardCaller;
    try {
      // A change reads the caller's teams fresh: a manager can rewrite a board's access list, and someone
      // just demoted mustn't turn the kept copy into a lasting place on it.
      [on, caller] = await Promise.all([boardsEnabled(serviceClient), callerOf(serviceClient, callerId, request.method !== "GET")]);
    } catch (error) {
      return internalError(request, error, "read caller");
    }
    // Off, nothing is read or changed, and nothing is deleted.
    if (!on) return jsonResponse({ error: BOARDS_OFF }, request, 400);
    const history = (event: Omit<AdminEventInput, "actor">) => logAdminEvent(serviceClient, { actor: callerId, ...event });

    // Reads
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const action = params.get("action") ?? "";
      if (!Object.hasOwn(READS, action)) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
      if (HEAVY_READS.includes(action) && !(await takeHeavyReadToken(serviceClient, callerId))) {
        return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
      }
      return READS[action]({ request, serviceClient, callerId, caller, payload: {}, history }, params);
    }

    // Changes. Dragging cards about is many small ones, so the bucket is roomier than the other functions'.
    const payload = await readPayload(request);
    const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
    const allowed = await takeRateLimitToken(serviceClient, `boards:${callerId}`, 120, 2);
    if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
    const run = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
    if (!run) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
    return run({ request, serviceClient, callerId, caller, payload, history });
  }));
