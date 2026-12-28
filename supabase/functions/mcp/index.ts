import { createClient } from "https://esm.sh/@supabase/supabase-js@2.111.0";
import { getCorsHeaders } from "../_shared/cors.ts";
import { getEnvVars } from "../_shared/env.ts";
import { isActiveStatus, SUSPENDED } from "../_shared/aal.ts";
import { writeAudit } from "../_shared/audit.ts";
import { assistantSettings, myAssistants } from "../_shared/assistant-store.ts";
import { allowedFor, offMessage, serviceOf, type AssistantService } from "../_shared/assistant-services.ts";
import { appName, connectionExpired, isAssistantToken, mcpAddresses, withinApprovalWindow } from "../_shared/assistants.ts";
import { answer, boundedBody, requestId, RPC, rpcError, versionHeaderOk } from "../_shared/mcp-protocol.ts";
import { assistantInstructions, MAX_REQUEST_BYTES, toolsFor } from "../_shared/mcp-tools.ts";
import type { ServiceClient } from "../_shared/service-client.ts";
import { noteRights } from "../_shared/permissions.ts";
import { runTool, type ToolContext } from "./tools.ts";

// Docket for assistants: the MCP server Claude, Copilot and the like work in Docket through, as the person
// who connected them, with the tools of the abilities both the organisation (for the app's service) and the
// person have ticked. Its tokens come from
// Supabase Auth's OAuth server and are always aal1, so one is taken only when its session is bound to an
// approval the person made in Docket with MFA (assistant_approvals, made by connection_administration), and
// for 14 days from that approval. Every other function refuses these
// tokens, as they need aal2. No Supabase sign-in check in front: deployed with --no-verify-jwt, as a client
// must be able to read the challenge and the resource's metadata.

const env = getEnvVars();

function headers(request: Request, more: Record<string, string> = {}): Record<string, string> {
  return {
    ...getCorsHeaders(request),
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, mcp-protocol-version, mcp-session-id",
    "Access-Control-Expose-Headers": "WWW-Authenticate",
    "Cache-Control": "no-store",
    ...more,
  };
}

const json = (request: Request, body: unknown, status = 200, more: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: headers(request, { "Content-Type": "application/json", ...more }) });

/** 401 with the header that tells a client where to sign in. */
function challenge(request: Request, why?: string): Response {
  const metadata = "error" in env ? "" : mcpAddresses(env.supabaseUrl).metadata;
  const error = why ? `, error="invalid_token", error_description="${why}"` : "";
  return json(request, { error: why ?? "Sign in to Docket to use it here." }, 401, { "WWW-Authenticate": `Bearer resource_metadata="${metadata}"${error}` });
}

interface Caller {
  callerId: string;
  clientId: string;
  clientName: string;
  /** Claude, ChatGPT and so on, from the app's return addresses. */
  service: AssistantService;
  serviceClient: ServiceClient;
}

/**
 * Who is calling: an OAuth app's token, good and unexpired, for an active person, on a session that is still
 * there and bound to an approval made in Docket in the last 14 days. Else the response that refuses it.
 */
