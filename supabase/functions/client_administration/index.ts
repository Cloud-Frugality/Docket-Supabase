import { jsonResponse, readPayload } from "../_shared/http.ts";
import { withAuthorizedCaller } from "../_shared/serve.ts";
import { BULK_ACTIONS, DOWNLOADS_AN_HOUR, RATE_LIMIT_RESPONSE, takeBulkToken, takeDownloadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { downloadCeilingReached } from "../_shared/admin-events.ts";
import { isUuid } from "../_shared/validation.ts";
import { callerTeams, LEVEL_OWN, requirePermission } from "../_shared/permissions.ts";
import { teamParam } from "../_shared/document-access-load.ts";
import { clientDocumentConfig, clientRefusal, type RecordContext } from "../_shared/record-documents.ts";
import { listEntities } from "../_shared/legal-entities.ts";
import { handleDocumentUrl, handleListDocuments } from "../_shared/document-handlers.ts";
import { handleGetSnapshot, handleArchivedClients, MUTATIONS } from "./actions.ts";

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {

    // One rate-limit token per mutating request. A bulk upload takes its
    // from a bucket of its own, so the request is read first to know which.
    let payload: Record<string, unknown> = {};
    if (request.method !== "GET") {
      payload = await readPayload(request);
      const allowed = BULK_ACTIONS.includes(String(payload.action).trim().toLowerCase())
        ? await takeBulkToken(serviceClient, callerId)
        : await takeRateLimitToken(serviceClient, `client:${callerId}`, 40, 1);
      if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
    }

  const ctx: RecordContext = {
    serviceClient,
    callerId,
    // Fresh for a change, so rights just taken away can't still change or delete a client.
    teams: await callerTeams(serviceClient, callerId, request.method !== "GET"),
  };

  // GET
  if (request.method === "GET") {
    // The snapshot is the Clients entity.
    const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Clients", "read");
    if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
    ctx.ownOnly = perm.level === LEVEL_OWN;
    const url = new URL(request.url);
    const action = (url.searchParams.get("action") ?? "").trim().toLowerCase();
    if (action === "documents") {
      return handleListDocuments(ctx, clientDocumentConfig(ctx), request, url.searchParams.get("clientId") ?? "");
    }
    if (action === "document_url") {
      if (!(await takeDownloadToken(serviceClient, callerId, downloadCeilingReached(serviceClient, callerId, DOWNLOADS_AN_HOUR)))) {
        return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
      }
      return handleDocumentUrl(ctx, clientDocumentConfig(ctx), request, url.searchParams.get("documentId") ?? "", url.searchParams.get("purpose") === "preview");
    }
    // One client's legal entities; at Own, a client the caller created.
    if (action === "entities") {
      const clientId = url.searchParams.get("clientId") ?? "";
      if (!isUuid(clientId)) return jsonResponse({ error: "Invalid clientId." }, request, 400);
      const refused = await clientRefusal(ctx, clientId, "read");
      if (refused) return jsonResponse({ error: refused.error }, request, refused.status);
      const result = await listEntities(ctx.serviceClient, clientId);
      return jsonResponse(result.body, request, result.status);
    }
    const teamId = teamParam(url.searchParams);
    if (teamId === false) return jsonResponse({ error: "Invalid teamId." }, request, 400);
    if (action === "archived") return handleArchivedClients(ctx, request, teamId);
    return handleGetSnapshot(ctx, request, teamId);
  }

  // Mutations
  const action = typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";

  const mutation = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
  if (!mutation) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);

  // The access role first: write covers create and update, delete is its own
  // grant. The team rules run inside the handlers, on top of this.
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Clients", mutation.permission);
  if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
  ctx.ownOnly = perm.level === LEVEL_OWN;

  // Each handler checks the client it names (clientRefusal); documents do it in checkAccess.
  return mutation.run(ctx, request, payload);
  }));
