import { consentLocation } from "../_shared/assistants.ts";

// Docket for assistants: Supabase Auth's OAuth server sends the browser here to ask the person whether an app
// may act for them. Docket asks in the Windows app, where the person is signed in with MFA, so this only hands
// the request on as a docket:// link. No page, no sign-in: deployed with --no-verify-jwt.

Deno.serve((request) => {
  const id = request.method === "GET" ? new URL(request.url).searchParams.get("authorization_id") : null;
  const location = consentLocation(id);
  if (!location) {
    return new Response("This link is not a Docket sign-in request.", {
      status: 400,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
});