async function assistantCaller(request: Request): Promise<Caller | Response> {
  if ("error" in env) return json(request, { error: env.error }, 500);
  const [scheme, token] = (request.headers.get("authorization") ?? "").split(" ", 2);
  if (scheme?.toLowerCase() !== "bearer" || !token?.trim()) return challenge(request);

  // Checked against the project's signing key, as every other function checks its tokens.
  const authClient = createClient(env.supabaseUrl, env.publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${token.trim()}` } },
  });
  let claims: unknown;
  try {
    const { data, error } = await authClient.auth.getClaims(token.trim());
    if (error) return challenge(request, "The token is not valid.");
    claims = data?.claims;
  } catch {
    return challenge(request, "The token is not valid.");
  }
  // The app's own tokens are for the app; only a connected assistant's are taken here.
  if (!isAssistantToken(claims)) return challenge(request, "Connect this app to Docket first.");

  const serviceClient = createClient(env.supabaseUrl, env.secretKey, { auth: { autoRefreshToken: false, persistSession: false } }) as ServiceClient;
  const { data: gate, error: gateError } = await serviceClient.rpc("caller_gate", { p_user: claims.sub, p_session: claims.session_id });
  if (gateError) {
    console.error("caller gate:", gateError.message);
    return json(request, { error: "Unable to check your account. Try again." }, 500);
  }
  if (gate?.suspended === true) return json(request, SUSPENDED, 403);
  if (!isActiveStatus(gate?.status)) return json(request, { error: "Your account is disabled. Ask an administrator to enable it." }, 403);
  if (gate?.session !== true) return challenge(request, "This connection has ended. Connect again.");
  // The caller's kept rights are used only while this version holds (permissions.ts).
  noteRights(claims.sub, gate?.rights);

  const { data: bound, error: bindError } = await serviceClient.rpc("bind_assistant_session", {
    p_user: claims.sub,
    p_client: claims.client_id,
    p_session: claims.session_id,
  });
  if (bindError) {
    console.error("bind assistant session:", bindError.message);
    return json(request, { error: "Unable to check this connection. Try again." }, 500);
  }
  const approval = bound as { approvedAt?: string; sessionCreatedAt?: string; clientName?: string; redirectUris?: unknown } | null;
  if (!approval?.approvedAt || !withinApprovalWindow(approval.approvedAt, String(approval.sessionCreatedAt))) {
    return challenge(request, "Approve this app in Docket first.");
  }
  // After 14 days the app is taken off, so it has to ask again and the person approves it again in Docket.
  if (connectionExpired(approval.approvedAt, new Date())) {
    const { error } = await serviceClient.rpc("end_assistant_connection", { p_user: claims.sub, p_client: claims.client_id });
    if (error) console.error("end assistant connection:", error.message);
    else {
      await writeAudit(serviceClient, {
        actor: null,
        action: "assistant_disconnected",
        kind: "assistant",
        targetId: claims.client_id,
        targetName: appName(approval.clientName),
        detail: "Connected 14 days ago, so it has to ask again.",
      });
    }
    return challenge(request, "This connection has run its 14 days. Connect again.");
  }
  return {
    callerId: claims.sub,
    clientId: claims.client_id,
    clientName: appName(approval.clientName),
    service: serviceOf(approval.redirectUris),
    serviceClient,
  };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: headers(request) });

  // Where a client learns which server signs people in for this one.
  if (new URL(request.url).pathname.endsWith("/.well-known/oauth-protected-resource")) {
    if (request.method !== "GET") return json(request, { error: "Method not allowed." }, 405, { Allow: "GET" });
    if ("error" in env) return json(request, { error: env.error }, 500);
    const { resource, authorizationServer } = mcpAddresses(env.supabaseUrl);
    return json(request, { resource, authorization_servers: [authorizationServer], bearer_methods_supported: ["header"], resource_name: "Docket" });
  }

  // Answers come as JSON to each POST: there is no stream to open with GET and no session to end with DELETE.
  if (request.method !== "POST") return json(request, { error: "Method not allowed." }, 405, { Allow: "POST" });

  try {
    // Who it is comes first: a client checking the address before signing in must be told where to sign in.
    const caller = await assistantCaller(request);
    if (caller instanceof Response) return caller;
    if (!versionHeaderOk(request.headers.get("mcp-protocol-version"))) return json(request, rpcError(null, RPC.invalidRequest, "Unsupported protocol version."), 400);

    const text = await boundedBody(request, MAX_REQUEST_BYTES);
    if (text === null) {
      const most = Math.floor(MAX_REQUEST_BYTES / 1024 / 1024);
      return json(request, rpcError(null, RPC.invalidRequest, `This request is too large. Send at most ${most} MB at once, one file in each request.`), 413);
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json(request, rpcError(null, RPC.parseError, "Parse error."), 400);
    }

    // Read at each request, so what is switched on or off holds from the next call.
    const [{ assistants, services, terms }, mine] = await Promise.all([
      assistantSettings(caller.serviceClient),
      myAssistants(caller.serviceClient, caller.callerId),
    ]);
    const { abilities, off } = allowedFor(assistants, services, mine, caller.service);
    if (off) return json(request, rpcError(requestId(body), -32000, offMessage(off, caller.service)), 403);

    const ctx: ToolContext = { request, ...caller, abilities };
    const tools = toolsFor(assistants, abilities);
    const answered = await answer(body, {
      name: "Docket",
      version: "1.0.0",
      instructions: assistantInstructions(terms, abilities),
      tools,
      callTool: (name, args) => runTool(ctx, name, args),
    });
    return answered === null ? new Response(null, { status: 202, headers: headers(request) }) : json(request, answered);
  } catch (error) {
    console.error("mcp:", error instanceof Error ? error.message : JSON.stringify(error));
    return json(request, rpcError(null, RPC.internalError, "Something went wrong in Docket. Try again."), 500);
  }
});
