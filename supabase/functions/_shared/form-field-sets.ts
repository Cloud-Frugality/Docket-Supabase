// Reads the extra fields a form has (form-fields.ts holds the rules): the
// organisation's and one team's. A category's organisation fields are on the
// category itself; every other set is a form_field_sets row.
import type { ServiceClient } from "./service-client.ts";
import { storedFields, type CategoryField } from "./document-fields.ts";
import { effectiveFields, parseFormAnswers, type FormKind } from "./form-fields.ts";

type Row = Record<string, unknown>;

/** The organisation's and the team's fields for one form. Throws on a database error; a missing category reads as none. */
export async function loadFormFields(
  serviceClient: ServiceClient,
  kind: FormKind,
  teamId: string | null,
  categoryId: string | null = null,
): Promise<{ organisation: CategoryField[]; team: CategoryField[]; layout: string[] }> {
  if (kind === "category") {
    const [category, team] = await Promise.all([
      serviceClient.from("document_categories").select("fields").eq("id", categoryId).maybeSingle(),
      teamId
        ? serviceClient.from("form_field_sets").select("fields").eq("kind", kind).eq("team_id", teamId).eq("category_id", categoryId).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (category.error ?? team.error) throw category.error ?? team.error;
    return { organisation: storedFields((category.data as Row | null)?.fields), team: storedFields((team.data as Row | null)?.fields), layout: [] };
  }
  const { data, error } = await serviceClient
    .from("form_field_sets").select("team_id, fields, layout").eq("kind", kind).is("category_id", null)
    .or(teamId ? `team_id.is.null,team_id.eq.${teamId}` : "team_id.is.null");
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  const own = rows.find((r) => r.team_id === null);
  return {
    organisation: storedFields(own?.fields),
    layout: Array.isArray(own?.layout) ? (own.layout as unknown[]).filter((t): t is string => typeof t === "string") : [],
    team: teamId ? storedFields(rows.find((r) => r.team_id === teamId)?.fields) : [],
  };
}

/**
 * The answers a client, engagement or folder save sent, checked against its
 * form as its team has it. Throws on a database error.
 */
export async function checkFormAnswers(
  serviceClient: ServiceClient,
  kind: Exclude<FormKind, "category">,
  teamId: string,
  sent: unknown,
  stored: unknown = {},
  /** The record being changed, which may keep its own answer to a unique field. */
  selfId: string | null = null,
): Promise<{ ok: true; values: Record<string, string> } | { ok: false; error: string }> {
  const sets = await loadFormFields(serviceClient, kind, teamId);
  const fields = effectiveFields(sets.organisation, sets.team);
  const parsed = parseFormAnswers(fields, sent, stored);
  if (!parsed.ok) return parsed;
  const taken = await takenAnswer(serviceClient, kind, fields, parsed.values, selfId);
  return taken ? { ok: false, error: taken } : parsed;
}

/**
 * Why these answers can't be kept, when one is to a unique field and another client, engagement, folder or file
 * already has it; else null. `selfId` is the record itself (a file's is its file id). Throws on a database error.
 */
export async function takenAnswer(
  serviceClient: ServiceClient,
  where: "client" | "engagement" | "folder" | "file",
  fields: readonly CategoryField[],
  values: Readonly<Record<string, string>>,
  selfId: string | null,
): Promise<string | null> {
  for (const field of fields) {
    const value = values[field.key];
    if (!field.unique || !value) continue;
    const { data, error } = await serviceClient.rpc("custom_answer_taken", { p_where: where, p_key: field.key, p_value: value, p_self: selfId });
    if (error) throw error;
    if (data === true) return `"${field.label}" must be unique, and "${value}" is already used.`;
  }
  return null;
}

/** One team's additions to each category, by category id. Throws on a database error. */
export async function teamCategoryFields(serviceClient: ServiceClient, teamId: string): Promise<Map<string, CategoryField[]>> {
  const { data, error } = await serviceClient
    .from("form_field_sets").select("category_id, fields").eq("kind", "category").eq("team_id", teamId);
  if (error) throw error;
  return new Map(((data ?? []) as Row[]).map((r) => [String(r.category_id), storedFields(r.fields)]));
}
