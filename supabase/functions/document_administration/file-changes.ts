// What the Documents page changes on a file or a place: its details, a hold, a check-out, a batch, and stopping a job.

import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, LEVEL_ALL, LEVEL_OWN, requirePermission } from "../_shared/permissions.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { loadOrgLocale } from "../_shared/organisation-locale.ts";
import { readCheckout, updateDocumentMetadata } from "../_shared/document-handlers.ts";
import { checkInRefusal, checkoutCutoff, checkOutRefusal, checkOutRightRefusal, liveCheckout, parseCheckoutNote } from "../_shared/document-checkout.ts";
import { batchSummary, MAX_BATCH_ITEMS, parseBatch } from "../_shared/document-list.ts";
import { cancelRefusal, MAX_JOB_BATCH_ITEMS, mayManageJob, queueRefusal } from "../_shared/jobs.ts";
import { cancelJob, queueJob, waitingJobs } from "../_shared/job-store.ts";
import { logDocumentEvent } from "../_shared/document-events-log.ts";
import { logAdminEvent } from "../_shared/admin-events.ts";
import { ENTITY, namedFile, namedPlace, REGISTER, retentionReviewerRefusal, runBatchItem, viewOnlyRefusal, type BatchResult, type MutationContext } from "../_shared/document-actions.ts";
import { ITEM_TABLE } from "./access.ts";

export async function handleUpdate(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const perm = await requirePermission(serviceClient, callerId, ENTITY, "write");
  if (!perm.ok) return jsonResponse({ error: perm.error }, request, perm.status);
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  if (perm.level < LEVEL_ALL && file.row.uploaded_by !== callerId) {
    return jsonResponse({ error: "You can only change the details of files you uploaded." }, request, 403);
  }
  const refused = await viewOnlyRefusal(ctx, file.row);
  if (refused) return refused;
  // Documents write is the gate here, not the record's write; the shared
  // helper rechecks that grant for the Signed rule.
  // deno-lint-ignore no-explicit-any
  return updateDocumentMetadata({ serviceClient, callerId }, REGISTER[String(file.row.record)], request, file.row as any, payload.metadata, false, String(file.row.record_id));
}

/** Put a file on hold, or lift it. For whoever manages documents. */
export async function handleSetHold(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  if (typeof payload.onHold !== "boolean") return jsonResponse({ error: "onHold must be true or false." }, request, 400);
  if ((await callerLevel(serviceClient, callerId, ENTITY, "delete")) < LEVEL_ALL) {
    return jsonResponse({ error: "Only someone who can manage documents can put a file on hold or lift it." }, request, 403);
  }
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const viewOnly = await viewOnlyRefusal(ctx, file.row);
  if (viewOnly) return viewOnly;
  // A hold is the file's, so it is set or lifted on every version of it.
  const { error } = await serviceClient
    .from(file.table)
    .update({ on_hold: payload.onHold, hold_by: payload.onHold ? callerId : null, hold_at: payload.onHold ? new Date().toISOString() : null })
    .eq("file_id", file.row.family_id);
  if (error) return internalError(request, error, "hold document");
  await logDocumentEvent(serviceClient, file.row, payload.onHold ? "hold_set" : "hold_lifted", callerId);
  return jsonResponse({ message: payload.onHold ? "On hold." : "Hold lifted." }, request);
}

/**
 * POST { record, documentId, note? }: say you are editing a file, so nobody
 * else adds a version until you check it in or eight hours pass. For whoever
 * can edit the file.
 */
