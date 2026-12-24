import { internalError, jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { CRASHES_A_DAY, RATE_LIMIT_RESPONSE, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { callerTeams } from "../_shared/permissions.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { parseCrash } from "../_shared/crash-report.ts";
import type { ServiceClient } from "../_shared/service-client.ts";

// Crashes the Windows app reports, and the list of them for global admins.
// Bug reports are no longer made from the app.

/** The most crashes the list shows: the latest ones. */
const MAX_CRASHES = 200;

/**
 * POST { message, stack?, type?, appVersion?, windowsVersion?, userAgent? }:
 * an error nothing in the app caught. Any signed-in caller may send one,
 * since crashing needs no permission; the rate limit bounds an app that
 * crashes in a loop.
 */
async function handleRecordCrash(
  serviceClient: ServiceClient,
  callerId: string,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const crash = parseCrash(payload);
  if ("error" in crash) return jsonResponse({ error: crash.error }, request, 400);
  const { error } = await serviceClient.from("crash_reports").insert({
    profile_id: callerId,
    app_version: crash.value.appVersion,
    windows_version: crash.value.windowsVersion,
    error_type: crash.value.errorType,
    message: crash.value.message,
    stack: crash.value.stack,
  });
  if (error) return internalError(request, error, "crash report insert");
  return jsonResponse({ message: "Crash reported." }, request);
}

/** GET ?action=crashes: the latest crashes, newest first. For global admins. */
async function handleCrashes(serviceClient: ServiceClient, callerId: string, request: Request): Promise<Response> {
  if (!(await callerTeams(serviceClient, callerId)).globalAdmin) {
    return jsonResponse({ error: "Only a global admin can read the crash reports." }, request, 403);
  }
  const { data, error } = await serviceClient
    .from("crash_reports")
    .select("id, at, profile_id, app_version, windows_version, error_type, message, stack")
    .order("at", { ascending: false })
    .order("id")
    .limit(MAX_CRASHES);
  if (error) return internalError(request, error, "crash reports");
  const rows = (data ?? []) as Record<string, unknown>[];
  const names = await buildDisplayNameMap(serviceClient, rows.map((r) => r.profile_id).filter((id): id is string => typeof id === "string"));
  return jsonResponse({
    crashes: rows.map((r) => ({
      id: r.id,
      atUtc: r.at,
      // Null when the person has since been deleted.
      personName: typeof r.profile_id === "string" ? (names.get(r.profile_id) ?? "Unknown") : null,
      appVersion: r.app_version,
      windowsVersion: r.windows_version,
      type: r.error_type,
      message: r.message,
      stack: r.stack,
    })),
  }, request);
}

// The one change here, and it needs no grant.
const MUTATIONS: Record<string, typeof handleRecordCrash> = {
  record_crash: handleRecordCrash,
};

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
    if (request.method === "GET") {
      const action = new URL(request.url).searchParams.get("action") ?? "";
      if (action === "crashes") return handleCrashes(serviceClient, callerId, request);
      return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
    }

    // 5 in a row, then one every 6s: plenty for one person, and a crash loop stays bounded.
    const allowed = await takeRateLimitToken(serviceClient, `bug:${callerId}`, 5, 1 / 6);
    // And no more than so many in a day, so one PC can't bury everyone else's.
    const today = allowed && await takeRateLimitToken(serviceClient, `bug-day:${callerId}`, CRASHES_A_DAY, CRASHES_A_DAY / 86400);
    if (!today) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);

    const payload = await readPayload(request);
    const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
    const run = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
    if (!run) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
    return run(serviceClient, callerId, request, payload);
  }));
