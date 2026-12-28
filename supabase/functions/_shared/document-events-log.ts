import type { ServiceClient } from "./service-client.ts";
import { MAX_EVENT_DETAIL, type DocumentEvent } from "./document-events.ts";
import { cutText, writeAudit, type AuditEntry } from "./audit.ts";

/** A file's line for the audit log: a history line, or `viewed`, which only the audit log keeps. */
export function fileEntry(
  file: Record<string, unknown>,
  action: DocumentEvent | "viewed",
  actorId: string | null,
  detail: string | null = null,
): AuditEntry<DocumentEvent | "viewed"> {
  return { actor: actorId, action, kind: "file", targetId: String(file.family_id), targetName: String(file.file_name ?? ""), detail };
}

/**
 * Adds one line to a file's history. What happened has already happened, so a
 * failure here is logged and never undoes it. `actorId` is null for the
 * nightly clean-up. The audit log gets the same line, unless the caller
 * wrote it there before acting (`audited`).
 */
export async function logDocumentEvent(
  serviceClient: ServiceClient,
  // A row with record, id, family_id and file_name, as a document table or the register has it.
  file: Record<string, unknown>,
  action: DocumentEvent,
  actorId: string | null,
  detail: string | null = null,
  audited = false,
): Promise<void> {
  // Feature request attachments keep no history.
  if (file.record !== "client" && file.record !== "engagement") return;
  if (!audited) await writeAudit(serviceClient, fileEntry(file, action, actorId, detail));
  try {
    const { error } = await serviceClient.from("document_events").insert({
      record: file.record,
      document_id: file.id,
      family_id: file.family_id,
      file_name: String(file.file_name ?? ""),
      action,
      actor: actorId,
      detail: detail ? cutText(detail, MAX_EVENT_DETAIL) : null,
    });
    if (error) throw error;
  } catch (error) {
    console.error("document history", action, error);
  }
}
