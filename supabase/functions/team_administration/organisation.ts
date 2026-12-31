import { internalError, jsonResponse } from "../_shared/http.ts";
import { isCountryCode, MAX_NAME, overMaxLength } from "../_shared/validation.ts";
import { DATE_FORMATS, TIME_ZONES } from "../_shared/vocabularies.ts";
import { forgetOrgLocale } from "../_shared/organisation-locale.ts";
import { LEVEL_ICON_KEYS, TERM_KEYS, cleanLevelIcon, cleanTerm } from "../_shared/terms.ts";
import { parseBinDays, parseOpenedMonths } from "../_shared/document-rules.ts";
import { parseUploadRules, uploadMimeTypes } from "../_shared/upload-rules.ts";
import { parseChecksOff, UPLOAD_CHECKS } from "../_shared/file-inspection.ts";
import { changedKeys } from "../_shared/admin-events.ts";
import { ASSISTANT_SETTINGS, assistantSetting, type AssistantSetting } from "../_shared/assistants.ts";
import { parseServices, storedServices } from "../_shared/assistant-services.ts";
import { parseCompany, storedCompany } from "../_shared/company.ts";
import { parseAccent, storedAccent } from "../_shared/accent.ts";
import { imageHash, parseSignIn, parseSignInImage, storedSignIn } from "../_shared/sign-in-panel.ts";
import { NOT_YOURS, SETTING, mayManage, type TeamContext, theOrganisation } from "./context.ts";

// The organisation: its settings and its upload checks.