export async function handleCheckOut(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const note = parseCheckoutNote(payload.note);
  if ("error" in note) return jsonResponse({ error: note.error }, request, 400);
  // At Documents Own, only a file they started or reach, as the list shows them.
  const file = await namedFile(ctx, ctx.readLevel === LEVEL_OWN);
  if (file instanceof Response) return file;
  if (file.row.archived_at) return jsonResponse({ error: "This file has been removed." }, request, 400);
  const viewOnly = await viewOnlyRefusal(ctx, file.row);
  if (viewOnly) return viewOnly;
  const familyId = String(file.row.family_id);
  try {
    // Edit by where it sits is capped by the access role, as a new version is.
    const onClient = file.row.record === "client";
    const writeLevel = await callerLevel(serviceClient, callerId, onClient ? "Clients" : "Engagements", "write");
    let theirs = !onClient && ctx.caller.teamIds.includes(String(file.row.team_id));
    if (onClient && writeLevel === LEVEL_OWN) {
      const { data, error } = await serviceClient.from("clients").select("created_by").eq("id", String(file.row.record_id)).maybeSingle();
      if (error) throw error;
      theirs = data?.created_by === callerId;
    }
    const noRight = checkOutRightRefusal(writeLevel, theirs);
    if (noRight) return jsonResponse({ error: noRight }, request, 403);
    const [current, { timeZone, dateFormat }, names] = await Promise.all([
      readCheckout(serviceClient, familyId),
      loadOrgLocale(serviceClient),
      buildDisplayNameMap(serviceClient, new Set([callerId])),
    ]);
    const busy = checkOutRefusal(callerId, liveCheckout(current, new Date()), timeZone, dateFormat);
    if (busy) return jsonResponse({ error: busy }, request, 409);
    const at = new Date().toISOString();
    const byName = names.get(callerId) ?? "Unknown";
    const row = { family_id: familyId, record: file.row.record, by: callerId, by_name: byName, at, note: note.value };
    // Taken only if it is still free (or the caller's, or lapsed), so two at once can't both have it.
    const taken = current
      ? await serviceClient.from("document_checkouts").update(row).eq("family_id", familyId)
        .or(`by.eq.${callerId},at.lt."${checkoutCutoff(new Date())}"`).select("family_id")
      : await serviceClient.from("document_checkouts").insert(row).select("family_id");
    if (taken.error && (taken.error as { code?: string }).code !== "23505") throw taken.error;
    if (taken.error || (taken.data ?? []).length === 0) {
      return jsonResponse({ error: "Someone else checked this file out just now. Try again." }, request, 409);
    }
    await logDocumentEvent(serviceClient, file.row, "checked_out", callerId, note.value);
    return jsonResponse({ message: "Checked out.", checkedOutBy: byName, checkedOutAt: at }, request);
  } catch (error) {
    return internalError(request, error, "check out");
  }
}

/**
 * POST { record, documentId }: say you have finished editing a file. The
 * person who has it out may, and so may its team admins and global admins,
 * to clear one left behind.
 */
export async function handleCheckIn(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, caller } = ctx;
  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const viewOnly = await viewOnlyRefusal(ctx, file.row);
  if (viewOnly) return viewOnly;
  const familyId = String(file.row.family_id);
  try {
    const current = await readCheckout(serviceClient, familyId);
    const live = liveCheckout(current, new Date());
    if (!live) {
      // A lapsed one is cleared on the way.
      if (current) await serviceClient.from("document_checkouts").delete().eq("family_id", familyId);
      return jsonResponse({ message: "This file is not checked out." }, request);
    }
    const { timeZone, dateFormat } = await loadOrgLocale(serviceClient);
    const refusal = checkInRefusal(
      { callerId, globalAdmin: caller.globalAdmin, teamAdmin: caller.adminTeamIds.includes(String(file.row.team_id)) },
      live,
      timeZone,
      dateFormat,
    );
    if (refusal) return jsonResponse({ error: refusal }, request, 403);
    const { error } = await serviceClient.from("document_checkouts").delete().eq("family_id", familyId);
    if (error) throw error;
    // An admin clearing someone else's says so in the history.
    await logDocumentEvent(serviceClient, file.row, "checked_in", callerId, live.by === callerId ? null : `Cleared for ${live.byName}`);
    return jsonResponse({ message: "Checked in." }, request);
  } catch (error) {
    return internalError(request, error, "check in");
  }
}

/**
 * POST { kind: "client" | "engagement", id, on }: put a whole client or
 * engagement on hold, or lift it. While it is on, no file under it is removed,
 * deleted, disposed of or moved away. For whoever manages documents.
 */
