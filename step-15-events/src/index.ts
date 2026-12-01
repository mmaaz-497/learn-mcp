import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { MCP_RESOURCE, auth } from "./auth";
import { type Sql, TenantRoutingError, sqlFor } from "./db";
import { EVENT_DLQ, EVENT_QUEUE, handleEventQueue } from "./events";
import { handleImportQueue } from "./import-consumer";
import { mcpHandler } from "./mcp";
import { acceptInvitationPage, chooseCompanyPage, consentPage, loginPage } from "./pages";
import { resolveTenant, toAuthInfo } from "./tenant";

// Step 11: the Durable Object class must be exported from the Worker's main
// module, so Cloudflare can find it by the class_name in wrangler.jsonc.
export { UserState } from "./user-state";

// Step 13: the Workflow class, exported for the same reason. wrangler.jsonc
// binds it as SALES_REPORT, and the report tools start and track it.
export { SalesReportWorkflow } from "./report-workflow";

/**
 * /mcp is protected. requireMcpAuth checks the bearer token's signature,
 * issuer, audience (exactly MCP_RESOURCE) and expiry. Without a valid token it
 * answers 401 with a WWW-Authenticate header pointing at
 * /.well-known/oauth-protected-resource, which is how Claude and ChatGPT find
 * out where to sign the user in.
 */
export default {
  async fetch(request, _workerEnv, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      // One database client per request, through Hyperdrive. Workers cannot
      // keep a connection between requests, so it is opened here and closed
      // with waitUntil once the response is on its way. Step 07: it is opened
      // only AFTER the tenant is known, because the tenant decides which
      // database it connects to.
      const opened: Sql[] = [];
      try {
        const handler = requireMcpAuth(
          auth,
          async (authenticated, claims) => {
            // The company comes from the verified token; the role is read
            // again from the membership table on every request.
            // cf-ray is Cloudflare's own id for this request, so it also lines
            // up with the Workers logs; outside Cloudflare we make one up.
            const requestId = request.headers.get("cf-ray") ?? crypto.randomUUID();
            const tenant = await resolveTenant(env.DB, claims, requestId);
            if (!tenant) {
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: null,
                  error: {
                    code: -32001,
                    message: "You are no longer a member of this company. Reconnect the server to sign in again.",
                  },
                },
                { status: 403 },
              );
            }
            // The tenant router: shared tables for most companies, a dedicated
            // database for an enterprise one. No tool ever sees this choice.
            let sql: Sql;
            try {
              sql = sqlFor(tenant);
            } catch (error) {
              if (!(error instanceof TenantRoutingError)) throw error;
              // Fail closed. The binding name stays in the logs, not the reply.
              console.error(`tenant routing refused for org ${tenant.orgId}: ${error.message}`);
              return Response.json(
                {
                  jsonrpc: "2.0",
                  id: null,
                  error: {
                    code: -32002,
                    message: "Your company's database is not available right now. Contact Stockroom support.",
                  },
                },
                { status: 503 },
              );
            }
            opened.push(sql);
            const token = authenticated.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
            return mcpHandler.fetch(authenticated, { authInfo: toAuthInfo(tenant, claims, token, sql) });
          },
          { resource: MCP_RESOURCE },
        );
        return await handler(request);
      } finally {
        for (const sql of opened) ctx.waitUntil(sql.end());
      }
    }

    // Better Auth: its API plus the OAuth discovery documents.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    if (pathname === "/login" && request.method === "GET") return loginPage();
    if (pathname === "/consent" && request.method === "GET") return consentPage();
    if (pathname === "/choose-company" && request.method === "GET") return chooseCompanyPage();
    if (pathname === "/accept-invitation" && request.method === "GET") return acceptInvitationPage();

    return new Response("Not found", { status: 404 });
  },

  // Step 12: the queue CONSUMER. Cloudflare calls this with batches from
  // order-imports (and from its dead-letter queue) in the background, after
  // bulk_import_orders has already answered. Same Worker, same bindings.
  // Step 15: one Worker has one queue() handler, so it routes by queue name;
  // events and their deliveries arrive on the events queue.
  async queue(batch) {
    if (batch.queue === EVENT_QUEUE || batch.queue === EVENT_DLQ) await handleEventQueue(batch);
    else await handleImportQueue(batch);
  },
} satisfies ExportedHandler<Env>;
