// The Documents page's other reads: what changed, a download link, a file's history, the disposal record and the caller's jobs.

import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { countDownload } from "../_shared/storage-use.ts";
import { MAX_CHANGE_LINES, parseSince, summariseChanges } from "../_shared/sync-changes.ts";
import { callerLevel, LEVEL_ALL, LEVEL_OWN, type CallerTeams } from "../_shared/permissions.ts";
import { isUuid } from "../_shared/validation.ts";
import { isPastTheEnd } from "../_shared/paging.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { inspectionRefusal } from "../_shared/document-rules.ts";
import { removedFileReadable } from "../_shared/document-handlers.ts";
import { listJobs, readJob } from "../_shared/job-store.ts";
import { disposalTeams } from "../_shared/document-disposal.ts";
import { pathInReach } from "../_shared/document-access.ts";
import { registerFor } from "../_shared/document-access-load.ts";
import { fileEntry, logDocumentEvent } from "../_shared/document-events-log.ts";
import { writeAudit } from "../_shared/audit.ts";
import { placeSight, shownDetail, type PlaceSight } from "../_shared/place-refs.ts";
import { ENTITY, isRegister, readRegisterRow, REGISTER, type Row } from "../_shared/document-actions.ts";
import { MAX_PAGE, MAX_OFFSET, familyReadable, type Reader } from "./reading.ts";
import { standingOn } from "./approvals.ts";

/**
 * GET ?action=changes&since=: what changed in the caller's teams since a line
 * of the sync log, for a folder sync. Without `since` it only says where the
 * log stands now. The parents named are ids alone.
 */
export async function handleChanges(reader: Reader, request: Request, params: URLSearchParams, caller: CallerTeams) {
  const { serviceClient } = reader;
  const since = parseSince(params.get("since"));
  // The lines of every change saved since the mark, and the mark to pass back (sync_changes): read by
  // finished transaction, not by id, so a change saved late is never passed over.
  const { data, error } = await serviceClient.rpc("sync_changes", {
    p_since: since,
    p_teams: caller.globalAdmin ? null : caller.teamIds,
    p_limit: MAX_CHANGE_LINES + 1,
    // Leaves out the lines of places this reader can't see.
    p_user: reader.callerId,
  });
  if (error) return internalError(request, error, "sync log");
  const read = (data ?? {}) as { latest?: unknown; stale?: unknown; lines?: Row[] };
  const latest = Number(read.latest ?? 0);
  // No mark, or one from before marks changed: only where the log stands now.
  if (since === null || read.stale === true) return jsonResponse({ latest, full: true, parents: [] }, request);
  const lines = (read.lines ?? []).map((r) => ({ id: Number(r.id), kind: String(r.kind), action: String(r.action), parent_id: typeof r.parent_id === "string" ? r.parent_id : null }));
  return jsonResponse({ ...summariseChanges(lines, since), latest }, request);
}

/** A version whose row is there but whose stored contents are not. */
export const STORED_FILE_MISSING = "This version's contents are missing from Docket's storage, so it can't be opened. Ask an administrator to look into it.";

/**
 * GET ?action=document_url&record=&documentId=: a link to a file's bytes, good for a minute. With
 * `purpose=preview` the file is being looked at in the app, not opened: the audit log notes `viewed` and the
 * file's history is left alone. `purpose=assistant` is the mcp function reading it for the person, noted the same way.
 */
export async function handleUrl(reader: Reader, request: Request, params: URLSearchParams, readLevel: number) {
  const { serviceClient, callerId } = reader;
  const record = params.get("record") ?? "";
  const documentId = params.get("documentId") ?? "";
  if (!isRegister(record) || !isUuid(documentId)) return jsonResponse({ error: "Invalid document." }, request, 400);
  const cfg = REGISTER[record];
  const { row, error } = await readRegisterRow(serviceClient, callerId, record, documentId);
  if (error) return internalError(request, error, "read document");
  // At Own: your uploads, what you are added to or shared, and a file waiting
  // on your decision (you can't approve what you can't read).
  const visible = !!row &&
    (readLevel >= LEVEL_ALL || row.file_uploaded_by === callerId || pathInReach(row.path, reader.reach) ||
      (await standingOn(serviceClient, callerId, row))?.right.ok === true);
  if (!row || !visible) return jsonResponse({ error: "Document not found." }, request, 404);
  try {
    if (row.archived_at && !(await removedFileReadable(serviceClient, callerId, readLevel, row.family_id, [row.uploaded_by, row.file_uploaded_by]))) {
      return jsonResponse({ error: "Document not found." }, request, 404);
    }
  } catch (removedError) {
    return internalError(request, removedError, "read document state");
  }
  const unchecked = inspectionRefusal(row.inspection, row.inspection_note);
  if (unchecked) return jsonResponse({ error: unchecked }, request, 409);

  const { data: stored, error: storedError } = await serviceClient.from(cfg.table).select("storage_path").eq("id", documentId).maybeSingle();
  if (storedError || !stored) return internalError(request, storedError, "read document path");
  const { data: signed, error: signError } = await serviceClient
    .storage
    .from(cfg.bucket)
    .createSignedUrl(String(stored.storage_path), 60, { download: String(row.file_name) });
  if (signError || !signed?.signedUrl) {
    // The row is there but its bytes are not: say so, rather than that something went wrong.
    if (/not.?found/i.test(String((signError as { message?: unknown } | null)?.message ?? ""))) {
      console.error("stored file missing:", record, documentId);
      return jsonResponse({ error: STORED_FILE_MISSING }, request, 404);
    }
    return internalError(request, signError, "sign document");
  }
  const purpose = params.get("purpose");
  await countDownload(serviceClient, purpose, row.size_bytes);
  if (purpose === "preview") await writeAudit(serviceClient, fileEntry(row, "viewed", callerId));
  // Read by an assistant for the person: looked at, as a preview is, and said so.
  else if (purpose === "assistant") await writeAudit(serviceClient, fileEntry(row, "viewed", callerId, "Read by an assistant."));
  else await logDocumentEvent(serviceClient, row, "opened", callerId);
  return jsonResponse({ url: signed.signedUrl, fileName: row.file_name }, request);
}

