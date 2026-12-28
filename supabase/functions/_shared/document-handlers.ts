// Document handlers shared by the engagement, client and feature request
// functions; each supplies its table, bucket and access gate.
//
// The bytes never pass through the function: upload_url mints a signed upload
// URL after the checks, the browser uploads straight to storage, then register
// writes the row. The buckets enforce size and type limits themselves; the
// checks here are for friendly messages. Remove archives; rules live in
// document-rules.ts. A held or retained file is neither removed nor erased
// (file-approval.ts), and the database refuses the delete as well.
import { fileAnswerScope, takenAnswer } from "./form-field-sets.ts";
import { internalError, jsonResponse } from "./http.ts";
import { isUuid } from "./validation.ts";
import { documentStoragePath, validateDocument } from "./documents.ts";
import { storedUploadRules, type UploadRules } from "./upload-rules.ts";
import { inspectFile, parseChecksOff } from "./file-inspection.ts";
import { buildDisplayNameMap } from "./display-names.ts";
import { callerLevel, callerTeams, LEVEL_ALL, LEVEL_OWN, requirePermission } from "./permissions.ts";
import {
  fileNameClash,
  inspectionRefusal,
  legacyMetadata,
  MAX_BULK_FILES,
  parseDocumentMetadata,
  removalRefusal,
  removedReadable,
  SAME_FILE_NAME,
  type AllowedTypes,
  type DocumentRecord,
} from "./document-rules.ts";
import { placeHoldRefusal, retentionRefusal } from "./file-approval.ts";
import { allowedDocumentTypes } from "./document-categories.ts";
import { appToday } from "./app-date.ts";
import { loadOrgLocale, switchedOffError } from "./organisation-locale.ts";
import type { ServiceClient } from "./service-client.ts";
import { fileCanEdit, placeFor, placeHold, registerFor } from "./document-access-load.ts";
import { VIEW_ONLY } from "./document-access.ts";
import { selectAllRows } from "./paging.ts";
import { fileEntry, logDocumentEvent } from "./document-events-log.ts";
import { writeAudit } from "./audit.ts";
import { audited } from "./audit-guard.ts";
import { checkOutRefusal, liveCheckout, type Checkout } from "./document-checkout.ts";
import { queueJob } from "./job-store.ts";

export interface DocumentAccessDenial {
  error: string;
  status: number;
}

export interface DocumentEntityConfig {
  /** Where each version is a row: "file_versions" for a client's and an engagement's files. */
  table: string;
  /** e.g. "engagement_id" */
  idColumn: string;
  /** e.g. "engagement-documents" */
  bucket: string;
  /** Which type list the record's files choose from (document-rules.ts). */
  record: DocumentRecord;
  /** How the entity reads in messages ("engagement", "client"). */
  entityLabel: string;
  /**
   * The access gate from the calling function: null to proceed, else the
   * refusal. "read" gates list/download, "write" gates upload/register/edit.
   * Own-level ownership and the archived-parent guard live here so no handler
   * can skip them.
   */
  checkAccess: (entityId: string, intent: "read" | "write") => Promise<DocumentAccessDenial | null>;
}

export interface DocumentHandlerContext {
  serviceClient: ServiceClient;
  callerId: string;
}

const DOCUMENT_COLUMNS =
  "id, file_name, content_type, size_bytes, storage_path, uploaded_by, created_at, document_type, status, reference, effective_from, effective_to, note, family_id, version, archived_at";
// Client and engagement files are approved, held and retained; a feature
// request's attachments are not.
const APPROVAL_COLUMNS = ", approval_state, on_hold, retain_until, folder_id, restricted, custom, inspection, inspection_note";
const columnsFor = (cfg: Pick<DocumentEntityConfig, "record">) =>
  cfg.record === "feature_request" ? DOCUMENT_COLUMNS : DOCUMENT_COLUMNS + APPROVAL_COLUMNS;
// The register has every column the list needs but the storage path.
const LIST_COLUMNS = (DOCUMENT_COLUMNS + APPROVAL_COLUMNS).replace(" storage_path,", "");
// A client's and an engagement's versions name their file by file_id; a feature request's by family_id.
const familyColumn = (cfg: Pick<DocumentEntityConfig, "record">) => (cfg.record === "feature_request" ? "family_id" : "file_id");

/** A unique index said no: a name already live in the place, or two versions numbered at once. */
export function clashOf(error: unknown): "name" | "version" | null {
  const e = error as { code?: string; message?: string; details?: string } | null;
  if (e?.code !== "23505") return null;
  return `${e.message ?? ""} ${e.details ?? ""}`.includes("files_live_name") ? "name" : "version";
}

/**
 * Whether another file already has this name where one would go (a record, and
 * a folder or none). Names are compared on each file's latest live version,
 * ignoring case; `familyId` is the file being named, which doesn't clash with
 * itself. Every file counts, seen or not, since the name is the place's. The
 * files_live_name index holds to the same rule when the row is written.
 */
export async function fileNameTaken(
  serviceClient: ServiceClient,
  cfg: Pick<DocumentEntityConfig, "record">,
  entityId: string,
  folderId: string | null,
  name: string,
  familyId: string | null,
): Promise<boolean> {
  // ilike with its wildcards escaped matches the name whatever its case.
  const exact = name.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  let q = serviceClient.from("files").select("id, file_name, version").is("archived_at", null).ilike("file_name", exact);
  if (folderId) q = q.eq("folder_id", folderId);
  else if (cfg.record === "client") q = q.eq("client_id", entityId).is("engagement_id", null).is("folder_id", null);
  else q = q.eq("engagement_id", entityId).is("folder_id", null);
  const { data, error } = await q.limit(10);
  if (error) throw error;
  return fileNameClash(
    ((data ?? []) as Record<string, unknown>[]).map((f) => ({ familyId: String(f.id), fileName: String(f.file_name), version: Number(f.version ?? 1) })),
    name,
    familyId,
  );
}

/** A file's check-out row, lapsed or not, or null when nobody has it out. Throws on a read error. */
export async function readCheckout(serviceClient: ServiceClient, familyId: string): Promise<Checkout | null> {
  const { data, error } = await serviceClient.from("document_checkouts").select("by, by_name, at").eq("family_id", familyId).maybeSingle();
  if (error) throw error;
  return data ? { by: String(data.by), byName: String(data.by_name), at: String(data.at) } : null;
}

/** Today in the organisation's zone, which is what a retention date is read against. */
async function orgToday(serviceClient: ServiceClient): Promise<string> {
  return appToday(new Date(), (await loadOrgLocale(serviceClient)).timeZone);
}

const heldOrRetained = (row: Record<string, unknown>, today: string) =>
  retentionRefusal({ onHold: row.on_hold === true, retainUntil: typeof row.retain_until === "string" ? row.retain_until : null }, today);

/** Why a hold on the file's client or engagement keeps it, or null. A feature request's files have no holds. */
async function heldByPlace(serviceClient: ServiceClient, cfg: Pick<DocumentEntityConfig, "record">, entityId: string): Promise<string | null> {
  if (cfg.record === "feature_request") return null;
  return placeHoldRefusal(await placeHold(serviceClient, cfg.record, entityId));
}

type DocumentRow = Record<string, unknown> & {
  id: string;
  file_name: string;
  storage_path: string;
  uploaded_by: string | null;
  created_at: string;
  status: string;
  family_id: string;
  version: number;
  archived_at: string | null;
};

