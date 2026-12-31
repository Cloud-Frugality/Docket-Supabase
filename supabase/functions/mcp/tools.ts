// The tools an assistant calls, each run through the app's own handlers as the person, so it sees and does
// no more than they could in the app. The document handlers come from document_administration, the client and
// engagement ones from their functions, the board ones from board_administration, the people from
// team_administration and the audit log from audit_administration; the deploy ships them
// beside this function. Each change is also a line in the audit log saying an assistant made it, and which.

import type { ServiceClient } from "../_shared/service-client.ts";
import { callerTeams, LEVEL_OWN, requirePermission } from "../_shared/permissions.ts";
import { DOWNLOADS_AN_HOUR, RATE_LIMIT_RESPONSE, takeAssistantReadToken, takeDownloadToken, takeHeavyReadToken, takeRateLimitToken } from "../_shared/rate-limit.ts";
import { downloadCeilingReached, logAdminEvent, type AdminEventInput } from "../_shared/admin-events.ts";
import { clientsFor, engagementsFor, folderPaths, loadReach, placeFor, registerFor } from "../_shared/document-access-load.ts";
import { ENTITY, handleMoveDocument, handleRenameDocument, type MutationContext } from "../_shared/document-actions.ts";
import { likeExact } from "../_shared/validation.ts";
import { writeAudit } from "../_shared/audit.ts";
import { BOARDS_OFF } from "../_shared/boards.ts";
import { allowedDocumentTypes } from "../_shared/document-categories.ts";
import { loadFormFields } from "../_shared/form-field-sets.ts";
import { effectiveFields, STANDARD_FIELDS, standardColumns, standardFromRow, standardOn } from "../_shared/form-fields.ts";
import type { CategoryField } from "../_shared/document-fields.ts";
import type { AssistantAbility } from "../_shared/assistants.ts";
import { uploadKindOf } from "../_shared/upload-rules.ts";
import { clientDocumentConfig, engagementDocumentConfig, type RecordContext } from "../_shared/record-documents.ts";
import { endingOf, fileText, type FileText, MAX_UNPACKED, pdfRefusal, withoutPictureFilters } from "../_shared/file-text.ts";
import {
  answersByKey, auditEntry, boardPeopleListed, readableEmails, cardLink, cardsMatching, changesSomething, fileLink, imageType, matchPeople, MAX_IMAGE_BYTES, parseToolArgs, pickAllByName,
  pickByName, requiredAnswersRefusal, requiredFieldsRefusal, stagesAfter, textPart, toBase64, uploadBytes, type AuditLineIn, type Person, type Stage,
  type ToolArgs,
  asContent,
  CONTENT_NOTE,
} from "../_shared/mcp-tools.ts";
import { errorResult, imageResult, textResult, type ToolResult } from "../_shared/mcp-protocol.ts";
import type { Reader } from "../document_administration/reading.ts";
import { handleFolders, handleList, handleVersions } from "../document_administration/lists.ts";
import { handleUrl, STORED_FILE_MISSING } from "../document_administration/reads.ts";
import { handleCreateFolder } from "../document_administration/folders.ts";
import { handleUpdate } from "../document_administration/file-changes.ts";
import { MUTATIONS as CLIENT_MUTATIONS } from "../client_administration/actions.ts";
import { MUTATIONS as ENGAGEMENT_MUTATIONS, ownEngagementRefusal } from "../engagement_administration/actions.ts";
import { boardPeople, boardsEnabled, callerOf, loadBoard, type Board, type BoardContext } from "../board_administration/context.ts";
import { MUTATIONS as BOARD_MUTATIONS, READS as BOARD_READS } from "../board_administration/actions.ts";
import { isGlobalAdmin, type TeamContext } from "../team_administration/context.ts";
import { readMembers, readOrganisationAndTeams } from "../team_administration/teams.ts";
import { loadReader, type AuditContext } from "../audit_administration/context.ts";
import { readDashboard, readItem, readLog, readPeople, readScopes } from "../audit_administration/reads.ts";
import { readStorage } from "../team_administration/storage.ts";

type Row = Record<string, unknown>;
type Place = "client" | "engagement";

/** Who is asking: the person, and the app asking for them. */
export interface ToolContext {
  request: Request;
  serviceClient: ServiceClient;
  callerId: string;
  clientId: string;
  clientName: string;
  /** What this app may do for the person (the organisation's list for its service and their own), for the arguments that need another ability. */
  abilities: readonly AssistantAbility[];
}

const json = (value: unknown) => textResult(JSON.stringify(value));
const TOO_MANY = errorResult(RATE_LIMIT_RESPONSE.error);

/**
 * A handler's answer: its body, or the tool error carrying its message. A handler's own failure says only that
 * something went wrong, so it is told with what was being done.
 */
async function read(response: Response, doing = "do that"): Promise<Row | ToolResult> {
  const body = await response.json().catch(() => ({})) as Row;
  if (response.ok) return body;
  if (response.status >= 500 || typeof body.error !== "string") return errorResult(`Docket couldn't ${doing} just now. Try again in a minute.`);
  return errorResult(body.error);
}
const isResult = (value: unknown): value is ToolResult => !!value && typeof value === "object" && "content" in value;
const textOf = (result: ToolResult) => result.content.map((c) => (c.type === "text" ? c.text : "")).join(" ");

/** A line in the audit log saying the app searched for the person. */
function searched(ctx: ToolContext, detail: string) {
  return writeAudit(ctx.serviceClient, { actor: ctx.callerId, action: "assistant_searched", kind: "assistant", targetId: ctx.clientId, targetName: ctx.clientName, detail });
}

/** A line in the audit log, on the thing changed, saying the app changed it for the person. */
function changed(ctx: ToolContext, kind: string, targetId: string, targetName: string, what: string) {
  return writeAudit(ctx.serviceClient, {
    actor: ctx.callerId,
    action: "assistant_changed",
    kind,
    targetId,
    targetName,
    detail: `By the assistant "${ctx.clientName || "Unknown app"}": ${what}`,
  });
}

/** A POST to a handler, as the app would send it. */
const posted = (ctx: ToolContext) => new Request(ctx.request.url, { method: "POST", headers: ctx.request.headers });

// ---------------------------------------------------------------- files

/** The person as the Documents page reads for them, or the refusal. */
async function documentReader(ctx: ToolContext): Promise<{ reader: Reader; level: number } | ToolResult> {
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, ENTITY, "read");
  if (!perm.ok) return errorResult(perm.error);
  const reach = await loadReach(ctx.serviceClient, ctx.callerId);
  return { reader: { serviceClient: ctx.serviceClient, callerId: ctx.callerId, own: perm.level === LEVEL_OWN, uploader: null, reach, teamId: null }, level: perm.level };
}

const fileOf = (d: Row) => ({
  fileId: d.familyId,
  name: d.fileName,
  client: d.clientName ?? null,
  engagement: d.record === "engagement" ? d.recordName : null,
  ...(Array.isArray(d.folderPath) ? { folder: d.folderPath.join(" / ") } : {}),
  category: d.documentType ?? null,
  status: d.status ?? null,
  approval: d.approvalState ?? null,
  version: d.version,
  uploadedBy: d.uploadedByDisplayName ?? null,
  createdAt: d.createdAtUtc ?? null,
  link: fileLink({ record: d.record, id: d.id, recordId: d.recordId, folderId: d.folderId, familyId: d.familyId }),
});

async function searchFiles(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const docs = await documentReader(ctx);
  if (isResult(docs)) return docs;
  if (!(await takeHeavyReadToken(ctx.serviceClient, ctx.callerId))) return TOO_MANY;
  const params = new URLSearchParams({ limit: String(args.limit ?? 20), paths: "true" });
  if (args.words) params.set("search", String(args.words));
  if (args.clientId) params.set("clientIds", String(args.clientId));
  if (args.engagementId) params.set("recordIds", String(args.engagementId));
  if (args.folderId) {
    params.set("folderId", String(args.folderId));
    params.set("under", "true");
  }
  if (args.cursor) params.set("cursor", String(args.cursor));
  const body = await read(await handleList(docs.reader, ctx.request, params), "search the files");
  if (isResult(body)) return body;
  const place = args.clientId || args.engagementId || args.folderId;
  await searched(ctx, args.words ? `Files: "${args.words}"` : place ? "Files in a place" : "Every file");
  const files = ((body.documents ?? []) as Row[]).map(fileOf);
  const nextCursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
  // total counts every match, the pages before this one too.
  return json({ files, total: body.total, totalCapped: body.totalCapped === true, more: nextCursor !== null, nextCursor });
}

/** A form field as an assistant is told about it. */
const fieldOf = (f: CategoryField) => ({
  key: f.key, label: f.label, type: f.type, required: f.required, ...(f.options.length ? { options: f.options } : {}), ...(f.help ? { help: f.help } : {}),
});

async function listCategories(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const record: Place = args.engagementId ? "engagement" : "client";
  const recordId = args.clientId ?? args.engagementId;
  if (recordId) {
    const place = await placeFor(ctx.serviceClient, ctx.callerId, record, String(recordId));
    if (!place?.seen) return errorResult(`${record === "client" ? "Client" : "Engagement"} not found. Use list_clients or list_engagements to find one the person can see.`);
  }
  const allowed = await allowedDocumentTypes(ctx.serviceClient, record, recordId ? String(recordId) : null);
  return json(allowed.types.map((name) => ({ name, takesReferenceAndDates: allowed.binding.includes(name), fields: (allowed.fields?.[name] ?? []).map(fieldOf) })));
}

// ---------------------------------------------------------------- places

async function listTeams(ctx: ToolContext): Promise<ToolResult> {
  const teams = await callerTeams(ctx.serviceClient, ctx.callerId);
  if (teams.teamIds.length === 0) return json({ teams: [], globalAdmin: teams.globalAdmin });
  const { data, error } = await ctx.serviceClient.from("teams").select("id, name, is_active").in("id", [...teams.teamIds]).order("name");
  if (error) throw error;
  return json({
    teams: ((data ?? []) as Row[]).map((t) => ({
      teamId: t.id, name: t.name, role: teams.adminTeamIds.includes(String(t.id)) ? "admin" : "member", active: t.is_active !== false,
    })),
    // A global admin may add to every team, not only these.
    globalAdmin: teams.globalAdmin,
  });
}

async function listEngagementTypes(ctx: ToolContext): Promise<ToolResult> {
  const { data, error } = await ctx.serviceClient.from("engagement_types").select("name").eq("is_active", true).order("name").limit(500);
  if (error) throw error;
  return json(((data ?? []) as Row[]).map((t) => t.name));
}

async function listClients(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Clients", "read");
  if (!perm.ok) return errorResult(perm.error);
  let query = clientsFor(ctx.serviceClient, ctx.callerId, "id, code, name, team_id, teams(name)").is("archived_at", null);
  // Own on Clients is the clients they made.
  if (perm.level === LEVEL_OWN) query = query.eq("created_by", ctx.callerId);
  if (args.words) query = query.ilike("name", `%${likeExact(String(args.words))}%`);
  const { data, error } = await query.order("name").order("id").limit(200);
  if (error) throw error;
  return json(((data ?? []) as Row[]).map((c) => ({ clientId: c.id, code: c.code, name: c.name, teamId: c.team_id, team: (c.teams as Row | null)?.name ?? null })));
}

