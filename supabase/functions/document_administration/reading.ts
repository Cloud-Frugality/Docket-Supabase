// Who is reading the Documents page, and how a file is put on the wire. Shared by the files beside this one.

import type { ServiceClient } from "../_shared/service-client.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { appToday, isTimeZone } from "../_shared/app-date.ts";
import { parseListFilters, type ListScope } from "../_shared/document-list.ts";
import { type Row } from "../_shared/document-actions.ts";
import { LEVEL_ALL, LEVEL_OWN } from "../_shared/permissions.ts";
import { removedFileReadable } from "../_shared/document-handlers.ts";

export const MAX_PAGE = 200;

// Further than any list goes, and still a number the database takes.
export const MAX_OFFSET = 1_000_000_000;

// What the database says when a value is not of the kind asked for: a cursor made for another sort, or made up.
export const BAD_VALUE = ["22P02", "22007", "22008", "22003"];

/** Who is reading, worked out once per request. */
export interface Reader {
  serviceClient: ServiceClient;
  callerId: string;
  /** At Documents Own: only files they started or reach. */
  own: boolean;
  /** In the recycle bin at Own: only the versions they uploaded. */
  uploader: string | null;
  /** The items they are added to or shared, from their context. */
  reach: readonly string[];
  /** The one team a list is narrowed to, or null for every team. */
  teamId: string | null;
}

/**
 * Who is asking, as the SQL lists take it. `timeZone` is the organisation's, which settles today for retention and
 * dates in force; `readerZone` is the reader's own where their PC sent one, and settles which day a file was made on.
 */
export function scopeOf(reader: Reader, removed: boolean, timeZone: string, readerZone: string = timeZone): ListScope {
  return { removed, own: !removed && reader.own, uploader: removed ? reader.uploader : null, teamId: reader.teamId, timeZone: readerZone, today: appToday(new Date(), timeZone) };
}

/** The reader's time zone as sent (`timeZone`), or the organisation's when none or not one. */
export function readerZoneOf(params: URLSearchParams, timeZone: string): string {
  const sent = (params.get("timeZone") ?? "").trim();
  return isTimeZone(sent) ? sent : timeZone;
}

/**
 * Whether the reader may read a file's family (its versions, history, facts) by its removed state: one removed
 * altogether only by whoever may see it in the recycle bin, as its download link asks. `rows` are its versions as
 * register_for gave them, with `family_id`, `archived_at`, `uploaded_by` and `file_uploaded_by`. Throws on a read error.
 */
export async function familyReadable(reader: Reader, rows: readonly Row[]): Promise<boolean> {
  if (!rows.some((r) => r.archived_at)) return true;
  const readLevel = reader.own ? LEVEL_OWN : LEVEL_ALL;
  return removedFileReadable(reader.serviceClient, reader.callerId, readLevel, rows[0].family_id, rows.flatMap((r) => [r.uploaded_by, r.file_uploaded_by]));
}

// deno-lint-ignore no-explicit-any
export const inTeam = (query: any, teamId: string | null) => (teamId ? query.eq("team_id", teamId) : query);

/** A whole list's worth of no filters, for the reads that take only who is asking. */
export const NO_FILTERS = parseListFilters(new URLSearchParams()) as Exclude<ReturnType<typeof parseListFilters>, { error: string }>;

export const PEOPLE_COLUMNS = ["uploaded_by", "updated_by", "archived_by", "submitted_by", "decided_by", "decided_for"] as const;

export async function namesFor(serviceClient: ServiceClient, rows: Row[]) {
  const ids = new Set<string>();
  for (const row of rows) {
    for (const column of PEOPLE_COLUMNS) {
      if (typeof row[column] === "string") ids.add(row[column] as string);
    }
  }
  return buildDisplayNameMap(serviceClient, ids);
}

export function toDocument(row: Row, names: Map<string, string>) {
  const nameOf = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? "Unknown") : null);
  return {
    id: row.id,
    record: row.record,
    recordId: row.record_id,
    recordName: row.record_name,
    recordArchived: !!row.record_archived_at,
    clientId: row.client_id,
    clientName: row.client_name,
    workType: row.work_type ?? null,
    fileName: row.file_name,
    contentType: row.content_type,
    sizeBytes: Number(row.size_bytes ?? 0),
    uploadedBy: row.uploaded_by ?? null,
    uploadedByDisplayName: nameOf(row.uploaded_by) ?? "Unknown",
    createdAtUtc: row.created_at,
    documentType: row.document_type,
    status: row.status,
    reference: row.reference ?? null,
    effectiveFrom: row.effective_from ?? null,
    effectiveTo: row.effective_to ?? null,
    note: row.note ?? null,
    familyId: row.family_id,
    version: Number(row.version ?? 1),
    versionCount: Number(row.version_count ?? 1),
    archivedAtUtc: row.archived_at ?? null,
    archivedByDisplayName: nameOf(row.archived_by),
    updatedAtUtc: row.updated_at ?? null,
    updatedByDisplayName: nameOf(row.updated_by),
    approvalState: row.approval_state ?? "none",
    // When it was sent for approval and by whom, so Home can say how long it has waited.
    submittedAtUtc: row.submitted_at ?? null,
    submittedByDisplayName: nameOf(row.submitted_by),
    onHold: row.on_hold === true,
    retainUntil: row.retain_until ?? null,
    folderId: row.folder_id ?? null,
    custom: row.custom && typeof row.custom === "object" ? row.custom : {},
    restricted: row.restricted === true,
    // Where its content check stands, and what a refusal found.
    inspection: row.inspection ?? "passed",
    inspectionReason: row.inspection_note ?? null,
  };
}
