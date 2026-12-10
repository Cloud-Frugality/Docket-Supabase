// The app's fixed vocabularies, enforced server-side so a direct API caller
// can't store an unknown value (or hit an enum and get an opaque 500).
// Import-free so the tests run this file. Keep in step with
// the Windows app.

export const INDUSTRIES = [
  "Finance",
  "Healthcare",
  "Insurance",
  "Retail",
  "Telecommunications",
  "Logistics",
  "Technology",
  "Energy",
  "Public Sector",
  "Tourism",
  "Banking",
] as const;

// Clients archive rather than carry a status, and engagement types are rows
// in engagement_types, so neither has a vocabulary here.

// The areas of the app, which feature requests are filed against.
export const BUG_LOCATIONS = [
  "Sign In",
  "Navigation / Shell",
  "Client Management",
  "Engagement Management",
  "Documents",
  "Users",
  "Teams",
  "Settings",
  "Other",
] as const;

// Feature requests (keep in step with the Windows app). Their areas are
// BUG_LOCATIONS, above.
export const FEATURE_TYPES = [
  "New Feature",
  "Enhancement",
  "Integration",
  "UX Improvement",
  "Reporting",
  "Performance",
  "Other",
] as const;

export const FEATURE_IMPACTS = ["Nice to have", "Would save time", "Blocking me", "Crucial"] as const;

// RBAC matrix, kept in step with the Windows app
export const ACCESS_ENTITIES = [
  "Clients",
  "Engagements",
  "Users",
  "Users & Access Roles",
  // The Documents page and file rules. Read opens the page (Own: the files you
  // uploaded); Write changes a file's details from it; Delete removes other
  // people's files and restores or erases removed ones.
  "Documents",
] as const;

export const ACCESS_READONLY_ENTITIES = [] as const;

// Entities with no meaningful "my own": a submitted Own is promoted to All
// rather than stored as a scope that would do nothing.
export const ACCESS_NO_OWN_ENTITIES = ["Users & Access Roles"] as const;

// Entities whose Delete level no role but the built-in Administrator holds:
// nothing reads it for roles, and deleting a client or engagement outright is
// the Administrator's alone. A submitted Delete is stored as None.
export const ACCESS_NO_DELETE_ENTITIES = ["Clients", "Engagements", "Users & Access Roles"] as const;

// A person's role within one team. Not an access role: access roles say what
// you may do, this says whether you run the team. Keep in step with TEAM_ROLES
// in the Windows app.
export const TEAM_ROLES = ["member", "team_admin"] as const;

// The organisation's time zone and date format. Keep in step with the Windows app.
// Each country Docket offers has its own zone here, so picking a country can pick its zone.
export const TIME_ZONES = [
  "Africa/Accra", "Africa/Addis_Ababa", "Africa/Algiers", "Africa/Cairo", "Africa/Casablanca",
  "Africa/Dakar", "Africa/Dar_es_Salaam", "Africa/Gaborone", "Africa/Harare", "Africa/Johannesburg",
  "Africa/Kampala", "Africa/Lagos", "Africa/Lusaka", "Africa/Maputo", "Africa/Nairobi",
  "Africa/Tunis", "Africa/Windhoek", "America/Argentina/Buenos_Aires", "America/Asuncion", "America/Bogota",
  "America/Caracas", "America/Chicago", "America/Costa_Rica", "America/Denver", "America/Guayaquil",
  "America/Jamaica", "America/Lima", "America/Los_Angeles", "America/Mexico_City", "America/Montevideo",
  "America/New_York", "America/Panama", "America/Santiago", "America/Santo_Domingo", "America/Sao_Paulo",
  "America/Toronto", "Asia/Amman", "Asia/Baghdad", "Asia/Bahrain", "Asia/Bangkok",
  "Asia/Beirut", "Asia/Colombo", "Asia/Dhaka", "Asia/Dubai", "Asia/Ho_Chi_Minh",
  "Asia/Hong_Kong", "Asia/Jakarta", "Asia/Jerusalem", "Asia/Karachi", "Asia/Kathmandu",
  "Asia/Kolkata", "Asia/Kuala_Lumpur", "Asia/Kuwait", "Asia/Manila", "Asia/Muscat",
  "Asia/Phnom_Penh", "Asia/Qatar", "Asia/Riyadh", "Asia/Seoul", "Asia/Shanghai",
  "Asia/Singapore", "Asia/Taipei", "Asia/Tokyo", "Atlantic/Reykjavik", "Australia/Perth",
  "Australia/Sydney", "Europe/Amsterdam", "Europe/Athens", "Europe/Belgrade", "Europe/Berlin",
  "Europe/Bratislava", "Europe/Brussels", "Europe/Bucharest", "Europe/Budapest", "Europe/Copenhagen",
  "Europe/Dublin", "Europe/Helsinki", "Europe/Istanbul", "Europe/Kyiv", "Europe/Lisbon",
  "Europe/Ljubljana", "Europe/London", "Europe/Luxembourg", "Europe/Madrid", "Europe/Malta",
  "Europe/Moscow", "Europe/Oslo", "Europe/Paris", "Europe/Prague", "Europe/Riga",
  "Europe/Rome", "Europe/Sofia", "Europe/Stockholm", "Europe/Tallinn", "Europe/Vienna",
  "Europe/Vilnius", "Europe/Warsaw", "Europe/Zagreb", "Europe/Zurich", "Indian/Mauritius",
  "Pacific/Auckland", "Pacific/Fiji", "UTC",
] as const;
export const DATE_FORMATS = ["dd MMM yyyy", "dd/MM/yyyy", "MM/dd/yyyy", "yyyy-MM-dd"] as const;

/** Exact membership: the client fixes casing before sending, so the server
 *  holds to the real spelling rather than guessing. */
export function inVocabulary(value: unknown, vocabulary: readonly string[]): boolean {
  return typeof value === "string" && vocabulary.includes(value.trim());
}

/** The message for a rejected value. Names the value and the accepted set so
 *  a direct API caller can fix it without reading the source. */
export function vocabularyError(field: string, value: unknown, vocabulary: readonly string[]): string {
  const shown = typeof value === "string" && value.trim() ? `"${value.trim()}"` : "An empty value";
  return `${shown} is not a valid ${field}. Expected one of: ${vocabulary.join(", ")}.`;
}

// Preferences that follow the user.
// Key prefixes the browser may sync to user_preferences: every family in
// PREFERENCE_PREFIXES (the Windows app) except the theme (a
// per-machine choice) and the Documents page's filters. Drift-tested against
// the Windows app.
export const SYNCED_PREFERENCE_PREFIXES = [
  "stencil-clients-",
  "stencil-engagements-",
] as const;
