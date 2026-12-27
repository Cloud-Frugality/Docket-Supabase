// Tells Docket's directory which addresses sign in to this server, so the app can find the server from a
// person's email. The directory sets DIRECTORY_URL, DIRECTORY_SECRET and DOCKET_ORGANISATION_ID when it builds
// a server; without them nothing is sent. It never holds up the change it follows: a failure is only logged,
// and resending an invitation tells the directory again.
export async function tellDirectory(change: { add?: string[]; remove?: string[] }): Promise<void> {
  const url = Deno.env.get("DIRECTORY_URL");
  const secret = Deno.env.get("DIRECTORY_SECRET");
  const organisation = Deno.env.get("DOCKET_ORGANISATION_ID");
  if (!url || !secret || !organisation) return;
  try {
    const res = await fetch(`${url}/functions/v1/directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-docket-server": secret },
      body: JSON.stringify({ action: "addresses", organisation, add: change.add ?? [], remove: change.remove ?? [] }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.error("directory", res.status, (await res.text()).slice(0, 200));
  } catch (err) {
    console.error("directory", err instanceof Error ? err.message : String(err));
  }
}
