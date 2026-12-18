// Deleting a client outright: what stands in the way, and the pieces a big
// one is deleted in. The client function asks the first for every delete and
// does a small one itself; the job worker does a big one a chunk at a time.
import type { ServiceClient } from "./service-client.ts";
import type { CallerTeams } from "./permissions.ts";
import { clientDeleteError } from "./engagement-rules.ts";
import { logAdminEvent } from "./admin-events.ts";

export interface ClientToDelete {
  name: string;
  teamId: string | null;
  /** Every version of every file under it, its engagements' included. */
  versions: number;
}

/**
 * The client as it stands for a delete by this person, or why it can't be
 * deleted: only a global admin may, and a hold or a retained file keeps it.
 * Throws on a read error.
 */
export async function clientToDelete(
  serviceClient: ServiceClient,
  teams: CallerTeams,
  clientId: string,
): Promise<ClientToDelete | { status: number; error: string }> {
  const teamError = clientDeleteError(teams);
  if (teamError) return { status: 403, error: teamError };
  const { data: client, error } = await serviceClient.from("clients").select("name, team_id, on_hold").eq("id", clientId).maybeSingle();
  if (error) throw error;
  if (!client) return { status: 404, error: "Client not found." };
  // A hold keeps everything under it, so the client stays too.
  if (client.on_hold) return { status: 400, error: "This client is on hold, so it can't be deleted. Archive it instead." };

  // Counted in the database, by the day its delete guards read, so a client of any size is one read.
  const { data: check, error: checkError } = await serviceClient.rpc("client_delete_check", { p_client: clientId });
  if (checkError) throw checkError;
  const heldEngagements = Number(check?.heldEngagements ?? 0);
  if (heldEngagements > 0) {
    return {
      status: 400,
      error: `${heldEngagements} of this client's ${heldEngagements === 1 ? "engagements is" : "engagements are"} on hold, so it can't be deleted. Archive it instead.`,
    };
  }
  // A held or retained file keeps its client: the database would refuse the
  // delete anyway, so say why first.
  const kept = Number(check?.kept ?? 0);
  if (kept > 0) {
    return {
      status: 400,
      error: `${kept} of this client's ${kept === 1 ? "files is" : "files are"} on hold or still retained, so it can't be deleted. Archive it instead.`,
    };
  }
  return { name: String(client.name), teamId: typeof client.team_id === "string" ? client.team_id : null, versions: Number(check?.versions ?? 0) };
}

/** Clears stored files whose rows have gone. One left behind is seen by nobody, so a failure is logged, not raised. */
export async function removeStored(serviceClient: ServiceClient, bucket: string, paths: string[]): Promise<void> {
  const CHUNK = 500;
  for (let i = 0; i < paths.length; i += CHUNK) {
    const chunk = paths.slice(i, i + CHUNK);
    const { error } = await serviceClient.storage.from(bucket).remove(chunk);
    if (error) console.error(`delete client: ${chunk.length} stored files left behind in ${bucket}`, error.message);
  }
}

/**
 * Deletes a few hundred of the client's files, every version with them, then
 * their stored objects. Returns how many versions went; none means none are
 * left. Throws when the rows could not be deleted.
 */
export async function deleteSomeClientFiles(serviceClient: ServiceClient, clientId: string): Promise<number> {
  const { data, error } = await serviceClient.rpc("delete_client_files", { p_client: clientId, p_limit: 300 });
  if (error) throw error;
  let gone = 0;
  // A client's own files are in one bucket, its engagements' in another.
  for (const [bucket, paths] of Object.entries((data ?? {}) as Record<string, string[]>)) {
    await removeStored(serviceClient, bucket, paths);
    gone += paths.length;
  }
  return gone;
}

/** The line a deleted client leaves in the admin history, and in the audit log unless it is there already (`audited`). */
export function logClientDeleted(serviceClient: ServiceClient, actor: string, clientId: string, client: ClientToDelete, files: number, audited = false): Promise<void> {
  return logAdminEvent(serviceClient, {
    actor,
    action: "client_deleted",
    targetKind: "client",
    targetId: clientId,
    teamId: client.teamId,
    detail: { name: client.name, files },
    audited,
  });
}
