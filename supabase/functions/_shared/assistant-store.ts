// Docket for assistants: what the two functions read and write in the database. The rules are assistants.ts
// and assistant-services.ts.
import type { ServiceClient } from "./service-client.ts";
import { assistantSetting, type AssistantSetting } from "./assistants.ts";
import { storedMine, storedServices, type MyAssistants, type ServiceAbilities } from "./assistant-services.ts";
import { DEFAULT_TERMS, TERM_KEYS, type Terms } from "./terms.ts";

export interface AssistantSettings {
  assistants: AssistantSetting;
  services: ServiceAbilities;
  terms: Terms;
}

/** The organisation's assistants switch, what each service may do, and its words for each level. Throws on a read error. */
export async function assistantSettings(serviceClient: Pick<ServiceClient, "from">): Promise<AssistantSettings> {
  const { data, error } = await serviceClient
    .from("organisations")
    .select("assistants, assistant_services, client_term, clients_term, engagement_term, engagements_term, folder_term, folders_term")
    .order("created_at")
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  const row = (data ?? {}) as Record<string, unknown>;
  const terms = { ...DEFAULT_TERMS };
  for (const key of TERM_KEYS) {
    const word = row[`${key}_term`];
    if (typeof word === "string" && word.trim()) terms[key] = word;
  }
  return { assistants: assistantSetting(row.assistants), services: storedServices(row.assistant_services), terms };
}

/** A person's own switch and list. Off when they have never set them. Throws on a read error. */
export async function myAssistants(serviceClient: Pick<ServiceClient, "from">, userId: string): Promise<MyAssistants> {
  const { data, error } = await serviceClient
    .from("assistant_preferences")
    .select("enabled, abilities")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return storedMine(data);
}
