import { internalError, jsonResponse } from "../_shared/http.ts";
import { readStorageFacts } from "../_shared/storage-use.ts";
import { extraMaxGb, EXTRA_BLOCK_GB, storageState } from "../_shared/storage-rules.ts";
import { buildDisplayNameMap } from "../_shared/display-names.ts";
import { theOrganisation, type TeamContext } from "./context.ts";

const ADMINS_ONLY = "Only a global administrator can see or change the organisation's storage.";

// resource=storage: what is stored and downloaded, against the allowance, for the Settings section. Global admins
// only, as it names clients and sets what the organisation pays.
export async function readStorage(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient, globalAdmin } = ctx;
  if (!globalAdmin) return jsonResponse({ error: ADMINS_ONLY }, request, 403);
  try {
    const facts = await readStorageFacts(serviceClient);
    const [{ data: breakdown, error: breakdownError }, { data: report, error: reportError }] = await Promise.all([
      serviceClient.rpc("storage_breakdown"),
      serviceClient.rpc("usage_report", { p_days: 90 }),
    ]);
    if (breakdownError) throw breakdownError;
    if (reportError) throw reportError;
    const extraBy = typeof facts.extraBy === "string" ? facts.extraBy : null;
    const names = extraBy ? await buildDisplayNameMap(serviceClient, [extraBy]) : new Map<string, string>();
    const state = storageState(facts, new Date());
    return jsonResponse({
      level: state.level,
      used: state.used,
      // Null where Docket gives no allowance (the organisation's own Supabase).
      allowance: state.allowance,
      limit: state.limit,
      graceEnds: state.graceEnds,
      people: facts.people,
      perPersonGb: facts.perPersonGb,
      adjustGb: facts.adjustGb,
      extra: {
        on: facts.extraOn,
        maxGb: facts.extraMaxGb,
        byName: extraBy ? names.get(extraBy) ?? "Unknown" : null,
        at: typeof facts.extraAt === "string" ? facts.extraAt : null,
      },
      breakdown,
      days: (report as { days?: unknown })?.days ?? [],
      downloads: (report as { downloads?: unknown })?.downloads ?? [],
    }, request);
  } catch (error) {
    return internalError(request, error, "storage");
  }
}

// save_extra_storage { on, maxGb }: whether extra storage may be used, and how much at most. Turning it on agrees
// to pay for it, so it is a global admin's alone and noted with who and when.
export async function saveExtraStorage(ctx: TeamContext): Promise<Response> {
  const { request, serviceClient, callerId, payload, globalAdmin, history } = ctx;
  if (!globalAdmin) return jsonResponse({ error: ADMINS_ONLY }, request, 403);
  if (typeof payload.on !== "boolean") return jsonResponse({ error: "Say whether extra storage is on." }, request, 400);
  const on = payload.on;
  const maxGb = on ? extraMaxGb(payload.maxGb) : 0;
  if (maxGb === null) {
    return jsonResponse({ error: `Choose how much extra storage may be used, in steps of ${EXTRA_BLOCK_GB} GB.` }, request, 400);
  }
  const { data: org, error: orgErr } = await theOrganisation(serviceClient);
  if (orgErr) return internalError(request, orgErr, "organisation");
  let before;
  try {
    before = await readStorageFacts(serviceClient);
  } catch (error) {
    return internalError(request, error, "storage");
  }
  const now = new Date().toISOString();
  const { error } = await serviceClient
    .from("organisations")
    .update({
      storage_extra_on: on,
      storage_extra_max_gb: maxGb,
      storage_extra_by: callerId,
      storage_extra_at: now,
      // The grace period is left alone: room made shows at once (the limit counts the extra), and only the
      // night's count ends it once under. Ending it here let switching on and off buy a fresh one every time.
      updated_at: now,
      updated_by: callerId,
    })
    .eq("id", org.id);
  if (error) return internalError(request, error, "extra storage");
  // Billed for the most switched on in the day, even if it is off again before the night's count.
  if (on) {
    const { error: peakError } = await serviceClient.rpc("note_extra_peak", { p_gb: maxGb });
    if (peakError) return internalError(request, peakError, "extra storage");
  }
  await history({
    action: "extra_storage_saved",
    targetKind: "organisation",
    targetId: org.id,
    detail: { from: { on: before.extraOn, maxGb: before.extraMaxGb }, to: { on, maxGb } },
  });
  return jsonResponse({ message: on ? "Extra storage is on." : "Extra storage is off." }, request);
}
