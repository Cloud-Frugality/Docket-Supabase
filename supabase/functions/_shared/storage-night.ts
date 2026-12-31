import type { ServiceClient } from "./service-client.ts";
import { readStorageFacts } from "./storage-use.ts";
import { noticeDue, storageNotice, storageState, STORAGE_LEVELS, type StorageLevel } from "./storage-rules.ts";
import { loadOrgLocale } from "./organisation-locale.ts";
import { printDateTime } from "./document-checkout.ts";

/**
 * The night's storage work: the day's use is counted, the grace period started or ended with the organisation's
 * standing, and its global admins emailed when it reaches a new level (through Resend, as alerts are; without
 * RESEND_API_KEY and ALERT_FROM nobody is emailed and the level isn't marked told, so it goes once they are set).
 */
export async function recordStorage(serviceClient: ServiceClient, now: Date): Promise<Record<string, unknown>> {
  const { data: counted, error } = await serviceClient.rpc("record_usage_day");
  if (error) throw error;
  const facts = await readStorageFacts(serviceClient);
  const state = storageState(facts, now);
  const today = now.toISOString().slice(0, 10);
  const { error: dayError } = await serviceClient.from("usage_days").update({ allowance_bytes: state.allowance }).eq("day", today);
  if (dayError) throw dayError;
  // The day's extra storage is the most switched on since the last count, not only what is on now.
  const { error: peakError } = await serviceClient.rpc("take_extra_peak", { p_day: today });
  if (peakError) throw peakError;

  // Over the limit with nobody having tried to add: the grace period starts tonight. Back under: it ends.
  const over = state.limit !== null && facts.used > state.limit;
  const fullSince = over ? facts.fullSince ?? now.toISOString() : null;
  const told = (STORAGE_LEVELS as readonly unknown[]).includes(facts.noticed) ? facts.noticed as StorageLevel : null;
  const due = noticeDue(state.level, told);
  // Fallen back below what they were told: they may be told again if it rises.
  let nowTold = due ?? (told !== null && STORAGE_LEVELS.indexOf(state.level) < STORAGE_LEVELS.indexOf(told) ? state.level : told);
  let emailed = 0;
  if (due) {
    const sent = await emailAdmins(serviceClient, due, state);
    emailed = sent ?? 0;
    // Email isn't set up: left to send once it is.
    if (sent === null) nowTold = told;
  }
  if (fullSince !== facts.fullSince || nowTold !== told) {
    const { error: orgError } = await serviceClient
      .from("organisations")
      .update({ storage_full_since: fullSince, storage_noticed: nowTold })
      .not("id", "is", null);
    if (orgError) throw orgError;
  }
  return { counted, level: state.level, emailed };
}

/** Emails every global admin about `level`. How many were sent, or null when email isn't set up. */
async function emailAdmins(serviceClient: ServiceClient, level: StorageLevel, state: ReturnType<typeof storageState>): Promise<number | null> {
  const apiKey = Deno.env.get("RESEND_API_KEY") ?? "";
  const from = Deno.env.get("ALERT_FROM") ?? "";
  if (!apiKey || !from) return null;
  const { timeZone, dateFormat } = await loadOrgLocale(serviceClient);
  const notice = storageNotice(level, state, state.graceEnds ? printDateTime(state.graceEnds, timeZone, dateFormat) : null);
  if (!notice) return 0;
  const { data, error } = await serviceClient.rpc("storage_admins");
  if (error) throw error;
  let sent = 0;
  for (const { email } of (data ?? []) as { email: string }[]) {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [email], subject: notice.subject, text: notice.text }),
    });
    if (response.ok) sent++;
    else console.error("storage email refused", response.status, (await response.text()).slice(0, 300));
  }
  return sent;
}
