import { afterEach, expect, test } from "bun:test";
import { createJwtFixture, toolJson, toolOk } from "./test-helpers.js";

const fx = await createJwtFixture();
afterEach(() => fx.close());

test("a list denial retains its error envelope when a gateway stringifies the SDK exception", async () => {
  const f = await fx.deployment(fx.verifier());
  const client = await f.client("machine-a", "mcp:tools/call mcp:tools/create_upload:call");
  const error = await client.listTools().then(() => undefined, (caught: unknown) => caught as { code: number; message: string; data: unknown });
  expect(error?.code).toBe(-32600);
  // Gateways may keep only exception type + message and discard JSON-RPC data (#91).
  const gatewayText = `MCPError: ${error!.message}`;
  const body = JSON.parse(gatewayText.slice(gatewayText.indexOf("{")));
  expect(body).toEqual(error!.data);
  expect(body.error_info).toMatchObject({
    code: "AUTH_SCOPE_REQUIRED", retryable: false,
    details: { source: "markdownify", operation: "tools/list", missing_scopes: ["mcp:tools/list"] },
  });
  expect(body.error_info.next_steps.length).toBeGreaterThan(0);
  // A list failure must not weaken independently authorized tool execution.
  toolOk(await client.callTool({ name: "create_upload", arguments: { filename: "x.txt", size_bytes: 1 } }));
});

for (const prefix of ["markdownify-", "gw_", ""]) {
  test(`call denial reports only missing requirements, accepting bare or ${JSON.stringify(prefix)} scopes`, async () => {
    const f = await fx.deployment(fx.verifier({ toolPrefix: prefix }));
    const bare = "mcp:tools/create_upload:call", alias = `mcp:tools/${prefix}create_upload:call`;
    const alternatives = [...new Set([bare, alias])];
    for (const [scope, missing] of [
      ["mcp:tools/list", ["mcp:tools/call", bare]],
      ["mcp:tools/list mcp:tools/call", [bare]],
      [`mcp:tools/list ${alias}`, ["mcp:tools/call"]],
      ["mcp:tools/list mcp:tools/call mcp:tools/delete_job:call", [bare]],
    ] as const) {
      const client = await f.client("machine-a", scope);
      const result = await client.callTool({ name: "create_upload", arguments: { filename: "x.txt", size_bytes: 1 } });
      expect(result.isError).toBe(true);
      const body = toolJson(result);
      expect(body.error_info).toMatchObject({
        code: "AUTH_SCOPE_REQUIRED", retryable: false,
        details: { source: "markdownify", operation: "tools/call", tool: "create_upload", missing_scopes: missing, accepted_tool_scopes: alternatives },
      });
      expect(body.error_info.next_steps.join(" ")).toContain("configured signer");
      // Auth requirements are safe to disclose; caller claims, keys and storage paths are not.
      for (const secret of ["machine-a", f.base, "Authorization", "Bearer"]) expect(JSON.stringify(body)).not.toContain(secret);
    }
    expect(await f.service.health({ tenantId: "machine-a", agentId: "machine-a" })).toMatchObject({ own_jobs: { awaiting_upload: 0 } });
    for (const accepted of alternatives) {
      const client = await f.client("machine-a", `mcp:tools/list mcp:tools/call ${accepted} mcp:tools/lookup_error:call`);
      toolOk(await client.callTool({ name: "create_upload", arguments: { filename: "x.txt", size_bytes: 1 } }));
      const guidance = toolOk(await client.callTool({ name: "lookup_error", arguments: { code: "AUTH_SCOPE_REQUIRED" } }));
      expect(guidance.code).toBe("AUTH_SCOPE_REQUIRED");
      expect(guidance.next_steps.join(" ")).toContain("scope auto-generation");
    }
  });
}
