// Approval on the Documents page: who a waiting file is with, Home's dashboard and count, one file's approval, and the decision.

import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { callerLevel, callerTeams, LEVEL_ALL, type CallerTeams } from "../_shared/permissions.ts";
import { isUuid } from "../_shared/validation.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { loadOrgLocale } from "../_shared/organisation-locale.ts";
import { listArgs } from "../_shared/document-list.ts";
import { inspectionRefusal } from "../_shared/document-rules.ts";
import { APPROVAL_DECISIONS, APPROVAL_STATES, approvalRight, approveCounts, isHeld, MAX_DECISION_COMMENT, nextApprovalFor, outstandingApprovers, retainUntil, submitRefusal, type ApprovalRight } from "../_shared/file-approval.ts";
import { loadRouting, type Routing } from "../_shared/approval-routing.ts";
import { pathInReach } from "../_shared/document-access.ts";
import { removedFileReadable } from "../_shared/document-handlers.ts";
import { placeHold } from "../_shared/document-access-load.ts";
import { logDocumentEvent } from "../_shared/document-events-log.ts";
import { ENTITY, isRegister, namedFile, orgToday, readRegisterRow, REGISTER_COLUMNS, type MutationContext, type Row } from "../_shared/document-actions.ts";
import { type Reader, scopeOf, NO_FILTERS, PEOPLE_COLUMNS, namesFor, toDocument } from "./reading.ts";

const DASHBOARD_ROWS = 8;

// The most waiting files one read looks through for the ones that wait on the caller.
const MAX_WAITING = 500;

/** Where one waiting file stands for the caller. */
interface Standing {
  right: ApprovalRight;
  routing: Routing;
  /** Whose approval the caller gives next where everyone must approve
   *  (their own, or someone they stand in for); null when none is left. */
  givesFor: string | null;
}

/** The file waits on something this caller can give now. */
const waitsOn = (standing: Standing | null | undefined) =>
  !!standing?.right.ok && approveCounts({ ...standing.routing, givesFor: standing.givesFor });

/**
 * Where each waiting file stands for the caller, by file id. A file goes to
 * the group its category's rule names, else to its team's approvers; with
 * nobody to ask it falls to the global admins. Fails closed: a half-read pool
 * approves nothing.
 */
async function standings(
  serviceClient: ServiceClient,
  callerId: string,
  caller: CallerTeams,
  rows: readonly Row[],
): Promise<Map<string, Standing>> {
  const out = new Map<string, Standing>();
  if (rows.length === 0) return out;
  const [delegators, org] = await Promise.all([
    serviceClient.from("profiles").select("id").eq("delegate_id", callerId).eq("status", "active"),
    serviceClient.from("organisations").select("allow_self_approval").order("created_at").limit(1).maybeSingle(),
  ]);
  if (delegators.error ?? org.error) throw delegators.error ?? org.error;
  const delegatorIds = ((delegators.data ?? []) as Row[]).map((r) => String(r.id));
  // Where people may approve their own, nobody is treated as the uploader.
  const selfApproval = org.data?.allow_self_approval === true;
  const routings = await loadRouting(serviceClient, rows, selfApproval);
  for (const row of rows) {
    const routing = routings.get(String(row.id));
    if (!routing) continue;
    const uploaderId = selfApproval || typeof row.uploaded_by !== "string" ? null : row.uploaded_by;
    const right = approvalRight({ callerId, uploaderId, callerIsGlobalAdmin: caller.globalAdmin, pool: routing.pool, delegatorIds });
    out.set(String(row.id), {
      right,
      routing,
      givesFor: right.ok && routing.requiresAll
        ? nextApprovalFor({ callerId, pool: routing.pool, delegatorIds, approvedIds: routing.approvedIds })
        : null,
    });
  }
  return out;
}

/** Who a file would go to if it were sent now, as `loadRouting` would route it. */
async function routingPreview(serviceClient: ServiceClient, row: Row): Promise<Routing | null> {
  const org = await serviceClient.from("organisations").select("allow_self_approval").order("created_at").limit(1).maybeSingle();
  if (org.error) throw org.error;
  return (await loadRouting(serviceClient, [row], org.data?.allow_self_approval === true)).get(String(row.id)) ?? null;
}