async function listEngagements(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, "Engagements", "read");
  if (!perm.ok) return errorResult(perm.error);
  // Own on Engagements is the ones a team of theirs owns.
  const teams = await callerTeams(ctx.serviceClient, ctx.callerId);
  if (perm.level === LEVEL_OWN && teams.teamIds.length === 0) return json({ engagements: [], nextOffset: null });
  let query = engagementsFor(ctx.serviceClient, ctx.callerId, "id, code, name, status, start_date, end_date, client_id, clients(name), engagement_types(name)")
    .is("archived_at", null);
  if (args.clientId) query = query.eq("client_id", String(args.clientId));
  if (perm.level === LEVEL_OWN) query = query.in("team_id", [...teams.teamIds]);
  const offset = Number(args.offset ?? 0);
  const limit = Number(args.limit ?? 100);
  // One more than asked, to know whether there is another page.
  const { data, error } = await query.order("name").order("id").range(offset, offset + limit);
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  return json({
    engagements: rows.slice(0, limit).map((e) => ({
      engagementId: e.id, code: e.code, name: e.name, clientId: e.client_id, client: (e.clients as Row | null)?.name ?? null, status: e.status,
      type: (e.engagement_types as Row | null)?.name ?? null, startDate: e.start_date ?? null, endDate: e.end_date ?? null,
    })),
    nextOffset: rows.length > limit ? offset + limit : null,
  });
}

async function listFolders(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const docs = await documentReader(ctx);
  if (isResult(docs)) return docs;
  const params = args.clientId
    ? new URLSearchParams({ record: "client", recordId: String(args.clientId) })
    : new URLSearchParams({ record: "engagement", recordId: String(args.engagementId) });
  const body = await read(await handleFolders(docs.reader, ctx.request, params), "list the folders");
  if (isResult(body)) return body;
  return json(((body.folders ?? []) as Row[]).map((f) => ({ folderId: f.id, parentId: f.parentId, name: f.name, files: f.files })));
}

/** A file's versions, newest first, as the Documents page gives them to the person. */
async function versionsOf(ctx: ToolContext, fileId: string): Promise<{ reader: Reader; level: number; versions: Row[] } | ToolResult> {
  const docs = await documentReader(ctx);
  if (isResult(docs)) return docs;
  const { data, error } = await registerFor(ctx.serviceClient, ctx.callerId, "record", undefined, docs.reader.own).eq("family_id", fileId).limit(1);
  if (error) throw error;
  const record = (data as Row[] | null)?.[0]?.record;
  if (typeof record !== "string") return errorResult("File not found. Use search_files to find a file the person can see.");
  const body = await read(await handleVersions(docs.reader, ctx.request, new URLSearchParams({ record, familyId: fileId })), "read the file's versions");
  if (isResult(body)) return body;
  const versions = (body.versions ?? []) as Row[];
  return versions.length ? { ...docs, versions } : errorResult("File not found. Use search_files to find a file the person can see.");
}

const latestOf = (versions: Row[]) => versions.find((v) => !v.archivedAtUtc) ?? versions[0];

/** The file's latest version that is not in the recycle bin, or why there is none. */
async function liveLatest(ctx: ToolContext, fileId: string): Promise<{ reader: Reader; level: number; latest: Row } | ToolResult> {
  const found = await versionsOf(ctx, fileId);
  if (isResult(found)) return found;
  const latest = found.versions.find((v) => !v.archivedAtUtc);
  if (!latest) return errorResult("That file is in the recycle bin. Restore it in Docket first.");
  return { reader: found.reader, level: found.level, latest };
}

async function getFile(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await versionsOf(ctx, String(args.fileId));
  if (isResult(found)) return found;
  const latest = latestOf(found.versions);
  const folderId = typeof latest.folderId === "string" ? latest.folderId : null;
  const paths = folderId ? await folderPaths(ctx.serviceClient, ctx.callerId, [folderId]) : new Map<string, string[]>();
  return json({
    ...fileOf(latest),
    folder: folderId ? (paths.get(folderId) ?? []).join(" / ") : null,
    reference: latest.reference ?? null,
    effectiveFrom: latest.effectiveFrom ?? null,
    effectiveTo: latest.effectiveTo ?? null,
    note: latest.note ?? null,
    submittedAt: latest.submittedAtUtc ?? null,
    submittedBy: latest.submittedByDisplayName ?? null,
    onHold: latest.onHold === true,
    retainUntil: latest.retainUntil ?? null,
    fields: latest.custom ?? {},
    updatedAt: latest.updatedAtUtc ?? null,
    updatedBy: latest.updatedByDisplayName ?? null,
    sizeBytes: latest.sizeBytes,
    versions: found.versions.map((v) => ({
      version: v.version,
      name: v.fileName,
      uploadedBy: v.uploadedByDisplayName ?? null,
      createdAt: v.createdAtUtc ?? null,
      status: v.status ?? null,
      approval: v.approvalState ?? null,
      inRecycleBin: !!v.archivedAtUtc,
    })),
  });
}

const READABLE = ["txt", "csv", "md", "json", "xml", "drawio", "docx", "xlsx", "pptx", "odt", "ods", "odp", "eml", "pdf"];

// The longest a PDF's text read may take. pdf.js has no limit of its own, so a page built to be slow to read would
// hold the worker; it is given up on between pieces of work once this has passed.
const PDF_READ_MS = 20_000;
const PDF_TOO_SLOW = "This PDF takes too long to read here. Open it in Docket instead.";

class TooSlow extends Error {}

/** The work's answer, or TooSlow once the deadline has passed. */
function byDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TooSlow()), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * A PDF's words, through unpdf (pdf.js built to run without a browser). Loaded only when a PDF is read. Looked
 * over first (`pdfRefusal`), as pdf.js would unpack any stream whole, its picture packings taken out
 * (`withoutPictureFilters`) and pictures left alone (`maxImageSize`), as text needs neither, and read a page at a
 * time up to a text limit and a time limit.
 */
/** As much of pdf.js's document and page as is read here. */
interface PdfDocument {
  numPages: number;
  getPage(number: number): Promise<{ getTextContent(): Promise<{ items: unknown[] }>; cleanup(): void }>;
  destroy(): Promise<void>;
}

async function pdfText(bytes: Uint8Array): Promise<FileText> {
  const refused = await pdfRefusal(bytes);
  if (refused) return { ok: false, error: refused };
  const deadline = Date.now() + PDF_READ_MS;
  let pdf: { destroy(): Promise<void> } | undefined;
  let gaveUp = false;
  try {
    const { getDocumentProxy } = await import("npm:unpdf@3.1.0");
    const loading = getDocumentProxy(withoutPictureFilters(bytes), { maxImageSize: 1 }) as Promise<PdfDocument>;
    // One that loads only after the deadline is closed as soon as it has.
    loading.then((late) => (gaveUp ? late.destroy().catch(() => {}) : undefined), () => {});
    const document = await byDeadline(loading, deadline);
    pdf = document;
    const pages: string[] = [];
    let length = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await byDeadline(document.getPage(number), deadline);
      const { items } = await byDeadline(page.getTextContent(), deadline);
      const words = (items as { str?: string; hasEOL?: boolean }[])
        .filter((item) => item.str !== undefined)
        .map((item) => `${item.str}${item.hasEOL ? "\n" : ""}`)
        .join("");
      page.cleanup();
      length += words.length + 1;
      if (length > MAX_UNPACKED) return { ok: false, error: "This PDF holds more text than can be read here. Open it in Docket instead." };
      pages.push(words);
    }
    // As unpdf's own mergePages gave it.
    return { ok: true, text: pages.join("\n").replace(/\s+/g, " ").trim() };
  } catch (error) {
    if (error instanceof TooSlow) {
      gaveUp = true;
      return { ok: false, error: PDF_TOO_SLOW };
    }
    console.error("pdf text:", error instanceof Error ? error.message : error);
    return { ok: false, error: "This PDF could not be read." };
  } finally {
    // Destroying stops pdf.js's work on a page it was still reading.
    await pdf?.destroy().catch(() => {});
  }
}

async function readFile(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await versionsOf(ctx, String(args.fileId));
  if (isResult(found)) return found;
  const version = args.version === undefined ? latestOf(found.versions) : found.versions.find((v) => v.version === args.version);
  if (!version) return errorResult(`That file has no version ${args.version}. It has versions 1 to ${Math.max(...found.versions.map((v) => Number(v.version)))}.`);
  if (version.archivedAtUtc) return errorResult("That version is in the recycle bin.");
  const name = String(version.fileName ?? "");
  const ending = endingOf(name);
  const picture = imageType(ending);
  if (!picture && !READABLE.includes(ending)) return errorResult(`A .${ending || "file"} file can't be read as text.`);
  // Sent as base64 in the answer, so a large picture would crowd out everything else.
  if (picture && Number(version.sizeBytes ?? 0) > MAX_IMAGE_BYTES) {
    return errorResult(`This picture is ${Math.ceil(Number(version.sizeBytes) / 1024)} KB; an assistant is shown pictures up to ${MAX_IMAGE_BYTES / 1024} KB. Open it in Docket instead.`);
  }
  // A read is a download, from the same buckets as the app's.
  if (!(await takeDownloadToken(ctx.serviceClient, ctx.callerId, downloadCeilingReached(ctx.serviceClient, ctx.callerId, DOWNLOADS_AN_HOUR)))) return TOO_MANY;
  const params = new URLSearchParams({ record: String(version.record), documentId: String(version.id), purpose: "assistant" });
  const link = await read(await handleUrl(found.reader, ctx.request, params, found.level), "fetch the file");
  if (isResult(link)) return link;
  const fetched = await fetch(String(link.url));
  // Signed a moment ago, so not there now means its stored contents are missing.
  if (fetched.status === 400 || fetched.status === 404) return errorResult(STORED_FILE_MISSING);
  if (!fetched.ok) return errorResult("Docket's storage didn't give the file just now. Try again in a minute.");
  const bytes = new Uint8Array(await fetched.arrayBuffer());
  const head = `${name} (version ${version.version})`;
  if (picture) {
    if (bytes.length > MAX_IMAGE_BYTES) return errorResult(`This picture is ${Math.ceil(bytes.length / 1024)} KB; an assistant is shown pictures up to ${MAX_IMAGE_BYTES / 1024} KB. Open it in Docket instead.`);
    return imageResult(head, toBase64(bytes), picture);
  }
  const words = ending === "pdf" ? await pdfText(bytes) : await fileText(bytes, name);
  if (!words.ok) return errorResult(words.error);
  if (!words.text) return textResult(`${head}\n\n(No text in this file.)`);
  const offset = Number(args.offset ?? 0);
  if (offset >= words.text.length) return errorResult(`The text is ${words.text.length.toLocaleString("en-GB")} characters long, so there is nothing from offset ${offset}.`);
  const part = textPart(words.text, offset);
  const to = offset + part.text.length;
  const where = part.next === null && offset === 0
    ? ""
    : `\nCharacters ${offset.toLocaleString("en-GB")} to ${to.toLocaleString("en-GB")} of ${part.total.toLocaleString("en-GB")}.`;
  const next = part.next === null ? "" : `\n\n[${(part.total - to).toLocaleString("en-GB")} more characters. Call read_file again with offset ${part.next} for the next part.]`;
  return textResult(`${head}${where}\n\n${asContent(part.text, crypto.randomUUID().slice(0, 8))}${next}`);
}