/** The caller's Documents delete level, and whether it lets them manage this
 *  removed file (restore it, or erase it): All, or Own on their own upload. */
async function documentsDeleteLevel(ctx: DocumentHandlerContext): Promise<number> {
  return callerLevel(ctx.serviceClient, ctx.callerId, "Documents", "delete");
}

/**
 * Whether the caller may open a removed version: always while its file has a live one, and otherwise only if they
 * may see it in the recycle bin. Throws on a read error.
 */
export async function removedFileReadable(serviceClient: ServiceClient, callerId: string, readLevel: number, familyId: unknown, uploaders: readonly unknown[]): Promise<boolean> {
  const { data, error } = await serviceClient.from("files").select("archived_at").eq("id", familyId).maybeSingle();
  if (error) throw error;
  if (!data?.archived_at) return true;
  const deleteLevel = await callerLevel(serviceClient, callerId, "Documents", "delete");
  return uploaders.some((id) => removedReadable(true, readLevel, deleteLevel, callerId, id));
}

function mayManageRemoved(level: number, uploadedBy: string | null, callerId: string): boolean {
  return level >= LEVEL_ALL || (level === LEVEL_OWN && !!uploadedBy && uploadedBy === callerId);
}

async function readDocument(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  documentId: string,
): Promise<{ doc: DocumentRow | null; error: unknown }> {
  if (cfg.record === "feature_request") {
    const { data, error } = await ctx.serviceClient
      .from(cfg.table)
      .select(`${columnsFor(cfg)}, ${cfg.idColumn}`)
      .eq("id", documentId)
      .maybeSingle();
    if (error || !data) return { doc: null, error };
    return { doc: data as DocumentRow, error: null };
  }
  // A file the caller doesn't see reads as not there, for every handler below.
  const { data, error } = await registerFor(ctx.serviceClient, ctx.callerId, `${LIST_COLUMNS}, record_id`)
    .eq("record", cfg.record)
    .eq("id", documentId)
    .maybeSingle();
  if (error || !data) return { doc: null, error };
  const { data: stored, error: storedError } = await ctx.serviceClient.from(cfg.table).select("storage_path").eq("id", documentId).maybeSingle();
  if (storedError || !stored) return { doc: null, error: storedError };
  const row = data as Record<string, unknown>;
  return { doc: { ...row, storage_path: String(stored.storage_path), [cfg.idColumn]: row.record_id } as DocumentRow, error: null };
}

/**
 * Why the caller can't change this file, or null. A client's or engagement's
 * file follows file_can_edit (a lock, Can view and Can edit); the record checks
 * still run beside it.
 */
async function fileEditRefusal(ctx: DocumentHandlerContext, cfg: DocumentEntityConfig, doc: DocumentRow): Promise<DocumentAccessDenial | null> {
  if (cfg.record === "feature_request") return null;
  try {
    if (await fileCanEdit(ctx.serviceClient, ctx.callerId, cfg.record, doc.family_id)) return null;
  } catch (error) {
    console.error("file access:", (error as { message?: string }).message ?? error);
    return { error: "Unable to read the file's access.", status: 500 };
  }
  return { error: VIEW_ONLY, status: 403 };
}

/**
 * What Documents read gives the caller of a client's or engagement's files, so
 * a record's own list and links show no more than the Documents page does.
 * `own` is set at Own: then only the files they started and what they are
 * added to or shared. A feature request's files are not under Documents and pass.
 */
async function documentsReadScope(
  ctx: DocumentHandlerContext,
  cfg: Pick<DocumentEntityConfig, "record">,
): Promise<{ denied: DocumentAccessDenial } | { own: boolean }> {
  if (cfg.record === "feature_request") return { own: false };
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Documents", "read");
  if (!perm.ok) return { denied: { error: perm.error, status: perm.status } };
  return { own: perm.level === LEVEL_OWN };
}

/** The file as its history names it. */
const historyOf = (cfg: Pick<DocumentEntityConfig, "record">, doc: Record<string, unknown>) => ({
  record: cfg.record,
  id: doc.id,
  family_id: doc.family_id,
  file_name: doc.file_name,
});

/** GET ?entityId= every file on the record, newest first, removed ones
 *  included and flagged. Each row says whether this caller may remove it, so
 *  the screen never offers a button the server will refuse. */
export async function handleListDocuments(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  entityIdRaw: string,
): Promise<Response> {
  const entityId = entityIdRaw.trim();
  if (!isUuid(entityId)) {
    // The wire name of the parent id (engagement_id -> engagementId).
    const wireName = cfg.idColumn.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());
    return jsonResponse({ error: `Invalid ${wireName}.` }, request, 400);
  }

  const denied = await cfg.checkAccess(entityId, "read");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  const scope = await documentsReadScope(ctx, cfg);
  if ("denied" in scope) return jsonResponse({ error: scope.denied.error }, request, scope.denied.status);

  // A client's or engagement's files are the ones the caller sees, through the
  // register. Paged, because an unranged read stops at 1,000.
  const { data, error } = await selectAllRows(() => {
    if (cfg.record === "feature_request") {
      return ctx.serviceClient.from(cfg.table).select(columnsFor(cfg)).eq(cfg.idColumn, entityId)
        .order("created_at", { ascending: false }).order("id");
    }
    return registerFor(ctx.serviceClient, ctx.callerId, LIST_COLUMNS, undefined, scope.own)
      .eq("record", cfg.record).eq(cfg.record === "client" ? "client_id" : "engagement_id", entityId)
      .order("created_at", { ascending: false }).order("id");
  });

  if (error) return internalError(request, error, `list ${cfg.entityLabel} documents`);

  const rows = data as unknown as DocumentRow[];
  const uploaderIds = new Set(
    rows.map((r) => r.uploaded_by).filter((id): id is string => typeof id === "string" && !!id),
  );
  const [displayNameById, deleteLevel, today] = await Promise.all([
    buildDisplayNameMap(ctx.serviceClient, uploaderIds),
    documentsDeleteLevel(ctx),
    orgToday(ctx.serviceClient),
  ]);
  let placeHeld: string | null;
  try {
    placeHeld = await heldByPlace(ctx.serviceClient, cfg, entityId);
  } catch (holdError) {
    return internalError(request, holdError, `read ${cfg.entityLabel} hold`);
  }
  const now = new Date();
  // A file removed altogether is the recycle bin's: only for whoever may see it there. Older versions of a live one stay.
  const live = new Set(rows.filter((r) => !r.archived_at).map((r) => r.family_id));
  const shown = cfg.record === "feature_request"
    ? rows
    : rows.filter((r) => removedReadable(!live.has(r.family_id), scope.own ? LEVEL_OWN : LEVEL_ALL, deleteLevel, ctx.callerId, r.uploaded_by));

  return jsonResponse(
    {
      documents: shown.map((row) => {
        // A hold or a retention period comes first: nobody removes those.
        const refusal = row.archived_at
          ? null
          : placeHeld ?? heldOrRetained(row, today) ?? removalRefusal({
            status: row.status,
            uploadedBy: row.uploaded_by,
            callerId: ctx.callerId,
            createdAt: row.created_at,
            now,
            deleteLevel,
          });
        return {
          id: row.id,
          entityId,
          fileName: row.file_name,
          contentType: row.content_type,
          sizeBytes: Number(row.size_bytes ?? 0),
          uploadedByDisplayName: typeof row.uploaded_by === "string"
            ? (displayNameById.get(row.uploaded_by) ?? "Unknown")
            : "Unknown",
          createdAtUtc: typeof row.created_at === "string" ? row.created_at : "",
          documentType: row.document_type,
          status: row.status,
          reference: row.reference ?? null,
          effectiveFrom: row.effective_from ?? null,
          effectiveTo: row.effective_to ?? null,
          note: row.note ?? null,
          custom: row.custom && typeof row.custom === "object" ? row.custom : {},
          restricted: row.restricted === true,
          // Where its content check stands, and what a refusal found.
          inspection: row.inspection ?? "passed",
          inspectionReason: row.inspection_note ?? null,
          familyId: row.family_id,
          version: Number(row.version ?? 1),
          archivedAtUtc: row.archived_at,
          approvalState: row.approval_state ?? "none",
          onHold: row.on_hold === true,
          retainUntil: row.retain_until ?? null,
          canRemove: !row.archived_at && refusal === null,
          removeRefusal: refusal,
          canManageRemoved: !!row.archived_at && mayManageRemoved(deleteLevel, row.uploaded_by, ctx.callerId),
        };
      }),
    },
    request,
  );
}