// How many records turning the country lock on would move onto the default,
// for the confirmation. Global admins only. An older app's currency is ignored.
export async function readLocaleDrift(ctx: TeamContext, url: URL): Promise<Response> {
  const { request, serviceClient } = ctx;
  if (!(await mayManage(ctx, SETTING.organisation, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const country = (url.searchParams.get("country") ?? "").toUpperCase();
  if (!isCountryCode(country)) return jsonResponse({ error: "A valid country is required." }, request, 400);
  const { data, error } = await serviceClient.rpc("organisation_locale_drift", { p_country: country });
  if (error) return internalError(request, error, "locale drift");
  return jsonResponse({ drift: data }, request);
}

// What switching clients or engagements off would hide, for the confirmation.
export async function readModuleDrift(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient } = ctx;
  if (!(await mayManage(ctx, SETTING.organisation, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const { data, error } = await serviceClient.rpc("organisation_module_drift");
  if (error) return internalError(request, error, "module drift");
  return jsonResponse({ drift: data }, request);
}

export const updateOrganisation = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  // Assistants are their own grant; anything else sent, or a new name, is the organisation's. The name always
  // comes, so it counts only when it changes.
  const ASSISTANT_KEYS = ["name", "assistants", "assistantServices"];
  const touchesAssistants = payload.assistants !== undefined || payload.assistantServices !== undefined;
  const touchesOrganisation = Object.keys(payload).some((key) => !ASSISTANT_KEYS.includes(key));
  if (touchesAssistants && !(await mayManage(ctx, SETTING.assistants, "write"))) {
    return jsonResponse({ error: "You can't change the organisation's AI assistants." }, request, 403);
  }
  const name = typeof payload.name === "string" ? payload.name.trim() : "";
  if (!name) return jsonResponse({ error: "An organisation name is required." }, request, 400);
  if (overMaxLength(name, MAX_NAME)) return jsonResponse({ error: `Name must be ${MAX_NAME} characters or fewer.` }, request, 400);
  const { data: org, error: orgErr } = await theOrganisation(serviceClient);
  if (orgErr) return internalError(request, orgErr, "organisation");
  if ((touchesOrganisation || name !== org.name || !touchesAssistants) && !(await mayManage(ctx, SETTING.organisation, "write"))) {
    return jsonResponse({ error: NOT_YOURS }, request, 403);
  }
  // The default country and its lock, when sent. Turning the lock on moves the
  // records that differ onto the default in the same transaction
  // (save_organisation_locale).
  const country = typeof payload.defaultCountryCode === "string" ? payload.defaultCountryCode.trim().toUpperCase() : org.default_country_code;
  if (!isCountryCode(country)) return jsonResponse({ error: "The default country must be a country." }, request, 400);
  const lockCountry = typeof payload.lockCountry === "boolean" ? payload.lockCountry : org.lock_country === true;
  const timeZone = typeof payload.timeZone === "string" ? payload.timeZone : org.time_zone;
  const dateFormat = typeof payload.dateFormat === "string" ? payload.dateFormat : org.date_format;
  if (!(TIME_ZONES as readonly string[]).includes(timeZone)) return jsonResponse({ error: "Pick a time zone from the list." }, request, 400);
  if (!(DATE_FORMATS as readonly string[]).includes(dateFormat)) return jsonResponse({ error: "Pick a date format from the list." }, request, 400);
  // An engagement always has a client, so engagements go off with clients.
  const clientsEnabled = typeof payload.clientsEnabled === "boolean" ? payload.clientsEnabled : org.clients_enabled !== false;
  const engagementsEnabled =
    clientsEnabled && (typeof payload.engagementsEnabled === "boolean" ? payload.engagementsEnabled : org.engagements_enabled !== false);
  const foldersEnabled = typeof payload.foldersEnabled === "boolean" ? payload.foldersEnabled : org.folders_enabled !== false;
  const allowSelfApproval = typeof payload.allowSelfApproval === "boolean" ? payload.allowSelfApproval : org.allow_self_approval === true;
  // On: deleting a folder with files in it sends them to the recycle bin, instead of being refused.
  const foldersDeletedWithFiles = typeof payload.foldersDeletedWithFiles === "boolean"
    ? payload.foldersDeletedWithFiles
    : org.folders_deleted_with_files === true;
  // Off: every board read and change is refused. The boards stay as they are.
  const boardsEnabled = typeof payload.boardsEnabled === "boolean" ? payload.boardsEnabled : org.boards_enabled !== false;
  // Whether assistants such as Claude may act for people, and what each service may do: each kept unless sent.
  // An older app's assistantAbilities is ignored: what is allowed is now per service.
  if (payload.assistants !== undefined && !(ASSISTANT_SETTINGS as readonly unknown[]).includes(payload.assistants)) {
    return jsonResponse({ error: "assistants must be off or on." }, request, 400);
  }
  const assistants = payload.assistants === undefined ? assistantSetting(org.assistants) : payload.assistants as AssistantSetting;
  const services = payload.assistantServices === undefined ? { ok: true as const, services: storedServices(org.assistant_services) } : parseServices(payload.assistantServices);
  if (!services.ok) return jsonResponse({ error: services.error }, request, 400);
  // Its own company details, kept unless sent.
  const company = payload.company === undefined ? { ok: true as const, company: storedCompany(org.company) } : parseCompany(payload.company);
  if (!company.ok) return jsonResponse({ error: company.error }, request, 400);
  // The colour the app is painted in, kept unless sent; null is Docket's blue.
  const accent = payload.accentColour === undefined ? { ok: true as const, accent: storedAccent(org.accent_colour) } : parseAccent(payload.accentColour);
  if (!accent.ok) return jsonResponse({ error: accent.error }, request, 400);
  // What the app's sign-in card shows beside its form, kept unless sent; its image only when a new one is sent.
  const keptSignIn = storedSignIn(org.sign_in);
  let newImage: { image: string; mime: string; hash: string } | null = null;
  if (payload.signInImage !== undefined && payload.signInImage !== null) {
    const image = parseSignInImage(payload.signInImage);
    if (!image.ok) return jsonResponse({ error: image.error }, request, 400);
    newImage = { image: payload.signInImage as string, mime: image.mime, hash: await imageHash(image.bytes) };
  }
  const signIn = payload.signIn === undefined
    ? { ok: true as const, signIn: { ...keptSignIn, image: newImage?.hash ?? keptSignIn.image } }
    : parseSignIn(payload.signIn, newImage?.hash ?? keptSignIn.image);
  if (!signIn.ok) return jsonResponse({ error: signIn.error }, request, 400);
  // Kept unless sent; null switches the automatic delete off.
  const binDays = payload.binRetentionDays === undefined
    ? { ok: true as const, days: typeof org.bin_retention_days === "number" ? org.bin_retention_days : null }
    : parseBinDays(payload.binRetentionDays);
  if (!binDays.ok) return jsonResponse({ error: binDays.error }, request, 400);
  // The same for how long "opened" history lines are kept; null keeps them for good.
  const openedMonths = payload.openedEventsKeepMonths === undefined
    ? { ok: true as const, months: typeof org.opened_events_keep_months === "number" ? org.opened_events_keep_months : null }
    : parseOpenedMonths(payload.openedEventsKeepMonths);
  if (!openedMonths.ok) return jsonResponse({ error: openedMonths.error }, request, 400);
  // What may be uploaded, changed only when both parts are sent.
  const upload = payload.uploadTypes === undefined || payload.uploadMaxMb === undefined
    ? null
    : parseUploadRules(payload.uploadTypes, payload.uploadMaxMb);
  if (upload && !upload.ok) return jsonResponse({ error: upload.error }, request, 400);
  // Its own words for a client and an engagement, each kept unless sent.
  const sent = (payload.terms && typeof payload.terms === "object" ? payload.terms : {}) as Record<string, unknown>;
  const terms: Record<string, string> = {};
  for (const key of TERM_KEYS) {
    if (sent[key] === undefined) continue;
    const term = cleanTerm(sent[key]);
    if ("error" in term) return jsonResponse({ error: term.error }, request, 400);
    terms[`${key}_term`] = term.value;
  }
  // The icon for each level, each kept unless sent.
  const sentIcons = (payload.icons && typeof payload.icons === "object" ? payload.icons : {}) as Record<string, unknown>;
  for (const key of LEVEL_ICON_KEYS) {
    if (sentIcons[key] === undefined) continue;
    const icon = cleanLevelIcon(sentIcons[key]);
    if (!icon) return jsonResponse({ error: "Pick an icon from the list." }, request, 400);
    terms[`${key}_icon`] = icon;
  }
  const settings = {
    name,
    ...terms,
    time_zone: timeZone,
    date_format: dateFormat,
    clients_enabled: clientsEnabled,
    engagements_enabled: engagementsEnabled,
    folders_enabled: foldersEnabled,
    allow_self_approval: allowSelfApproval,
    folders_deleted_with_files: foldersDeletedWithFiles,
    boards_enabled: boardsEnabled,
    assistants,
    assistant_services: services.services,
    company: company.company,
    accent_colour: accent.accent,
    sign_in: signIn.signIn,
    bin_retention_days: binDays.days,
    opened_events_keep_months: openedMonths.months,
  };
  // Its own row, what may be uploaded (the storage buckets too) and the country with its lock, in
  // one transaction: all of it is saved, or none.
  const { error } = await serviceClient.rpc("save_organisation", {
    p_organisation_id: org.id,
    // The image goes in the same transaction, but never into the history below: only its hash, in sign_in.
    p_settings: newImage ? { ...settings, sign_in_image: newImage } : settings,
    p_upload: upload?.ok ? { types: upload.rules.types, max_mb: upload.rules.maxMb, mime_types: uploadMimeTypes(upload.rules.types) } : null,
    p_country: country,
    p_lock_country: lockCountry,
    p_actor: callerId,
  });
  // The settings kept by this running function are read afresh; the others catch up within half a minute.
  forgetOrgLocale();
  if (error) return internalError(request, error, "organisation save");
  const saved: Record<string, unknown> = {
    ...settings,
    default_country_code: country,
    lock_country: lockCountry,
    ...(upload?.ok ? { upload_types: upload.rules.types, upload_max_mb: upload.rules.maxMb } : {}),
  };
  // Only what this save changed, against the organisation as it was read above.
  const was = Object.fromEntries(Object.keys(saved).map((key) => [key, (org as Record<string, unknown>)[key]]));
  await history({ action: "organisation_updated", targetKind: "organisation", targetId: org.id, detail: changedKeys(was, saved) });
  return jsonResponse({ message: "Organisation updated." }, request);
};

// POST { off }: which of the checks on an uploaded file are switched off. The whole list, each time.
export const saveUploadChecks = async (ctx: TeamContext): Promise<Response> => {
  const { request, serviceClient, callerId, payload, history } = ctx;
  if (!(await mayManage(ctx, SETTING.organisation, "write"))) return jsonResponse({ error: NOT_YOURS }, request, 403);
  const off = parseChecksOff(payload.off);
  if (!off || !Array.isArray(payload.off) || off.length !== new Set(payload.off).size) {
    return jsonResponse({ error: `The checks switched off must be a list of: ${UPLOAD_CHECKS.join(", ")}.` }, request, 400);
  }
  const { data: org, error: orgErr } = await theOrganisation(serviceClient);
  if (orgErr) return internalError(request, orgErr, "organisation");
  const { error } = await serviceClient
    .from("organisations")
    .update({ upload_checks_off: off, updated_at: new Date().toISOString(), updated_by: callerId })
    .eq("id", org.id);
  if (error) return internalError(request, error, "upload checks");
  await history({
    action: "upload_checks_saved",
    targetKind: "organisation",
    targetId: org.id,
    detail: { from: parseChecksOff(org.upload_checks_off) ?? [], to: off },
  });
  return jsonResponse({ message: "Upload security saved." }, request);
};

// The image the sign-in card shows, for anyone signed in: the app keeps it to show before the next sign-in.
export async function readSignInImage(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient } = ctx;
  const { data: org, error: orgErr } = await theOrganisation(serviceClient);
  if (orgErr) return internalError(request, orgErr, "organisation");
  const { data, error } = await serviceClient
    .from("organisation_sign_in_images")
    .select("image, mime, hash")
    .eq("organisation_id", org.id)
    .maybeSingle();
  if (error) return internalError(request, error, "sign-in image");
  return jsonResponse(data ? { image: data.image, mime: data.mime, hash: data.hash } : { image: null }, request);
}