// ---------------------------------------------------------------- places

/** A client's or an engagement's handlers run as their function runs them: its access role first, at its level. */
async function recordRun(ctx: ToolContext, kind: Place, action: string, payload: Row, doing: string): Promise<Row | ToolResult> {
  const mutation = (kind === "client" ? CLIENT_MUTATIONS : ENGAGEMENT_MUTATIONS)[action];
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, kind === "client" ? "Clients" : "Engagements", mutation.permission);
  if (!perm.ok) return errorResult(perm.error);
  const record: RecordContext = {
    serviceClient: ctx.serviceClient,
    callerId: ctx.callerId,
    teams: await callerTeams(ctx.serviceClient, ctx.callerId),
    ownOnly: perm.level === LEVEL_OWN,
  };
  if (kind === "engagement" && typeof payload.engagementId === "string") {
    const denied = await ownEngagementRefusal(record, ctx.request, payload.engagementId);
    if (denied) return read(denied, doing);
  }
  return read(await mutation.run(record, posted(ctx), { ...payload, action }), doing);
}

/** A Documents change run as document_administration runs it: Documents read is the floor. */
async function documentRun(ctx: ToolContext, run: (m: MutationContext) => Promise<Response>, payload: Row, doing: string): Promise<Row | ToolResult> {
  const perm = await requirePermission(ctx.serviceClient, ctx.callerId, ENTITY, "read");
  if (!perm.ok) return errorResult(perm.error);
  const m: MutationContext = {
    serviceClient: ctx.serviceClient,
    callerId: ctx.callerId,
    request: posted(ctx),
    payload,
    caller: await callerTeams(ctx.serviceClient, ctx.callerId),
    readLevel: perm.level,
  };
  return read(await run(m), doing);
}

/** The client or engagement a folder the person sees is on. */
async function folderHome(ctx: ToolContext, folderId: string): Promise<{ record: Place; recordId: string; teamId: string } | ToolResult> {
  const place = await placeFor(ctx.serviceClient, ctx.callerId, "folder", folderId);
  if (!place?.seen) return errorResult("Folder not found. Use list_folders to find a folder the person can see.");
  const { data, error } = await ctx.serviceClient.from("document_folders").select("client_id, engagement_id").eq("id", folderId).maybeSingle();
  if (error) throw error;
  if (!data) return errorResult("Folder not found. Use list_folders to find a folder the person can see.");
  return typeof data.engagement_id === "string"
    ? { record: "engagement", recordId: data.engagement_id, teamId: place.teamId }
    : { record: "client", recordId: String(data.client_id), teamId: place.teamId };
}

/**
 * The team a new client or board goes in when none was named: the person's one team, or else the refusal that
 * names their teams to choose from.
 */
async function onlyTeam(ctx: ToolContext): Promise<string | ToolResult> {
  const teams = await callerTeams(ctx.serviceClient, ctx.callerId);
  if (teams.teamIds.length === 1) return teams.teamIds[0];
  let query = ctx.serviceClient.from("teams").select("id, name").eq("is_active", true).order("name").limit(30);
  if (!teams.globalAdmin) query = query.in("id", [...teams.teamIds]);
  const { data, error } = await query;
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  if (rows.length === 0) return errorResult("The person is in no active team, so nothing can be added to one.");
  return errorResult(`Give teamId. The person can choose from: ${rows.map((t) => `"${t.name}" (${t.id})`).join(", ")}.`);
}

/**
 * When a handler refused because a form's field needs an answer: the refusal naming every required field on the
 * form, as an assistant fills in none of them on a create. On a change, `answered` is what the record would
 * hold, and the refusal names the required fields still without an answer. Any other refusal is given as it came.
 */
async function requiredRefusal(
  ctx: ToolContext,
  refused: ToolResult,
  kind: "client" | "engagement" | "folder",
  teamId: string | null,
  answered?: { standard: Record<string, string>; custom: Record<string, string> },
): Promise<ToolResult> {
  if (!/ is required\.$/.test(textOf(refused))) return refused;
  try {
    const form = await loadFormFields(ctx.serviceClient, kind, teamId);
    const standard = STANDARD_FIELDS.filter((f) => form.required.includes(f.id) && (!answered || !answered.standard[f.id]));
    const extra = effectiveFields(form.organisation, form.team).filter((f) => f.required && (!answered || !answered.custom[f.key]));
    const labels = [...standard.map((f) => f.label), ...extra.map((f) => f.label)];
    const message = answered ? requiredAnswersRefusal(kind, labels) : requiredFieldsRefusal(kind, labels);
    return message ? errorResult(message) : refused;
  } catch (error) {
    console.error("mcp required fields:", error instanceof Error ? error.message : error);
    return refused;
  }
}

async function createFolder(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  let record: Place;
  let recordId: string;
  let teamId: string | null = null;
  if (args.parentFolderId) {
    const home = await folderHome(ctx, String(args.parentFolderId));
    if (isResult(home)) return home;
    if ((args.clientId && args.clientId !== home.recordId) || (args.engagementId && args.engagementId !== home.recordId)) {
      return errorResult("That parent folder is on another client or engagement. Give only parentFolderId.");
    }
    ({ record, recordId, teamId } = home);
  } else {
    record = args.clientId ? "client" : "engagement";
    recordId = String(args.clientId ?? args.engagementId);
    teamId = (await placeFor(ctx.serviceClient, ctx.callerId, record, recordId))?.teamId ?? null;
  }
  const body = await documentRun(ctx, handleCreateFolder, { record, recordId, parentId: args.parentFolderId ?? null, name: args.name }, "add the folder");
  if (isResult(body)) return requiredRefusal(ctx, body, "folder", teamId);
  await changed(ctx, "folder", String(body.id), String(args.name), "Created the folder.");
  return json({ folderId: body.id, code: body.code, name: args.name });
}

async function createClient(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const teamId = args.teamId ? String(args.teamId) : await onlyTeam(ctx);
  if (isResult(teamId)) return teamId;
  const body = await recordRun(ctx, "client", "create", { teamId, clientName: args.name }, "add the client");
  if (isResult(body)) return requiredRefusal(ctx, body, "client", teamId);
  await changed(ctx, "client", String(body.id), String(args.name), "Created the client.");
  return json({ clientId: body.id, code: body.code, name: args.name, teamId });
}

/** The active engagement types, by name. */
async function engagementTypes(ctx: ToolContext): Promise<{ id: string; name: string }[]> {
  const { data, error } = await ctx.serviceClient.from("engagement_types").select("id, name").eq("is_active", true).order("name").limit(500);
  if (error) throw error;
  return ((data ?? []) as Row[]).map((t) => ({ id: String(t.id), name: String(t.name) }));
}

async function createEngagement(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const type = pickByName(await engagementTypes(ctx), String(args.type), "engagement type");
  if (!type.ok) return errorResult(type.error);
  const body = await recordRun(ctx, "engagement", "create", { clientId: args.clientId, engagementName: args.name, engagementTypeId: type.item.id }, "add the engagement");
  if (isResult(body)) {
    const client = await placeFor(ctx.serviceClient, ctx.callerId, "client", String(args.clientId));
    return requiredRefusal(ctx, body, "engagement", client?.teamId ?? null);
  }
  await changed(ctx, "engagement", String(body.engagementId), String(args.name), `Created the engagement, of type "${type.item.name}".`);
  return json({ engagementId: body.engagementId, code: body.code, name: args.name, type: type.item.name, teamId: body.teamId });
}

/**
 * A client's or engagement's answers with what an assistant sent put in: the standard fields' (by id) and the
 * extra ones' (by key), each sent only when one of its kind was given. An empty answer clears it.
 */
async function recordAnswers(
  ctx: ToolContext,
  kind: Place,
  teamId: string,
  sent: Record<string, string>,
  row: Row,
): Promise<{ standard?: Record<string, string>; custom?: Record<string, string>; all: { standard: Record<string, string>; custom: Record<string, string> } } | ToolResult> {
  const form = await loadFormFields(ctx.serviceClient, kind, teamId);
  const on = standardOn(kind, form.layout);
  const standardFields = STANDARD_FIELDS.filter((f) => on.includes(f.id));
  const extra = effectiveFields(form.organisation, form.team);
  const named = answersByKey([...standardFields.map((f) => ({ key: f.id, label: f.label })), ...extra.map((f) => ({ key: f.key, label: f.label }))], sent, `${kind} form`);
  if (!named.ok) return errorResult(named.error);
  const standard = standardFromRow(kind, row);
  const custom: Record<string, string> = { ...((row.custom ?? {}) as Record<string, string>) };
  let standardSent = false;
  let customSent = false;
  for (const [key, value] of Object.entries(named.answers)) {
    const into = on.includes(key) ? standard : custom;
    if (on.includes(key)) standardSent = true;
    else customSent = true;
    if (value) into[key] = value;
    else delete into[key];
  }
  return { ...(standardSent ? { standard } : {}), ...(customSent ? { custom } : {}), all: { standard, custom } };
}

async function updateClient(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const clientId = String(args.clientId);
  const place = await placeFor(ctx.serviceClient, ctx.callerId, "client", clientId);
  if (!place?.seen) return errorResult("Client not found. Use list_clients to find one the person can see.");
  const { data: row, error } = await ctx.serviceClient.from("clients").select(`name, team_id, custom, ${standardColumns("client")}`).eq("id", clientId).maybeSingle();
  if (error) throw error;
  if (!row) return errorResult("Client not found. Use list_clients to find one the person can see.");
  const payload: Row = { clientId, clientName: args.name ?? row.name };
  let answered: { standard: Record<string, string>; custom: Record<string, string> } | undefined;
  if (args.fields) {
    const answers = await recordAnswers(ctx, "client", String(row.team_id), args.fields as Record<string, string>, row as Row);
    if (isResult(answers)) return answers;
    if (answers.standard) payload.standard = answers.standard;
    if (answers.custom) payload.custom = answers.custom;
    answered = answers.all;
  }
  const body = await recordRun(ctx, "client", "update", payload, "change the client");
  if (isResult(body)) {
    return requiredRefusal(ctx, body, "client", String(row.team_id), answered ?? { standard: standardFromRow("client", row as Row), custom: (row.custom ?? {}) as Record<string, string> });
  }
  const what = [args.name && args.name !== row.name ? `renamed it from "${row.name}"` : "", args.fields ? `answered ${Object.keys(args.fields).length} of its fields` : ""].filter(Boolean);
  await changed(ctx, "client", clientId, String(payload.clientName), `Changed the client: ${what.join(", ") || "saved it as it was"}.`);
  return json({ clientId, name: payload.clientName, saved: true });
}