/** GET ?documentId= a signed URL rather than the bytes. It expires in a
 *  minute so it can't be shared onward. With `preview` the file is being
 *  looked at in the app, not opened: the audit log notes `viewed`. */
export async function handleDocumentUrl(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  documentIdRaw: string,
  preview = false,
): Promise<Response> {
  const documentId = documentIdRaw.trim();
  if (!isUuid(documentId)) {
    return jsonResponse({ error: "Invalid documentId." }, request, 400);
  }
  const scope = await documentsReadScope(ctx, cfg);
  if ("denied" in scope) return jsonResponse({ error: scope.denied.error }, request, scope.denied.status);

  const { doc, error } = await readDocument(ctx, cfg, documentId);
  if (error) return internalError(request, error, `read ${cfg.entityLabel} document`);
  if (!doc) return jsonResponse({ error: "Document not found." }, request, 404);

  // Gate on the parent, not the child id, so a guessed documentId can't read
  // around an Own-level grant.
  const denied = await cfg.checkAccess(String(doc[cfg.idColumn]), "read");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);

  // At Documents Own, a file outside the caller's uploads and reach reads as not there.
  if (scope.own) {
    const { count, error: ownError } = await registerFor(ctx.serviceClient, ctx.callerId, "id", { count: "exact", head: true }, true)
      .eq("record", cfg.record).eq("id", documentId);
    if (ownError) return internalError(request, ownError, `read ${cfg.entityLabel} document`);
    if (!count) return jsonResponse({ error: "Document not found." }, request, 404);
  }

  if (doc.archived_at && cfg.record !== "feature_request") {
    try {
      if (!(await removedFileReadable(ctx.serviceClient, ctx.callerId, scope.own ? LEVEL_OWN : LEVEL_ALL, doc.family_id, [doc.uploaded_by]))) {
        return jsonResponse({ error: "Document not found." }, request, 404);
      }
    } catch (removedError) {
      return internalError(request, removedError, "read document state");
    }
  }

  const unchecked = inspectionRefusal(doc.inspection, doc.inspection_note);
  if (unchecked) return jsonResponse({ error: unchecked }, request, 409);

  const { data: signed, error: signError } = await ctx.serviceClient
    .storage
    .from(cfg.bucket)
    .createSignedUrl(doc.storage_path, 60, { download: doc.file_name });

  if (signError || !signed?.signedUrl) {
    return internalError(request, signError, `sign ${cfg.entityLabel} document`);
  }
  if (preview && cfg.record !== "feature_request") await writeAudit(ctx.serviceClient, fileEntry(historyOf(cfg, doc), "viewed", ctx.callerId));
  else await logDocumentEvent(ctx.serviceClient, historyOf(cfg, doc), "opened", ctx.callerId);
  return jsonResponse({ url: signed.signedUrl, fileName: doc.file_name }, request);
}

/**
 * The kinds of file and the size the organisation allows, and the checks on
 * an upload it has switched off. Read on each upload, so a change takes hold
 * at once.
 */
async function uploadRules(serviceClient: ServiceClient): Promise<UploadRules & { checksOff: string[] }> {
  const { data, error } = await serviceClient
    .from("organisations").select("upload_types, upload_max_mb, upload_checks_off").order("created_at").limit(1).maybeSingle();
  if (error) throw error;
  return { ...storedUploadRules(data?.upload_types, data?.upload_max_mb), checksOff: parseChecksOff(data?.upload_checks_off) ?? [] };
}

/** POST { entityId, fileName, contentType, sizeBytes }: validates, then mints
 *  a signed upload URL so the bytes go straight to storage. */
export async function handleDocumentUploadUrl(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const entityId = typeof payload.entityId === "string" ? payload.entityId.trim() : "";
  const fileName = typeof payload.fileName === "string" ? payload.fileName.trim() : "";
  const contentType = typeof payload.contentType === "string" ? payload.contentType.trim() : "";
  const sizeBytes = Number(payload.sizeBytes ?? 0);

  if (!isUuid(entityId)) {
    return jsonResponse({ error: "Invalid entityId." }, request, 400);
  }

  const invalid = validateDocument({ fileName, contentType, sizeBytes }, await uploadRules(ctx.serviceClient));
  if (invalid) return jsonResponse({ error: invalid }, request, 400);

  const denied = await cfg.checkAccess(entityId, "write");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);

  const path = documentStoragePath(entityId, crypto.randomUUID(), fileName);
  const held = await grantUploads(ctx, [path]);
  if (held) return jsonResponse({ error: held }, request, held === TOO_MANY_UPLOADS ? 409 : 500);
  const { data: signed, error: signError } = await ctx.serviceClient
    .storage
    .from(cfg.bucket)
    .createSignedUploadUrl(path);

  if (signError || !signed?.token) {
    return internalError(request, signError, `sign ${cfg.entityLabel} document upload`);
  }

  return jsonResponse({ path, token: signed.token }, request);
}

/** How many upload addresses one person may hold that have not been filed yet. */
export const MAX_UPLOADS_WAITING = 300;
const TOO_MANY_UPLOADS = "You have too many uploads that were never finished. Try again tomorrow, or ask an administrator.";

/**
 * Notes the upload addresses about to be handed to the caller, so only they
 * can file what is sent to them, and so one person can't collect addresses
 * without end. Gives back why not, or null when they are noted.
 */
async function grantUploads(ctx: DocumentHandlerContext, paths: string[]): Promise<string | null> {
  if (paths.length === 0) return null;
  const { data, error } = await ctx.serviceClient.rpc("grant_uploads", { p_owner: ctx.callerId, p_paths: paths, p_cap: MAX_UPLOADS_WAITING });
  if (error) {
    console.error("grant uploads:", error.message ?? error);
    return "An unexpected error occurred. Please try again.";
  }
  return data === true ? null : TOO_MANY_UPLOADS;
}

/** Which of these upload addresses were given to the caller and are still to be filed. Nothing is taken. */
async function heldUploads(ctx: DocumentHandlerContext, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const { data, error } = await ctx.serviceClient.from("upload_grants").select("path").eq("owner", ctx.callerId).in("path", paths);
  if (error) throw error;
  return new Set((data ?? []).map((row: { path: unknown }) => String(row.path)));
}