// What familyReadable needs of each version.
const FAMILY_COLUMNS = "family_id, archived_at, uploaded_by, file_uploaded_by";

/** The 404 for a file the caller doesn't see, or one removed altogether that the recycle bin doesn't show them; else null. */
async function familyHidden(reader: Reader, request: Request, versions: readonly Row[]): Promise<Response | null> {
  try {
    if (versions.length > 0 && (await familyReadable(reader, versions))) return null;
  } catch (removedError) {
    return internalError(request, removedError, "read document state");
  }
  return jsonResponse({ error: "Document not found." }, request, 404);
}

/** One file's history, every version of it, newest first. */
export async function handleHistory(reader: Reader, request: Request, params: URLSearchParams) {
  const { serviceClient } = reader;
  const record = params.get("record") ?? "";
  const familyId = params.get("familyId") ?? "";
  if (!isRegister(record) || !isUuid(familyId)) return jsonResponse({ error: "Invalid document." }, request, 400);
  // Only for a file the caller can see, and one removed altogether only for whoever the recycle bin shows it to.
  const { data: file, error: fileError } = await registerFor(serviceClient, reader.callerId, FAMILY_COLUMNS, undefined, reader.own)
    .eq("record", record).eq("family_id", familyId);
  if (fileError) return internalError(request, fileError, "read document");
  const hidden = await familyHidden(reader, request, (file ?? []) as Row[]);
  if (hidden) return hidden;

  const { data, error } = await serviceClient
    .from("document_events")
    .select("id, action, actor, detail, created_at")
    .eq("record", record)
    .eq("family_id", familyId)
    .order("created_at", { ascending: false })
    .limit(MAX_PAGE);
  if (error) return internalError(request, error, "document history");
  const rows = (data ?? []) as Row[];
  const names = await buildDisplayNameMap(serviceClient, new Set(rows.map((r) => r.actor).filter((id): id is string => typeof id === "string")));
  // A place a copy or a move names is named only to a reader who sees it.
  let sight: PlaceSight;
  try {
    sight = await placeSight(serviceClient, { callerId: reader.callerId, all: false }, rows.map((r) => ({ action: String(r.action), detail: typeof r.detail === "string" ? r.detail : null })));
  } catch (sightError) {
    return internalError(request, sightError, "document history places");
  }
  return jsonResponse({
    events: rows.map((r) => ({
      id: r.id,
      action: r.action,
      // Null is the nightly clean-up, which nobody did.
      actorDisplayName: typeof r.actor === "string" ? (names.get(r.actor) ?? "Unknown") : null,
      detail: shownDetail(String(r.action), typeof r.detail === "string" ? r.detail : null, sight),
      atUtc: r.created_at,
    })),
  }, request);
}

/**
 * GET ?action=facts&record=&familyId=: when one file was made, last changed and last looked at, for its
 * properties: created is its first version's upload, modified the latest of any version's upload or change
 * of details, and last accessed the latest time anyone opened, downloaded or previewed it, from the audit log.
 */
