// Docket for assistants: which service an app is (Claude, ChatGPT, Gemini, Copilot or another), what the
// organisation lets each service do, and what an app may do for one person. An assistant gets only what all
// three allow: the organisation's switch and that service's list, the person's own switch and list, and the
// connection they approved. Free of the database, so the tests run this file.
import { ASSISTANT_ABILITIES, isAssistantAbility, storedAbilities, type AssistantAbility, type AssistantSetting } from "./assistants.ts";

export const ASSISTANT_SERVICES = ["anthropic", "openai", "google", "microsoft", "other"] as const;
export type AssistantService = (typeof ASSISTANT_SERVICES)[number];

export const SERVICE_NAMES: Record<AssistantService, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  microsoft: "Microsoft",
  other: "Other Apps",
};

export const isAssistantService = (value: unknown): value is AssistantService => (ASSISTANT_SERVICES as readonly unknown[]).includes(value);

/** What each service is on: the services switched on, each with its own list. A service left out is off. */
export type ServiceAbilities = Partial<Record<AssistantService, AssistantAbility[]>>;

// The hosts each service's own assistant returns to, each named in full. Never a whole domain: anyone can put
// a page of their own on script.google.com or sites.google.com, and an app returning there is not Google's.
const HOSTS: [AssistantService, string[]][] = [
  ["anthropic", ["claude.ai", "claude.com"]],
  ["openai", ["chatgpt.com", "chat.openai.com", "platform.openai.com"]],
  ["google", ["gemini.google.com"]],
  ["microsoft", ["copilot.microsoft.com", "m365.cloud.microsoft", "vscode.dev", "insiders.vscode.dev"]],
];

/** The service a return address belongs to. Anything not https on a known host is another app, this PC's included. */
export function serviceOfAddress(uri: string): AssistantService {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "other";
  }
  if (url.protocol !== "https:") return "other";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  for (const [service, hosts] of HOSTS) if (hosts.includes(host)) return service;
  return "other";
}

/** An app's return addresses, kept by Auth as a list or as one string with commas or spaces. */
export function redirectUrisOf(raw: unknown): string[] {
  const all = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,]+/) : [];
  return all.filter((uri): uri is string => typeof uri === "string" && uri.trim() !== "").map((uri) => uri.trim());
}

/**
 * The service an app is, from all its return addresses: anyone can register an app, but only the service's
 * own sites can receive its sign-in. Addresses on two services, or none, make it another app.
 */
export function serviceOf(redirectUris: unknown): AssistantService {
  const services = new Set(redirectUrisOf(redirectUris).map(serviceOfAddress));
  return services.size === 1 ? [...services][0] : "other";
}

/** The services as stored: known ones only, each with its known abilities. */
export function storedServices(raw: unknown): ServiceAbilities {
  const kept: ServiceAbilities = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return kept;
  for (const service of ASSISTANT_SERVICES) {
    const list = (raw as Record<string, unknown>)[service];
    if (Array.isArray(list)) kept[service] = storedAbilities(list);
  }
  return kept;
}

const named = (values: unknown[]) =>
  values.slice(0, 3).map((value) => (typeof value === "string" ? `"${value.slice(0, 40)}"` : "a value that isn't text")).join(", ");

/** The services as sent to be saved. An unknown service or ability is refused, naming it, never dropped. */
export function parseServices(raw: unknown): { ok: true; services: ServiceAbilities } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "assistantServices must be an object of services, each with its list of abilities." };
  }
  const entries = Object.entries(raw as Record<string, unknown>);
  const unknownServices = entries.map(([key]) => key).filter((key) => !isAssistantService(key));
  if (unknownServices.length > 0) {
    return { ok: false, error: `${named(unknownServices)} ${unknownServices.length === 1 ? "is not a service" : "are not services"} Docket knows. Use: ${ASSISTANT_SERVICES.join(", ")}.` };
  }
  const services: ServiceAbilities = {};
  for (const [service, list] of entries) {
    if (!Array.isArray(list)) return { ok: false, error: `The abilities for ${service} must be a list.` };
    const unknown = list.filter((ability) => !isAssistantAbility(ability));
    if (unknown.length > 0) {
      return { ok: false, error: `${named(unknown)} ${unknown.length === 1 ? "is not an ability" : "are not abilities"} Docket knows (for ${service}). Use: ${ASSISTANT_ABILITIES.join(", ")}.` };
    }
    services[service as AssistantService] = storedAbilities(list);
  }
  return { ok: true, services };
}

/** A person's own say: whether assistants may act for them at all, and what they may do. */
export interface MyAssistants {
  on: boolean;
  abilities: AssistantAbility[];
}

/** The person's own as stored. No row means off. */
export function storedMine(row: unknown): MyAssistants {
  const r = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
  return { on: r.enabled === true, abilities: storedAbilities(r.abilities) };
}

/** Which layer stopped an app, if one did. */
export type OffLayer = "organisation" | "service" | "person";

export interface Allowed {
  /** What the app may do: the organisation's list for its service and the person's own, both. */
  abilities: AssistantAbility[];
  off: OffLayer | null;
}

/** What an app of this service may do for this person, and which layer, if any, has it switched off. */
export function allowedFor(assistants: AssistantSetting, services: ServiceAbilities, mine: MyAssistants, service: AssistantService): Allowed {
  if (assistants !== "on") return { abilities: [], off: "organisation" };
  const theirs = services[service];
  if (!theirs) return { abilities: [], off: "service" };
  if (!mine.on) return { abilities: [], off: "person" };
  return { abilities: theirs.filter((ability) => mine.abilities.includes(ability)), off: null };
}

/** What the person allows across every service switched on, for the app's wording. */
export function allowedOverall(assistants: AssistantSetting, services: ServiceAbilities, mine: MyAssistants): AssistantAbility[] {
  if (assistants !== "on") return [];
  const any = new Set(Object.values(services).flat());
  return ASSISTANT_ABILITIES.filter((ability) => any.has(ability) && mine.abilities.includes(ability));
}

const WHERE = "in Docket, in Settings, Assistants";

/** Why an app is stopped, and where to change it. */
export function offMessage(off: OffLayer, service: AssistantService): string {
  if (off === "organisation") return `Assistants are switched off for your organisation. A global admin can switch them on ${WHERE}.`;
  if (off === "service") {
    const what = service === "other" ? "Apps other than Claude, ChatGPT, Gemini and Copilot are" : `${SERVICE_NAMES[service]} is`;
    return `${what} switched off for your organisation. A global admin can switch it on ${WHERE}.`;
  }
  return `You haven't let assistants act for you. Switch them on for yourself ${WHERE}.`;
}

/** Said when every layer is on but nothing is allowed by both lists. */
export function nothingAllowedMessage(service: AssistantService): string {
  return `Nothing is allowed for ${SERVICE_NAMES[service]}: what your organisation allows it and what you allow have nothing in common. Change it ${WHERE}.`;
}
