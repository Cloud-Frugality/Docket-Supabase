// The organisation's own company details: its registered and trading names, registration and tax numbers and
// registered address, kept on the organisation (Settings, Organisation). Each is optional text. Free of the
// database, so the tests run this file.

/** Each detail and the most it may hold. */
export const COMPANY_FIELDS = {
  registeredName: 200,
  tradingName: 200,
  registrationNumber: 100,
  taxNumber: 100,
  addressLine1: 200,
  addressLine2: 200,
  city: 100,
  province: 100,
  postalCode: 20,
} as const;

export type CompanyKey = keyof typeof COMPANY_FIELDS;
export type Company = Partial<Record<CompanyKey, string>>;

const LABELS: Record<CompanyKey, string> = {
  registeredName: "Registered name",
  tradingName: "Trading name",
  registrationNumber: "Registration number",
  taxNumber: "VAT or tax number",
  addressLine1: "Address line 1",
  addressLine2: "Address line 2",
  city: "City",
  province: "Province or state",
  postalCode: "Postal code",
};

/** The details as kept: only known keys with text in them. */
export function storedCompany(raw: unknown): Company {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const kept: Company = {};
  for (const key of Object.keys(COMPANY_FIELDS) as CompanyKey[]) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) kept[key] = value.trim();
  }
  return kept;
}

/** The details sent to be saved, trimmed, with empty ones left out. Refused when one isn't text or is too long. */
export function parseCompany(raw: unknown): { ok: true; company: Company } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "The company details must be an object." };
  const company: Company = {};
  for (const [key, max] of Object.entries(COMPANY_FIELDS) as [CompanyKey, number][]) {
    const value = (raw as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { ok: false, error: `${LABELS[key]} must be text.` };
    const trimmed = value.trim();
    if (trimmed.length > max) return { ok: false, error: `${LABELS[key]} must be ${max} characters or fewer.` };
    if (trimmed) company[key] = trimmed;
  }
  // A trading name the same as the registered one says nothing more.
  if (company.tradingName && company.registeredName && company.tradingName.toLowerCase() === company.registeredName.toLowerCase()) {
    delete company.tradingName;
  }
  return { ok: true, company };
}