/**
 * Throws away an upload that is not going to be filed: its address is taken
 * first, and only whoever takes it removes what was sent there, so the same
 * request sent twice can't delete a file the other one just filed.
 */
async function dropUpload(ctx: DocumentHandlerContext, bucket: string, path: string): Promise<void> {
  try {
    if ((await claimUploads(ctx, [path])).has(path)) await ctx.serviceClient.storage.from(bucket).remove([path]);
  } catch (error) {
    // Left behind, it is cleared by the nightly sweep.
    console.error("drop upload:", (error as { message?: string }).message ?? error);
  }
}

/** Takes the caller's own upload addresses out of the note, giving back the ones that were theirs. Each is good once. */
async function claimUploads(ctx: DocumentHandlerContext, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const { data, error } = await ctx.serviceClient.from("upload_grants").delete().eq("owner", ctx.callerId).in("path", paths).select("path");
  if (error) throw error;
  return new Set((data ?? []).map((row: { path: unknown }) => String(row.path)));
}

/** What a bulk filing reads once for all its files: the upload rules, the
 *  record's categories and which of the uploads were the caller's to file. It
 *  has also asked whether the caller may add to the record. */
interface BulkFiling {
  rules: UploadRules & { checksOff: string[] };
  allowed: AllowedTypes;
  granted: Set<string>;
}

/** POST { entityId, path, fileName, contentType, sizeBytes, metadata,
 *  versionOf? }: after the browser's upload, check the object landed and write
 *  the row. `versionOf` names any version of a file on the same record; the
 *  upload becomes its next version. With `bulk` it is one file of many: it is
 *  filed without being opened, as still to be checked, and the worker checks
 *  it afterwards. */
