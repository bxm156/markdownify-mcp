# Agent errors and recovery

Use `lookup_error({"code":"FILE_TOO_LARGE"})` when an error code needs explanation. It returns static guidance without reading jobs or exposing other agents' usage. All seven remote tools describe when to call them and the next action.

MCP tool errors have `isError: true` and JSON text:

```json
{
  "error": "File exceeds upload limit",
  "error_info": {
    "code": "FILE_TOO_LARGE",
    "message": "File exceeds upload limit",
    "retryable": false,
    "next_steps": ["Reduce or split the document before reserving another upload."],
    "details": {"limit_bytes": 26214400, "requested_bytes": 30000000}
  }
}
```

A tools/list refused for a missing scope (JWT mode without `mcp:tools/list`) cannot return a tool result, so it is a JSON-RPC error that carries the same body in its `data`. Read the code from `error.data.error_info.code`. The `message` also contains that body's JSON, so a gateway that stringifies the upstream exception preserves the catalog code and recovery guidance:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "error": {
    "code": -32600,
    "message": "{\"error\":\"Scope not granted\",\"error_info\":{\"code\":\"AUTH_SCOPE_REQUIRED\",\"message\":\"Scope not granted\",\"retryable\":false,\"next_steps\":[\"Ask the gateway/operator to grant details.missing_scopes to this agent. ...\"],\"details\":{\"source\":\"markdownify\",\"operation\":\"tools/list\",\"missing_scopes\":[\"mcp:tools/list\"]}}}",
    "data": {
      "error": "Scope not granted",
      "error_info": {"code": "AUTH_SCOPE_REQUIRED", "message": "Scope not granted", "retryable": false, "next_steps": ["Ask the gateway/operator to grant details.missing_scopes to this agent. ..."], "details": {"source": "markdownify", "operation": "tools/list", "missing_scopes": ["mcp:tools/list"]}}
    }
  }
}
```

The MCP SDK client surfaces this as an `McpError` with `code` -32600 and the same `data`. These abbreviated examples illustrate the shape; follow the actual returned next_steps. Upload errors use the same envelope with HTTP status. A status call itself succeeds for a failed conversion but returns `status: failed`, `error` and `error_info`: stop polling. Codes/details survive restart; old manifests without codes receive safe fallback guidance.

### Scope denials through a gateway

Denied `tools/call` requests return `isError: true` with the JSON error envelope in `content[].text`. `AUTH_SCOPE_REQUIRED` includes `details.source: "markdownify"`, the upstream `operation`, the requested `tool` (for calls), and `missing_scopes`. If the per-tool requirement is missing, `missing_scopes` names its bare form; either entry in `accepted_tool_scopes` satisfies that requirement. For example, a list-only JWT calling `create_upload` receives:

```json
{
  "source": "markdownify",
  "operation": "tools/call",
  "tool": "create_upload",
  "missing_scopes": ["mcp:tools/call", "mcp:tools/create_upload:call"],
  "accepted_tool_scopes": ["mcp:tools/create_upload:call", "mcp:tools/markdownify-create_upload:call"]
}
```

These are requirements, not a dump of the caller's JWT, identity or credentials. `lookup_error` uses the same catalog but itself needs authorization; recovery guidance is included in the denial even when that lookup is unavailable.

LiteLLM's `call_tool` may perform upstream discovery during execution. A denial with `operation: "tools/list"` therefore means that request needs `mcp:tools/list`, even if the client already discovered the gateway's meta-tools or cached schema. Grant discovery and execution through the configured signer; do not bypass the list check. See [gateway scope provisioning](REMOTE.md#jwt-scopes-for-upload-and-conversion).

A bare `MCPError: Scope not granted` without this envelope cannot identify the failing component. Compare the upstream `tools/list` and `tools/call` responses with the gateway response and check the deployed Markdownify version. A gateway can discard structured JSON-RPC data, and an older service can emit a bare message. Gateway key admission failures happen before Markdownify and cannot be rewritten by this service. Successful initialization or gateway schema discovery proves neither upstream call authorization nor upload-grant availability. No upload grant is issued until `create_upload` is authorized.

| Code | Recovery | Setting |
| --- | --- | --- |
| AUTH_SCOPE_REQUIRED | Operator grants `details.missing_scopes` through the gateway signer; refresh authorized tokens, then retry | Discovery: `mcp:tools/list`; execution: `mcp:tools/call` and the requested per-tool scope |
| FILE_TOO_LARGE | Reduce/split input or ask operator; new reservation with actual size | MD_MAX_UPLOAD_BYTES |
| JOB_LIMIT_EXCEEDED | Authorized own-job deletion, retention expiry or operator | Global/tenant/agent job budget |
| STORAGE_LIMIT_EXCEEDED | Same cleanup; allow for input plus maximum output reservation | Global/tenant/agent storage budget |
| OUTPUT_LIMIT_EXCEEDED | Reduce/split input or adjust output cap; new upload | MD_MAX_OUTPUT_BYTES |
| CONVERSION_TIMEOUT | Reduce/split input or adjust timeout; new upload | MD_CONVERSION_TIMEOUT_MS |
| CONVERSION_INTERRUPTED | New upload after service recovers, bounded retries | Server restart (graceful or crash) |
| CONVERSION_CANCELLED | Not returned for a deleted job, which reads as JOB_NOT_FOUND (see Stopped conversions); if seen, call delete_job again | Explicit cancellation, operator-visible |
| CONVERSION_FAILED | Check/repair source; give operator job ID/code | Parser diagnostics remain private |
| UPLOAD_SIZE_MISMATCH | Exact declared bytes on valid reservation, or new reservation | Actual vs declared size |
| UPLOAD_INTERRUPTED | Check state/expiry before bounded retry of PUT | MD_UPLOAD_TTL_MS |
| JOB_EXPIRED | New upload from original file | MD_RETENTION_MS |
| JOB_NOT_FOUND | Verify own ID/credential; never probe other owners | Foreign and missing responses are identical |
| MARKDOWN_NOT_READY | Check status; poll queued/running, follow failed-job guidance | Concurrency queues work |
| AUDIT_UNAVAILABLE / INTERNAL_ERROR | Operator recovery before retrying | Storage/permissions/service health |
| SERVICE_UNAVAILABLE | Bounded retry with backoff once the service is ready again (`retryable: true`) | Shutdown in progress, or an anonymous JWT-mode initialize/ping while `/readyz` is not ready (HTTP 503) |

Quota details contain configured `scope` and limits, never usage counts or other owners' IDs. For `scope: "agent"` the limit is the caller's own operator override when one is configured. `reserved_bytes` is the space required by the attempted upload, not total used storage. Unknown lookup codes return `UNKNOWN_ERROR_CODE` with `isError: true`. Request/schema/auth errors also carry guidance.

## Stopped conversions

A running conversion that is stopped before it finishes fails with one of three codes, chosen by why it was stopped:

| Code | Produced when | `retryable` |
| --- | --- | --- |
| CONVERSION_INTERRUPTED | The server stopped while the job was running. A graceful shutdown (SIGTERM, SIGINT or SIGHUP) stops the converter and records this code before the process exits. After a crash or SIGKILL, the next start finds the job still `running` and records the same code. | true |
| CONVERSION_TIMEOUT | The conversion ran longer than `MD_CONVERSION_TIMEOUT_MS`. `details.timeout_ms` reports the deadline. | false |
| CONVERSION_CANCELLED | The conversion was cancelled explicitly: `delete_job` on a running job. The code is internal (see below): the owner never sees it as a job's error. | false |

`delete_job` on a running job stops the converter, records `CONVERSION_CANCELLED` and then removes the job before it returns. No tombstone is kept, so the owner's later `get_conversion_status` and `get_markdown` calls return `JOB_NOT_FOUND`, exactly as for any other deleted job. The code is visible only to operators: it is written to the job's on-disk manifest just before the job directory is removed, and the audit log shows the `delete_job` record followed by a `conversion_failed` record (status `failed`) for that job. It never appears as a job's error in a tool response, except when the removal itself fails or the process stops before it completes: the job then remains `failed` with this code, and calling `delete_job` again removes it. `lookup_error` still describes the code.

The first reason wins. A deadline that passes while a shutdown is already stopping the converter does not turn `CONVERSION_INTERRUPTED` into `CONVERSION_TIMEOUT`. A converter killed for any of these reasons is never reported as `CONVERSION_FAILED`, which is kept for documents the parser rejects.

If the server cannot save the `failed` state during a graceful shutdown, the saved state stays `running`, and the next start records `CONVERSION_INTERRUPTED` as after a crash.

## Unsaved failures

Starting a conversion first saves the job as `running`. If that write fails, the job fails with `INTERNAL_ERROR`, and the server also tries to save that `failed` state. If the second write fails too, the failure exists only in memory: status calls report `failed` until the process stops, but the saved state is still `queued`. After a restart the saved `queued` state wins and the job runs again. An agent that saw `failed` before the restart may therefore find the same job `queued`, `running` or `completed` afterwards. Check status again rather than treating the earlier failure as final.

## Retries

`retryable` never means unlimited or immediate retries. Follow next_steps with backoff and a deadline; quota failures require capacity to change. Delete only your own known unneeded jobs when authorized. Retain job IDs because there is no listing tool. Calling start_conversion again does not restart failed jobs.

See [SKILL.md](../SKILL.md). The helper renders locally known guidance and whitelisted numeric limits, without echoing arbitrary server/parser diagnostics.
