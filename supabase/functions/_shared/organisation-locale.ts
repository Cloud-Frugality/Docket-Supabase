// The organisation's default country, its lock, and its time zone. Unlocked,
// the default only starts a field; locked, it's the only value a function
// saves, whatever it's sent. Pure, so the tests run this file.
import type { ServiceClient } from "./service-client.ts";

export interface OrgLocale {
  defaultCountryCode: string;
  lockCountry: boolean;
  /** Decides what "today" is. */
  timeZone: string;
  /** How documents print dates. */
  dateFormat: string;
  /** Off: the organisation has no clients, so nothing may name one. */
  clientsEnabled: boolean;
  /** Off: the same for engagements. Never on without clients. */
  engagementsEnabled: boolean;
  /** Off: no folders are shown or made, and every file sits on its record. Nothing is deleted. */
  foldersEnabled: boolean;
}

/** What the organisation is before anyone sets anything. */
export const FALLBACK_LOCALE: OrgLocale = {
  defaultCountryCode: "ZA",
  lockCountry: false,
  timeZone: "Africa/Johannesburg",
  dateFormat: "dd MMM yyyy",
  clientsEnabled: true,
  engagementsEnabled: true,
  foldersEnabled: true,
};

/** Why a record can't name a client, an engagement or a folder, or null when it can. */
export function switchedOffError(
  locale: Pick<OrgLocale, "clientsEnabled" | "engagementsEnabled"> & Partial<Pick<OrgLocale, "foldersEnabled">>,
  names: { client: boolean; engagement: boolean; folder?: boolean },
): string | null {
  if (names.client && !locale.clientsEnabled) return "Clients are switched off for this organisation.";
  if (names.engagement && !locale.engagementsEnabled) return "Engagements are switched off for this organisation.";
  if (names.folder && locale.foldersEnabled === false) return "Folders are switched off for this organisation.";
  return null;
}

/** The country to save: the default when locked, else what was asked for. */
export function effectiveCountry(requested: string, locale: OrgLocale): string {
  return locale.lockCountry ? locale.defaultCountryCode : requested;
}

// Every list, folder and count request reads these, and they change a few times a year, so each running
// function keeps them for half a minute, as the caller's context is kept.
const LOCALE_SECONDS = 30;
let keptLocale: { until: number; locale: OrgLocale } | null = null;

/** Forgets the kept settings, so the next read asks the database: after they are saved, and for the tests. */
export function forgetOrgLocale(): void {
  keptLocale = null;
}

/** The organisation's settings, kept for 30 seconds; the fallback if they can't be read. */
export async function loadOrgLocale(serviceClient: Pick<ServiceClient, "from">): Promise<OrgLocale> {
  if (keptLocale && keptLocale.until > Date.now()) return keptLocale.locale;
  const locale = await readOrgLocale(serviceClient);
  // The fallback is not kept: it means the read failed, and the next request should try again.
  if (locale !== FALLBACK_LOCALE) keptLocale = { until: Date.now() + LOCALE_SECONDS * 1000, locale };
  return locale;
}

async function readOrgLocale(serviceClient: Pick<ServiceClient, "from">): Promise<OrgLocale> {
  const { data, error } = await serviceClient
    .from("organisations")
    .select("default_country_code, lock_country, time_zone, date_format, clients_enabled, engagements_enabled, folders_enabled")
    .order("created_at")
    .limit(1)
    .maybeSingle();
  if (error || !data) {
    if (error) console.error("loadOrgLocale:", error.message);
    return FALLBACK_LOCALE;
  }
  return {
    defaultCountryCode: String(data.default_country_code ?? "ZA"),
    lockCountry: data.lock_country === true,
    timeZone: String(data.time_zone ?? FALLBACK_LOCALE.timeZone),
    dateFormat: String(data.date_format ?? FALLBACK_LOCALE.dateFormat),
    clientsEnabled: data.clients_enabled !== false,
    engagementsEnabled: data.engagements_enabled !== false,
    foldersEnabled: data.folders_enabled !== false,
  };
}
