// Folder rules for the Documents page. Import-free, so the tests run this file.

export const MAX_FOLDER_NAME = 120;

/** A folder's name as it will be stored, or why it can't be. */
export function parseFolderName(raw: unknown): { ok: true; name: string } | { ok: false; error: string } {
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!name) return { ok: false, error: "Give the folder a name." };
  if (name.length > MAX_FOLDER_NAME) return { ok: false, error: `A folder name can be at most ${MAX_FOLDER_NAME} characters.` };
  // The breadcrumb reads as a path, so a name can't look like one.
  if (/[\\/]/.test(name)) return { ok: false, error: "A folder name can't contain a slash." };
  if (!/[\p{L}\p{N}]/u.test(name)) return { ok: false, error: "A folder name needs at least one letter or number." };
  return { ok: true, name };
}

/**
 * Why a folder can't be deleted yet, or null when it is empty. A removed file
 * still counts: deleting its folder would drop it onto the record, and a
 * restore would bring it back outside the folder's lock.
 */
export function folderDeleteRefusal(contents: { folders: number; files: number; removedFiles: number }): string | null {
  if (contents.folders > 0 || contents.files > 0) return "Move or delete what is in this folder first.";
  if (contents.removedFiles > 0) return "This folder still has files in the recycle bin. Restore or delete them first.";
  return null;
}

/**
 * Why a folder can't move under `target`, or null when it can. `target` is null for the record itself;
 * otherwise its record and the path down to it, the folder's own id last.
 */
export function folderMoveRefusal(
  folder: { id: string; record: string; recordId: string },
  target: { record: string; recordId: string; path: readonly string[] } | null,
): string | null {
  if (!target) return null;
  if (target.record !== folder.record || target.recordId !== folder.recordId) {
    return "A folder can only move within its own client or engagement. Move the files in it instead.";
  }
  if (target.path.includes(folder.id)) return "A folder can't go inside itself.";
  return null;
}
