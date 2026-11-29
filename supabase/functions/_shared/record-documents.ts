// How a client's and an engagement's files are reached: the table and bucket
// each lives in, and the gate on the record itself. The record functions use
// it for their own file actions and the Documents page for a batch of them,
// so both ask the same questions.
import type { ServiceClient } from "./service-client.ts";
import type { CallerTeams } from "./permissions.ts";
import { isUuid } from "./validation.ts";
import { placeFor } from "./document-access-load.ts";
import { placeRefusal } from "./document-access.ts";
import type { DocumentEntityConfig } from "./document-handlers.ts";

export type RecordContext = {
  serviceClient: ServiceClient;
  callerId: string;
  /** The caller's teams, for the team rules. */
  teams: CallerTeams;
  /** Set at Own level: clients you created, engagements a team of yours owns. */
  ownOnly?: boolean;
};

/** Why the caller can't use this client, or null. Own on Clients is the clients you created. */
export async function clientRefusal(ctx: RecordContext, clientId: string, intent: "read" | "write"): Promise<{ status: number; error: string } | null> {
  let place;
  try {
    place = await placeFor(ctx.serviceClient, ctx.callerId, "client", clientId);
  } catch (error) {
    console.error("client access:", (error as { message?: string }).message ?? error);
    return { status: 500, error: "Unable to read the client." };
  }
  const refused = placeRefusal(place, intent, "client");
  if (refused) return refused;
  if (ctx.ownOnly) {
    const { data } = await ctx.serviceClient.from("clients").select("created_by").eq("id", clientId).maybeSingle();
    if (data?.created_by !== ctx.callerId) return { status: 403, error: "That client is not yours." };
  }
  return null;
}

// Client documents, through the shared handlers. Read needs Clients read and
// a client the caller sees (the list and links also need Documents read, and
// follow its Own); write needs Clients write and Can edit on it. At
// Own the client must be one the caller created, checked here because a
// delete names only the document.
export function clientDocumentConfig(ctx: RecordContext): DocumentEntityConfig {
  return {
    table: "client_documents",
    idColumn: "client_id",
    bucket: "client-documents",
    entityLabel: "client",
    record: "client",
    checkAccess: async (clientId, intent) => {
      const refused = await clientRefusal(ctx, clientId, intent);
      if (refused) return refused;
      const { data, error } = await ctx.serviceClient.from("clients").select("archived_at").eq("id", clientId).maybeSingle();
      if (error) {
        console.error("client document access:", error.message);
        return { error: "Unable to read the client.", status: 500 };
      }
      if (!data) return { error: "Client not found.", status: 404 };
      // An archived client's files are kept and readable, not added to.
      if (intent === "write" && data.archived_at) {
        return { error: "Restore the client before changing its files.", status: 400 };
      }
      return null;
    },
  };
}

type EngagementRow = {
  id: string;
  clientId: string;
  teamId: string;
  isArchived: boolean;
  clientArchived: boolean;
};

export async function getEngagement(
  serviceClient: ServiceClient,
  engagementId: string,
): Promise<EngagementRow | { error: string; statusCode: number }> {
  const { data, error } = await serviceClient
    .from("engagements")
    .select("id, client_id, team_id, archived_at, clients!inner(archived_at)")
    .eq("id", engagementId)
    .maybeSingle();
  if (error) {
    // Log the real failure server-side; Postgres error text leaks schema detail
    // and mustn't reach the browser.
    console.error(`getEngagement: ${error.message}`);
    return { error: "Unable to load the engagement.", statusCode: 500 };
  }
  if (!data) return { error: "Engagement not found.", statusCode: 404 };
  const client = data.clients as unknown as { archived_at: string | null };
  return {
    id: String(data.id),
    clientId: String(data.client_id),
    teamId: String(data.team_id),
    isArchived: data.archived_at !== null,
    clientArchived: client.archived_at !== null,
  };
}

/** Why the caller can't use this client or engagement, or null. */
export async function recordPlaceError(ctx: RecordContext, kind: "client" | "engagement", id: string, intent: "read" | "write") {
  try {
    return placeRefusal(await placeFor(ctx.serviceClient, ctx.callerId, kind, id), intent, kind);
  } catch (error) {
    console.error("engagement access:", (error as { message?: string }).message ?? error);
    return { status: 500, error: `Unable to read the ${kind}.` };
  }
}

// Engagement documents, through the shared handlers. Bytes go to a private
// bucket and the app never touches storage directly, so every read is a
// short-lived signed URL minted after the permission check.
export function engagementDocumentConfig(ctx: RecordContext): DocumentEntityConfig {
  return {
    table: "engagement_documents",
    idColumn: "engagement_id",
    bucket: "engagement-documents",
    entityLabel: "engagement",
    record: "engagement",
    checkAccess: async (engagementId, intent) => {
      if (!isUuid(engagementId)) return { error: "Invalid engagementId.", status: 400 };
      const refused = await recordPlaceError(ctx, "engagement", engagementId, intent);
      if (refused) return refused;
      const engagement = await getEngagement(ctx.serviceClient, engagementId);
      if ("error" in engagement) return { error: engagement.error, status: engagement.statusCode };
      // At Own, an engagement's files follow the engagement: a team of yours.
      if (ctx.ownOnly && !ctx.teams.teamIds.includes(engagement.teamId)) {
        return { error: "That engagement is not one of your teams'.", status: 403 };
      }
      if (intent === "write") {
        if (engagement.isArchived) return { error: "Cannot modify an archived engagement.", status: 400 };
        if (engagement.clientArchived) return { error: "Restore the client before changing its files.", status: 400 };
      }
      return null;
    },
  };
}