export async function handleRegisterDocument(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
  bulk: BulkFiling | null = null,
): Promise<Response> {
  const { serviceClient, callerId } = ctx;
  const entityId = typeof payload.entityId === "string" ? payload.entityId.trim() : "";
  const path = typeof payload.path === "string" ? payload.path.trim() : "";
  const fileName = typeof payload.fileName === "string" ? payload.fileName.trim() : "";
  const contentType = typeof payload.contentType === "string" ? payload.contentType.trim() : "";
  const claimedSize = Number(payload.sizeBytes ?? 0);
  const versionOf = typeof payload.versionOf === "string" ? payload.versionOf.trim() : "";

  if (!isUuid(entityId)) {
    return jsonResponse({ error: "Invalid entityId." }, request, 400);
  }
  // The path must sit in this entity's folder, so a register call can't claim an
  // object uploaded for another record.
  if (!path.startsWith(`${entityId}/`) || path.includes("..")) {
    return jsonResponse({ error: "That upload does not belong to this record." }, request, 400);
  }
  if (versionOf && !isUuid(versionOf)) {
    return jsonResponse({ error: "Invalid versionOf." }, request, 400);
  }

  const rules = bulk?.rules ?? await uploadRules(serviceClient);
  const invalid = validateDocument({ fileName, contentType, sizeBytes: claimedSize }, rules);
  if (invalid) return jsonResponse({ error: invalid }, request, 400);

  // A bulk filing has asked this once already, for the record all its files go to.
  if (!bulk) {
    const denied = await cfg.checkAccess(entityId, "write");
    if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  }

  // Only the person the upload address was given to may file what was sent to it. It is taken just
  // before the file is filed, so a request refused for something that can be put right can be sent again.
  let granted: Set<string>;
  try {
    granted = bulk?.granted ?? await heldUploads(ctx, [path]);
  } catch (grantError) {
    return internalError(request, grantError, "read upload grant");
  }
  if (!granted.has(path)) return jsonResponse({ error: "That upload does not belong to this record." }, request, 400);

  // A path that is already a file's is that file, not a new upload. Refused here,
  // before any of the clean-ups below could delete what it holds.
  const { data: claimed, error: claimedError } = await serviceClient.from(cfg.table).select("id").eq("storage_path", path).limit(1).maybeSingle();
  if (claimedError) return internalError(request, claimedError, `read ${cfg.entityLabel} document`);
  if (claimed) return jsonResponse({ error: "That upload does not belong to this record." }, request, 400);

  // A new file can go straight into a folder of its record. A new version
  // stays where the file already is.
  let folderId: string | null = null;
  if (payload.folderId && !versionOf && (cfg.record === "client" || cfg.record === "engagement")) {
    const named = typeof payload.folderId === "string" ? payload.folderId : "";
    if (!isUuid(named)) return jsonResponse({ error: "Invalid folder." }, request, 400);
    const off = switchedOffError(await loadOrgLocale(serviceClient), { client: false, engagement: false, folder: true });
    if (off) return jsonResponse({ error: off }, request, 400);
    let place;
    try {
      place = await placeFor(serviceClient, callerId, "folder", named);
    } catch (folderError) {
      return internalError(request, folderError, "read folder");
    }
    // A folder the caller doesn't see reads as not there.
    if (!place || !place.seen || place.recordId !== entityId) return jsonResponse({ error: "That folder is not on this record." }, request, 400);
    if (!place.canEdit) return jsonResponse({ error: "You can't add files to that folder." }, request, 403);
    folderId = named;
  }

  // A new version joins the family of the file it replaces, one above that
  // family's highest version (removed versions included, so a number is never
  // reused). It must be a file on this record.
  let family: { familyId: string; version: number } | null = null;
  // The caller has this file checked out, so their new version checks it back in.
  let heldOut = false;
  // The category the replaced file has, which its new version may keep even if it has since been switched off.
  let keep: string | null = null;
  if (versionOf) {
    const { doc: source, error: sourceError } = await readDocument(ctx, cfg, versionOf);
    if (sourceError) return internalError(request, sourceError, `read ${cfg.entityLabel} document`);
    if (!source || String(source[cfg.idColumn]) !== entityId) {
      return jsonResponse({ error: "The file this replaces is not on this record." }, request, 400);
    }
    const viewOnly = await fileEditRefusal(ctx, cfg, source);
    if (viewOnly) return jsonResponse({ error: viewOnly.error }, request, viewOnly.status);
    // Someone else has said they are editing it, so a version now would go over their work.
    if (cfg.record !== "feature_request") {
      try {
        const live = liveCheckout(await readCheckout(serviceClient, source.family_id), new Date());
        if (live) {
          const { timeZone, dateFormat } = await loadOrgLocale(serviceClient);
          const busy = checkOutRefusal(callerId, live, timeZone, dateFormat);
          if (busy) return jsonResponse({ error: busy }, request, 409);
          heldOut = true;
        }
      } catch (checkoutError) {
        return internalError(request, checkoutError, "read check-out");
      }
    }
    // A new version sits where its family does (the database holds to that too).
    folderId = typeof source.folder_id === "string" ? source.folder_id : null;
    keep = typeof source.document_type === "string" ? source.document_type : null;
    const { data: top, error: topError } = await serviceClient
      .from(cfg.table)
      .select("version")
      .eq(familyColumn(cfg), source.family_id)
      .order("version", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (topError) return internalError(request, topError, `read ${cfg.entityLabel} document versions`);
    family = { familyId: source.family_id, version: Number(top?.version ?? source.version) + 1 };
  }

  // No details sent: Other and Final, checked like any others, so a record that doesn't offer Other or a
  // category with a required field is not got round by leaving them out.
  let metadata;
  let allowed: Awaited<ReturnType<typeof allowedDocumentTypes>>;
  try {
    allowed = keep !== null || !bulk ? await allowedDocumentTypes(serviceClient, cfg.record, entityId, keep) : bulk.allowed;
    const sent = payload.metadata === undefined
      ? { documentType: legacyMetadata().documentType, status: legacyMetadata().status }
      : payload.metadata && typeof payload.metadata === "object" ? payload.metadata as Record<string, unknown> : {};
    metadata = parseDocumentMetadata(allowed, sent);
  } catch (typesError) {
    return internalError(request, typesError, "read document categories");
  }
  if (!metadata.ok) return jsonResponse({ error: metadata.error }, request, 400);
  // An answer to a unique field that another file already has is refused; a new version may keep its file's own.
  if (cfg.record !== "feature_request") {
    try {
      const scope = await fileAnswerScope(serviceClient, await recordTeamId(serviceClient, cfg.record, entityId), allowed.ids?.[metadata.value.documentType] ?? null);
      const taken = await takenAnswer(serviceClient, "file", allowed.fields?.[metadata.value.documentType] ?? [], metadata.value.custom, family?.familyId ?? null, scope);
      if (taken) return jsonResponse({ error: taken }, request, 400);
    } catch (uniqueError) {
      return internalError(request, uniqueError, "check unique answers");
    }
  }

  // A new file needs a name nothing else here has; a new version keeps its family's place.
  if (!family && cfg.record !== "feature_request") {
    try {
      if (await fileNameTaken(serviceClient, cfg, entityId, folderId, fileName, null)) {
        // The upload has landed already; it isn't kept.
        await dropUpload(ctx, cfg.bucket, path);
        return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
      }
    } catch (nameError) {
      return internalError(request, nameError, `check ${cfg.entityLabel} document name`);
    }
  }

  // Confirm the object landed, and take the size from storage rather than the
  // caller where we can (the bucket limit already bounded the upload).
  const objectName = path.slice(entityId.length + 1);
  const { data: listed, error: listError } = await serviceClient
    .storage
    .from(cfg.bucket)
    .list(entityId, { search: objectName });
  if (listError) return internalError(request, listError, `stat ${cfg.entityLabel} document`);
  const object = (listed ?? []).find((o: { name?: string }) => o?.name === objectName);
  if (!object) {
    return jsonResponse({ error: "That file has not finished uploading. Try again." }, request, 400);
  }
  // What actually arrived is opened and checked before it is filed: it has to
  // be the kind its name says, with nothing in it that runs. The organisation
  // can switch each check off. One of a bulk filing is checked afterwards.
  if (!bulk) {
    const { data: stored, error: readError } = await serviceClient.storage.from(cfg.bucket).download(path);
    if (readError || !stored) return internalError(request, readError, `read ${cfg.entityLabel} document`);
    const refusal = await inspectFile(new Uint8Array(await stored.arrayBuffer()), fileName, rules.checksOff);
    if (refusal) {
      await dropUpload(ctx, cfg.bucket, path);
      console.warn("upload refused on inspection", cfg.record, entityId, callerId, refusal);
      return jsonResponse({ error: refusal }, request, 400);
    }
  }

  const storedSize = Number(
    (object as { metadata?: { size?: unknown; contentLength?: unknown } }).metadata?.size ??
      (object as { metadata?: { size?: unknown; contentLength?: unknown } }).metadata?.contentLength ??
      claimedSize,
  );

  // Now the address is used up: whoever takes it files the upload, and nobody files it twice.
  try {
    if (!(await claimUploads(ctx, [path])).has(path)) return jsonResponse({ error: "That upload does not belong to this record." }, request, 400);
  } catch (grantError) {
    return internalError(request, grantError, "take upload grant");
  }

  const m = metadata.value;
  const version = {
    file_name: fileName,
    content_type: contentType,
    size_bytes: storedSize,
    storage_path: path,
    uploaded_by: callerId,
    document_type: m.documentType,
    status: m.status,
    reference: m.reference,
    effective_from: m.effectiveFrom,
    effective_to: m.effectiveTo,
    note: m.note,
  };
  // A client's or engagement's file and its version are filed together, the number worked out there.
  const { data: inserted, error: insertError } = cfg.record === "feature_request"
    ? await serviceClient
      .from(cfg.table)
      .insert({ [cfg.idColumn]: entityId, ...version, ...(family ? { family_id: family.familyId, version: family.version } : {}) })
      .select("id, family_id")
      .single()
    : await serviceClient.rpc("insert_document", {
      p_record: cfg.record,
      p_record_id: entityId,
      p_folder: folderId,
      p_family: family?.familyId ?? null,
      p_row: { ...version, custom: m.custom, ...(bulk ? { inspection: "pending" } : {}) },
    });

  if (insertError || !inserted?.id) {
    // Don't leave the object orphaned in the bucket if its row never landed.
    await serviceClient.storage.from(cfg.bucket).remove([path]);
    // A name already live here: another file filed at the same moment, or a version that renames it.
    if (clashOf(insertError) === "name") return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
    // Two new versions of one file at once: the (file, version) key refuses
    // the second rather than numbering both the same.
    if (clashOf(insertError) === "version") {
      return jsonResponse({ error: "Someone else added a version of this file just now. Try again." }, request, 409);
    }
    // Its category was renamed or deleted between the check and now.
    if (String((insertError as { message?: string } | null)?.message ?? "").includes("Unknown document category")) {
      return jsonResponse({ error: "That document category no longer exists. Choose another and try again." }, request, 400);
    }
    return internalError(request, insertError, `${cfg.entityLabel} document insert`);
  }
  await logDocumentEvent(
    serviceClient,
    { record: cfg.record, id: inserted.id, family_id: inserted.family_id, file_name: fileName },
    family ? "version_added" : "uploaded",
    callerId,
    family ? `Version ${family.version}` : null,
  );
  if (family && heldOut) {
    const { error: checkInError } = await serviceClient.from("document_checkouts").delete().eq("family_id", family.familyId);
    // The version is filed either way; a check-out left behind lapses on its own.
    if (checkInError) console.error("check in after a new version:", checkInError.message);
    else await logDocumentEvent(serviceClient, { record: cfg.record, id: inserted.id, family_id: inserted.family_id, file_name: fileName }, "checked_in", callerId, "With a new version");
  }

  return jsonResponse({ message: "Document attached.", id: inserted.id }, request);
}

/** The files a bulk request names, or the response that refuses the request. */
function bulkFiles(request: Request, payload: Record<string, unknown>): Record<string, unknown>[] | Response {
  const files = Array.isArray(payload.files) ? payload.files : [];
  if (files.length === 0) return jsonResponse({ error: "Name at least one file." }, request, 400);
  if (files.length > MAX_BULK_FILES) {
    return jsonResponse({ error: `That is too many files at once. Send ${MAX_BULK_FILES} or fewer.` }, request, 400);
  }
  return files.map((f) => (f && typeof f === "object" ? f as Record<string, unknown> : {}));
}

/**
 * POST { entityId, files: [{ fileName, contentType, sizeBytes }] }: signed
 * upload URLs for up to 100 files at once, each checked as a single one is.
 * A file that is refused doesn't stop the rest.
 */
export async function handleDocumentUploadUrls(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const entityId = typeof payload.entityId === "string" ? payload.entityId.trim() : "";
  if (!isUuid(entityId)) return jsonResponse({ error: "Invalid entityId." }, request, 400);
  const files = bulkFiles(request, payload);
  if (files instanceof Response) return files;
  const denied = await cfg.checkAccess(entityId, "write");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  const rules = await uploadRules(ctx.serviceClient);

  // Every file's path is settled first, so the addresses are noted in one go before any is made.
  const planned = files.map((file) => {
    const fileName = typeof file.fileName === "string" ? file.fileName.trim() : "";
    const contentType = typeof file.contentType === "string" ? file.contentType.trim() : "";
    const invalid = validateDocument({ fileName, contentType, sizeBytes: Number(file.sizeBytes ?? 0) }, rules);
    return { fileName, invalid, path: invalid ? "" : documentStoragePath(entityId, crypto.randomUUID(), fileName) };
  });
  const held = await grantUploads(ctx, planned.filter((p) => !p.invalid).map((p) => p.path));
  if (held) return jsonResponse({ error: held }, request, held === TOO_MANY_UPLOADS ? 409 : 500);

  const uploads = await Promise.all(planned.map(async ({ fileName, invalid, path }) => {
    if (invalid) return { fileName, ok: false as const, error: invalid };
    const { data: signed, error } = await ctx.serviceClient.storage.from(cfg.bucket).createSignedUploadUrl(path);
    if (error || !signed?.token) {
      console.error(`sign ${cfg.entityLabel} document upload:`, error?.message ?? error);
      return { fileName, ok: false as const, error: "An unexpected error occurred. Please try again." };
    }
    return { fileName, ok: true as const, path, token: signed.token };
  }));
  const done = uploads.filter((u) => u.ok).length;
  return jsonResponse({ uploads, done, failed: uploads.length - done }, request);
}

/**
 * POST { entityId, files: [{ path, fileName, contentType, sizeBytes, metadata,
 * folderId?, versionOf? }] }: file up to 100 uploads in one request. Each goes
 * through the single register's checks, except that it is not opened here: it
 * is filed as still to be checked and a job checks them all afterwards. A file
 * that is refused doesn't stop the rest.
 */
export async function handleRegisterDocuments(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const { serviceClient, callerId } = ctx;
  const entityId = typeof payload.entityId === "string" ? payload.entityId.trim() : "";
  if (!isUuid(entityId)) return jsonResponse({ error: "Invalid entityId." }, request, 400);
  const files = bulkFiles(request, payload);
  if (files instanceof Response) return files;
  const denied = await cfg.checkAccess(entityId, "write");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  let granted: Set<string>;
  try {
    granted = await heldUploads(ctx, files.map((file) => (typeof file.path === "string" ? file.path.trim() : "")).filter((p) => p !== ""));
  } catch (grantError) {
    return internalError(request, grantError, "read upload grants");
  }
  let bulk: BulkFiling;
  try {
    bulk = {
      rules: await uploadRules(serviceClient),
      allowed: await allowedDocumentTypes(serviceClient, cfg.record, entityId),
      granted,
    };
  } catch (rulesError) {
    return internalError(request, rulesError, "read upload rules");
  }

  const results: ({ path: string; ok: true; id: string } | { path: string; ok: false; error: string })[] = [];
  // One at a time, so two files of one name can't both pass the name check.
  for (const file of files) {
    const path = typeof file.path === "string" ? file.path.trim() : "";
    let response: Response;
    try {
      response = await handleRegisterDocument(ctx, cfg, request, { ...file, entityId }, bulk);
    } catch (error) {
      response = internalError(request, error, `bulk ${cfg.entityLabel} document`);
    }
    const body = await response.json().catch(() => null);
    results.push(response.ok && typeof body?.id === "string"
      ? { path, ok: true, id: body.id }
      : { path, ok: false, error: typeof body?.error === "string" ? body.error : "An unexpected error occurred. Please try again." });
  }

  // The files are filed; now their contents are checked, in the background.
  const filed = results.filter((r) => r.ok).map((r) => (r as { id: string }).id);
  let jobId: string | null = null;
  if (filed.length > 0) {
    const { data: place } = await serviceClient
      .from(cfg.record === "client" ? "clients" : "engagements").select("name, team_id").eq("id", entityId).maybeSingle();
    try {
      jobId = await queueJob(serviceClient, {
        kind: "inspect_uploads",
        teamId: typeof place?.team_id === "string" ? place.team_id : null,
        createdBy: callerId,
        payload: { record: cfg.record, name: place?.name ?? null, versionIds: filed },
        total: filed.length,
      });
    } catch (queueError) {
      // They stay marked as still to be checked, which nobody can open: say so rather than pretend.
      return internalError(request, queueError, "queue upload checks");
    }
  }
  return jsonResponse({ results, done: filed.length, failed: results.length - filed.length, jobId }, request);
}

/** The team of the client or engagement a file is on, for the scope of its unique answers. Throws on a database error. */
async function recordTeamId(serviceClient: ServiceClient, record: string, entityId: string): Promise<string | null> {
  if (record !== "client" && record !== "engagement") return null;
  const { data, error } = await serviceClient
    .from(record === "client" ? "clients" : "engagements").select("team_id").eq("id", entityId).maybeSingle();
  if (error) throw error;
  return typeof data?.team_id === "string" ? data.team_id : null;
}

/**
 * Who may change a file's details: anyone with write on its record, or the
 * Documents write grant (All, or Own on their own upload). Taking a file out
 * of Signed needs the Documents grant either way, since Signed is what stops
 * it being removed.
 */
export async function documentEditRefusal(
  ctx: DocumentHandlerContext,
  doc: DocumentRow,
  nextStatus: string,
  recordWriteAllowed: boolean,
): Promise<string | null> {
  const writeLevel = await callerLevel(ctx.serviceClient, ctx.callerId, "Documents", "write");
  const documentsGrant = writeLevel >= LEVEL_ALL || (writeLevel === LEVEL_OWN && doc.uploaded_by === ctx.callerId);
  if (!recordWriteAllowed && !documentsGrant) {
    return "You don't have permission to change this document's details.";
  }
  if (doc.status === "Signed" && nextStatus !== "Signed" && !documentsGrant) {
    return "Only someone who can manage documents can take a document out of Signed.";
  }
  return null;
}

/** Applies validated metadata to one file against its record. Used by the
 *  record functions and the Documents page. */
export async function updateDocumentMetadata(
  ctx: DocumentHandlerContext,
  cfg: Pick<DocumentEntityConfig, "table" | "idColumn" | "record" | "entityLabel">,
  request: Request,
  doc: DocumentRow,
  rawMetadata: unknown,
  recordWriteAllowed: boolean,
  /** The client or engagement the file is on. */
  entityId: string,
): Promise<Response> {
  // The type it already has stays allowed, even if its category is now off.
  const allowed = await allowedDocumentTypes(ctx.serviceClient, cfg.record, entityId, String(doc.document_type ?? ""));
  const parsed = parseDocumentMetadata(allowed, rawMetadata && typeof rawMetadata === "object" ? rawMetadata as Record<string, unknown> : {});
  if (!parsed.ok) return jsonResponse({ error: parsed.error }, request, 400);
  if (doc.archived_at) return jsonResponse({ error: "Restore this document before changing it." }, request, 400);
  if (doc.approval_state === "pending") {
    return jsonResponse({ error: "This document is waiting for approval and can't change until it's decided." }, request, 400);
  }
  // Its type sets how long it's kept, so that is fixed once approved.
  if (doc.approval_state === "approved" && parsed.value.documentType !== doc.document_type) {
    return jsonResponse({ error: "An approved document's type can't change. Upload a new version instead." }, request, 400);
  }

  const refusal = await documentEditRefusal(ctx, doc, parsed.value.status, recordWriteAllowed);
  if (refusal) return jsonResponse({ error: refusal }, request, 403);
  // Asked only of someone who may save, so a refusal tells nobody else about other files' answers.
  if (cfg.record !== "feature_request") {
    try {
      const scope = await fileAnswerScope(ctx.serviceClient, await recordTeamId(ctx.serviceClient, cfg.record, entityId), allowed.ids?.[parsed.value.documentType] ?? null);
      const taken = await takenAnswer(ctx.serviceClient, "file", allowed.fields?.[parsed.value.documentType] ?? [], parsed.value.custom, doc.family_id, scope);
      if (taken) return jsonResponse({ error: taken }, request, 400);
    } catch (uniqueError) {
      return internalError(request, uniqueError, "check unique answers");
    }
  }

  const m = parsed.value;
  let save = ctx.serviceClient
    .from(cfg.table)
    .update({
      // A client's or engagement's file keeps its category by id; a feature request's type is a word.
      ...(cfg.record === "feature_request" ? { document_type: m.documentType } : { category_id: allowed.ids?.[m.documentType], custom: m.custom }),
      status: m.status,
      reference: m.reference,
      effective_from: m.effectiveFrom,
      effective_to: m.effectiveTo,
      note: m.note,
      updated_at: new Date().toISOString(),
      updated_by: ctx.callerId,
    })
    .eq("id", doc.id);
  // Sent, or decided, between the checks above and now: those checks no longer hold, so nothing is saved.
  if (cfg.record !== "feature_request") save = save.eq("approval_state", doc.approval_state);
  const { data: saved, error } = await save.select("id");
  if (error) return internalError(request, error, `update ${cfg.entityLabel} document`);
  if (!saved?.length) return jsonResponse({ error: "This document's approval changed just now. Close it and open it again." }, request, 409);
  await logDocumentEvent(
    ctx.serviceClient,
    historyOf(cfg, doc),
    "details_changed",
    ctx.callerId,
    // The status is the change people look for; the rest is in the details.
    m.status !== doc.status ? `Status: ${doc.status} to ${m.status}` : null,
  );

  return jsonResponse({ message: "Document updated." }, request);
}

/** POST { documentId, metadata }: change a file's details from its record. */
export async function handleUpdateDocument(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const documentId = typeof payload.documentId === "string" ? payload.documentId.trim() : "";
  if (!isUuid(documentId)) return jsonResponse({ error: "Invalid documentId." }, request, 400);

  const { doc, error } = await readDocument(ctx, cfg, documentId);
  if (error) return internalError(request, error, `read ${cfg.entityLabel} document`);
  if (!doc) return jsonResponse({ error: "Document not found." }, request, 404);

  // Read on the record is the floor (an Own grant can't reach around it); write
  // on it is one of the two ways to be allowed to edit.
  const readDenied = await cfg.checkAccess(String(doc[cfg.idColumn]), "read");
  if (readDenied) return jsonResponse({ error: readDenied.error }, request, readDenied.status);
  const writeDenied = await cfg.checkAccess(String(doc[cfg.idColumn]), "write");
  const viewOnly = await fileEditRefusal(ctx, cfg, doc);
  if (viewOnly) return jsonResponse({ error: viewOnly.error }, request, viewOnly.status);

  return updateDocumentMetadata(ctx, cfg, request, doc, payload.metadata, writeDenied === null, String(doc[cfg.idColumn]));
}

/** POST { documentId }: Remove archives. The row and bytes stay, hidden and
 *  restorable. removalRefusal decides who may; a Signed file is never
 *  removed. */
export async function handleDeleteDocument(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const found = await removable(ctx, cfg, request, payload);
  if (found instanceof Response) return found;
  const { doc } = found;
  if (doc.archived_at) return jsonResponse({ message: "Document removed." }, request);
  const documentId = doc.id;

  // A delete is in the audit log before it happens.
  const failed = await audited(ctx.serviceClient, request, fileEntry(historyOf(cfg, doc), "removed", ctx.callerId), async () => {
    const { error: archiveError } = await ctx.serviceClient
      .from(cfg.table)
      .update({ archived_at: new Date().toISOString(), archived_by: ctx.callerId })
      .eq("id", documentId);
    // Without this version the file goes by its earlier version's name, which another file here may now have.
    if (clashOf(archiveError) === "name") {
      return jsonResponse({ error: "Another file here now has the name this file's earlier version had, so it can't be deleted. Rename or move that file first." }, request, 409);
    }
    return archiveError ? internalError(request, archiveError, `remove ${cfg.entityLabel} document`) : null;
  });
  if (failed) return failed;
  await logDocumentEvent(ctx.serviceClient, historyOf(cfg, doc), "removed", ctx.callerId, null, true);

  return jsonResponse({ message: "Document removed." }, request);
}

/**
 * Whether a version could be removed now, answered as handleDeleteDocument
 * would refuse it, without removing it. Deleting a folder with its files asks
 * this for every version first, so the folder goes only if all of them can.
 */
export async function handleRemovalCheck(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const found = await removable(ctx, cfg, request, payload);
  return found instanceof Response ? found : jsonResponse({ message: "It can be removed." }, request);
}

/**
 * Why the caller's access role doesn't let them change this client or engagement, as uploading to it asks:
 * its write role, and at Own a client they created or an engagement of a team of theirs. Null to proceed.
 * A record function's context comes from its read role when the action only needs read, so this is asked
 * here. Throws on a read error.
 */
async function recordWriteRefusal(ctx: DocumentHandlerContext, cfg: DocumentEntityConfig, entityId: string): Promise<DocumentAccessDenial | null> {
  if (cfg.record === "feature_request") return null;
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, cfg.record === "client" ? "Clients" : "Engagements", "write");
  if (!perm.ok) return { error: perm.error, status: perm.status };
  if (perm.level !== LEVEL_OWN) return null;
  if (cfg.record === "client") {
    const { data, error } = await ctx.serviceClient.from("clients").select("created_by").eq("id", entityId).maybeSingle();
    if (error) throw error;
    return data?.created_by === ctx.callerId ? null : { status: 403, error: "That client is not yours." };
  }
  const [{ data, error }, teams] = await Promise.all([
    ctx.serviceClient.from("engagements").select("team_id").eq("id", entityId).maybeSingle(),
    callerTeams(ctx.serviceClient, ctx.callerId),
  ]);
  if (error) throw error;
  return data && teams.teamIds.includes(String(data.team_id)) ? null : { status: 403, error: "That engagement is not one of your teams'." };
}

