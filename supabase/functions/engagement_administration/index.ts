import { jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { isUuid } from "../_shared/validation.ts";
import { engagementDocumentConfig, type RecordContext } from "../_shared/record-documents.ts";
import { handleDocumentUrl as sharedDocumentUrl, handleListDocuments as sharedListDocuments } from "../_shared/document-handlers.ts";
import { callerTeams, LEVEL_OWN, requirePermission } from "../_shared/permissions.ts";
import { BULK_ACTIONS, DOWNLOADS_AN_HOUR, RATE_LIMIT_RESPONSE, takeBulkToken, takeDownloadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { downloadCeilingReached } from "../_shared/admin-events.ts";
import { handleListEngagements, handleArchivedEngagements, MUTATIONS, ownEngagementRefusal } from "./actions.ts";

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
  const ctx: RecordContext = {
    serviceClient,
    callerId,
    // Fresh for a change: owners are chosen on team-admin rights, and a kept copy could outlive a demotion.
    teams: await callerTeams(serviceClient, callerId, request.method !== "GET"),
  };

  const denyIfNotOwnEngagement = (engagementId: string) => ownEngagementRefusal(ctx, request, engagementId);

  // GET
  if (request.method === "GET") {
    const url = new URL(request.url);
    const action = (url.searchParams.get("action") ?? "").trim().toLowerCase();

    const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Engagements", "read");
    if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
    ctx.ownOnly = perm.level === LEVEL_OWN;

    const namedEngagement = (url.searchParams.get("engagementId") ?? "").trim();
    if (namedEngagement && isUuid(namedEngagement)) {
      const denied = await denyIfNotOwnEngagement(namedEngagement);
      if (denied) return denied;
    }

    if (action === "documents") {
      return sharedListDocuments(ctx, engagementDocumentConfig(ctx), request, url.searchParams.get("engagementId") ?? "");
    }
    if (action === "document_url") {
      if (!(await takeDownloadToken(ctx.serviceClient, ctx.callerId, downloadCeilingReached(ctx.serviceClient, ctx.callerId, DOWNLOADS_AN_HOUR)))) {
        return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
      }
      return sharedDocumentUrl(ctx, engagementDocumentConfig(ctx), request, url.searchParams.get("documentId") ?? "", url.searchParams.get("purpose") === "preview");
    }
    if (action === "archived") return handleArchivedEngagements(ctx, request, url);
    // Anything else falls through to the default listing by clientId.
    return handleListEngagements(ctx, request, url);
  }

  // Mutations
  const payload = await readPayload(request);

  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";
  // One rate-limit token per mutating request; a bulk upload takes its from a bucket of its own.
  const allowed = BULK_ACTIONS.includes(action)
    ? await takeBulkToken(ctx.serviceClient, ctx.callerId)
    : await takeRateLimitToken(ctx.serviceClient, `engagement:${ctx.callerId}`, 40, 0.5);
  if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);

  const mutation = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
  if (!mutation) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
  // The access role first; the team rules run inside the handlers, on top of it.
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Engagements", mutation.permission);
  if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
  ctx.ownOnly = perm.level === LEVEL_OWN;

  // Trimmed as the handlers trim it, so the Own check looks at the same engagement they change.
  const namedEngagement = typeof payload.engagementId === "string" ? payload.engagementId.trim() : "";
  if (namedEngagement && isUuid(namedEngagement)) {
    const denied = await denyIfNotOwnEngagement(namedEngagement);
    if (denied) return denied;
  }

  return mutation.run(ctx, request, payload);
  }));
