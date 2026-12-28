import { withAuthorizedCaller } from "../_shared/serve.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, callerTeams, forgetCallerContexts, LEVEL_OWN, requirePermission } from "../_shared/permissions.ts";
import { DOWNLOADS_AN_HOUR, RATE_LIMIT_RESPONSE, takeDownloadToken, takeHeavyReadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { downloadCeilingReached } from "../_shared/admin-events.ts";
import { binScope } from "../_shared/document-rules.ts";
import { loadReach, teamParam } from "../_shared/document-access-load.ts";
import { handleAlerts, handleMyAlerts, handleOptOutAlert, handleRemoveAlert, handleSaveAlert } from "../_shared/alert-handlers.ts";
import { ENTITY, handleCopyDocument, handleDispose, handleExtendRetention, handleMoveDocument, handleRenameDocument, handleSubmit, type MutationContext } from "../_shared/document-actions.ts";
import { type Reader } from "./reading.ts";
import { handleDashboard, handleWaitingCount, handleApproval, handleDecide } from "./approvals.ts";
import { handleList, handleColumnValues, handleFacets, handleBinTree, handleFolders, handleFoldersOf, handleAllFolders, handleMoveTargets, handleVersions } from "./lists.ts";
import { handleChanges, handleUrl, handleFacts, handleHistory, handleDisposals, handleJobs } from "./reads.ts";
import { handleAccess, handleSetAccess } from "./access.ts";
import { handleCreateFolder, handleRenameFolder, handleMoveFolder, handleDeleteFolder, handleApplyTemplate } from "./folders.ts";
import { handleUpdate, handleSetHold, handleCheckOut, handleCheckIn, handleSetPlaceHold, handleBatch, handleCancelJob } from "./file-changes.ts";

/**
 * The Documents page and everything that happens to a stored file after it is
 * uploaded: finding it, changing its details, sending it for approval,
 * deciding it and putting it on hold, and who an item is locked to or shared
 * with. Read opens the page (at Own, the files you uploaded or reach, and any
 * waiting on your decision). Uploading, versions and removing stay on the
 * file's record. A list is one call to list_documents and its neighbours in
 * SQL; one file or family is read through register_for. Both see only what
 * the caller sees.
 */

// Each action and its handler. Every one checks its own grant, because they
// differ: details need Documents write, a decision needs the approval right.
const MUTATIONS: Record<string, (ctx: MutationContext) => Promise<Response>> = {
  update: handleUpdate,
  submit: handleSubmit,
  decide: handleDecide,
  set_hold: handleSetHold,
  check_out: handleCheckOut,
  check_in: handleCheckIn,
  set_place_hold: handleSetPlaceHold,
  dispose: handleDispose,
  extend_retention: handleExtendRetention,
  create_folder: handleCreateFolder,
  rename_folder: handleRenameFolder,
  move_folder: handleMoveFolder,
  delete_folder: handleDeleteFolder,
  move_document: handleMoveDocument,
  rename_document: handleRenameDocument,
  copy_document: handleCopyDocument,
  batch: handleBatch,
  cancel_job: handleCancelJob,
  set_access: handleSetAccess,
  apply_folder_template: handleApplyTemplate,
  save_alert: (ctx) => handleSaveAlert(ctx.serviceClient, ctx.callerId, ctx.caller, ctx.request, ctx.payload),
  remove_alert: (ctx) => handleRemoveAlert(ctx.serviceClient, ctx.callerId, ctx.caller, ctx.request, ctx.payload),
  opt_out_alert: (ctx) => handleOptOutAlert(ctx.serviceClient, ctx.callerId, ctx.caller, ctx.request, ctx.payload),
};

Deno.serve((request) =>
  withAuthorizedCaller(request, async ({ request, serviceClient, callerId }) => {
    // A change is checked against the roles as they are now, not as kept for the last 30 seconds.
    if (request.method !== "GET") forgetCallerContexts();
    // Reading is the floor for everything here, a decision included.
    const perm = await requirePermission(serviceClient, callerId, ENTITY, "read");
    if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);

    if (request.method === "GET") {
      const params = new URL(request.url).searchParams;
      const teamId = teamParam(params);
      if (teamId === false) return jsonResponse({ error: "Invalid teamId." }, request, 400);
      const caller = await callerTeams(serviceClient, callerId);
      let reach: readonly string[];
      try {
        reach = await loadReach(serviceClient, callerId);
      } catch (reachError) {
        return internalError(request, reachError, "read document access");
      }
      const reader: Reader = {
        serviceClient,
        callerId,
        // Own: the files you started, and what you are added to or shared.
        own: perm.level === LEVEL_OWN,
        uploader: null,
        reach,
        teamId,
      };
      const action = params.get("action") ?? "list";
      // The costly reads take a token from the caller's read buckets.
      const heavy = action === "facets" || action === "dashboard" || action === "all_folders" || action === "waiting_count" ||
        action === "column_values" ||
        // Text looked for inside names and details can't use an index.
        (action === "list" && ["search", "find", "nameContains"].some((key) => (params.get(key) ?? "").trim() !== ""));
      const within = action === "document_url"
        ? await takeDownloadToken(serviceClient, callerId, downloadCeilingReached(serviceClient, callerId, DOWNLOADS_AN_HOUR))
        : !heavy || await takeHeavyReadToken(serviceClient, callerId);
      if (!within) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);
      if (action === "move_targets") return handleMoveTargets(reader, request, caller);
      if ((action === "list" || action === "column_values") && params.get("removed") === "true") {
        const scope = binScope(perm.level, await callerLevel(serviceClient, callerId, ENTITY, "delete"), callerId);
        if (!scope.ok) return jsonResponse({ error: scope.error }, request, 403);
        const bin = { ...reader, uploader: scope.uploader };
        return action === "list" ? handleList(bin, request, params, true) : handleColumnValues(bin, request, params, true);
      }
      if (action === "bin_tree") {
        const scope = binScope(perm.level, await callerLevel(serviceClient, callerId, ENTITY, "delete"), callerId);
        if (!scope.ok) return jsonResponse({ error: scope.error }, request, 403);
        return handleBinTree(reader, request, scope.uploader);
      }
      if (action === "list") return handleList(reader, request, params);
      if (action === "column_values") return handleColumnValues(reader, request, params);
      if (action === "facets") return handleFacets(reader, request);
      if (action === "folders") return params.has("recordIds") ? handleFoldersOf(reader, request, params) : handleFolders(reader, request, params);
      if (action === "all_folders") return handleAllFolders(reader, request);
      if (action === "versions") return handleVersions(reader, request, params);
      if (action === "dashboard") return handleDashboard(reader, request);
      if (action === "waiting_count") return handleWaitingCount(reader, request, caller);
      if (action === "changes") return handleChanges(reader, request, params, caller);
      if (action === "approval") return handleApproval(reader, request, params, perm.level);
      if (action === "document_url") return handleUrl(reader, request, params, perm.level);
      if (action === "history") return handleHistory(reader, request, params);
      if (action === "facts") return handleFacts(reader, request, params);
      if (action === "access") return handleAccess(reader, request, params, caller);
      if (action === "alerts") return handleAlerts(serviceClient, callerId, caller, request, params);
      if (action === "my_alerts") return handleMyAlerts(serviceClient, callerId, caller, request);
      if (action === "disposals") return handleDisposals(serviceClient, request, params, callerId, caller, perm.level);
      if (action === "jobs" || action === "job") return handleJobs(reader, request, params, caller, action === "job");
      return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
    }

    // Changes come one at a time; this stops a script, not a person.
    const allowed = await takeRateLimitToken(serviceClient, `documents:${callerId}`, 20, 0.5);
    if (!allowed) return jsonResponse({ error: RATE_LIMIT_RESPONSE.error }, request, RATE_LIMIT_RESPONSE.status);

    let payload: Record<string, unknown> = {};
    try {
      const sent = await request.json();
      // Anything but an object (null, a list, a number) names no action.
      if (sent && typeof sent === "object" && !Array.isArray(sent)) payload = sent;
    } catch {
      payload = {};
    }
    const action = typeof payload.action === "string" ? payload.action : "";
    const handler = Object.hasOwn(MUTATIONS, action) ? MUTATIONS[action] : undefined;
    if (!handler) return jsonResponse({ error: `Unknown action: ${action}` }, request, 400);
    return handler({ serviceClient, callerId, request, payload, caller: await callerTeams(serviceClient, callerId), readLevel: perm.level });
  }));
