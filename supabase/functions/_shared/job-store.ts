// Reading and writing the jobs table. The rules are in jobs.ts.
import type { ServiceClient } from "./service-client.ts";
import { JOB_DAYS, mayManageJob, toJob, type JobKind } from "./jobs.ts";

type Row = Record<string, unknown>;

/** Puts a job in the queue and returns its id. Throws when it can't be written. */
export async function queueJob(
  serviceClient: ServiceClient,
  job: { kind: JobKind; teamId: string | null; createdBy: string; payload: Row; total: number },
): Promise<string> {
  const { data, error } = await serviceClient
    .from("jobs")
    .insert({ kind: job.kind, team_id: job.teamId, created_by: job.createdBy, payload: job.payload, progress_total: job.total })
    .select("id")
    .single();
  if (error || !data) throw error ?? new Error("The job was not saved.");
  return String(data.id);
}

/** How many jobs of a kind someone has queued or running. Throws when it can't be read. */
export async function waitingJobs(serviceClient: ServiceClient, createdBy: string, kind: JobKind): Promise<number> {
  const { count, error } = await serviceClient
    .from("jobs").select("id", { count: "exact", head: true })
    .eq("created_by", createdBy).eq("kind", kind).in("state", ["queued", "running"]);
  if (error) throw error;
  return count ?? 0;
}

const LIST_COLUMNS = "id, kind, state, progress_done, progress_total, payload, error, created_at, finished_at";

/** The caller's own jobs of the last week, newest first. */
export async function listJobs(serviceClient: ServiceClient, callerId: string) {
  const since = new Date(Date.now() - JOB_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await serviceClient
    .from("jobs").select(LIST_COLUMNS).eq("created_by", callerId).gte("created_at", since)
    .order("created_at", { ascending: false }).limit(200);
  if (error) throw error;
  return ((data ?? []) as Row[]).map(toJob);
}

/** One job with what came of it, for whoever made it or a global admin; null when there is none they may read. */
export async function readJob(serviceClient: ServiceClient, id: string, callerId: string, globalAdmin: boolean) {
  const { data, error } = await serviceClient.from("jobs").select(`${LIST_COLUMNS}, result, created_by`).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data || !mayManageJob(data.created_by, callerId, globalAdmin)) return null;
  return { ...toJob(data as Row), result: data.result ?? {} };
}

/**
 * Stops a job that has not finished. A running one stops at its next chunk,
 * since the worker saves its progress only while the job is still running.
 * Returns false when it had already finished.
 */
export async function cancelJob(serviceClient: ServiceClient, id: string): Promise<boolean> {
  const { data, error } = await serviceClient
    .from("jobs")
    .update({ state: "cancelled", finished_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq("id", id)
    .in("state", ["queued", "running"])
    .select("id");
  if (error) throw error;
  return (data ?? []).length > 0;
}
