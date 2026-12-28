import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUuid } from "../_shared/validation.ts";
import { callerTeams } from "../_shared/permissions.ts";
import { audited } from "../_shared/audit-guard.ts";
import { csvOf, MAX_EXPORT_ROWS, searchText } from "../_shared/audit-rules.ts";
import { checkedSearch, readRows, toLines, type AuditContext, type Row } from "./context.ts";

// The audit log's two changes: an export, and who the auditors are.

/** The most auditors there can be. */
const MAX_AUDITORS = 100;

/**
 * POST { scope, id?, from?, to?, zone?, actorIds?, actions?, kinds?, search? }: the lines a search finds as
 * CSV text, newest first, 20,000 at most (`truncated` says more were left out). The export is written to the
 * log before the CSV is handed over, and refused if it can't be.
 */
export const exportLog = async (ctx: AuditContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const search = await checkedSearch(ctx, payload);
  if (search instanceof Response) return search;
  try {
    // A thousand at a time, which is the most one read gives.
    const rows: Row[] = [];
    let more = true;
    while (more && rows.length <= MAX_EXPORT_ROWS) {
      const last = rows[rows.length - 1];
      const page = await readRows(serviceClient, search, last ? { at: String(last.at), id: Number(last.id) } : null, 1000, ctx.reader.auditor);
      rows.push(...page);
      more = page.length === 1000;
    }
    const truncated = rows.length > MAX_EXPORT_ROWS;
    const kept = rows.slice(0, MAX_EXPORT_ROWS);
    const csv = csvOf(await toLines(serviceClient, kept, { callerId: ctx.callerId, all: ctx.reader.auditor }));
    const entry = {
      actor: callerId,
      action: "audit_exported" as const,
      kind: "audit_log",
      targetName: search.scope.label,
      teamId: search.scope.teamId,
      engagementId: search.scope.engagementId,
      detail: `${kept.length} rows${truncated ? " (more were left out)" : ""}. ${searchText(search.scope.label, search.filters)}`,
    };
    const refused = await audited(serviceClient, request, entry, () => Promise.resolve(null));
    if (refused) return refused;
    return jsonResponse({ csv, rows: kept.length, truncated }, request);
  } catch (error) {
    return internalError(request, error, "audit export");
  }
};

/**
 * POST { personIds }: the auditors, replaced whole. For global admins; everyone named must be an active
 * person. An auditor reads the whole log and gets nothing else by it. The audit line is written with the
 * change, or neither is.
 */
export const setAuditors = async (ctx: AuditContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  // Asked fresh, never from the kept copy: an auditor reads the whole log for good, so someone just
  // demoted mustn't make themselves one in the seconds the copy lasts.
  const teams = await callerTeams(serviceClient, callerId, true);
  if (!teams.globalAdmin) return jsonResponse({ error: "Only a global admin can choose the auditors." }, request, 403);
  if (!Array.isArray(payload.personIds) || !payload.personIds.every(isUuid)) {
    return jsonResponse({ error: "personIds must be a list of people." }, request, 400);
  }
  const personIds = [...new Set(payload.personIds.map((id: string) => id.trim().toLowerCase()))];
  if (personIds.length > MAX_AUDITORS) return jsonResponse({ error: `There can be at most ${MAX_AUDITORS} auditors.` }, request, 400);
  if (personIds.length > 0) {
    const { data, error } = await serviceClient.from("profiles").select("id").in("id", personIds).eq("status", "active");
    if (error) return internalError(request, error, "read people");
    if ((data ?? []).length !== personIds.length) return jsonResponse({ error: "Every auditor must be an active person." }, request, 400);
  }
  const { error } = await serviceClient.rpc("replace_auditors", { p_people: personIds, p_actor: callerId });
  if (error) return internalError(request, error, "save auditors");
  return jsonResponse({ message: "Auditors saved." }, request);
};
