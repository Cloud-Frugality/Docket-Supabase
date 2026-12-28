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

/** The most file versions a folder delete sends to the recycle bin in one request. */
export const MAX_FOLDER_DELETE_VERSIONS = 500;

/**
 * Why a folder can't be deleted, or null when it can. Folders under it go with
 * it, as they hold no documents themselves, and files in the recycle bin never
 * count: they move up to the folder's parent. Live files under it, at any level,
 * keep it unless the organisation's `withFiles` is on: then they go to the
 * recycle bin with it. `versions` is how many live versions are under it.
 */
export function folderDeleteRefusal(contents: { folders: number; files: number; versions: number }, withFiles: boolean): string | null {
  if (!withFiles) return contents.files > 0 ? "Move or delete the files in this folder first." : null;
  if (contents.versions > MAX_FOLDER_DELETE_VERSIONS) {
    return `This folder holds more than ${MAX_FOLDER_DELETE_VERSIONS} files. Delete some of them first, then the folder.`;
  }
  return null;
}

/**
 * Why a folder can't be deleted for the folders under it, or null when it can: each goes with it, so the caller
 * must be able to see and change each, as deleting it alone would ask. One restricted against them is not named.
 */
export function folderTreeRefusal(inside: readonly { seen: boolean; canEdit: boolean }[]): string | null {
  if (inside.some((f) => !f.seen)) return "Some of the folders in this folder are hidden from you, so it can't be deleted.";
  if (inside.some((f) => !f.canEdit)) return "You can't make changes to some of the folders in this folder, so it can't be deleted.";
  return null;
}

/**
 * What refuses deleting a folder whose files can't all go to the recycle bin:
 * how many, and the first reason. `reasons` holds one reason a file. Null
 * when every file can go.
 */
export function folderFilesRefusal(reasons: readonly string[]): string | null {
  if (reasons.length === 0) return null;
  const many = reasons.length === 1 ? "1 file in this folder can't" : `${reasons.length} files in this folder can't`;
  return `${many} go to the recycle bin, so nothing was deleted. ${reasons[0]}`;
}

/** The same for moving a folder to another client or engagement: its files go with it or nothing moves. */
export function folderFilesMoveRefusal(reasons: readonly string[]): string | null {
  if (reasons.length === 0) return null;
  const many = reasons.length === 1 ? "1 file in this folder can't" : `${reasons.length} files in this folder can't`;
  return `${many} move, so nothing was moved. ${reasons[0]}`;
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