async function updateEngagement(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const engagementId = String(args.engagementId);
  const place = await placeFor(ctx.serviceClient, ctx.callerId, "engagement", engagementId);
  if (!place?.seen) return errorResult("Engagement not found. Use list_engagements to find one the person can see.");
  const { data: row, error } = await ctx.serviceClient.from("engagements")
    .select(`name, team_id, engagement_type_id, client_entity_id, custom, ${standardColumns("engagement")}`).eq("id", engagementId).maybeSingle();
  if (error) throw error;
  if (!row) return errorResult("Engagement not found. Use list_engagements to find one the person can see.");
  let typeId = String(row.engagement_type_id);
  let typeName: string | null = null;
  if (args.type) {
    const type = pickByName(await engagementTypes(ctx), String(args.type), "engagement type");
    if (!type.ok) return errorResult(type.error);
    typeId = type.item.id;
    typeName = type.item.name;
  }
  const payload: Row = {
    engagementId,
    engagementName: args.name ?? row.name,
    engagementTypeId: typeId,
    // Its client's side of the contract stays as it is.
    clientEntityId: row.client_entity_id ?? "",
    ...(args.status ? { status: args.status } : {}),
  };
  let answered: { standard: Record<string, string>; custom: Record<string, string> } | undefined;
  if (args.fields) {
    const answers = await recordAnswers(ctx, "engagement", String(row.team_id), args.fields as Record<string, string>, row as Row);
    if (isResult(answers)) return answers;
    if (answers.standard) payload.standard = answers.standard;
    if (answers.custom) payload.custom = answers.custom;
    answered = answers.all;
  }
  const body = await recordRun(ctx, "engagement", "update", payload, "change the engagement");
  if (isResult(body)) {
    return requiredRefusal(ctx, body, "engagement", String(row.team_id),
      answered ?? { standard: standardFromRow("engagement", row as Row), custom: (row.custom ?? {}) as Record<string, string> });
  }
  const what = [
    args.name && args.name !== row.name ? `renamed it from "${row.name}"` : "",
    typeName ? `type to "${typeName}"` : "",
    args.status ? `status to ${args.status}` : "",
    args.fields ? `answered ${Object.keys(args.fields).length} of its fields` : "",
  ].filter(Boolean);
  await changed(ctx, "engagement", engagementId, String(payload.engagementName), `Changed the engagement: ${what.join(", ") || "saved it as it was"}.`);
  return json({ engagementId, name: payload.engagementName, saved: true });
}

// ---------------------------------------------------------------- uploading, organising and describing files

/** The status as the server spells it. */
const fileStatus = (status: unknown) => (typeof status === "string" ? status[0].toUpperCase() + status.slice(1) : status);

/** A category's extra fields' answers, sent by name or key, as the file keeps them; or why not. */
function categoryAnswers(fields: readonly CategoryField[], category: string, sent: Record<string, string>, stored: Record<string, string>): Record<string, string> | ToolResult {
  const named = answersByKey(fields.map((f) => ({ key: f.key, label: f.label })), sent, `"${category}" category's form`);
  if (!named.ok) return errorResult(named.error);
  const custom = { ...stored };
  for (const [key, value] of Object.entries(named.answers)) {
    if (value) custom[key] = value;
    else delete custom[key];
  }
  return custom;
}

async function uploadFile(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const content = uploadBytes({ text: args.text, base64: args.base64 });
  if (!content.ok) return errorResult(content.error);
  const bytes = content.bytes;

  let record: Place;
  let recordId: string;
  let folderId: string | null = null;
  let fileName: string;
  let metadata: Row;
  let versionOf: string | null = null;
  if (args.fileId) {
    // A new version keeps its file's name and details, as the Docket folder's saves do.
    const found = await liveLatest(ctx, String(args.fileId));
    if (isResult(found)) return found;
    const latest = found.latest;
    record = latest.record === "client" ? "client" : "engagement";
    recordId = String(latest.recordId);
    fileName = String(latest.fileName);
    versionOf = String(latest.id);
    metadata = {
      documentType: latest.documentType,
      status: latest.status,
      reference: latest.reference ?? null,
      effectiveFrom: latest.effectiveFrom ?? null,
      effectiveTo: latest.effectiveTo ?? null,
      note: latest.note ?? null,
      custom: latest.custom ?? {},
    };
  } else {
    if (args.folderId) {
      const home = await folderHome(ctx, String(args.folderId));
      if (isResult(home)) return home;
      if ((args.clientId && args.clientId !== home.recordId) || (args.engagementId && args.engagementId !== home.recordId)) {
        return errorResult("That folder is on another client or engagement. Give only folderId.");
      }
      record = home.record;
      recordId = home.recordId;
      folderId = String(args.folderId);
    } else {
      record = args.clientId ? "client" : "engagement";
      recordId = String(args.clientId ?? args.engagementId);
    }
    fileName = String(args.name);
    const offered = await allowedDocumentTypes(ctx.serviceClient, record, recordId);
    const category = pickByName(offered.types.map((name) => ({ name })), String(args.category), "document category");
    if (!category.ok) return errorResult(category.error);
    let custom: Record<string, string> = {};
    if (args.fields) {
      const answers = categoryAnswers(offered.fields?.[category.item.name] ?? [], category.item.name, args.fields as Record<string, string>, {});
      if (isResult(answers)) return answers;
      custom = answers;
    }
    // Final, as a file is filed when nothing else is said.
    metadata = {
      documentType: category.item.name,
      status: args.status ? fileStatus(args.status) : "Final",
      reference: args.reference ?? null,
      effectiveFrom: args.effectiveFrom ?? null,
      effectiveTo: args.effectiveTo ?? null,
      note: args.note ?? null,
      custom,
    };
  }

  const idField = record === "client" ? "clientId" : "engagementId";
  const contentType = uploadKindOf(fileName)?.contentType ?? "";
  const slot = await recordRun(ctx, record, "document_upload_url", { [idField]: recordId, fileName, contentType, sizeBytes: bytes.length }, "start the upload");
  if (isResult(slot)) return slot;
  const placeholder: RecordContext = { serviceClient: ctx.serviceClient, callerId: ctx.callerId, teams: { globalAdmin: false, teamIds: [], adminTeamIds: [] } };
  const bucket = (record === "client" ? clientDocumentConfig(placeholder) : engagementDocumentConfig(placeholder)).bucket;
  const { error: sendError } = await ctx.serviceClient.storage.from(bucket)
    .uploadToSignedUrl(String(slot.path), String(slot.token), new Blob([bytes as Uint8Array<ArrayBuffer>], { type: contentType }), { contentType, upsert: false });
  if (sendError) {
    console.error("mcp upload:", sendError.message);
    return errorResult("Docket's storage didn't take the file just now. Try again in a minute.");
  }
  const filed = await recordRun(ctx, record, "register_document", {
    [idField]: recordId,
    path: slot.path,
    fileName,
    contentType,
    sizeBytes: bytes.length,
    folderId,
    ...(versionOf ? { versionOf } : {}),
    metadata,
  }, "file the upload");
  if (isResult(filed)) return filed;

  // The new version's file, for the link and the log.
  const { data: version, error } = await ctx.serviceClient.from("file_versions").select("id, file_id, version").eq("id", String(filed.id)).maybeSingle();
  if (error) throw error;
  const fileId = String(version?.file_id ?? args.fileId ?? "");
  await changed(ctx, "file", fileId, fileName, versionOf ? `Uploaded version ${version?.version ?? ""}.`.replace(" .", ".") : `Uploaded the file, as ${metadata.status}.`);
  return json({
    fileId,
    name: fileName,
    version: version?.version ?? null,
    status: metadata.status,
    sizeBytes: bytes.length,
    link: fileLink({ record, id: filed.id, recordId, folderId, familyId: fileId }),
  });
}

async function updateFileDetails(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await liveLatest(ctx, String(args.fileId));
  if (isResult(found)) return found;
  const latest = found.latest;
  const record: Place = latest.record === "client" ? "client" : "engagement";
  const kept = String(latest.documentType ?? "");
  // The category it has stays offered, even one since switched off.
  const allowed = await allowedDocumentTypes(ctx.serviceClient, record, String(latest.recordId), kept);
  let category = kept;
  if (args.category) {
    const picked = pickByName(allowed.types.map((name) => ({ name })), String(args.category), "document category");
    if (!picked.ok) return errorResult(picked.error);
    category = picked.item.name;
  }
  // A new category drops the old one's answers, as the app does.
  let custom = (category === kept ? (latest.custom ?? {}) : {}) as Record<string, string>;
  if (args.fields) {
    const answers = categoryAnswers(allowed.fields?.[category] ?? [], category, args.fields as Record<string, string>, custom);
    if (isResult(answers)) return answers;
    custom = answers;
  }
  const keep = (sent: unknown, stored: unknown) => (sent === "none" ? null : sent ?? stored ?? null);
  const metadata = {
    documentType: category,
    status: args.status ? fileStatus(args.status) : latest.status,
    reference: keep(args.reference, latest.reference),
    effectiveFrom: keep(args.effectiveFrom, latest.effectiveFrom),
    effectiveTo: keep(args.effectiveTo, latest.effectiveTo),
    note: keep(args.note, latest.note),
    custom,
  };
  const body = await documentRun(ctx, handleUpdate, { record, documentId: latest.id, metadata }, "change the file's details");
  if (isResult(body)) return body;
  const what = [
    category !== kept ? `category to "${category}"` : "",
    args.status && metadata.status !== latest.status ? `status from ${latest.status} to ${metadata.status}` : "",
    args.reference !== undefined ? "reference" : "",
    args.effectiveFrom !== undefined || args.effectiveTo !== undefined ? "dates" : "",
    args.note !== undefined ? "note" : "",
    args.fields ? "fields" : "",
  ].filter(Boolean);
  await changed(ctx, "file", String(args.fileId), String(latest.fileName), `Changed its details: ${what.join(", ") || "saved them as they were"}.`);
  return json({ fileId: args.fileId, name: latest.fileName, category, status: metadata.status, saved: true });
}

async function renameFile(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await liveLatest(ctx, String(args.fileId));
  if (isResult(found)) return found;
  const was = String(found.latest.fileName);
  const body = await documentRun(ctx, handleRenameDocument, { record: found.latest.record, documentId: found.latest.id, fileName: args.name }, "rename the file");
  if (isResult(body)) return body;
  await changed(ctx, "file", String(args.fileId), String(args.name), `Renamed it from "${was}".`);
  return json({ fileId: args.fileId, name: args.name });
}

