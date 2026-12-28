// The Model Context Protocol as the mcp function speaks it: JSON-RPC over plain HTTP POSTs, one answer in
// JSON for each, no event streams and no sessions. Only tools are offered. Import-free, so the tests run
// this file; the tools themselves are given to `answer` by the function.

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
export const LATEST_PROTOCOL = PROTOCOL_VERSIONS[0];

/** The version the client asked for when it is one we speak, else our latest; the client decides then. */
export function negotiateVersion(asked: unknown): string {
  return (PROTOCOL_VERSIONS as readonly unknown[]).includes(asked) ? asked as string : LATEST_PROTOCOL;
}

/** Whether a version header (sent after initialize) is one we speak. Absent is taken as fine. */
export function versionHeaderOk(header: string | null): boolean {
  return header === null || header === "" || (PROTOCOL_VERSIONS as readonly string[]).includes(header);
}

export const RPC = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
} as const;

type Id = string | number | null;

export interface RpcResponse {
  jsonrpc: "2.0";
  id: Id;
  result?: unknown;
  error?: { code: number; message: string };
}

export const rpcResult = (id: Id, result: unknown): RpcResponse => ({ jsonrpc: "2.0", id, result });
export const rpcError = (id: Id, code: number, message: string): RpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export const textResult = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
/** A picture, as base64, with a line of text before it saying what it is. */
export const imageResult = (caption: string, data: string, mimeType: string): ToolResult => ({ content: [{ type: "text", text: caption }, { type: "image", data, mimeType }] });
export const errorResult = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** What the function gives `answer`: the words for the model, the tools this caller may use, and how to run one. */
export interface McpServer {
  name: string;
  version: string;
  instructions: string;
  tools: readonly ToolDefinition[];
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

const isId = (id: unknown): id is string | number => typeof id === "string" || (typeof id === "number" && Number.isFinite(id));

/** The answer to one message: a response, or null for a notification or a client's response to us. */
async function answerOne(message: unknown, server: McpServer): Promise<RpcResponse | null> {
  if (!message || typeof message !== "object" || Array.isArray(message)) return rpcError(null, RPC.invalidRequest, "Invalid request.");
  const m = message as Record<string, unknown>;
  if (m.jsonrpc !== "2.0") return rpcError(isId(m.id) ? m.id : null, RPC.invalidRequest, "Invalid request.");
  // A response to something we asked: we never ask, so there is nothing to do with it.
  if (typeof m.method !== "string") return "result" in m || "error" in m ? null : rpcError(isId(m.id) ? m.id : null, RPC.invalidRequest, "Invalid request.");
  // No id: a notification (initialized, cancelled and the like), which is never answered.
  if (!("id" in m)) return null;
  if (!isId(m.id)) return rpcError(null, RPC.invalidRequest, "Invalid request.");
  const id = m.id;
  const params = m.params && typeof m.params === "object" && !Array.isArray(m.params) ? m.params as Record<string, unknown> : {};

  switch (m.method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: negotiateVersion(params.protocolVersion),
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: server.name, title: server.name, version: server.version },
        instructions: server.instructions,
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: server.tools });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      if (!server.tools.some((tool) => tool.name === name)) return rpcError(id, RPC.invalidParams, `Unknown tool: ${name}`);
      const args = params.arguments === undefined || params.arguments === null ? {} : params.arguments;
      if (typeof args !== "object" || Array.isArray(args)) return rpcError(id, RPC.invalidParams, "arguments must be an object.");
      return rpcResult(id, await server.callTool(name, args as Record<string, unknown>));
    }
    default:
      return rpcError(id, RPC.methodNotFound, `Method not found: ${m.method}`);
  }
}

/** The most messages one batch may hold: far more than an assistant sends, far fewer than would keep the server busy. */
export const MAX_BATCH_MESSAGES = 20;

/**
 * The answer to a POST's body: one message or a batch of them. Null when nothing needs an answer (only
 * notifications), which the function sends as 202 with no body.
 */
export async function answer(body: unknown, server: McpServer): Promise<RpcResponse | RpcResponse[] | null> {
  if (Array.isArray(body)) {
    if (body.length === 0) return rpcError(null, RPC.invalidRequest, "Invalid request.");
    if (body.length > MAX_BATCH_MESSAGES) return rpcError(null, RPC.invalidRequest, `Send ${MAX_BATCH_MESSAGES} messages or fewer at once.`);
    const answers: RpcResponse[] = [];
    // One at a time, so a batch can't run many tools at once.
    for (const message of body) {
      const one = await answerOne(message, server);
      if (one) answers.push(one);
    }
    return answers.length ? answers : null;
  }
  return answerOne(body, server);
}

/** The id of a lone request, for an error sent before any tool runs; null for a batch or anything else. */
export function requestId(body: unknown): Id {
  return body && typeof body === "object" && !Array.isArray(body) && isId((body as Record<string, unknown>).id)
    ? (body as Record<string, string | number>).id
    : null;
}

/**
 * A request's body as text, read no further than `max` bytes: null when it says or turns out to be longer,
 * so a huge body is turned away before it is held whole.
 */
export async function boundedBody(request: Request, max: number): Promise<string | null> {
  const said = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(said) && said > max) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new TextDecoder().decode(bytes);
}