export async function handleSetPlaceHold(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const kind = payload.kind === "client" || payload.kind === "engagement" ? payload.kind : "";
  if (!kind || !isUuid(payload.id)) return jsonResponse({ error: "Invalid item." }, request, 400);
  if (typeof payload.on !== "boolean") return jsonResponse({ error: "on must be true or false." }, request, 400);
  if ((await callerLevel(serviceClient, callerId, ENTITY, "delete")) < LEVEL_ALL) {
    return jsonResponse({ error: "Only someone who can manage documents can put a client or an engagement on hold or lift it." }, request, 403);
  }
  // Holding or lifting changes the place, so it needs Can edit there, as a file's hold does: Can view is view only.
  const place = await namedPlace(ctx, kind, payload.id, "write");
  if (place instanceof Response) return place;
  const { data, error } = await serviceClient
    .from(ITEM_TABLE[kind])
    .update({ on_hold: payload.on, hold_by: payload.on ? callerId : null, hold_at: payload.on ? new Date().toISOString() : null })
    .eq("id", payload.id)
    .select("name")
    .maybeSingle();
  if (error) return internalError(request, error, `hold ${kind}`);
  if (!data) return jsonResponse({ error: "Not found." }, request, 404);
  await logAdminEvent(serviceClient, {
    actor: callerId,
    action: payload.on ? "place_hold_set" : "place_hold_lifted",
    targetKind: kind,
    targetId: payload.id,
    teamId: place.teamId,
    detail: { name: data.name },
  });
  return jsonResponse({ message: payload.on ? "On hold." : "Hold lifted." }, request);
}

/**
 * POST { do, items: [{ record, documentId }], ...what the single action takes }:
 * one action over many files in one request. Each file is checked and logged
 * as if it had been sent alone, and one that is refused doesn't stop the rest.
 */
export async function handleBatch(ctx: MutationContext): Promise<Response> {
  const batch = parseBatch(ctx.payload, MAX_JOB_BATCH_ITEMS);
  if (!batch.ok) return jsonResponse({ error: batch.error }, ctx.request, 400);
  // Too many for one request: a job runs the same action on each file, as the caller, and the app follows its progress.
  if (batch.items.length > MAX_BATCH_ITEMS) {
    // What the whole action needs is asked now; each file is still checked when its turn comes.
    const refused = batch.action === "dispose" || batch.action === "extend_retention"
      ? await retentionReviewerRefusal(ctx)
      : null;
    if (refused) return refused;
    if (batch.action === "move") {
      const perm = await requirePermission(ctx.serviceClient, ctx.callerId, ENTITY, "write");
      if (!perm.ok) return jsonResponse({ error: perm.error }, ctx.request, perm.status);
    }
    try {
      // A few at a time a person, so nobody can fill the queue everyone's background work waits in.
      const busy = queueRefusal(await waitingJobs(ctx.serviceClient, ctx.callerId, "batch"));
      if (busy) return jsonResponse({ error: busy }, ctx.request, 429);
      const jobId = await queueJob(ctx.serviceClient, {
        kind: "batch",
        teamId: null,
        createdBy: ctx.callerId,
        payload: ctx.payload,
        total: batch.items.length,
      });
      return jsonResponse({ jobId, message: "Working on it in the background." }, ctx.request);
    } catch (error) {
      return internalError(ctx.request, error, "queue batch");
    }
  }
  const results: BatchResult[] = [];
  // One at a time, so two files of one name can't both pass the name check.
  for (const item of batch.items) results.push(await runBatchItem(ctx, batch.action, item));
  return jsonResponse(batchSummary(results), ctx.request);
}

/** POST { id }: stop a background job. For whoever started it, or a global admin. What it has already done stays done. */
export async function handleCancelJob(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  if (!isUuid(payload.id)) return jsonResponse({ error: "Invalid job." }, request, 400);
  const { data: job, error } = await serviceClient.from("jobs").select("created_by, kind").eq("id", payload.id).maybeSingle();
  if (error) return internalError(request, error, "read job");
  if (!job || !mayManageJob(job.created_by, callerId, ctx.caller.globalAdmin)) return jsonResponse({ error: "Job not found." }, request, 404);
  const fixed = cancelRefusal(job.kind);
  if (fixed) return jsonResponse({ error: fixed }, request, 400);
  try {
    if (!(await cancelJob(serviceClient, payload.id))) return jsonResponse({ error: "This job has already finished." }, request, 400);
  } catch (cancelError) {
    return internalError(request, cancelError, "cancel job");
  }
  return jsonResponse({ message: "Job cancelled." }, request);
}
