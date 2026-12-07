import { type Sql, sqlFor } from "../../src/db";
import { mcpHandler } from "../../src/mcp";
import { type Tenant, toAuthInfo } from "../../src/tenant";
import { meterFor } from "../../src/usage-meter";

/**
 * Step 20: every tool call now spends units from the company's plan, and a new
 * company is on Free (50 units a month). The earlier suites make far more calls
 * than that for one company, and they test isolation, not billing. So every
 * test company is put on Team first, EXCEPT the billing suite's own companies
 * (ids starting with "bill-"), which must start on Free like a real customer.
 */
async function generousPlan(tenant: Tenant): Promise<void> {
  if (tenant.orgId.startsWith("bill-")) return;
  await meterFor(tenant).setPlan({ plan: "team", status: "test", changedAt: new Date(0).toISOString() });
}

/**
 * Calls this server the way a client does: one JSON-RPC request to the real
 * MCP handler, with an authInfo built exactly as src/index.ts builds it after
 * verifying a token. Only the token verification is skipped, so the tools run
 * with a real tenant context, the real tenant router and their own role checks.
 */

/**
 * The protocol revision these tests speak, as a real client does.
 *
 * STEP 10 FOUND THIS. Until now the tests sent neither the header nor the
 * `_meta` claim, so the handler treated every call as the legacy revision and
 * the tools answered normally. The skills methods exist only in the
 * 2026-07-28 method registry, so `skills/list` came back "Method not found"
 * while the same server answered it for Claude. The harness had been speaking
 * an older protocol than our clients the whole time.
 *
 * A modern request carries four things, and the server refuses it if any are
 * missing or disagree:
 *   - the `MCP-Protocol-Version` header;
 *   - the `Mcp-Method` header, naming the same method as the body, and
 *     `Mcp-Name` whenever the body names a subject (the tool for `tools/call`,
 *     the URI for `resources/read`), so a proxy or gateway can route and
 *     police a call without parsing the JSON body;
 *   - the same version in `params._meta`, as the envelope claim;
 *   - the client's capabilities in `params._meta`, on EVERY request. The
 *     2026-07-28 revision removed the `initialize` handshake, so there is no
 *     one moment at which a client declares what it supports: it says so each
 *     time. These tests declare the skills extension, which is what a client
 *     that intends to load a server's skills sends.
 */
const PROTOCOL_VERSION = "2026-07-28";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
// Step 14: the Tasks extension too, as Claude declares it. Without it the
// server must never answer with a task, and tasks/get refuses with -32021.
const CLIENT_CAPABILITIES = { extensions: { "io.modelcontextprotocol/skills": {}, "io.modelcontextprotocol/tasks": {} } };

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

/**
 * Step 16: `capabilities` replaces what the client declares, so a test can be
 * a client WITH elicitation (and see the form) or without it (and get the
 * two-call fallback, which is what every other test gets).
 */
export async function callMethod(
  tenant: Tenant,
  method: string,
  params: Record<string, unknown> = {},
  options: { capabilities?: Record<string, unknown> } = {},
) {
  await generousPlan(tenant);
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
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": method,
        // Step 14: for tasks/get, tasks/update and tasks/cancel the subject is the task id.
        ...(typeof (params.name ?? params.uri ?? params.taskId) === "string"
          ? { "Mcp-Name": (params.name ?? params.uri ?? params.taskId) as string }
          : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            ...(params._meta as Record<string, unknown> | undefined),
            [PROTOCOL_VERSION_META_KEY]: PROTOCOL_VERSION,
            [CLIENT_CAPABILITIES_META_KEY]: options.capabilities ?? CLIENT_CAPABILITIES,
          },
        },
      }),
    });
    const response = await mcpHandler.fetch(request, {
      authInfo: toAuthInfo(tenant, { sub: tenant.userId, org_id: tenant.orgId }, sql),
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