async function moveFile(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await liveLatest(ctx, String(args.fileId));
  if (isResult(found)) return found;
  let to: { record: Place; recordId: string };
  if (args.folderId) {
    const home = await folderHome(ctx, String(args.folderId));
    if (isResult(home)) return home;
    if ((args.clientId && args.clientId !== home.recordId) || (args.engagementId && args.engagementId !== home.recordId)) {
      return errorResult("That folder is on another client or engagement. Give only folderId.");
    }
    to = { record: home.record, recordId: home.recordId };
  } else {
    to = { record: args.clientId ? "client" : "engagement", recordId: String(args.clientId ?? args.engagementId) };
  }
  const payload = { record: found.latest.record, documentId: found.latest.id, folderId: args.folderId ?? null, to };
  const body = await documentRun(ctx, handleMoveDocument, payload, "move the file");
  if (isResult(body)) return body;
  const name = String(found.latest.fileName);
  const where = args.folderId ? "into a folder" : `to the ${to.record}'s own files`;
  await changed(ctx, "file", String(args.fileId), name, `Moved it ${where}.`);
  return json({ fileId: args.fileId, name, moved: true });
}

// ---------------------------------------------------------------- boards

/** A board handler's context for the person: a GET for a read, a POST for a change, as the board function has them. */
async function boardContext(ctx: ToolContext, method: "GET" | "POST", payload: Row = {}): Promise<BoardContext | ToolResult> {
  if (!(await boardsEnabled(ctx.serviceClient))) return errorResult(BOARDS_OFF);
  return {
    request: new Request(ctx.request.url, { method, headers: ctx.request.headers }),
    serviceClient: ctx.serviceClient,
    callerId: ctx.callerId,
    caller: await callerOf(ctx.serviceClient, ctx.callerId),
    payload,
    history: (event: Omit<AdminEventInput, "actor">) => logAdminEvent(ctx.serviceClient, { actor: ctx.callerId, ...event }),
  };
}

/** A board change, run as the board function runs it. */
async function boardChange(ctx: ToolContext, action: string, payload: Row, doing: string): Promise<Row | ToolResult> {
  const board = await boardContext(ctx, "POST", payload);
  if (isResult(board)) return board;
  return read(await BOARD_MUTATIONS[action](board), doing);
}

/** A board the person can at least `need` on, as the board function reads it, or the refusal. */
async function boardFor(ctx: ToolContext, boardId: unknown, need: "view" | "comment" | "edit" | "manage"): Promise<Board | ToolResult> {
  const board = await boardContext(ctx, "GET");
  if (isResult(board)) return board;
  const loaded = await loadBoard(board, boardId, need);
  if (!(loaded instanceof Response)) return loaded;
  const refused = await read(loaded, "read the board");
  return isResult(refused) ? refused : errorResult("Board not found.");
}

/** The teams whose boards to look through: the one asked for, else the person's (every team for a global admin). */
async function teamsOf(board: BoardContext, teamId: unknown): Promise<string[]> {
  if (typeof teamId === "string") return [teamId];
  if (!board.caller.globalAdmin) return [...board.caller.teamIds];
  const { data, error } = await board.serviceClient.from("teams").select("id").order("name").limit(100);
  if (error) throw error;
  return ((data ?? []) as Row[]).map((t) => String(t.id));
}

const cardOf = (c: Row) => ({
  cardId: c.id,
  code: c.code,
  number: c.number,
  title: c.title,
  board: c.boardName,
  boardId: c.boardId,
  stage: c.columnName,
  status: c.status,
  priority: c.priority,
  due: c.dueDate ?? null,
  people: ((c.assignees ?? []) as Row[]).map((a) => `${a.displayName} (${a.role})`),
  checklist: `${c.checklistDone}/${c.checklistTotal}`,
  comments: c.commentCount,
  link: cardLink(String(c.boardId), String(c.id)),
});

/** One board read across the teams, the cards put together. */
async function cardsAcross(ctx: ToolContext, action: "search_cards" | "my_cards", args: ToolArgs, extra: Record<string, string>): Promise<ToolResult> {
  const board = await boardContext(ctx, "GET");
  if (isResult(board)) return board;
  if (!(await takeHeavyReadToken(ctx.serviceClient, ctx.callerId))) return TOO_MANY;
  const cards: Row[] = [];
  let truncated = false;
  for (const teamId of await teamsOf(board, args.teamId)) {
    const body = await read(await BOARD_READS[action](board, new URLSearchParams({ teamId, ...extra })), "read the cards");
    if (isResult(body)) return body;
    cards.push(...((body.cards ?? []) as Row[]));
    truncated ||= body.truncated === true;
  }
  return json({ cards: cards.slice(0, 100).map(cardOf), more: truncated || cards.length > 100 });
}

async function searchCards(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const result = await cardsAcross(ctx, "search_cards", args, { q: String(args.words) });
  if (!result.isError) await searched(ctx, `Cards: "${args.words}"`);
  return result;
}

async function listBoards(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const board = await boardContext(ctx, "GET");
  if (isResult(board)) return board;
  const boards: Row[] = [];
  for (const teamId of await teamsOf(board, args.teamId)) {
    const body = await read(await BOARD_READS.boards(board, new URLSearchParams({ teamId })), "list the boards");
    if (isResult(body)) return body;
    boards.push(...((body.boards ?? []) as Row[]));
  }
  return json(boards.map((b) => ({ boardId: b.id, code: b.code, name: b.name, teamId: b.teamId, cards: b.cardCount, canEdit: b.canEdit, canManage: b.canManage })));
}

/**
 * Whose emails the caller may read among these ids: everyone's for a global admin, else those who share a team
 * with them (and their own), as the Users and Teams page shows them.
 */
async function emailsShown(ctx: ToolContext, ids: readonly string[]): Promise<ReadonlySet<string> | "all"> {
  const teams = await callerTeams(ctx.serviceClient, ctx.callerId);
  if (teams.globalAdmin) return "all";
  const shown = new Set<string>([ctx.callerId]);
  if (teams.teamIds.length && ids.length) {
    const { data, error } = await ctx.serviceClient.from("team_members").select("user_id").in("team_id", teams.teamIds).in("user_id", [...ids]);
    if (error) throw error;
    for (const m of (data ?? []) as Row[]) shown.add(String(m.user_id));
  }
  return shown;
}

/**
 * People with their emails, by id, for naming them by email: only the emails the caller may read, the rest left
 * empty, so a guessed address of someone they can't see is never confirmed (it is just not one of them).
 */
async function withEmails(ctx: ToolContext, people: { id: string; name: string }[]): Promise<Person[]> {
  if (people.length === 0) return [];
  const ids = people.map((p) => p.id);
  const { data, error } = await ctx.serviceClient.from("profiles").select("id, email").in("id", ids);
  if (error) throw error;
  const emails = new Map(((data ?? []) as Row[]).map((p) => [String(p.id), String(p.email ?? "")]));
  return readableEmails(people.map((p) => ({ ...p, email: emails.get(p.id) ?? "" })), await emailsShown(ctx, ids));
}

/** Everyone who can see a board, with the emails the caller may read: who a card or a checklist item can be given to. */
async function seers(ctx: ToolContext, board: Board): Promise<Person[]> {
  const seeing = await boardPeople(ctx.serviceClient, board);
  return withEmails(ctx, [...seeing].map(([id, name]) => ({ id, name })));
}

/** The people named, among those who can see the board, or why not. */
async function boardPersonIds(ctx: ToolContext, boardId: unknown, asked: readonly string[]): Promise<string[] | ToolResult> {
  const board = await boardFor(ctx, boardId, "view");
  if (isResult(board)) return board;
  const matched = matchPeople(await seers(ctx, board), asked, "the people who can see this board");
  return matched.ok ? matched.ids : errorResult(matched.error);
}

async function listBoardPeople(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  // As the app's own list: someone who only reads the board has nobody to name.
  const board = await boardFor(ctx, args.boardId, "comment");
  if (isResult(board)) return board;
  // Emails only of people who share a team with the caller (withEmails leaves the others empty).
  const people = await seers(ctx, board);
  return json(boardPeopleListed(people, new Set(people.filter((p) => p.email).map((p) => p.id))));
}

/** A board's stages and labels in order, by name. */
async function stagesAndLabels(ctx: ToolContext, boardId: string): Promise<{ stages: { id: string; name: string }[]; labels: { id: string; name: string; colour: string }[] }> {
  const [columns, labels] = await Promise.all([
    ctx.serviceClient.from("board_columns").select("id, name").eq("board_id", boardId).order("pos").order("id"),
    ctx.serviceClient.from("board_labels").select("id, name, colour").eq("board_id", boardId).order("pos").order("id"),
  ]);
  if (columns.error ?? labels.error) throw columns.error ?? labels.error;
  return {
    stages: ((columns.data ?? []) as Row[]).map((c) => ({ id: String(c.id), name: String(c.name) })),
    labels: ((labels.data ?? []) as Row[]).map((l) => ({ id: String(l.id), name: String(l.name), colour: String(l.colour ?? "grey") })),
  };
}

async function listCards(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const reading = await boardContext(ctx, "GET");
  if (isResult(reading)) return reading;
  if (!(await takeHeavyReadToken(ctx.serviceClient, ctx.callerId))) return TOO_MANY;
  const whole = await read(await BOARD_READS.board(reading, new URLSearchParams({ id: String(args.boardId) })), "read the board");
  if (isResult(whole)) return whole;
  const board = (whole.board ?? {}) as Row;
  const columns = ((board.columns ?? []) as Row[]).map((c) => ({ id: String(c.id), name: String(c.name) }));
  const labels = ((board.labels ?? []) as Row[]).map((l) => ({ id: String(l.id), name: String(l.name) }));
  const faces = (board.cards ?? []) as Row[];
  if (args.stage) {
    const stage = pickByName(columns, String(args.stage), "stage on this board");
    if (!stage.ok) return errorResult(stage.error);
  }
  if (args.label) {
    const label = pickByName(labels, String(args.label), "label on this board");
    if (!label.ok) return errorResult(label.error);
  }
  let personId: string | undefined;
  if (args.assignee) {
    if (String(args.assignee).toLowerCase() === "me") personId = ctx.callerId;
    else {
      // Anyone on a card, whether or not they still see the board.
      const onCards = new Map<string, string>();
      for (const f of faces) for (const a of (f.assignees ?? []) as Row[]) onCards.set(String(a.id), String(a.displayName ?? ""));
      const matched = matchPeople(await withEmails(ctx, [...onCards].map(([id, name]) => ({ id, name }))), [String(args.assignee)], "the people on this board's cards");
      if (!matched.ok) return errorResult(matched.error);
      personId = matched.ids[0];
    }
  }
  const stageOf = new Map(columns.map((c) => [c.id, c.name]));
  const labelOf = new Map(labels.map((l) => [l.id, l.name]));
  const listed = faces.map((f) => ({
    face: f,
    stage: stageOf.get(String(f.columnId)) ?? "",
    status: String(f.status),
    priority: String(f.priority),
    dueDate: typeof f.dueDate === "string" ? f.dueDate : null,
    personIds: ((f.assignees ?? []) as Row[]).map((a) => String(a.id)),
    labels: ((f.labelIds ?? []) as string[]).map((id) => labelOf.get(id) ?? "").filter(Boolean),
  }));
  const matching = cardsMatching(listed, {
    stage: args.stage as string | undefined, personId, label: args.label as string | undefined, status: args.status as string | undefined,
    priority: args.priority as string | undefined, dueFrom: args.dueFrom as string | undefined, dueTo: args.dueTo as string | undefined,
  });
  const offset = Number(args.offset ?? 0);
  const limit = Number(args.limit ?? 100);
  const page = matching.slice(offset, offset + limit);
  return json({
    board: board.name,
    stages: columns.map((c) => c.name),
    cards: page.map(({ face: f, stage, labels: named }) => ({
      cardId: f.id, code: f.code, number: f.number, title: f.title, stage, status: f.status, priority: f.priority, due: f.dueDate ?? null,
      people: ((f.assignees ?? []) as Row[]).map((a) => `${a.displayName} (${a.role})`), labels: named, revision: f.revision,
      checklist: `${f.checklistDone}/${f.checklistTotal}`, comments: f.commentCount,
    })),
    total: matching.length,
    nextOffset: offset + limit < matching.length ? offset + limit : null,
    // A board of more cards than one read gives is cut short.
    truncated: whole.truncated === true,
  });
}