/** Where one file stands for the caller: only a waiting file has a standing. */
export async function standingOn(serviceClient: ServiceClient, callerId: string, row: Row): Promise<Standing | null> {
  if (row.approval_state !== "pending") return null;
  const caller = await callerTeams(serviceClient, callerId);
  return (await standings(serviceClient, callerId, caller, [row])).get(String(row.id)) ?? null;
}

/**
 * The waiting files the caller sees, whoever uploaded them (an approver need
 * not own them), in the order they were sent. Who each waits on is worked out
 * a file at a time, so at most MAX_WAITING are read; `capped` says more wait.
 */
async function waitingRows(reader: Reader, columns: string, newestFirst: boolean) {
  const { data, error } = await reader.serviceClient
    .rpc("waiting_documents", { p_user: reader.callerId, p_team: reader.teamId })
    .select(columns)
    .order("submitted_at", { ascending: !newestFirst })
    .order("id")
    .limit(MAX_WAITING + 1);
  const rows = (data ?? []) as Row[];
  return { data: rows.slice(0, MAX_WAITING), capped: rows.length > MAX_WAITING, error };
}

/** Home: what waits on the caller, what was added last, and how the files stand. */
export async function handleDashboard(reader: Reader, request: Request) {
  const { serviceClient, callerId } = reader;
  const { timeZone } = await loadOrgLocale(serviceClient);
  const args = listArgs(NO_FILTERS, scopeOf(reader, false, timeZone));
  const [waiting, recent, caller, counts] = await Promise.all([
    waitingRows(reader, REGISTER_COLUMNS, false),
    serviceClient.rpc("list_documents", { p_user: callerId, p_args: args, p_limit: DASHBOARD_ROWS }),
    callerTeams(serviceClient, callerId),
    serviceClient.rpc("document_state_counts", { p_user: callerId, p_args: args }),
  ]);
  const failed = waiting.error ?? recent.error ?? counts.error;
  if (failed) return internalError(request, failed, "document dashboard");
  const byState = ((counts.data as Row | null)?.byState ?? {}) as Record<string, number>;

  const standing = await standings(serviceClient, callerId, caller, waiting.data);
  // Not the ones the caller has already approved and others still hold. Oldest first, as read.
  const mine = waiting.data.filter((row) => waitsOn(standing.get(String(row.id))));
  const recentRows = ((recent.data as Row | null)?.rows ?? []) as Row[];
  const names = await namesFor(serviceClient, [...mine, ...recentRows]);
  return jsonResponse({
    awaitingMe: mine.slice(0, 50).map((row) => toDocument(row, names)),
    awaitingMeCount: mine.length,
    // More files wait than were looked through, so the count is at least this.
    awaitingMeCapped: waiting.capped,
    recent: recentRows.map((row) => toDocument(row, names)),
    byState: Object.fromEntries(APPROVAL_STATES.map((state) => [state, Number(byState[state] ?? 0)])),
    onHold: Number((counts.data as Row | null)?.onHold ?? 0),
  }, request);
}

/**
 * GET ?action=waiting_count: how many files wait on the caller's decision and
 * the newest five, for a notification the app checks every few minutes. The
 * same routing as Home's "waiting on you", without its other counts.
 */
export async function handleWaitingCount(reader: Reader, request: Request, caller: CallerTeams) {
  const { serviceClient, callerId } = reader;
  const waiting = await waitingRows(
    reader,
    "id, record, record_id, record_name, client_id, client_name, team_id, file_name, document_type, category_id, uploaded_by, submitted_by, submitted_at",
    true,
  );
  if (waiting.error) return internalError(request, waiting.error, "waiting count");
  let standing;
  try {
    standing = await standings(serviceClient, callerId, caller, waiting.data);
  } catch (routingError) {
    return internalError(request, routingError, "waiting count routing");
  }
  // Newest first, as read.
  const mine = waiting.data.filter((row) => waitsOn(standing.get(String(row.id))));
  const newest = mine.slice(0, 5);
  const names = await buildDisplayNameMap(serviceClient, new Set(newest.map((r) => r.submitted_by).filter((id): id is string => typeof id === "string")));
  return jsonResponse({
    count: mine.length,
    // More files wait than were looked through, so the count is at least this.
    capped: waiting.capped,
    newest: newest.map((row) => ({
      documentId: row.id,
      record: row.record,
      fileName: row.file_name,
      clientName: row.client_name,
      recordName: row.record_name,
      submittedAt: row.submitted_at ?? null,
      submittedByName: typeof row.submitted_by === "string" ? (names.get(row.submitted_by) ?? "Unknown") : null,
    })),
  }, request);
}

