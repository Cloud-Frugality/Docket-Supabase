// The app's fixed vocabularies, enforced server-side so a direct API caller
// can't store an unknown value (or hit an enum and get an opaque 500).
// Import-free so the tests run this file. Keep in step with
// the Windows app.

// A to Z, with Other last. One is never taken out or respelled: records keep the name they were given.
export const INDUSTRIES = [
  "Accounting", "Advertising and Marketing", "Aerospace and Defence", "Agriculture",
  "Architecture", "Arts and Culture", "Automotive", "Aviation",
  "Banking", "Biotechnology", "Broadcasting", "Business Services",
  "Capital Markets", "Chemicals", "Childcare", "Construction",
  "Consulting", "Consumer Goods", "Cosmetics and Personal Care", "Cyber Security",
  "Data Centres", "Design", "E-Commerce", "Education",
  "Electronics", "Emergency Services", "Energy", "Engineering",
  "Entertainment", "Environmental Services", "Events", "Facilities Management",
  "Fashion and Apparel", "Finance", "Fishing and Aquaculture", "Food and Beverage",
  "Forestry", "Gambling and Gaming", "Government", "Healthcare",
  "Higher Education", "Hospitality", "Human Resources", "Import and Export",
  "Information Services", "Insurance", "International Development", "Investment Management",
  "Legal Services", "Leisure and Recreation", "Libraries and Museums", "Logistics",
  "Manufacturing", "Maritime", "Market Research", "Media",
  "Medical Devices", "Metals and Steel", "Mining", "Non-Profit",
  "Oil and Gas", "Outsourcing", "Packaging", "Pensions and Retirement Funds",
  "Pharmaceuticals", "Plastics and Rubber", "Printing and Publishing", "Private Equity",
  "Professional Services", "Property Management", "Public Relations", "Public Sector",
  "Rail", "Real Estate", "Recruitment", "Religious Organisations",
  "Renewable Energy", "Research and Development", "Restaurants", "Retail",
  "Security Services", "Semiconductors", "Shipping", "Social Services",
  "Software", "Sport", "Technology", "Telecommunications",
  "Textiles", "Tourism", "Trade Unions", "Transport",
  "Utilities", "Venture Capital", "Veterinary Services", "Warehousing",
  "Waste Management", "Water and Sanitation", "Wholesale", "Other",
] as const;

// Clients archive rather than carry a status, and engagement types are rows
// in engagement_types, so neither has a vocabulary here.

// The areas of the app, which feature requests are filed against.
// What the Priority field of a client, engagement or folder form offers, least first. One is never taken
// out or respelled: records keep the word they were given. A board card's priority is its own thing.
export const PRIORITIES = ["Low", "Medium", "Important", "Urgent"] as const;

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
  // Settings a role may be given without making someone a global admin. Each is
  // all or nothing; Write changes it and Delete, where there is one, removes from it.
  // Organisation: its details, levels, file settings and upload checks.
  "Organisation",
  // Switching assistants and their services on for the organisation.
  "AI Assistants",
  // Engagement types and document categories.
  "Lists",
  // The organisation's own form fields (a team's are its team admins').
  "Form Fields",
  "Folder Templates",
  // The organisation's approver groups (a team's are its team admins').
  "Groups",
] as const;

export const ACCESS_READONLY_ENTITIES = [] as const;

// The settings entities: anyone signed in reads what they hold, so a role grants
// only changing them, and a submitted Read is stored as None.
export const ACCESS_SETTINGS_ENTITIES = ["Organisation", "AI Assistants", "Lists", "Form Fields", "Folder Templates", "Groups"] as const;

// Entities with no meaningful "my own": a submitted Own is promoted to All
// rather than stored as a scope that would do nothing.
export const ACCESS_NO_OWN_ENTITIES = ["Users & Access Roles", ...ACCESS_SETTINGS_ENTITIES] as const;

// Entities whose Delete level no role but the built-in Administrator holds:
// nothing reads it for roles, and deleting a client or engagement outright is
// the Administrator's alone. A submitted Delete is stored as None.
export const ACCESS_NO_DELETE_ENTITIES = ["Clients", "Engagements", "Users & Access Roles", "Organisation", "AI Assistants", "Form Fields"] as const;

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
