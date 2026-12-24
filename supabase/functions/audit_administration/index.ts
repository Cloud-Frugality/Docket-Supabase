import { internalError, jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { RATE_LIMIT_RESPONSE, takeHeavyReadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { callerTeams } from "../_shared/permissions.ts";
import { loadReader, type AuditContext } from "./context.ts";
import { readAuditors, readCardList, readDashboard, readItem, readLog, readPeople, readScopes } from "./reads.ts";
import { exportLog, setAuditors } from "./changes.ts";

// The audit log: the entry. The log is not an access-role entity. Anyone reads the lines of a file or a
// card they can see; a team's admins read their team's lines, an engagement's owners that engagement's, and
// an auditor every line. A global admin who is none of those reads no more than anyone else: they choose the
// auditors, and may make themselves one. Every read and change checks its scope here on the server
// (audit-rules.ts). The handlers are beside this file: reads.ts and changes.ts.

// Each read, by its `action`.
const READS: Record<string, (ctx: AuditContext, params: URLSearchParams) => Promise<Response>> = {
  scopes: readScopes,
  log: readLog,
  item: readItem,
  people: readPeople,
  auditors: readAuditors,
  dashboard: readDashboard,
  card_list: readCardList,
};

// One table binds each change to its handler; each checks who may.
const MUTATIONS: Record<string, (ctx: AuditContext) => Promise<Response>> = {
  export: exportLog,
  set_auditors: setAuditors,
};

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
    const teams = await callerTeams(serviceClient, callerId);
    let reader;
    try {
      reader = await loadReader(serviceClient, callerId, teams);
    } catch (error) {
      return internalError(request, error, "read caller");
    }

    // Reads
    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const action = params.get("action") ?? "";
      if (!Object.hasOwn(READS, action)) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
      // A search and the dashboard walk the log, so it takes a token from the caller's read bucket.
      if ((action === "log" || action === "dashboard" || action === "card_list") && !(await takeHeavyReadToken(serviceClient, callerId))) {
        return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
      }
      return READS[action]({ request, serviceClient, callerId, teams, reader, payload: {} }, params);
    }

    // Changes come one at a time; this stops a script, not a person.
    const payload = await readPayload(request);
    const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
    const allowed = await takeRateLimitToken(serviceClient, `audit:${callerId}`, 10, 0.2);
    if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
    const run = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
    if (!run) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
    return run({ request, serviceClient, callerId, teams, reader, payload });
  }));