/** One file's approval, hold and retention, and what this caller may do about them. */
export async function handleApproval(reader: Reader, request: Request, params: URLSearchParams, readLevel: number) {
  const { serviceClient, callerId } = reader;
  const record = params.get("record") ?? "";
  const documentId = params.get("documentId") ?? "";
  if (!isRegister(record) || !isUuid(documentId)) return jsonResponse({ error: "Invalid document." }, request, 400);
  const { row, error } = await readRegisterRow(serviceClient, callerId, record, documentId);
  if (error) return internalError(request, error, "read document");
  if (!row) return jsonResponse({ error: "Document not found." }, request, 404);
  // A file removed altogether is only for whoever the recycle bin shows it to, as its history and facts are.
  try {
    if (row.archived_at && !(await removedFileReadable(serviceClient, callerId, readLevel, row.family_id, [row.uploaded_by, row.file_uploaded_by]))) {
      return jsonResponse({ error: "Document not found." }, request, 404);
    }
  } catch (removedError) {
    return internalError(request, removedError, "read document state");
  }

  const [standing, writeLevel, deleteLevel, today, given, above, kept] = await Promise.all([
    standingOn(serviceClient, callerId, row),
    callerLevel(serviceClient, callerId, ENTITY, "write"),
    callerLevel(serviceClient, callerId, ENTITY, "delete"),
    orgToday(serviceClient),
    serviceClient.from("document_approvals").select("profile_id, approved_at").eq("record", record).eq("document_id", documentId),
    placeHold(serviceClient, record, String(row.record_id)),
    // A hold and retention are the file's: held if any version is, retained until the latest day any version is.
    serviceClient.from("files").select("on_hold, retain_until").eq("id", String(row.family_id)).maybeSingle(),
  ]);
  if (given.error) return internalError(request, given.error, "read approvals");
  if (kept.error) return internalError(request, kept.error, "read file hold");
  const onHold = kept.data?.on_hold === true || row.on_hold === true;
  const retainedUntil = typeof kept.data?.retain_until === "string" ? kept.data.retain_until : (row.retain_until ?? null);
  const right = standing?.right ?? null;
  const routing = standing?.routing ?? null;
  // A file not yet waiting: who it would go to, worked out by the same routing a sent one uses.
  let sendsTo: Routing | null = null;
  if (row.approval_state !== "pending") {
    try {
      sendsTo = await routingPreview(serviceClient, row);
    } catch (routingError) {
      return internalError(request, routingError, "approval routing");
    }
  }
  const mine = row.uploaded_by === callerId;
  // At Own: files they started, what they reach, and one waiting on their decision.
  if (readLevel < LEVEL_ALL && row.file_uploaded_by !== callerId && !right?.ok && !pathInReach(row.path, reader.reach)) {
    return jsonResponse({ error: "Document not found." }, request, 404);
  }

  // With nobody to ask it falls to the global admins, so they are who is named.
  let globalAdmins: string[] = [];
  if ((routing && routing.pool.length === 0) || (sendsTo && sendsTo.pool.length === 0)) {
    const admins = await serviceClient.rpc("global_admin_ids");
    if (admins.error) return internalError(request, admins.error, "read global admins");
    globalAdmins = ((admins.data ?? []) as unknown[]).map((a) => String(a && typeof a === "object" ? Object.values(a)[0] : a));
  }
  const poolOf = (pool: readonly string[]) => (pool.length > 0 ? pool : globalAdmins);
  // Why they are the approvers, in the app's words.
  const asOf = (r: Routing) => (r.pool.length === 0 ? "Global Admin" : r.via === "group" ? `${r.groupName} Group` : r.via === "default" ? "Default Approver" : "Team Admin");
  const approvedIds = ((given.data ?? []) as Row[]).map((a) => String(a.profile_id));
  // When each approval was given, for the list of who a waiting file is with.
  const approvedAt = new Map(((given.data ?? []) as Row[]).map((a) => [String(a.profile_id), typeof a.approved_at === "string" ? a.approved_at : null]));
  const names = await buildDisplayNameMap(serviceClient, new Set([
    ...PEOPLE_COLUMNS.map((c) => row[c]).filter((id): id is string => typeof id === "string"),
    ...(routing?.pool ?? []),
    ...(sendsTo?.pool ?? []),
    ...globalAdmins,
    ...approvedIds,
    ...(standing?.givesFor ? [standing.givesFor] : []),
  ]));
  const nameOf = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
  // Whose approval the caller's Approve gives, when it isn't their own.
  const actingFor = !right?.ok ? null : routing?.requiresAll ? (standing?.givesFor === callerId ? null : standing?.givesFor ?? null) : right.actingFor;
  const outstanding = routing?.requiresAll ? outstandingApprovers(routing.pool, routing.approvedIds) : [];
  const refusal = submitRefusal({ approvalState: String(row.approval_state), archived: !!row.archived_at, isLatest: row.is_latest === true });
  const maySubmit = mine || writeLevel >= LEVEL_ALL;
  return jsonResponse({
    approval: {
      state: row.approval_state,
      submittedByDisplayName: nameOf(row.submitted_by),
      submittedAtUtc: row.submitted_at ?? null,
      decidedByDisplayName: nameOf(row.decided_by),
      decidedForDisplayName: nameOf(row.decided_for),
      decidedAtUtc: row.decided_at ?? null,
      decisionComment: row.decision_comment ?? null,
      // One member approved for a group that needed everyone.
      decidedForGroup: row.decided_for_group === true,
      canSubmit: maySubmit && refusal === null && inspectionRefusal(row.inspection, row.inspection_note) === null,
      canDecide: right?.ok === true,
      // Why the caller can't decide a waiting file, so the screen can say.
      decideReason: right && !right.ok ? right.reason : null,
      actingForDisplayName: nameOf(actingFor),
      // Who a waiting file is with: the group its rule names (null for the
      // default approvers) and the people who can approve it.
      approverGroupName: routing?.groupName ?? null,
      requiresAll: routing?.requiresAll === true,
      approversAs: routing ? asOf(routing) : null,
      approvers: (routing ? poolOf(routing.pool) : [])
        .map((id) => {
          const approved = routing?.requiresAll === true && routing.approvedIds.includes(id);
          return { name: names.get(id) ?? "Unknown", approved, approvedAtUtc: approved ? (approvedAt.get(id) ?? null) : null };
        })
        .sort(byName),
      // The approvals a settled file gathered, where everyone was asked.
      approvedByNames: row.approval_state === "approved" ? approvedIds.map((id) => names.get(id) ?? "Unknown").sort() : [],
      // The same, each with when it was given.
      approvedBy: row.approval_state === "approved"
        ? approvedIds.map((id) => ({ name: names.get(id) ?? "Unknown", approved: true, approvedAtUtc: approvedAt.get(id) ?? null })).sort(byName)
        : [],
      // Before it is sent: the group its rule names (null for the team's default approvers), whether all of
      // them must approve, and who they are: the global admins, named, when there is nobody else to ask.
      sendsTo: sendsTo === null ? null : {
        approverGroupName: sendsTo.groupName,
        requiresAll: sendsTo.requiresAll,
        approversAs: asOf(sendsTo),
        approvers: poolOf(sendsTo.pool).map((id) => names.get(id) ?? "Unknown").sort(),
      },
      // Approve gives one approval; for the group settles it without the rest.
      canApprove: waitsOn(standing),
      canApproveForGroup: right?.ok === true && outstanding.some((id) => id !== standing?.givesFor),
      onHold,
      // On hold itself, or through its client or engagement.
      held: isHeld({ onHold }, above),
      canHold: deleteLevel >= LEVEL_ALL && !row.archived_at,
      retainUntil: retainedUntil,
      retained: typeof retainedUntil === "string" && retainedUntil > today,
    },
  }, request);
}

