// Which engagement types a document category is offered to. Nothing listed
// means every type. Pure, so the tests run this
// file; mirrored in the Windows app.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether something limited to `limit` is offered to `id`. No limit is
 *  everyone; with one, something with no id at all is left out. */
export function isOffered(limit: readonly string[], id: string | null): boolean {
  return limit.length === 0 || (id !== null && limit.includes(id));
}

/**
 * A list of ids from a payload, each once and in lower case, as the database writes them, so "is this me?"
 * can't be dodged with capitals; absent is none, anything else null.
 */
export function idList(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || !UUID_RE.test(v))) return null;
  return [...new Set((raw as string[]).map((v) => v.toLowerCase()))];
}

/** Why a category can't be used for this engagement type, or null. `typeId`
 *  is null for a template for any type. */
export function categoryOfferError(
  category: { name: string; typeIds: readonly string[] },
  typeId: string | null,
): string | null {
  if (typeId !== null && !isOffered(category.typeIds, typeId)) return `"${category.name}" is not offered for that engagement type.`;
  return null;
}
