// Background jobs: work too big for one request, written to the jobs table
// and worked off by job_worker a chunk at a time. This file is what a job is
// called, how it reads to the app and how the worker paces itself. No
// database here, so the tests run this exact file.

export const JOB_KINDS = ["delete_client", "batch", "inspect_uploads"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const JOB_STATES = ["queued", "running", "done", "failed", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

/** A client holding more file versions than this is deleted in the background. */
export const BIG_DELETE_VERSIONS = 500;
/** The most files one background batch names. Up to 200 are still done in the request. */
export const MAX_JOB_BATCH_ITEMS = 5000;
/** How long one run of the worker works before it leaves the rest to the next minute. */
export const WORK_BUDGET_MS = 40_000;
/**
 * How long one job is worked on before the next waiting job has its turn, so one big job (or many from one
 * person) can't keep everyone else's waiting. With nothing else waiting, it carries on.
 */
export const JOB_SLICE_MS = 10_000;
/** The background batches one person may have waiting or running at once. */
export const MAX_WAITING_BATCHES = 3;
/** A chunk that fails this many times in a row fails its job. */
export const MAX_ATTEMPTS = 3;
/** How far back the app's list of jobs goes. */
export const JOB_DAYS = 7;
/** The failures a batch job keeps to show; the counts are always whole. */
export const MAX_KEPT_FAILURES = 500;

const BATCH_WORDS: Record<string, string> = {
  remove: "Removing",
  restore: "Restoring",
  purge: "Deleting",
  submit: "Submitting",
  dispose: "Disposing of",
  extend_retention: "Extending retention on",
  move: "Moving",
  copy: "Copying",
};

/** A few words for what a job is doing, as the app lists it: "Deleting Northwind Health". */
export function jobTitle(kind: string, payload: Record<string, unknown>, total: number): string {
  const name = typeof payload.name === "string" ? payload.name : "";
  const count = (noun: string) => `${total.toLocaleString("en-GB")} ${noun}${total === 1 ? "" : "s"}`;
  if (kind === "delete_client") return name ? `Deleting "${name}"` : "Deleting a client";
  if (kind === "batch") return `${BATCH_WORDS[String(payload.do)] ?? "Changing"} ${count("file")}`;
  if (kind === "inspect_uploads") return `Checking ${count("upload")}${name ? ` to "${name}"` : ""}`;
  return "Working";
}

/** A jobs row as the app reads it. */
export function toJob(row: Record<string, unknown>) {
  const payload = row.payload && typeof row.payload === "object" ? row.payload as Record<string, unknown> : {};
  const total = Number(row.progress_total ?? 0);
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    progressDone: Number(row.progress_done ?? 0),
    progressTotal: total,
    error: row.error ?? null,
    createdAt: row.created_at,
    finishedAt: row.finished_at ?? null,
    title: jobTitle(String(row.kind), payload, total),
  };
}

/** Who may read or cancel a job: whoever made it, and global admins. */
export function mayManageJob(createdBy: unknown, callerId: string, globalAdmin: boolean): boolean {
  return globalAdmin || (typeof createdBy === "string" && createdBy === callerId);
}

/**
 * Why a job can't be stopped, or null when it can. The checks on a bulk upload
 * run to the end: a file left unchecked could never be opened.
 */
export function cancelRefusal(kind: unknown): string | null {
  return kind === "inspect_uploads" ? "The checks on an upload can't be stopped. Delete the files you don't want instead." : null;
}

/** Why another background batch can't be queued for someone with `waiting` already queued or running, or null. */
export function queueRefusal(waiting: number): string | null {
  return waiting >= MAX_WAITING_BATCHES
    ? `You already have ${MAX_WAITING_BATCHES} changes to many files running in the background. Wait for one to finish, then try again.`
    : null;
}

/** Whether this try at a job is its last: one more failure would fail it. */
export function lastAttempt(attempts: number): boolean {
  return attempts >= MAX_ATTEMPTS - 1;
}

/**
 * What a job becomes when a chunk of it throws: back in the queue for the
 * next run, or failed for good on the third failure in a row, the error kept
 * either way.
 */
export function afterFailure(attempts: number, error: unknown): { attempts: number; state: JobState; error: string } {
  const message = String((error as { message?: unknown } | null)?.message ?? error ?? "Unknown error").slice(0, 500);
  const next = attempts + 1;
  return { attempts: next, state: next >= MAX_ATTEMPTS ? "failed" : "queued", error: message };
}

/** Adds one chunk's results to a batch job's running summary. */
export function addBatchResults(
  result: Record<string, unknown>,
  chunk: readonly ({ documentId: string; ok: true } | { documentId: string; ok: false; error: string })[],
) {
  const failures = Array.isArray(result.failures) ? [...result.failures] : [];
  const failedNow = chunk.filter((r) => !r.ok);
  for (const failure of failedNow) if (failures.length < MAX_KEPT_FAILURES) failures.push(failure);
  return {
    done: Number(result.done ?? 0) + chunk.length - failedNow.length,
    failed: Number(result.failed ?? 0) + failedNow.length,
    failures,
  };
}