/**
 * Approve a waiting file or send it back. Where its group needs everyone, an
 * approval is recorded and the file waits for the rest, unless the member
 * approves for the group (forGroup, with a reason). Approving starts its
 * retention.
 */
export async function handleDecide(ctx: MutationContext): Promise<Response> {
  const { serviceClient, callerId, request, payload } = ctx;
  const decision = typeof payload.decision === "string" ? payload.decision : "";
  const comment = typeof payload.comment === "string" ? payload.comment.trim() : "";
  const forGroup = payload.forGroup === true;
  if (!(APPROVAL_DECISIONS as readonly string[]).includes(decision)) return jsonResponse({ error: "Invalid decision." }, request, 400);
  if (comment.length > MAX_DECISION_COMMENT) {
    return jsonResponse({ error: `The comment must be ${MAX_DECISION_COMMENT} characters or fewer.` }, request, 400);
  }
  if (decision === "sent_back" && !comment) return jsonResponse({ error: "Say what needs to change, so the uploader knows." }, request, 400);

  const file = await namedFile(ctx);
  if (file instanceof Response) return file;
  const { row, table } = file;
  if (row.approval_state !== "pending") return jsonResponse({ error: "This file is not waiting for approval." }, request, 400);
  const unchecked = decision === "approved" ? inspectionRefusal(row.inspection, row.inspection_note) : null;
  if (unchecked) return jsonResponse({ error: unchecked }, request, 409);
  const standing = await standingOn(serviceClient, callerId, row);
  if (!standing?.right.ok) {
    return jsonResponse({ error: standing && !standing.right.ok ? standing.right.reason : "You can't decide this file." }, request, 403);
  }
  const { right, routing, givesFor } = standing;
  const fileApprovals = { record: String(row.record), document_id: String(row.id) };

  let actingFor = right.actingFor;
  let settledForGroup = false;
  if (decision === "approved" && routing.requiresAll) {
    if (forGroup && !comment) return jsonResponse({ error: "Say why you are approving for the group." }, request, 400);
    if (!forGroup && !approveCounts({ ...routing, givesFor })) return jsonResponse({ error: "You have already approved this file." }, request, 400);
    if (givesFor !== null) {
      const { error } = await serviceClient.from("document_approvals").upsert(
        { ...fileApprovals, profile_id: givesFor, approved_by: callerId },
        { onConflict: "record,document_id,profile_id", ignoreDuplicates: true },
      );
      if (error) return internalError(request, error, "record approval");
    }
    // Read back, so two members approving together can't both think they're not last.
    const { data: given, error: givenError } = await serviceClient.from("document_approvals").select("profile_id").match(fileApprovals);
    if (givenError) return internalError(request, givenError, "read approvals");
    const waitingOn = outstandingApprovers(routing.pool, ((given ?? []) as Row[]).map((a) => String(a.profile_id)));
    if (waitingOn.length > 0 && !forGroup) {
      await logDocumentEvent(serviceClient, row, "approval_recorded", callerId, `${waitingOn.length} still to approve`);
      return jsonResponse({ message: "Approval recorded.", waitingOn: waitingOn.length }, request);
    }
    settledForGroup = waitingOn.length > 0;
    actingFor = givesFor !== null && givesFor !== callerId ? givesFor : null;
  }

  let keptUntil: string | null = null;
  if (decision === "approved") {
    const { data: kept, error: keptError } = await serviceClient
      .from("document_categories").select("retention_years").eq("id", String(row.category_id)).maybeSingle();
    if (keptError) return internalError(request, keptError, "read retention");
    keptUntil = retainUntil(await orgToday(serviceClient), kept?.retention_years ? Number(kept.retention_years) : null);
  }
  const { data, error } = await serviceClient
    .from(table)
    .update({
      approval_state: decision,
      decided_by: callerId,
      decided_for: actingFor,
      decided_for_group: settledForGroup,
      decided_at: new Date().toISOString(),
      decision_comment: comment || null,
      retain_until: keptUntil,
    })
    .eq("id", row.id)
    .eq("approval_state", "pending")
    .select("id");
  if (error) return internalError(request, error, "decide document");
  if (!data?.length) return jsonResponse({ error: "Someone else decided this file just now." }, request, 409);
  // Sent back: the approvals given so far don't carry to the next round.
  if (decision === "sent_back") await serviceClient.from("document_approvals").delete().match(fileApprovals);
  await logDocumentEvent(serviceClient, row, decision === "approved" ? "approved" : "sent_back", callerId, comment || null);
  return jsonResponse({ message: decision === "approved" ? "Approved." : "Sent back." }, request);
}
