// What the worker does for each kind of job, a chunk at a time. Every chunk
// is done as the person who started the job, as they stand now: someone who
// has since lost the right is refused with the message a request of theirs
// would get. The pacing and the retry rule are in jobs.ts.
import type { ServiceClient } from "./service-client.ts";
import { callerTeams, requirePermission } from "./permissions.ts";
import { parseBatch } from "./document-list.ts";
import { ENTITY, runBatchItem, type BatchResult, type MutationContext } from "./document-actions.ts";
import { addBatchResults, afterFailure, MAX_JOB_BATCH_ITEMS } from "./jobs.ts";
import { clientToDelete, deleteSomeClientFiles, logClientDeleted } from "./client-delete.ts";
import { inspectFile, parseChecksOff } from "./file-inspection.ts";
import { logDocumentEvent } from "./document-events-log.ts";

type Row = Record<string, unknown>;

/** A jobs row, as claim_job hands it over. */
export interface Job {
  id: string;
  kind: string;
  created_by: string | null;
  payload: Row;
  result: Row;
  progress_done: number;
  attempts: number;
}

/** How one chunk went: the job's progress and result after it, and whether that was the last. */
interface Chunk {
  done: number;
  result: Row;
  finished: boolean;
  /** Set when the job can't go on, with the message its creator reads. Nothing is tried again. */
  refused?: string;
}

const GONE = "The person who started this is no longer here.";
// Files to a chunk. Small, so little is done twice if a run dies before saving its progress.
const BATCH_CHUNK = 10;
const INSPECT_CHUNK = 5;
// Opening files is the one thing here that works the processor hard, so a run
// checks a few chunks and leaves the rest to the next minute.
const INSPECT_CHUNKS_A_RUN = 4;

/** The next few files of a batch, each through the single action's own handler. */
async function batchChunk(serviceClient: ServiceClient, job: Job): Promise<Chunk> {
  const batch = parseBatch(job.payload, MAX_JOB_BATCH_ITEMS);
  if (!batch.ok) return { done: job.progress_done, result: job.result, finished: true, refused: batch.error };
  const items = batch.items.slice(job.progress_done, job.progress_done + BATCH_CHUNK);
  const creator = job.created_by;
  const perm = creator ? await requirePermission(serviceClient, creator, ENTITY, "read") : { ok: false as const, error: GONE };
  let results: BatchResult[];
  if (!creator || !perm.ok) {
    const error = perm.ok ? GONE : perm.error;
    results = items.map((item) => ({ documentId: item.documentId, ok: false as const, error }));
  } else {
    const ctx: MutationContext = {
      serviceClient,
      callerId: creator,
      // The handlers answer a request; there is none here, so they get a stand-in.
      request: new Request("https://job.worker/", { method: "POST" }),
      payload: job.payload,
      caller: await callerTeams(serviceClient, creator),
      readLevel: perm.level,
    };
    results = [];
    for (const item of items) results.push(await runBatchItem(ctx, batch.action, item));
  }
  const done = job.progress_done + items.length;
  return { done, result: addBatchResults(job.result, results), finished: done >= batch.items.length };
}

/** A few hundred of the client's files, or the client itself once they have gone. */
async function deleteClientChunk(serviceClient: ServiceClient, job: Job): Promise<Chunk> {
  const clientId = String(job.payload.clientId ?? "");
  const stop = (refused: string): Chunk => ({ done: job.progress_done, result: job.result, finished: true, refused });
  const creator = job.created_by;
  if (!creator) return stop(GONE);
  const perm = await requirePermission(serviceClient, creator, "Clients", "delete");
  if (!perm.ok) return stop(perm.error);
  const client = await clientToDelete(serviceClient, await callerTeams(serviceClient, creator), clientId);
  if ("error" in client) {
    // Already gone: a run that deleted it died before it could say so.
    if (client.status === 404) return { done: job.progress_done, result: { files: job.progress_done }, finished: true };
    return stop(client.error);
  }
  const gone = await deleteSomeClientFiles(serviceClient, clientId);
  const done = job.progress_done + gone;
  if (gone > 0) return { done, result: job.result, finished: false };
  const { error } = await serviceClient.from("clients").delete().eq("id", clientId);
  if (error) throw error;
  await logClientDeleted(serviceClient, creator, clientId, client, done);
  return { done, result: { files: done }, finished: true };
}

/**
 * Opens one version filed in bulk and checks it as a single upload is checked
 * before it is filed. A refused one loses its stored object and keeps its row,
 * so its uploader sees why. Returns whether it was refused.
 */
