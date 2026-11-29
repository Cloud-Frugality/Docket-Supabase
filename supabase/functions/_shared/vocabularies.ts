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
  "Bug Reports",
  "Feature Requests",
  "Users & Access Roles",
  // The Documents page and file rules. Read opens the page (Own: the files you
  // uploaded); Write changes a file's details from it; Delete removes other
  // people's files and restores or erases removed ones.
  "Documents",
] as const;

export const ACCESS_READONLY_ENTITIES = [] as const;

// Entities with no meaningful "my own": a submitted Own is promoted to All
// rather than stored as a scope that would do nothing.
export const ACCESS_NO_OWN_ENTITIES = ["Bug Reports", "Users & Access Roles"] as const;

// A person's role within one team. Not an access role: access roles say what
// you may do, this says whether you run the team. Keep in step with TEAM_ROLES
// in the Windows app.
export const TEAM_ROLES = ["member", "team_admin"] as const;

// A team's default currency. The database checks the same list; keep in
// step with the Windows app.
export const CURRENCIES = ["ZAR", "USD", "GBP", "EUR", "KES", "AED", "AUD"] as const;
/** What a money value shows before the figure. */
export const CURRENCY_SYMBOLS: Record<string, string> = {
  ZAR: "R",
  USD: "$",
  GBP: "£",
  EUR: "€",
  KES: "KSh",
  AED: "AED",
  AUD: "A$",
};

// The organisation's time zone and date format. Keep in step with the Windows app.
export const TIME_ZONES = [
  "Africa/Johannesburg", "Africa/Nairobi", "Africa/Lagos", "Africa/Cairo",
  "Europe/London", "Europe/Dublin", "Europe/Amsterdam", "Europe/Berlin", "Europe/Paris",
  "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo",
  "Australia/Perth", "Australia/Sydney", "Pacific/Auckland",
  "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Sao_Paulo",
  "UTC",
] as const;
export const DATE_FORMATS = ["dd MMM yyyy", "dd/MM/yyyy", "MM/dd/yyyy", "yyyy-MM-dd"] as const;

// Landing pages a role can start on → the entity whose Read gates them
// (you can't land where you can't look). Keep in step with LANDING_PAGES in
// the Windows app.
export const LANDING_ENTITY: Record<string, string> = {
  "/documents": "Documents",
  "/users": "Users",
};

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
