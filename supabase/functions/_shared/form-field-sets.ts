// Reads the extra fields a form has (form-fields.ts holds the rules): the
// organisation's and one team's. A category's organisation fields are on the
// category itself; every other set is a form_field_sets row.
import type { ServiceClient } from "./service-client.ts";
import { storedFields, type CategoryField } from "./document-fields.ts";
import {
  effectiveFields, limitsInForce, parseRecordAnswers, standardOn, storedLimits, storedSettings, teamOnlyKeys, type FormKind, type StandardLimits,
  type StandardSetting,
} from "./form-fields.ts";
import { loadOrgLocale } from "./organisation-locale.ts";

type Row = Record<string, unknown>;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((t): t is string => typeof t === "string") : []);

/**
 * The organisation's and the team's fields for one form, with the organisation's layout, the standard fields
 * it makes required and its settings for them. Throws on a database error; a missing category reads as none.
 */
export async function loadFormFields(
  serviceClient: ServiceClient,
  kind: FormKind,
  teamId: string | null,
  categoryId: string | null = null,
): Promise<{ organisation: CategoryField[]; team: CategoryField[]; layout: string[]; required: string[]; settings: Record<string, StandardSetting> }> {
  if (kind === "category") {
    const [category, team] = await Promise.all([
      serviceClient.from("document_categories").select("fields").eq("id", categoryId).maybeSingle(),
      teamId
        ? serviceClient.from("form_field_sets").select("fields").eq("kind", kind).eq("team_id", teamId).eq("category_id", categoryId).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (category.error ?? team.error) throw category.error ?? team.error;
    return { organisation: storedFields((category.data as Row | null)?.fields), team: storedFields((team.data as Row | null)?.fields), layout: [], required: [], settings: {} };
  }
  const { data, error } = await serviceClient
    .from("form_field_sets").select("team_id, fields, layout, required, standard_settings").eq("kind", kind).is("category_id", null)
    .or(teamId ? `team_id.is.null,team_id.eq.${teamId}` : "team_id.is.null");
  if (error) throw error;
  const rows = (data ?? []) as Row[];
  const own = rows.find((r) => r.team_id === null);
  const layout = strings(own?.layout);
  return {
    organisation: storedFields(own?.fields),
    layout,
    // One taken off the form since is no longer asked for.
    required: strings(own?.required).filter((id) => standardOn(kind, layout).includes(id)),
    settings: storedSettings(own?.standard_settings, kind, layout),
    team: teamId ? storedFields(rows.find((r) => r.team_id === teamId)?.fields) : [],
  };
}

/**
 * What the organisation limits its country and industry fields to, on every form. Read each time, not kept, so
 * a limit holds from the moment it is saved. Throws on a database error.
 */
export async function loadStandardLimits(serviceClient: ServiceClient): Promise<Record<string, string[]>> {
  const { data, error } = await serviceClient.from("organisations").select("standard_limits").order("created_at").limit(1).maybeSingle();
  if (error) throw error;
  return storedLimits((data as Row | null)?.standard_limits);
}

/** The organisation's layout of the client, engagement or folder form, which says the standard fields on it. Throws on a database error. */
export async function loadLayout(serviceClient: ServiceClient, kind: Exclude<FormKind, "category">): Promise<string[]> {
  return (await loadFormFields(serviceClient, kind, null)).layout;
}

/**
 * What a client, engagement or folder save sent for its form, checked against the form as its team has it:
 * `standard`, the answers to the standard fields on it, and `custom`, the answers to its extra fields. Either
 * not sent (undefined) comes back null and is left as stored. `own` is the fields the form always has, by id,
 * as the record will be saved; an extra or a standard field may wait on one of them, or on a field of the
 * other kind. Throws on a database error.
 */
export async function checkFormAnswers(
  serviceClient: ServiceClient,
  kind: Exclude<FormKind, "category">,
  teamId: string,
  own: Readonly<Record<string, string>>,
  sent: { standard: unknown; custom: unknown },
  stored: { standard?: Readonly<Record<string, string>>; custom?: unknown } = {},
  /** The record being changed, which may keep its own answer to a unique field. */
  selfId: string | null = null,
): Promise<{ ok: true; standard: Record<string, string> | null; custom: Record<string, string> | null } | { ok: false; error: string }> {
  const sets = await loadFormFields(serviceClient, kind, teamId);
  const fields = effectiveFields(sets.organisation, sets.team);
  let standard = sent.standard;
  let limits: StandardLimits = {};
  if (standard !== undefined) {
    // Locked to one country, the organisation's is the only one saved.
    const [locale, stored] = await Promise.all([loadOrgLocale(serviceClient), loadStandardLimits(serviceClient)]);
    if (locale.lockCountry && standard && typeof standard === "object" && !Array.isArray(standard)) {
      standard = { ...standard, country: locale.defaultCountryCode };
    }
    limits = limitsInForce(stored, locale.lockCountry);
  }
  const parsed = parseRecordAnswers(kind, { ...sets, fields }, own, { standard, custom: sent.custom }, stored, limits);
  if (!parsed.ok) return parsed;
  if (parsed.custom) {
    const taken = await takenAnswer(serviceClient, kind, fields, parsed.custom, selfId, { teamId, teamKeys: teamOnlyKeys(sets.organisation, sets.team) });
    if (taken) return { ok: false, error: taken };
  }
  return parsed;
}

/** Where a unique answer must be unique: a team's own field (`teamKeys`) within `teamId`, a file's field within
 *  its category. Left out, the whole organisation. */
export interface AnswerScope {
  teamId?: string | null;
  teamKeys?: readonly string[];
  categoryId?: string | null;
}

/**
 * Why these answers can't be kept, when one is to a unique field and another client, engagement, folder or file
 * already has it; else null. `selfId` is the record itself (a file's is its file id). Only records whose form has
 * the field count (`scope`), so a refusal says nothing about another team's answers. Throws on a database error.
 */
export async function takenAnswer(
  serviceClient: ServiceClient,
  where: "client" | "engagement" | "folder" | "file",
  fields: readonly CategoryField[],
  values: Readonly<Record<string, string>>,
  selfId: string | null,
  scope: AnswerScope = {},
): Promise<string | null> {
  for (const field of fields) {
    const value = values[field.key];
    if (!field.unique || !value) continue;
    const { data, error } = await serviceClient.rpc("custom_answer_taken", {
      p_where: where,
      p_key: field.key,
      p_value: value,
      p_self: selfId,
      p_team: scope.teamId && scope.teamKeys?.includes(field.key) ? scope.teamId : null,
      p_category: scope.categoryId ?? null,
    });
    if (error) throw error;
    if (data === true) return `"${field.label}" must be unique, and "${value}" is already used.`;
  }
  return null;
}

/** The scope of a file's unique answers: its category, and its team for the team's own fields on that category.
 *  Throws on a database error. */
export async function fileAnswerScope(serviceClient: ServiceClient, teamId: string | null, categoryId: string | null): Promise<AnswerScope> {
  if (!categoryId) return {};
  const sets = await loadFormFields(serviceClient, "category", teamId, categoryId);
  return { teamId, teamKeys: teamOnlyKeys(sets.organisation, sets.team), categoryId };
}

/** One team's additions to each category, by category id. Throws on a database error. */
export async function teamCategoryFields(serviceClient: ServiceClient, teamId: string): Promise<Map<string, CategoryField[]>> {
  const { data, error } = await serviceClient
    .from("form_field_sets").select("category_id, fields").eq("kind", "category").eq("team_id", teamId);
  if (error) throw error;
  return new Map(((data ?? []) as Row[]).map((r) => [String(r.category_id), storedFields(r.fields)]));
}