async function inspectOne(serviceClient: ServiceClient, versionId: string, checksOff: readonly string[]): Promise<boolean> {
  const { data: version, error } = await serviceClient
    .from("file_versions").select("id, file_id, file_name, storage_path, inspection, files!inner(engagement_id)").eq("id", versionId).maybeSingle();
  if (error) throw error;
  // Deleted since, or checked by a run that died before saving its progress.
  if (!version || version.inspection !== "pending") return version?.inspection === "refused";
  const onEngagement = typeof (version.files as Row | null)?.engagement_id === "string";
  const bucket = onEngagement ? "engagement-documents" : "client-documents";
  const path = String(version.storage_path);
  const { data: stored, error: readError } = await serviceClient.storage.from(bucket).download(path);
  if (readError || !stored) throw readError ?? new Error(`Could not read ${path}.`);
  const reason = await inspectFile(new Uint8Array(await stored.arrayBuffer()), String(version.file_name), checksOff);

  const { error: saveError } = await serviceClient
    .from("file_versions")
    .update(reason ? { inspection: "refused", inspection_note: reason } : { inspection: "passed" })
    .eq("id", versionId);
  if (saveError) throw saveError;
  if (!reason) return false;
  const { error: removeError } = await serviceClient.storage.from(bucket).remove([path]);
  if (removeError) console.error("refused upload: stored file left behind", removeError.message);
  // No actor: the check refused it, nobody did.
  await logDocumentEvent(
    serviceClient,
    { record: onEngagement ? "engagement" : "client", id: version.id, family_id: version.file_id, file_name: version.file_name },
    "refused",
    null,
    reason,
  );
  return true;
}

/** The next few files of a bulk upload, checked. */
async function inspectChunk(serviceClient: ServiceClient, job: Job): Promise<Chunk> {
  const ids = Array.isArray(job.payload.versionIds) ? job.payload.versionIds.map(String) : [];
  const { data: org, error } = await serviceClient.from("organisations").select("upload_checks_off").order("created_at").limit(1).maybeSingle();
  if (error) throw error;
  const checksOff = parseChecksOff(org?.upload_checks_off) ?? [];
  let refused = Number(job.result.refused ?? 0);
  const chunk = ids.slice(job.progress_done, job.progress_done + INSPECT_CHUNK);
  for (const id of chunk) if (await inspectOne(serviceClient, id, checksOff)) refused++;
  const done = job.progress_done + chunk.length;
  return { done, result: { passed: done - refused, refused }, finished: done >= ids.length };
}

const CHUNKS: Record<string, (serviceClient: ServiceClient, job: Job) => Promise<Chunk>> = {
  batch: batchChunk,
  delete_client: deleteClientChunk,
  inspect_uploads: inspectChunk,
};

/**
 * Works on one claimed job until it finishes, fails, is cancelled or the time
 * runs out (`deadline`, as Date.now() counts). Progress is saved after every
 * chunk, and only while the job is still running, so a job cancelled meanwhile
 * stays cancelled and stops there. Out of time, it goes back in the queue for
 * the next run.
 */
export async function workJob(serviceClient: ServiceClient, claimed: Job, deadline: number): Promise<void> {
  let job = claimed;
  const save = async (change: Row): Promise<boolean> => {
    const { data, error } = await serviceClient
      .from("jobs").update({ ...change, updated_at: new Date().toISOString() }).eq("id", job.id).eq("state", "running").select("id");
    if (error) console.error("job", job.id, "could not be saved:", error.message);
    return !error && (data ?? []).length > 0;
  };
  const ended = () => ({ finished_at: new Date().toISOString() });
  const run = CHUNKS[job.kind];
  if (!run) {
    await save({ state: "failed", error: `Unknown kind of job: ${job.kind}`, ...ended() });
    return;
  }
  let chunks = 0;
  while (Date.now() < deadline && !(job.kind === "inspect_uploads" && chunks >= INSPECT_CHUNKS_A_RUN)) {
    let chunk: Chunk;
    try {
      chunk = await run(serviceClient, job);
    } catch (error) {
      console.error("job", job.id, job.kind, error);
      const failure = afterFailure(job.attempts, error);
      await save({ ...failure, ...(failure.state === "failed" ? ended() : {}) });
      return;
    }
    if (chunk.refused) {
      await save({ state: "failed", error: chunk.refused, progress_done: chunk.done, result: chunk.result, ...ended() });
      return;
    }
    const saved = await save({
      progress_done: chunk.done,
      result: chunk.result,
      attempts: 0,
      error: null,
      ...(chunk.finished ? { state: "done", ...ended() } : {}),
    });
    if (!saved || chunk.finished) return;
    job = { ...job, progress_done: chunk.done, result: chunk.result, attempts: 0 };
    chunks++;
  }
  await save({ state: "queued" });
}