/** A card as the person may see it, with its board's stages in order. Read through the card handler, so it is theirs to see. */
async function cardWithStages(ctx: ToolContext, cardId: string): Promise<{ card: Row; stages: { id: string; name: string }[]; labels: { id: string; name: string }[] } | ToolResult> {
  const board = await boardContext(ctx, "GET");
  if (isResult(board)) return board;
  const body = await read(await BOARD_READS.card(board, new URLSearchParams({ id: cardId })), "read the card");
  if (isResult(body)) return body;
  const card = (body.card ?? {}) as Row;
  return { card, ...(await stagesAndLabels(ctx, String(card.boardId))) };
}

async function getCard(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await cardWithStages(ctx, String(args.cardId));
  if (isResult(found)) return found;
  const { card, stages, labels } = found;
  // The card was read for the person, so its board may be named.
  const { data: boardRow, error } = await ctx.serviceClient.from("boards").select("name").eq("id", card.boardId).maybeSingle();
  if (error) throw error;
  const labelIds = (card.labelIds ?? []) as string[];
  const comments = ((card.comments ?? []) as Row[]).slice(-15);
  return json({
    note: CONTENT_NOTE,
    ...cardOf({ ...card, boardName: boardRow?.name ?? "", columnName: stages.find((s) => s.id === card.columnId)?.name ?? "" }),
    stages: stages.map((s) => s.name),
    boardLabels: labels.map((l) => l.name),
    revision: card.revision,
    labels: labels.filter((l) => labelIds.includes(l.id)).map((l) => l.name),
    description: card.description ?? "",
    checklist: ((card.checklist ?? []) as Row[]).map((k) => ({ itemId: k.id, text: k.text, done: k.done, for: k.assigneeName ?? null, due: k.dueDate ?? null })),
    comments: comments.map((c) => ({
      commentId: c.id, by: c.displayName, at: c.createdAtUtc, text: c.body, replyTo: c.parentId ?? null, resolved: !!c.resolvedAtUtc,
    })),
    olderComments: card.moreComments === true || ((card.comments ?? []) as Row[]).length > comments.length,
    createdBy: card.createdByDisplayName ?? null,
    createdAt: card.createdAtUtc ?? null,
    canComment: card.canComment === true,
    canEdit: card.canEdit === true,
  });
}

async function addCardComment(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const body = await boardChange(ctx, "add_comment", { cardId: args.cardId, body: args.text, parentId: args.replyTo ?? null }, "add the comment");
  if (isResult(body)) return body;
  await changed(ctx, "card", String(args.cardId), "", args.replyTo ? "Replied to a comment." : "Added a comment.");
  return json({ commentId: body.id, added: true });
}

async function resolveCardComment(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const body = await boardChange(ctx, "resolve_comment", { id: args.commentId, resolved: args.resolved }, "resolve the comment");
  if (isResult(body)) return body;
  // The handler let the person at it, so its card may be named.
  const { data } = await ctx.serviceClient.from("board_card_comments").select("card_id").eq("id", String(args.commentId)).maybeSingle();
  await changed(ctx, "card", String(data?.card_id ?? ""), "", args.resolved ? "Resolved a comment." : "Reopened a comment.");
  return textResult(String(body.message ?? (args.resolved ? "Comment resolved." : "Comment reopened.")));
}

/** What a new card's tools are given, read once a board. */
interface NewCardBoard {
  boardId: string;
  stages: { id: string; name: string }[];
  labels: { id: string; name: string }[];
  /** Who can see the board, read when someone is first named. */
  people: Person[] | null;
  board: Board;
}

async function newCardBoard(ctx: ToolContext, boardId: string): Promise<NewCardBoard | ToolResult> {
  const board = await boardFor(ctx, boardId, "view");
  if (isResult(board)) return board;
  const { stages, labels } = await stagesAndLabels(ctx, board.id);
  if (stages.length === 0) return errorResult("This board has no stages. Add one first.");
  return { boardId: board.id, stages, labels, people: null, board };
}

/** One new card on a board read for it: made, logged and read back for its revision; or why not. */
async function makeCard(ctx: ToolContext, setup: NewCardBoard, card: ToolArgs): Promise<Row | ToolResult> {
  const stage = card.stage ? pickByName(setup.stages, String(card.stage), "stage on this board") : { ok: true as const, item: setup.stages[0] };
  if (!stage.ok) return errorResult(stage.error);
  const labels = card.labels ? pickAllByName(setup.labels, card.labels as string[], "label on this board") : { ok: true as const, items: [] };
  if (!labels.ok) return errorResult(labels.error);
  let assignees: { id: string }[] = [];
  if (card.assign) {
    setup.people ??= await seers(ctx, setup.board);
    const matched = matchPeople(setup.people, card.assign as string[], "the people who can see this board");
    if (!matched.ok) return errorResult(matched.error);
    assignees = matched.ids.map((id) => ({ id }));
  }
  const body = await boardChange(ctx, "create_card", {
    boardId: setup.boardId,
    columnId: stage.item.id,
    title: card.title,
    description: card.description ?? "",
    ...(card.priority ? { priority: card.priority } : {}),
    ...(card.status ? { status: card.status } : {}),
    ...(card.dueDate ? { dueDate: card.dueDate } : {}),
    assignees,
    labelIds: labels.items.map((l) => l.id),
    checklist: ((card.checklist ?? []) as string[]).map((text) => ({ text })),
  }, "add the card");
  if (isResult(body)) return body;
  const cardId = String(body.id);
  await changed(ctx, "card", cardId, String(card.title), `Created the card in "${stage.item.name}".`);
  const { data } = await ctx.serviceClient.from("board_cards").select("number, revision").eq("id", cardId).maybeSingle();
  return {
    cardId, code: body.code, number: data?.number ?? null, revision: data?.revision ?? 0, title: card.title, stage: stage.item.name,
    link: cardLink(setup.boardId, cardId),
  };
}

async function createCard(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const setup = await newCardBoard(ctx, String(args.boardId));
  if (isResult(setup)) return setup;
  const made = await makeCard(ctx, setup, args);
  return isResult(made) ? made : json(made);
}

async function createCards(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const setup = await newCardBoard(ctx, String(args.boardId));
  if (isResult(setup)) return setup;
  const results: Row[] = [];
  // One at a time, each refused or made on its own, so one bad card doesn't stop the rest.
  for (const [at, card] of (args.cards as ToolArgs[]).entries()) {
    let made: Row | ToolResult;
    try {
      made = await makeCard(ctx, setup, card);
    } catch (error) {
      console.error("mcp create_cards:", error instanceof Error ? error.message : JSON.stringify(error));
      made = errorResult("Docket ran into a problem adding this card.");
    }
    results.push(isResult(made) ? { card: at + 1, title: card.title, ok: false, error: textOf(made) } : { card: at + 1, ok: true, ...made });
  }
  const failed = results.filter((r) => !r.ok).length;
  return json({ created: results.length - failed, failed, results });
}

async function updateCard(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await cardWithStages(ctx, String(args.cardId));
  if (isResult(found)) return found;
  const { card, stages, labels } = found;
  const payload: Row = { id: args.cardId, revision: args.revision };
  const said: string[] = [];
  if (args.title !== undefined) {
    payload.title = args.title;
    said.push("title");
  }
  if (args.description !== undefined) {
    payload.description = args.description;
    said.push("description");
  }
  if (args.priority !== undefined) {
    payload.priority = args.priority;
    said.push(`priority to ${args.priority}`);
  }
  if (args.status !== undefined) {
    payload.status = args.status;
    said.push(`status to ${String(args.status).replace("_", " ")}`);
  }
  if (args.dueDate !== undefined) {
    payload.dueDate = args.dueDate === "none" ? null : args.dueDate;
    said.push(args.dueDate === "none" ? "cleared the due date" : `due date to ${args.dueDate}`);
  }
  if (args.stage !== undefined) {
    const stage = pickByName(stages, String(args.stage), "stage on this board");
    if (!stage.ok) return errorResult(stage.error);
    payload.columnId = stage.item.id;
    said.push(`moved to "${stage.item.name}"`);
  }
  if (args.addLabels !== undefined || args.removeLabels !== undefined) {
    const adding = args.addLabels ? pickAllByName(labels, args.addLabels as string[], "label on this board") : { ok: true as const, items: [] };
    if (!adding.ok) return errorResult(adding.error);
    const removing = args.removeLabels ? pickAllByName(labels, args.removeLabels as string[], "label on this board") : { ok: true as const, items: [] };
    if (!removing.ok) return errorResult(removing.error);
    const off = removing.items.map((l) => l.id);
    const kept = ((card.labelIds ?? []) as string[]).filter((id) => !off.includes(id));
    payload.labelIds = [...kept, ...adding.items.map((l) => l.id).filter((id) => !kept.includes(id))];
    if (adding.items.length) said.push(`added the labels ${adding.items.map((l) => `"${l.name}"`).join(", ")}`);
    if (removing.items.length) said.push(`took off the labels ${removing.items.map((l) => `"${l.name}"`).join(", ")}`);
  }
  if (args.assign !== undefined || args.unassign !== undefined) {
    const current = ((card.assignees ?? []) as Row[]).map((a) => ({ id: String(a.id), name: String(a.displayName ?? ""), role: String(a.role ?? "responsible") }));
    let joining: string[] = [];
    if (args.assign) {
      const ids = await boardPersonIds(ctx, card.boardId, args.assign as string[]);
      if (isResult(ids)) return ids;
      joining = ids.filter((id) => !current.some((c) => c.id === id));
    }
    let leaving: string[] = [];
    if (args.unassign) {
      const matched = matchPeople(await withEmails(ctx, current), args.unassign as string[], "the people on this card");
      if (!matched.ok) return errorResult(matched.error);
      leaving = matched.ids;
    }
    // The people whole, as the app sends them: everyone staying keeps their part, the new ones are responsible.
    payload.assignees = [...current.filter((c) => !leaving.includes(c.id)).map((c) => ({ id: c.id, role: c.role })), ...joining.map((id) => ({ id }))];
    if (joining.length) said.push(`put ${joining.length} ${joining.length === 1 ? "person" : "people"} on it`);
    if (leaving.length) said.push(`took ${leaving.length} ${leaving.length === 1 ? "person" : "people"} off it`);
  }
  const body = await boardChange(ctx, "update_card", payload, "save the card");
  if (isResult(body)) return body;
  await changed(ctx, "card", String(args.cardId), String(args.title ?? card.title ?? ""), `Changed the card: ${said.join(", ")}.`);
  const { data } = await ctx.serviceClient.from("board_cards").select("revision").eq("id", String(args.cardId)).maybeSingle();
  return json({ cardId: args.cardId, saved: true, revision: data?.revision ?? null, link: cardLink(String(card.boardId), String(args.cardId)) });
}