/** The version named, when the caller may remove it (or it is already removed), or the response that refuses it. */
async function removable(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<{ doc: DocumentRow } | Response> {
  const { serviceClient, callerId } = ctx;

  const documentId = typeof payload.documentId === "string" ? payload.documentId.trim() : "";
  if (!isUuid(documentId)) {
    return jsonResponse({ error: "Invalid documentId." }, request, 400);
  }

  const { doc, error } = await readDocument(ctx, cfg, documentId);
  if (error) return internalError(request, error, `read ${cfg.entityLabel} document`);
  if (!doc) return jsonResponse({ error: "Document not found." }, request, 404);
  if (doc.archived_at) return { doc };

  const deleteLevel = await documentsDeleteLevel(ctx);
  // The uploader's route needs write on the record, as uploading did: the
  // record's write role with its Own scope, and Can edit where it is; the
  // Documents grant only needs read (checkAccess still applies the record's Own
  // scope and archived guard).
  let denied: DocumentAccessDenial | null;
  try {
    denied = deleteLevel > 0 ? null : await recordWriteRefusal(ctx, cfg, String(doc[cfg.idColumn]));
  } catch (writeError) {
    return internalError(request, writeError, `read ${cfg.entityLabel}`);
  }
  denied ??= await cfg.checkAccess(String(doc[cfg.idColumn]), deleteLevel > 0 ? "read" : "write");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  const viewOnly = await fileEditRefusal(ctx, cfg, doc);
  if (viewOnly) return jsonResponse({ error: viewOnly.error }, request, viewOnly.status);

  let placeHeld: string | null;
  try {
    placeHeld = await heldByPlace(serviceClient, cfg, String(doc[cfg.idColumn]));
  } catch (holdError) {
    return internalError(request, holdError, `read ${cfg.entityLabel} hold`);
  }
  const refusal = placeHeld ?? heldOrRetained(doc, await orgToday(serviceClient)) ?? removalRefusal({
    status: doc.status,
    uploadedBy: doc.uploaded_by,
    callerId,
    createdAt: doc.created_at,
    now: new Date(),
    deleteLevel,
  });
  if (refusal) return jsonResponse({ error: refusal }, request, 403);
  return { doc };
}

/** POST { documentId }: restore a removed file. Needs Documents delete (All,
 *  or Own on their own upload). */
export async function handleRestoreDocument(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const documentId = typeof payload.documentId === "string" ? payload.documentId.trim() : "";
  if (!isUuid(documentId)) return jsonResponse({ error: "Invalid documentId." }, request, 400);

  const { doc, error } = await readDocument(ctx, cfg, documentId);
  if (error) return internalError(request, error, `read ${cfg.entityLabel} document`);
  if (!doc) return jsonResponse({ error: "Document not found." }, request, 404);
  if (!doc.archived_at) return jsonResponse({ message: "Document restored." }, request);

  const denied = await cfg.checkAccess(String(doc[cfg.idColumn]), "read");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  if (!mayManageRemoved(await documentsDeleteLevel(ctx), doc.uploaded_by, ctx.callerId)) {
    return jsonResponse({ error: "Only someone who can manage documents can restore a removed file." }, request, 403);
  }
  const viewOnly = await fileEditRefusal(ctx, cfg, doc);
  if (viewOnly) return jsonResponse({ error: viewOnly.error }, request, viewOnly.status);
  // Coming back as its family's latest version, it takes its name back, so nothing else here may have it.
  if (cfg.record !== "feature_request") {
    const { data: later, error: laterError } = await ctx.serviceClient
      .from(cfg.table).select("id").eq(familyColumn(cfg), doc.family_id).is("archived_at", null).gt("version", doc.version).limit(1);
    if (laterError) return internalError(request, laterError, `read ${cfg.entityLabel} document versions`);
    try {
      const folderId = typeof doc.folder_id === "string" ? doc.folder_id : null;
      if ((later ?? []).length === 0 && await fileNameTaken(ctx.serviceClient, cfg, String(doc[cfg.idColumn]), folderId, doc.file_name, doc.family_id)) {
        return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
      }
    } catch (nameError) {
      return internalError(request, nameError, `check ${cfg.entityLabel} document name`);
    }
  }

  const { error: restoreError } = await ctx.serviceClient
    .from(cfg.table)
    .update({ archived_at: null, archived_by: null })
    .eq("id", documentId);
  // Another file took the name between the check and now.
  if (clashOf(restoreError) === "name") return jsonResponse({ error: SAME_FILE_NAME }, request, 409);
  if (restoreError) return internalError(request, restoreError, `restore ${cfg.entityLabel} document`);
  await logDocumentEvent(ctx.serviceClient, historyOf(cfg, doc), "restored", ctx.callerId);

  return jsonResponse({ message: "Document restored." }, request);
}

/** POST { documentId }: erase a removed file for good. Row first, because a
 *  leftover object is invisible but a row pointing at nothing is a broken
 *  download. Documents delete only, and only from the removed list, so
 *  nothing live is one click from gone. */
export async function handlePurgeDocument(
  ctx: DocumentHandlerContext,
  cfg: DocumentEntityConfig,
  request: Request,
  payload: Record<string, unknown>,
): Promise<Response> {
  const documentId = typeof payload.documentId === "string" ? payload.documentId.trim() : "";
  if (!isUuid(documentId)) return jsonResponse({ error: "Invalid documentId." }, request, 400);

  const { doc, error } = await readDocument(ctx, cfg, documentId);
  if (error) return internalError(request, error, `read ${cfg.entityLabel} document`);
  if (!doc) return jsonResponse({ error: "Document not found." }, request, 404);
  if (!doc.archived_at) {
    return jsonResponse({ error: "Remove the document first; only a removed document can be deleted for good." }, request, 400);
  }

  const denied = await cfg.checkAccess(String(doc[cfg.idColumn]), "read");
  if (denied) return jsonResponse({ error: denied.error }, request, denied.status);
  if (!mayManageRemoved(await documentsDeleteLevel(ctx), doc.uploaded_by, ctx.callerId)) {
    return jsonResponse({ error: "Only someone who can manage documents can delete a file for good." }, request, 403);
  }
  const viewOnly = await fileEditRefusal(ctx, cfg, doc);
  if (viewOnly) return jsonResponse({ error: viewOnly.error }, request, viewOnly.status);

  // A file removed before its hold or approval can still be held or retained.
  let held: string | null;
  try {
    held = await heldByPlace(ctx.serviceClient, cfg, String(doc[cfg.idColumn])) ?? heldOrRetained(doc, await orgToday(ctx.serviceClient));
  } catch (holdError) {
    return internalError(request, holdError, `read ${cfg.entityLabel} hold`);
  }
  if (held) return jsonResponse({ error: held }, request, 403);

  // A delete is in the audit log before it happens.
  const failed = await audited(ctx.serviceClient, request, fileEntry(historyOf(cfg, doc), "deleted", ctx.callerId), async () => {
    const { error: deleteError } = await ctx.serviceClient.from(cfg.table).delete().eq("id", documentId);
    return deleteError ? internalError(request, deleteError, `delete ${cfg.entityLabel} document`) : null;
  });
  if (failed) return failed;
  const { error: storageError } = await ctx.serviceClient.storage.from(cfg.bucket).remove([doc.storage_path]);
  if (storageError) console.error(`delete ${cfg.entityLabel} document: 1 stored file left behind`, storageError.message);
  await logDocumentEvent(ctx.serviceClient, historyOf(cfg, doc), "deleted", ctx.callerId, null, true);

  return jsonResponse({ message: "Document deleted." }, request);
}
