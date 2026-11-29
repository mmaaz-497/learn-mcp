import { type Sql, sqlFor } from "../../src/db";
import { mcpHandler } from "../../src/mcp";
import { type Tenant, toAuthInfo } from "../../src/tenant";

/**
 * Calls this server the way a client does: one JSON-RPC request to the real
 * MCP handler, with an authInfo built exactly as src/index.ts builds it after
 * verifying a token. Only the token verification is skipped, so the tools run
 * with a real tenant context, the real tenant router and their own role checks.
 */

/** A tenant context of the kind resolveTenant returns, for tests. */
export function testTenant(overrides: Partial<Tenant> & Pick<Tenant, "userId" | "orgId">): Tenant {
  return {
    role: "admin",
    tier: "shared",
    dbBinding: "HYPERDRIVE",
    requestId: `test-${overrides.userId}`,
    ...overrides,
  };
}

export async function callMethod(tenant: Tenant, method: string, params: Record<string, unknown> = {}) {
  const sql: Sql = sqlFor(tenant);
  try {
    const request = new Request("http://localhost:8787/mcp", {
      method: "POST",
      headers: {
        // The handler checks the Host header (protection against DNS
        // rebinding), and a Request built in a test carries none by itself.
        Host: "localhost:8787",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const response = await mcpHandler.fetch(request, {
      authInfo: toAuthInfo(tenant, { sub: tenant.userId, org_id: tenant.orgId }, "test-token", sql),
    });
    const text = await response.text();
    // A streaming reply arrives as server-sent events, and the payload is the
    // last "data:" line.
    //
    // Deciding that by what the text STARTS with was wrong, and step 08 is
    // where it showed: a slow call gets a keepalive comment (": keepalive")
    // before anything else, so the body began with neither "event:" nor
    // "data:" and the whole stream was handed to JSON.parse. Looking for the
    // data lines themselves does not care what came before them.
    const dataLines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    const body = JSON.parse(dataLines.at(-1) ?? text);
    return body.result ?? body;
  } finally {
    await sql.end();
  }
}

export const callTool = (tenant: Tenant, name: string, args: Record<string, unknown> = {}) =>
  callMethod(tenant, "tools/call", { name, arguments: args });

export const textOf = (result: { content?: { text?: string }[] }) =>
  result.content?.map((part) => part.text).join("\n") ?? "";