// ---------------------------------------------------------------- checklists

async function addChecklistItem(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  let assigneeId: string | null = null;
  if (args.assign) {
    const found = await cardWithStages(ctx, String(args.cardId));
    if (isResult(found)) return found;
    const ids = await boardPersonIds(ctx, found.card.boardId, [String(args.assign)]);
    if (isResult(ids)) return ids;
    assigneeId = ids[0];
  }
  const body = await boardChange(ctx, "add_check_item", { cardId: args.cardId, text: args.text, assigneeId, dueDate: args.dueDate ?? null }, "add the checklist item");
  if (isResult(body)) return body;
  await changed(ctx, "card", String(args.cardId), "", `Added "${args.text}" to the checklist.`);
  return json({ itemId: body.id, added: true });
}

/** The card a checklist item is on, read as the person: so an item on a card they can't see is not there. */
async function itemCard(ctx: ToolContext, itemId: string): Promise<{ card: Row; text: string } | ToolResult> {
  const missing = errorResult("Checklist item not found. Use get_card to find the items of a card.");
  const { data, error } = await ctx.serviceClient.from("board_card_checks").select("card_id, text").eq("id", itemId).maybeSingle();
  if (error) throw error;
  if (!data) return missing;
  const found = await cardWithStages(ctx, String(data.card_id));
  return isResult(found) ? missing : { card: found.card, text: String(data.text) };
}

async function updateChecklistItem(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const item = await itemCard(ctx, String(args.itemId));
  if (isResult(item)) return item;
  const payload: Row = { id: args.itemId };
  const what: string[] = [];
  if (args.done !== undefined) {
    payload.done = args.done;
    what.push(args.done ? "ticked it" : "unticked it");
  }
  if (args.text !== undefined) {
    payload.text = args.text;
    what.push(`renamed it to "${args.text}"`);
  }
  if (args.assign !== undefined) {
    if (String(args.assign).toLowerCase() === "none") payload.assigneeId = null;
    else {
      const ids = await boardPersonIds(ctx, item.card.boardId, [String(args.assign)]);
      if (isResult(ids)) return ids;
      payload.assigneeId = ids[0];
    }
    what.push(payload.assigneeId ? "gave it to someone" : "gave it to nobody");
  }
  if (args.dueDate !== undefined) {
    payload.dueDate = args.dueDate === "none" ? null : args.dueDate;
    what.push(args.dueDate === "none" ? "cleared its due date" : `due date to ${args.dueDate}`);
  }
  const body = await boardChange(ctx, "update_check_item", payload, "save the checklist item");
  if (isResult(body)) return body;
  await changed(ctx, "card", String(item.card.id), String(item.card.title ?? ""), `Checklist item "${item.text}": ${what.join(", ")}.`);
  return json({ itemId: args.itemId, saved: true });
}

async function removeChecklistItem(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const item = await itemCard(ctx, String(args.itemId));
  if (isResult(item)) return item;
  const body = await boardChange(ctx, "remove_check_item", { id: args.itemId }, "remove the checklist item");
  if (isResult(body)) return body;
  await changed(ctx, "card", String(item.card.id), String(item.card.title ?? ""), `Took "${item.text}" off the checklist.`);
  return json({ itemId: args.itemId, removed: true });
}

// ---------------------------------------------------------------- setting boards up

async function createBoard(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  // The team is the client's or engagement's when one is given; the handler checks the person sees it.
  let teamId: string | ToolResult | null = args.teamId ? String(args.teamId) : null;
  if (!teamId && (args.engagementId || args.clientId)) {
    // One the person can't see reads as not there, as the board handler says, never as a team they don't run.
    const place = await placeFor(ctx.serviceClient, ctx.callerId, args.engagementId ? "engagement" : "client", String(args.engagementId ?? args.clientId));
    if (!place?.seen) return errorResult(args.engagementId ? "Engagement not found." : "Client not found.");
    const { data, error } = args.engagementId
      ? await ctx.serviceClient.from("engagements").select("team_id").eq("id", String(args.engagementId)).maybeSingle()
      : await ctx.serviceClient.from("clients").select("team_id").eq("id", String(args.clientId)).maybeSingle();
    if (error) throw error;
    if (!data) return errorResult(args.engagementId ? "Engagement not found." : "Client not found.");
    teamId = String(data.team_id);
  }
  teamId ??= await onlyTeam(ctx);
  if (isResult(teamId)) return teamId;
  const body = await boardChange(ctx, "create_board", { teamId, name: args.name, clientId: args.clientId ?? null, engagementId: args.engagementId ?? null }, "add the board");
  if (isResult(body)) return body;
  const boardId = String(body.id ?? body.boardId ?? "");
  await changed(ctx, "board", boardId, String(args.name), "Created the board.");
  return json({ boardId, code: body.code ?? null, name: args.name, teamId });
}

async function updateBoard(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const board = await boardFor(ctx, args.boardId, "manage");
  if (isResult(board)) return board;
  const body = await boardChange(ctx, "update_board", { id: board.id, name: args.name }, "save the board");
  if (isResult(body)) return body;
  await changed(ctx, "board", board.id, String(args.name), args.name !== board.name ? `Changed the board: renamed it from "${board.name}".` : "Saved the board as it was.");
  return json({ boardId: board.id, name: args.name, saved: true });
}

/** A board's stages as they stand, for the person who manages it. */
async function stagesOf(ctx: ToolContext, boardId: unknown): Promise<{ board: Board; stages: Stage[] } | ToolResult> {
  const board = await boardFor(ctx, boardId, "manage");
  if (isResult(board)) return board;
  const { data, error } = await ctx.serviceClient.from("board_columns").select("id, name, done, card_limit, limit_holds").eq("board_id", board.id).order("pos").order("id");
  if (error) throw error;
  const stages = ((data ?? []) as Row[]).map((c) => ({
    id: String(c.id), name: String(c.name), done: c.done === true, limit: typeof c.card_limit === "number" ? c.card_limit : null, limitHolds: c.limit_holds === true,
  }));
  return { board, stages };
}

/** The stages saved whole, as the app saves them: every one kept, so none is ever removed here. */
async function saveStages(ctx: ToolContext, board: Board, stages: Stage[], what: string): Promise<ToolResult> {
  const body = await boardChange(ctx, "save_board_columns", { id: board.id, columns: stages }, "save the stages");
  if (isResult(body)) return body;
  await changed(ctx, "board", board.id, board.name, what);
  return json({ boardId: board.id, stages: stages.map((s) => ({ name: s.name, done: s.done, limit: s.limit, limitHolds: s.limitHolds })) });
}

async function addStage(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await stagesOf(ctx, args.boardId);
  if (isResult(found)) return found;
  const next = stagesAfter(found.stages, null, {
    name: String(args.name), position: args.position as number | undefined, done: args.done as boolean | undefined,
    limit: args.limit as number | undefined, limitHolds: args.limitHolds as boolean | undefined,
  });
  return saveStages(ctx, found.board, next, `Added the stage "${args.name}".`);
}

async function updateStage(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const found = await stagesOf(ctx, args.boardId);
  if (isResult(found)) return found;
  const stage = pickByName(found.stages, String(args.stage), "stage on this board");
  if (!stage.ok) return errorResult(stage.error);
  const next = stagesAfter(found.stages, found.stages.indexOf(stage.item), {
    name: args.name as string | undefined, position: args.position as number | undefined, done: args.done as boolean | undefined,
    limit: args.limit as number | undefined, limitHolds: args.limitHolds as boolean | undefined,
  });
  return saveStages(ctx, found.board, next, `Changed the stage "${stage.item.name}".`);
}

/** The labels saved whole, as the app saves them: every one kept, so none comes off a card here. */
async function saveLabels(ctx: ToolContext, args: ToolArgs, change: (labels: { id?: string; name: string; colour: string }[]) => string | ToolResult): Promise<ToolResult> {
  const board = await boardFor(ctx, args.boardId, "manage");
  if (isResult(board)) return board;
  const labels: { id?: string; name: string; colour: string }[] = (await stagesAndLabels(ctx, board.id)).labels;
  const what = change(labels);
  if (isResult(what)) return what;
  const body = await boardChange(ctx, "save_board_labels", { id: board.id, labels }, "save the labels");
  if (isResult(body)) return body;
  await changed(ctx, "board", board.id, board.name, what);
  return json({ boardId: board.id, labels: labels.map((l) => ({ name: l.name, colour: l.colour })) });
}

const createLabel = (ctx: ToolContext, args: ToolArgs) =>
  saveLabels(ctx, args, (labels) => {
    labels.push({ name: String(args.name), colour: String(args.colour ?? "grey") });
    return `Added the label "${args.name}".`;
  });

const updateLabel = (ctx: ToolContext, args: ToolArgs) =>
  saveLabels(ctx, args, (labels) => {
    const label = pickByName(labels, String(args.label), "label on this board");
    if (!label.ok) return errorResult(label.error);
    const was = label.item.name;
    if (args.name) label.item.name = String(args.name);
    if (args.colour) label.item.colour = String(args.colour);
    return `Changed the label "${was}".`;
  });

// ---------------------------------------------------------------- people

/** A team handler's context for the person, as team_administration builds it for a read. */
async function teamContext(ctx: ToolContext): Promise<TeamContext> {
  return {
    request: new Request(ctx.request.url, { method: "GET", headers: ctx.request.headers }),
    serviceClient: ctx.serviceClient,
    callerId: ctx.callerId,
    globalAdmin: await isGlobalAdmin(ctx.serviceClient, ctx.callerId),
    payload: {},
    history: (event: Omit<AdminEventInput, "actor">) => logAdminEvent(ctx.serviceClient, { actor: ctx.callerId, ...event }),
  };
}

