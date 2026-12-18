import type { ServiceClient } from "../_shared/service-client.ts";
import { internalError, jsonResponse } from "../_shared/http.ts";
import { isUuid } from "../_shared/validation.ts";
import { callerLevel, LEVEL_OWN } from "../_shared/permissions.ts";
import { registerFor } from "../_shared/document-access-load.ts";
import { filesText, MAX_CARD_FILES, parseFileIds } from "../_shared/boards.ts";
import { writeAudit } from "../_shared/audit.ts";
import { audited } from "../_shared/audit-guard.ts";
import { BOARD_COLUMNS, cardEntry, loadCard, touchCard, withLevels, type BoardContext, type Row } from "./context.ts";

// The files on a card: links to files already in Docket. A link shows only to someone who may see the file,
// by the same rule as the Documents page (register_for, and Documents Own on top), and a file in the
// recycle bin is left out. A file is named by a version's id (a document's `id` in the lists) or by its
// `familyId`; the link is kept against the file, so a new version is still the file on the card. The audit
// log says how many files were put on or taken off a card, never their names: whoever reads a card's
// history may not be someone who sees the files.

/** The caller's Documents read: 0 none, 1 Own, 2 All. */
const documentsRead = (ctx: BoardContext) => callerLevel(ctx.serviceClient, ctx.callerId, "Documents", "read");

const FILE_COLUMNS = "id, family_id, file_name, record, record_id, client_id, engagement_id, folder_id, archived_at";

/** The files among these the caller may see, as their latest version, by file. Throws on a read error. */
async function seenFiles(ctx: BoardContext, fileIds: readonly string[]): Promise<Map<string, Row>> {
  const level = await documentsRead(ctx);
  if (level === 0 || fileIds.length === 0) return new Map();
  const { data, error } = await registerFor(ctx.serviceClient, ctx.callerId, FILE_COLUMNS, undefined, level === LEVEL_OWN)
    .in("family_id", fileIds).eq("is_latest", true);
  if (error) throw error;
  return new Map(((data ?? []) as Row[]).map((row) => [String(row.family_id), row]));
}

/** The file each id names, given a version's id or a file's own, among the files the caller may see. Throws on a read error. */
async function filesNamed(ctx: BoardContext, ids: readonly string[]): Promise<Map<string, Row>> {
  const level = await documentsRead(ctx);
  if (level === 0) return new Map();
  const { data, error } = await registerFor(ctx.serviceClient, ctx.callerId, "id, family_id", undefined, level === LEVEL_OWN).in("id", ids);
  if (error) throw error;
  const fileOf = new Map(((data ?? []) as Row[]).map((row) => [String(row.id), String(row.family_id)]));
  const seen = await seenFiles(ctx, [...new Set(ids.map((id) => fileOf.get(id) ?? id))]);
  const named = new Map<string, Row>();
  for (const id of ids) {
    const file = seen.get(fileOf.get(id) ?? id);
    if (file) named.set(id, file);
  }
  return named;
}

/**
 * A card's files as its reader is given them: the ones they may see, in the order they were added, and how
 * many more are on it that they may not. Files in the recycle bin are neither. Throws on a read error.
 */
export async function cardFiles(ctx: BoardContext, cardId: string) {
  const { data: links, error } = await ctx.serviceClient.from("board_card_files").select("file_id, added_at").eq("card_id", cardId).order("added_at").order("file_id");
  if (error) throw error;
  const rows = (links ?? []) as Row[];
  const fileIds = rows.map((l) => String(l.file_id));
  if (fileIds.length === 0) return { files: [], hidden: 0 };
  const [seen, live] = await Promise.all([
    seenFiles(ctx, fileIds),
    // Only which of them are out of the bin, to count the ones this reader is not shown.
    ctx.serviceClient.from("files").select("id").in("id", fileIds).is("archived_at", null),
  ]);
  if (live.error) throw live.error;
  const files = rows.flatMap((link) => {
    const file = seen.get(String(link.file_id));
    if (!file || file.archived_at) return [];
    return [{
      // The latest version, which is what the lists call a document and what opens.
      documentId: file.id,
      familyId: file.family_id,
      name: file.file_name,
      record: file.record,
      recordId: file.record_id,
      clientId: file.client_id,
      engagementId: file.engagement_id ?? null,
      folderId: file.folder_id ?? null,
      addedAtUtc: link.added_at,
    }];
  });
  return { files, hidden: Math.max(0, ((live.data ?? []) as Row[]).length - files.length) };
}

/**
 * The files these ids name, as the files to link to a card: each must be one the caller may see, out of the
 * recycle bin. Returns the files' own ids, each once, or the response that refuses them. Throws on a read error.
 */
export async function filesToLink(ctx: BoardContext, ids: readonly string[]): Promise<string[] | Response> {
  if (ids.length === 0) return [];
  const named = await filesNamed(ctx, ids);
  if (ids.some((id) => !named.has(id))) {
    return jsonResponse({ error: "A file to attach was not found. It may have been deleted, or you may not have access to it." }, ctx.request, 404);
  }
  if ([...named.values()].some((file) => file.archived_at)) {
    return jsonResponse({ error: "A file in the Recycle Bin can't be attached. Restore it first." }, ctx.request, 400);
  }
  return [...new Set([...named.values()].map((file) => String(file.family_id)))];
}

export const TOO_MANY_FILES = `A card can have at most ${MAX_CARD_FILES} files.`;

/**
 * POST { cardId, documentIds }: links files to a card. Each must be a file the caller may see, out of the
 * recycle bin. One already on the card is passed over quietly. The database counts the card's files as it
 * saves, so two people attaching at once can't take it past the most a card holds.
 */
