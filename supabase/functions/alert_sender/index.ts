import { createClient } from "https://esm.sh/@supabase/supabase-js@2.111.0";
import { getEnvVars } from "../_shared/env.ts";
import { cronAuthorized } from "../_shared/cron-auth.ts";
import { loadOrgLocale } from "../_shared/organisation-locale.ts";
import { byPerson, dailyCut, digestEmail, type DigestRow } from "../_shared/alerts.ts";
import { selectAllRows } from "../_shared/paging.ts";
import type { ServiceClient } from "../_shared/service-client.ts";

// The most people one run emails for each timing; the rest go next run, five minutes later.
const MAX_PEOPLE = 200;
// People are marked sent this many at a time, so a run that is stopped part way emails few of them twice.
const MARK_EVERY = 20;
// How long one run sends for; whoever is left goes next run. Well inside the time a function is given.
const SEND_BUDGET_MS = 90_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** Sends one email through Resend. True when it was taken. */
async function send(apiKey: string, from: string, to: string, email: { subject: string; html: string; text: string }): Promise<boolean> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [to], subject: email.subject, html: email.html, text: email.text }),
  });
  if (!response.ok) console.error("alert email refused", response.status, (await response.text()).slice(0, 300));
  return response.ok;
}

/**
 * Sends the alerts that are waiting, every five minutes, called by the database's scheduler and nobody else
 * (let in by CRON_SECRET, deployed without the gateway's JWT check, as bin_sweep). Right-away alerts go up to
 * now; the daily summaries once the day's hour has come in the organisation's zone. A person's alerts are
 * marked sent only once their email is taken, so a failed send is tried again next run. Mail goes through
 * Resend: RESEND_API_KEY, and ALERT_FROM as the sender ("Docket <alerts@example.com>"). Without them nothing
 * is sent and nothing marked, and alert_digest never looks back more than two days.
 */
Deno.serve(async (request) => {
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (!cronAuthorized(request.headers.get("x-cron-secret"), Deno.env.get("CRON_SECRET"))) {
    return json({ error: "Not authorised." }, 401);
  }
  const env = getEnvVars();
  if ("error" in env) return json({ error: env.error }, env.status);
  const apiKey = Deno.env.get("RESEND_API_KEY") ?? "";
  const from = Deno.env.get("ALERT_FROM") ?? "";
  if (!apiKey || !from) {
    console.log("alerts not sent: RESEND_API_KEY or ALERT_FROM is not set");
    return json({ sent: 0, configured: false });
  }
  const serviceClient = createClient(env.supabaseUrl, env.secretKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  }) as ServiceClient;
  const { timeZone } = await loadOrgLocale(serviceClient);
  const now = new Date();
  const deadline = Date.now() + SEND_BUDGET_MS;
  const runs: { timing: string; until: Date }[] = [
    { timing: "now", until: now },
    { timing: "daily", until: dailyCut(now, timeZone) },
  ];
  const sent: Record<string, number> = {};
  for (const { timing, until } of runs) {
    // Paged: one answer stops at 1,000 rows, and someone whose changes were cut short would still be marked sent.
    const { data, error } = await selectAllRows(() =>
      serviceClient.rpc("alert_digest", { p_timing: timing, p_until: until.toISOString() }).order("person").order("happened_at").order("event_id")
    );
    if (error) {
      console.error("alert digest", timing, error.message);
      continue;
    }
    const people = [...byPerson(data as unknown as DigestRow[])].slice(0, MAX_PEOPLE);
    let done: string[] = [];
    let count = 0;
    const mark = async () => {
      if (done.length === 0) return;
      const { error: markError } = await serviceClient.rpc("alert_sent", { p_people: done, p_timing: timing, p_until: until.toISOString() });
      if (markError) console.error("alert mark sent", timing, markError.message);
      count += done.length;
      done = [];
    };
    for (const [person, rows] of people) {
      if (Date.now() >= deadline) break;
      try {
        if (await send(apiKey, from, rows[0].email, digestEmail(rows, timing, timeZone))) done.push(person);
      } catch (sendError) {
        console.error("alert email failed", sendError);
      }
      if (done.length >= MARK_EVERY) await mark();
    }
    await mark();
    sent[timing] = count;
  }
  console.log("alerts sent", sent);
  return json({ sent, configured: true });
});