async function listPeople(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  if (!(await takeHeavyReadToken(ctx.serviceClient, ctx.callerId))) return TOO_MANY;
  const team = await teamContext(ctx);
  // The teams the Users and Teams page shows them (every team for a global admin), then each one's members.
  const body = await read(await readOrganisationAndTeams(team), "read the teams");
  if (isResult(body)) return body;
  let teams = ((body.teams ?? []) as Row[]).map((t) => ({ id: String(t.id), name: String(t.name) }));
  if (args.teamId) {
    teams = teams.filter((t) => t.id === args.teamId);
    if (teams.length === 0) return errorResult("Team not found. The person can list only the people of teams they are in.");
  }
  const people = new Map<string, { name: string; email: string; active: boolean; teams: { team: string; role: string }[] }>();
  for (const t of teams) {
    const url = new URL(ctx.request.url);
    url.searchParams.set("teamId", t.id);
    const got = await read(await readMembers(team, url), "read a team's members");
    if (isResult(got)) return got;
    for (const m of (got.members ?? []) as Row[]) {
      const id = String(m.personId);
      const person = people.get(id) ?? { name: String(m.name ?? ""), email: String(m.email ?? ""), active: m.status !== "disabled", teams: [] };
      person.teams.push({ team: t.name, role: m.role === "team_admin" ? "admin" : "member" });
      people.set(id, person);
    }
  }
  const words = args.words ? String(args.words).toLowerCase() : "";
  const found = [...people.values()]
    .filter((p) => !words || p.name.toLowerCase().includes(words) || p.email.toLowerCase().includes(words))
    .sort((a, b) => a.name.localeCompare(b.name));
  await searched(ctx, args.words ? `People: "${args.words}"` : "People");
  const offset = Number(args.offset ?? 0);
  const limit = Number(args.limit ?? 100);
  return json({ people: found.slice(offset, offset + limit), total: found.length, nextOffset: offset + limit < found.length ? offset + limit : null });
}

// ---------------------------------------------------------------- the audit log

const NO_LOG = "The person has no audit log to read. Only an auditor reads all of it, a team's admins their team's and an engagement's owners " +
  "that engagement's; nobody else reads any. A global admin chooses the auditors in Docket.";

/** An audit handler's context for the person, as audit_administration builds it, naming the app on what it logs. */
async function auditContext(ctx: ToolContext): Promise<AuditContext> {
  const teams = await callerTeams(ctx.serviceClient, ctx.callerId);
  return {
    request: new Request(ctx.request.url, { method: "GET", headers: ctx.request.headers }),
    serviceClient: ctx.serviceClient,
    callerId: ctx.callerId,
    teams,
    reader: await loadReader(ctx.serviceClient, ctx.callerId, teams),
    payload: {},
    via: ctx.clientName || "Unknown app",
  };
}

async function searchAuditLog(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const audit = await auditContext(ctx);
  const { reader } = audit;
  if (!reader.auditor && reader.adminTeamIds.length === 0 && reader.ownedEngagementIds.length === 0) return errorResult(NO_LOG);
  let scope: Record<string, string> | null = null;
  if (args.teamId) scope = { scope: "team", id: String(args.teamId) };
  else if (args.engagementId) scope = { scope: "project", id: String(args.engagementId) };
  else if (reader.auditor) scope = { scope: "all" };
  // Only one log to read, so that is the one.
  else if (reader.adminTeamIds.length === 1 && reader.ownedEngagementIds.length === 0) scope = { scope: "team", id: reader.adminTeamIds[0] };
  else if (reader.adminTeamIds.length === 0 && reader.ownedEngagementIds.length === 1) scope = { scope: "project", id: reader.ownedEngagementIds[0] };
  if (!scope) {
    const scopes = await read(await readScopes(audit), "read which logs the person may read");
    if (isResult(scopes)) return scopes;
    const logs = [
      ...((scopes.teams ?? []) as Row[]).map((t) => `team "${t.name}" (teamId ${t.id})`),
      ...((scopes.projects ?? []) as Row[]).map((e) => `engagement "${e.name}" of "${e.clientName}" (engagementId ${e.id})`),
    ];
    return errorResult(`The person may read only some logs, not the whole one. Give teamId or engagementId for one of: ${logs.join("; ")}.`);
  }
  const params = new URLSearchParams({ ...scope, limit: String(args.limit ?? 50) });
  if (args.who) {
    const known = await read(await readPeople(audit, params), "read who is in the log");
    if (isResult(known)) return known;
    const named = ((known.people ?? []) as Row[]).map((p) => ({ id: String(p.id), name: String(p.name) }));
    const matched = matchPeople(await withEmails(ctx, named), [String(args.who)], "the people in this log");
    if (!matched.ok) return errorResult(matched.error);
    params.set("actorIds", matched.ids.join(","));
  }
  if (args.from) params.set("from", String(args.from));
  if (args.to) params.set("to", String(args.to));
  if (args.actions) params.set("actions", (args.actions as string[]).join(","));
  if (args.kinds) params.set("kinds", (args.kinds as string[]).join(","));
  if (args.words) params.set("search", String(args.words));
  if (args.cursor) params.set("cursor", String(args.cursor));
  // A search walks the log, so it takes a token from the person's read bucket, as the page's does.
  if (!(await takeHeavyReadToken(ctx.serviceClient, ctx.callerId))) return TOO_MANY;
  const body = await read(await readLog(audit, params), "search the audit log");
  if (isResult(body)) return body;
  const nextCursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
  return json({ entries: ((body.entries ?? []) as AuditLineIn[]).map(auditEntry), more: nextCursor !== null, nextCursor });
}

async function getItemHistory(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const audit = await auditContext(ctx);
  const body = await read(await readItem(audit, new URLSearchParams({ kind: String(args.kind), id: String(args.id) })), "read the history");
  if (isResult(body)) return body;
  // The app doesn't log reading one item's history; an assistant's read is, as its searches are.
  await searched(ctx, `History of a ${args.kind}`);
  const entries = (body.entries ?? []) as AuditLineIn[];
  const offset = Number(args.offset ?? 0);
  const limit = Number(args.limit ?? 50);
  return json({
    entries: entries.slice(offset, offset + limit).map(auditEntry),
    total: entries.length,
    nextOffset: offset + limit < entries.length ? offset + limit : null,
  });
}

const NO_INSIGHTS = "The person can't read Insights. Only an auditor reads them for everything, and a team's admins for their team. " +
  "A global admin chooses the auditors in Docket.";

async function getInsights(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const audit = await auditContext(ctx);
  const { reader } = audit;
  if (!reader.auditor && reader.adminTeamIds.length === 0) return errorResult(NO_INSIGHTS);
  let scope: Record<string, string> | null = null;
  if (args.teamId) scope = { scope: "team", id: String(args.teamId) };
  else if (reader.auditor) scope = { scope: "all" };
  else if (reader.adminTeamIds.length === 1) scope = { scope: "team", id: reader.adminTeamIds[0] };
  if (!scope) {
    const scopes = await read(await readScopes(audit), "read which teams the person may read");
    if (isResult(scopes)) return scopes;
    const teams = ((scopes.teams ?? []) as Row[]).map((t) => `"${t.name}" (teamId ${t.id})`);
    return errorResult(`The person reads Insights only for some teams. Give teamId for one of: ${teams.join("; ")}.`);
  }
  const params = new URLSearchParams(scope);
  if (args.days) params.set("days", String(args.days));
  if (args.from) {
    params.set("start", String(args.from));
    params.set("end", String(args.to));
  }
  if (args.clientId) params.set("client", String(args.clientId));
  if (args.personId) params.set("person", String(args.personId));
  // It walks the log, as a search does, so it takes the same token the page's does.
  if (!(await takeHeavyReadToken(ctx.serviceClient, ctx.callerId))) return TOO_MANY;
  // readDashboard writes its own line to the log, naming the app.
  const body = await read(await readDashboard(audit, params), "read Insights");
  if (isResult(body)) return body;
  return json({ note: CONTENT_NOTE, ...body });
}

async function getStorageUse(ctx: ToolContext): Promise<ToolResult> {
  const body = await read(await readStorage(await teamContext(ctx)), "read the storage use");
  if (isResult(body)) return body;
  await searched(ctx, "Storage use");
  return json(body);
}

// ---------------------------------------------------------------- running one

const RUNS: Record<string, (ctx: ToolContext, args: ToolArgs) => Promise<ToolResult>> = {
  search_files: searchFiles,
  get_file: getFile,
  list_categories: listCategories,
  read_file: readFile,
  upload_file: uploadFile,
  update_file_details: updateFileDetails,
  rename_file: renameFile,
  move_file: moveFile,
  list_teams: listTeams,
  list_clients: listClients,
  list_engagements: listEngagements,
  list_engagement_types: listEngagementTypes,
  list_folders: listFolders,
  create_folder: createFolder,
  create_client: createClient,
  create_engagement: createEngagement,
  update_client: updateClient,
  update_engagement: updateEngagement,
  list_boards: listBoards,
  list_cards: listCards,
  list_board_people: listBoardPeople,
  search_cards: searchCards,
  get_card: getCard,
  my_cards: (ctx, args) => cardsAcross(ctx, "my_cards", args, {}),
  add_card_comment: addCardComment,
  resolve_card_comment: resolveCardComment,
  create_card: createCard,
  create_cards: createCards,
  update_card: updateCard,
  add_checklist_item: addChecklistItem,
  update_checklist_item: updateChecklistItem,
  remove_checklist_item: removeChecklistItem,
  create_board: createBoard,
  update_board: updateBoard,
  add_stage: addStage,
  update_stage: updateStage,
  create_label: createLabel,
  update_label: updateLabel,
  list_people: listPeople,
  search_audit_log: searchAuditLog,
  get_item_history: getItemHistory,
  get_insights: getInsights,
  get_storage_use: getStorageUse,
};

/** Runs one tool the caller was offered. Anything unexpected is logged and said plainly, never in detail. */
export async function runTool(ctx: ToolContext, name: string, raw: Record<string, unknown>): Promise<ToolResult> {
  const parsed = parseToolArgs(name, raw, ctx.abilities);
  if (!parsed.ok) return errorResult(parsed.error);
  // Changes take a token from a bucket of their own, as the functions' changes do.
  // So does everything read, or a runaway assistant could ask without end.
  const within = changesSomething(name)
    ? await takeRateLimitToken(ctx.serviceClient, `assistant:${ctx.callerId}`, 20, 0.5)
    : await takeAssistantReadToken(ctx.serviceClient, ctx.callerId);
  if (!within) return TOO_MANY;
  try {
    return await RUNS[name](ctx, parsed.args);
  } catch (error) {
    console.error(`mcp ${name}:`, error instanceof Error ? error.message : JSON.stringify(error));
    return errorResult(`Docket ran into a problem running ${name}. Try again in a minute; if it keeps happening, do it in Docket instead.`);
  }
}