export const attachFiles = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload } = ctx;
  const loaded = await loadCard(ctx, payload.cardId, "edit");
  if (loaded instanceof Response) return loaded;
  const sent = parseFileIds(payload.documentIds);
  if (!sent.ok) return jsonResponse({ error: sent.error }, request, 400);
  try {
    const fileIds = await filesToLink(ctx, sent.ids);
    if (fileIds instanceof Response) return fileIds;
    const { data, error } = await serviceClient.rpc("attach_board_files", { p_card: loaded.card.id, p_files: fileIds, p_actor: callerId, p_max: MAX_CARD_FILES });
    const said = String(error?.message ?? "");
    if (said.includes("too_many_files")) return jsonResponse({ error: TOO_MANY_FILES }, request, 409);
    if (said.includes("card_not_found")) return jsonResponse({ error: "Card not found." }, request, 404);
    if (error) throw error;
    const attached = Number(data ?? 0);
    if (attached > 0) await writeAudit(serviceClient, cardEntry(ctx, loaded.card, loaded.board, "card_file_attached", filesText(attached)));
    return jsonResponse({ attached, message: attached === 1 ? "File attached." : `${attached} files attached.` }, request);
  } catch (error) {
    return internalError(request, error, "attach files");
  }
};

/** The file a version's id belongs to, or the id itself when it is no version's. Throws on a read error. */
async function fileOfVersion(serviceClient: ServiceClient, id: string): Promise<string> {
  const { data, error } = await serviceClient.from("file_versions").select("file_id").eq("id", id).maybeSingle();
  if (error) throw error;
  return typeof data?.file_id === "string" ? data.file_id : id;
}

/** POST { cardId, documentId }: takes a file off a card. The file itself is not touched. */
export const detachFile = async (ctx: BoardContext): Promise<Response> => {
  const { request, serviceClient, payload } = ctx;
  const loaded = await loadCard(ctx, payload.cardId, "edit");
  if (loaded instanceof Response) return loaded;
  if (!isUuid(payload.documentId)) return jsonResponse({ error: "Invalid document." }, request, 400);
  const cardId = String(loaded.card.id);
  try {
    // Only ever a link of this card, so the file need not be one the caller sees.
    const fileId = await fileOfVersion(serviceClient, payload.documentId);
    const { data: link, error } = await serviceClient.from("board_card_files").select("file_id").eq("card_id", cardId).eq("file_id", fileId).maybeSingle();
    if (error) throw error;
    if (link) {
      // Taking something off a card is in the audit log before it happens.
      const failed = await audited(serviceClient, request, cardEntry(ctx, loaded.card, loaded.board, "card_file_detached", filesText(1)), async () => {
        const { error: deleteError } = await serviceClient.from("board_card_files").delete().eq("card_id", cardId).eq("file_id", fileId);
        return deleteError ? internalError(request, deleteError, "detach file") : null;
      });
      if (failed) return failed;
      await touchCard(ctx, cardId);
    }
    return jsonResponse({ message: "File removed from the card." }, request);
  } catch (error) {
    return internalError(request, error, "detach file");
  }
};

/**
 * GET ?action=cards_for_file&documentId=: the cards a file is on, on the boards the caller can see. The
 * file must be one they may see. Archived cards and the cards of archived boards are left out.
 */
export async function readCardsForFile(ctx: BoardContext, params: URLSearchParams): Promise<Response> {
  const { request, serviceClient } = ctx;
  const documentId = params.get("documentId");
  if (!isUuid(documentId)) return jsonResponse({ error: "Invalid document." }, request, 400);
  try {
    const file = (await filesNamed(ctx, [documentId.toLowerCase()])).get(documentId.toLowerCase());
    if (!file) return jsonResponse({ error: "Document not found." }, request, 404);
    const { data: links, error: linkError } = await serviceClient.from("board_card_files").select("card_id").eq("file_id", file.family_id).limit(1000);
    if (linkError) throw linkError;
    const cardIds = ((links ?? []) as Row[]).map((l) => String(l.card_id));
    if (cardIds.length === 0) return jsonResponse({ cards: [] }, request);
    const { data: cardRows, error: cardError } = await serviceClient.from("board_cards").select("id, title, board_id, column_id").in("id", cardIds.slice(0, 150)).is("archived_at", null);
    if (cardError) throw cardError;
    const cards = (cardRows ?? []) as Row[];
    const [boardRows, columnRows] = await Promise.all([
      serviceClient.from("boards").select(BOARD_COLUMNS).in("id", [...new Set(cards.map((c) => String(c.board_id)))]),
      serviceClient.from("board_columns").select("id, name").in("id", [...new Set(cards.map((c) => String(c.column_id)))]),
    ]);
    if (boardRows.error ?? columnRows.error) throw boardRows.error ?? columnRows.error;
    const boards = new Map((await withLevels(ctx, (boardRows.data ?? []) as Row[])).filter((b) => b.level !== "none" && !b.archived).map((b) => [b.id, b]));
    const columnName = new Map(((columnRows.data ?? []) as Row[]).map((c) => [String(c.id), String(c.name)]));
    return jsonResponse({
      cards: cards
        .filter((c) => boards.has(String(c.board_id)))
        .map((c) => ({
          id: c.id,
          title: c.title,
          boardId: c.board_id,
          boardName: boards.get(String(c.board_id))?.name ?? "",
          columnName: columnName.get(String(c.column_id)) ?? "",
        }))
        .sort((a, b) => a.boardName.localeCompare(b.boardName) || String(a.title).localeCompare(String(b.title))),
    }, request);
  } catch (error) {
    return internalError(request, error, "cards for file");
  }
}
