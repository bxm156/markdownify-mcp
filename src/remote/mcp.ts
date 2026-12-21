/**
 * MCP tool surface of the remote server. http.ts builds one server per authenticated request, bound to that request's
 * principal, so every tool acts only on the caller's own jobs.
 *
 * Authorization: a principal without `scopes` (credential registry or MD_API_KEY mode) may list and call every tool. A
 * JWT principal needs `mcp:tools/list` to list tools; to call one it needs `mcp:tools/call` and a per-tool scope
 * `mcp:tools/<name>:call`, where <name> is the bare tool name or the tool prefix (default "markdownify-") followed by it.
 * A tools/call failure is returned as an isError result whose text is an errorResponse body. A tools/list scope failure
 * is a JSON-RPC error (code -32600) whose `data` is that same errorResponse body. Its message also carries the JSON
 * envelope so gateways that stringify an upstream exception preserve the code and recovery guidance.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode as RpcErrorCode, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { JobService, ServiceError } from "./jobs.js";
import type { AuthenticatedPrincipal } from "./auth.js";
import { errorResponse, lookupError } from "./errors.js";

/** Name and version reported by initialize, including by the anonymous probe server in http.ts. */
export const SERVER_INFO = { name: "markdownify-remote", version: "0.1.0" } as const;
const id = z.string().uuid();
/**
 * A list-level failure as a JSON-RPC error: the SDK copies a numeric `code`, the message and `data` into the response.
 * Include the envelope in the message too: LiteLLM's call_tool can list the upstream tools, then turn a list denial
 * into exception text without its data. Keep the SDK's numeric protocol code and structured data for direct clients.
 */
function rpcError(error: ServiceError) {
  const body = errorResponse(error);
  return Object.assign(new Error(JSON.stringify(body)), { code: RpcErrorCode.InvalidRequest, data: body });
}
/** Tool descriptions (written for the calling agent) and strict input schemas: unknown argument keys are rejected. */
const definitions = {
  get_service_health: { description: "Use to check service readiness, storage/converter/audit checks, and your own job states, reserved bytes, your own jobs' retention cleanup failures, configured quota/concurrency limits and limits.effective (the tightest caps that apply to you, including any operator override for you). Never returns other users' job counts, usage or IDs. Queue saturation is normal and does not make the process unhealthy. This is not a converter quality test; follow existing error guidance on failures.", schema: z.strictObject({}) },
  create_upload: { description: "Use first for a new accessible file or replacement of an expired/failed job. Reserve private storage using basename and actual byte count. Runtime must PUT bytes to upload_url with required_headers: use returned scoped Authorization in JWT mode, otherwise add owner bearer Authorization. Files do not pass through MCP. Keep both upload credentials secret; grants expire and are consumed once. Follow error_info/lookup_error on limits; avoid blind retries and duplicate reservations.", schema: z.strictObject({ filename: z.string().min(1).max(255), size_bytes: z.number().int().positive() }) },
  start_conversion: { description: "Use only after the binary PUT succeeds. Queue your uploaded file and return promptly. Repeated calls are idempotent; failed jobs are not restarted. Poll get_conversion_status next. Concurrency limits queue work; do not create duplicate jobs.", schema: z.strictObject({ upload_id: id }) },
  get_conversion_status: { description: "Use to resume a saved job or poll after start_conversion with backoff and a finite deadline. For completed, call get_markdown. For failed, stop polling and follow error_info.next_steps or lookup_error(error_info.code). Only your own jobs are accessible.", schema: z.strictObject({ job_id: id }) },
  get_markdown: { description: "Use only when get_conversion_status says completed. Retrieve bounded pages; append markdown and follow next_offset until null. Offsets count Unicode code points, not bytes/string length. Save the result before authorized cleanup; expired results need a new upload.", schema: z.strictObject({ job_id: id, offset: z.number().int().nonnegative().optional(), max_chars: z.number().int().min(1).max(100000).optional() }) },
  delete_job: { description: "Use for authorized cleanup of your own unneeded job after saving results, or to free quota. Permanently removes input/result and cancels active work. Retain jobs needed for later retrieval; never delete another agent's files. No job-listing tool exists: retain IDs you create.", schema: z.strictObject({ job_id: id }) },
  lookup_error: { description: "Use when a tool, upload response or failed status returns error_info.code and you need recovery guidance. Returns the code's meaning, retryable flag and next_steps. This static lookup does not inspect jobs or reveal credentials/other-agent usage; instance-specific limits are in the original error_info.details. retryable never means unlimited retries.", schema: z.strictObject({ code: z.string().min(1).max(64) }) },
};