export async function handleFacts(reader: Reader, request: Request, params: URLSearchParams) {
  const { serviceClient } = reader;
  const record = params.get("record") ?? "";
  const familyId = params.get("familyId") ?? "";
  if (!isRegister(record) || !isUuid(familyId)) return jsonResponse({ error: "Invalid document." }, request, 400);
  // Only for a file the caller can see.
  const { data, error } = await registerFor(serviceClient, reader.callerId, `version, created_at, updated_at, updated_by, ${FAMILY_COLUMNS}`, undefined, reader.own)
    .eq("record", record).eq("family_id", familyId).order("version", { ascending: true });
  if (error) return internalError(request, error, "read document");
  const versions = (data ?? []) as Row[];
  const hidden = await familyHidden(reader, request, versions);
  if (hidden) return hidden;

  const { data: seen, error: seenError } = await serviceClient
    .from("audit_log")
    .select("at, actor, actor_name")
    .eq("target_kind", "file")
    .eq("target_id", familyId)
    .in("action", ["opened", "viewed"])
    .order("at", { ascending: false })
    .limit(1);
  if (seenError) return internalError(request, seenError, "document facts");
  const last = ((seen ?? []) as Row[])[0];

  // The latest thing done to any version: its upload, or a change to its details.
  let modified = { at: String(versions[0].created_at), by: versions[0].uploaded_by };
  for (const v of versions) {
    for (const [at, by] of [[v.created_at, v.uploaded_by], [v.updated_at, v.updated_by ?? v.uploaded_by]]) {
      if (typeof at === "string" && Date.parse(at) > Date.parse(modified.at)) modified = { at, by };
    }
  }
  const ids = [versions[0].uploaded_by, modified.by, last?.actor].filter((id): id is string => typeof id === "string");
  const names = await buildDisplayNameMap(serviceClient, new Set(ids));
  const nameOf = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);
  return jsonResponse({
    createdAtUtc: versions[0].created_at,
    createdByDisplayName: nameOf(versions[0].uploaded_by),
    modifiedAtUtc: modified.at,
    modifiedByDisplayName: nameOf(modified.by),
    lastAccessedAtUtc: last?.at ?? null,
    // Their name as it was then, when they have since gone.
    lastAccessedByDisplayName: last ? (nameOf(last.actor) ?? (typeof last.actor_name === "string" ? last.actor_name : null)) : null,
  }, request);
}

/**
 * The disposal record: the files destroyed at the end of their retention,
 * newest first. A team's lines are for its own people, and of those only the
 * lines about a file they could have seen (disposals_for, at Documents Own
 * narrowed as the list is); global admins read every line, the ones from
 * before a team was kept included.
 */
export async function handleDisposals(serviceClient: ServiceClient, request: Request, params: URLSearchParams, callerId: string, caller: CallerTeams, readLevel: number) {
  if ((await callerLevel(serviceClient, callerId, ENTITY, "delete")) < LEVEL_ALL) {
    return jsonResponse({ error: "Only someone who can manage documents can read the disposal record." }, request, 403);
  }
  const offset = Math.min(MAX_OFFSET, Math.max(0, Number.parseInt(params.get("offset") ?? "0", 10) || 0));
  const limit = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(params.get("limit") ?? "24", 10) || 24));
  const teams = disposalTeams(caller);
  if (teams !== null && teams.length === 0) return jsonResponse({ disposals: [], total: 0 }, request);
  const search = (params.get("search") ?? "").replace(/[,()"'\\*%:]/g, " ").trim().slice(0, 100);
  const matching = (options: Record<string, unknown>) => {
    let q = serviceClient
      .rpc("disposals_for", { p_user: callerId, p_own: readLevel === LEVEL_OWN }, options)
      .select("id, record, file_name, document_type, client_name, record_name, versions, retained_until, reason, disposed_by_name, disposed_at");
    if (teams !== null) q = q.in("team_id", teams);
    if (search) q = q.or(`file_name.ilike.*${search}*,client_name.ilike.*${search}*,record_name.ilike.*${search}*`);
    return q;
  };
  const { data, error, count } = await matching({ count: "exact" }).order("disposed_at", { ascending: false }).order("id").range(offset, offset + limit - 1);
  // A page that starts past the last line is an empty page, with the real total.
  if (isPastTheEnd(error)) {
    const { count: total, error: countError } = await matching({ count: "exact", head: true });
    if (countError) return internalError(request, countError, "disposal record count");
    return jsonResponse({ disposals: [], total: total ?? 0 }, request);
  }
  if (error) return internalError(request, error, "disposal record");
  return jsonResponse({
    disposals: ((data ?? []) as Row[]).map((d) => ({
      id: d.id,
      record: d.record,
      fileName: d.file_name,
      documentType: d.document_type,
      clientName: d.client_name,
      recordName: d.record_name,
      versions: Number(d.versions ?? 1),
      retainedUntil: d.retained_until,
      reason: d.reason,
      disposedByDisplayName: d.disposed_by_name,
      disposedAtUtc: d.disposed_at,
    })),
    total: count ?? 0,
  }, request);
}

/** GET ?action=jobs: the caller's background jobs of the last week. ?action=job&id= is one, with what came of it. */
export async function handleJobs(reader: Reader, request: Request, params: URLSearchParams, caller: CallerTeams, one: boolean) {
  try {
    if (!one) return jsonResponse({ jobs: await listJobs(reader.serviceClient, reader.callerId) }, request);
    const id = params.get("id") ?? "";
    const job = isUuid(id) ? await readJob(reader.serviceClient, id, reader.callerId, caller.globalAdmin) : null;
    return job ? jsonResponse({ job }, request) : jsonResponse({ error: "Job not found." }, request, 404);
  } catch (error) {
    return internalError(request, error, "read jobs");
  }
}
