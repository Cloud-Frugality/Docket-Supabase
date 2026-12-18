// A template given to the records that were there before it. No database
// here, so the tests run this file.

import { existingFolderPaths, pickTemplate, templateRows, type FolderTemplate } from "./folder-templates.ts";

/** How many records one call works through, so a call stays quick. */
export const EVERYWHERE_BATCH = 200;

/**
 * The engagements that take this template: the ones it is the closest for,
 * as a new engagement would find it. One a closer template covers is left to
 * that template.
 */
export function engagementsTaking<E extends { teamId: string | null; engagementTypeId: string | null }>(
  template: FolderTemplate & { id: string },
  templates: (FolderTemplate & { id: string })[],
  engagements: E[],
): E[] {
  return engagements.filter((e) => pickTemplate(templates, e)?.id === template.id);
}

/**
 * The folder rows a template makes across several records: for each, only
 * what it is missing, a record's parents before the folders inside them.
 */
export function missingFolderRows(
  folders: string[],
  recordIds: readonly string[],
  existing: readonly { recordId: string; id: string; parentId: string | null; name: string }[],
  newId: () => string,
): { recordId: string; id: string; parentId: string | null; name: string }[] {
  const byRecord = new Map<string, { id: string; parentId: string | null; name: string }[]>();
  for (const folder of existing) {
    const list = byRecord.get(folder.recordId) ?? [];
    list.push(folder);
    byRecord.set(folder.recordId, list);
  }
  return recordIds.flatMap((recordId) =>
    templateRows(folders, newId, existingFolderPaths(byRecord.get(recordId) ?? [])).map((row) => ({ recordId, ...row }))
  );
}