/** Builds the MCP server for one request and principal; `publicBaseUrl` is the base of create_upload's upload_url. */
export function createRemoteServer(service: JobService, publicBaseUrl: string, principal: AuthenticatedPrincipal): Server {
  const base = publicBaseUrl.replace(/\/$/, "");
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (principal.scopes && !principal.scopes.includes("mcp:tools/list")) throw rpcError(new ServiceError(403, "Scope not granted", "AUTH_SCOPE_REQUIRED", { source: "markdownify", operation: "tools/list", missing_scopes: ["mcp:tools/list"] }));
    return { tools: Object.entries(definitions).map(([name, definition]) => ({ name, description: definition.description, inputSchema: z.toJSONSchema(definition.schema) as any })) };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const definition = Object.hasOwn(definitions, params.name) ? definitions[params.name as keyof typeof definitions] : undefined;
      if (!definition) throw new ServiceError(400, "Unknown tool", "UNKNOWN_TOOL");
      if (principal.scopes) {
        const acceptedToolScopes = [...new Set([params.name, `${principal.toolPrefix ?? "markdownify-"}${params.name}`].map(name => `mcp:tools/${name}:call`))];
        const missingScopes = principal.scopes.includes("mcp:tools/call") ? [] : ["mcp:tools/call"];
        if (!acceptedToolScopes.some(scope => principal.scopes!.includes(scope))) missingScopes.push(acceptedToolScopes[0]!);
        if (missingScopes.length) throw new ServiceError(403, "Scope not granted", "AUTH_SCOPE_REQUIRED", { source: "markdownify", operation: "tools/call", tool: params.name, missing_scopes: missingScopes, accepted_tool_scopes: acceptedToolScopes });
      }
      const parsed = definition.schema.safeParse(params.arguments ?? {});
      if (!parsed.success) throw new ServiceError(400, "Invalid tool arguments", "INVALID_ARGUMENTS");
      const args = parsed.data as any;
      let result: unknown;
      switch (params.name) {
        case "create_upload": {
          // A JWT principal (one with scopes) PUTs with a scoped upload credential instead of a JWT (see http.ts), so one is
          // issued and returned as the upload's Authorization header.
          const upload = await service.createUpload(principal, args, !!principal.scopes);
          result = { upload_id: upload.upload_id, expires_at: upload.expires_at, upload_url: `${base}/uploads/${upload.upload_id}`, required_headers: { "X-Upload-Token": upload.upload_token, "Content-Type": "application/octet-stream", ...(upload.upload_auth_token ? { Authorization: `Bearer ${upload.upload_auth_token}` } : {}) } };
          break;
        }
        case "start_conversion": result = await service.startConversion(principal, args.upload_id); break;
        case "get_conversion_status": result = await service.getStatus(principal, args.job_id); break;
        case "get_markdown": result = await service.getMarkdown(principal, args.job_id, { offset: args.offset, max_chars: args.max_chars }); break;
        case "delete_job": result = await service.deleteJob(principal, args.job_id); break;
        case "get_service_health": result = await service.health(principal); break;
        case "lookup_error": {
          // lookupError answers an unknown code with UNKNOWN_ERROR_CODE guidance; report that as a tool error, not a lookup result.
          result = lookupError(args.code);
          if ((result as { code: string }).code === "UNKNOWN_ERROR_CODE") throw new ServiceError(400, "Unknown error code", "UNKNOWN_ERROR_CODE");
          break;
        }
      }
      return { content: [{ type: "text", text: JSON.stringify(result ?? { deleted: true }) }], isError: false };
    } catch (error) {
      return { content: [{ type: "text", text: JSON.stringify(errorResponse(error)) }], isError: true };
    }
  });
  return server;
}
