import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { MCP_RESOURCE, auth } from "./auth";
import { type Sql, TenantRoutingError, sqlFor } from "./db";
import { handleEventQueue, isEventQueue } from "./events";
import { handleImportQueue } from "./import-consumer";
import { mcpHandler } from "./mcp";
import { acceptInvitationPage, chooseCompanyPage, consentPage, loginPage } from "./pages";
import { billingDonePage, handleStripeWebhook } from "./stripe";
import { resolveTenant, tenantObjectName, toAuthInfo } from "./tenant";

// Step 11: the Durable Object class must be exported from the Worker's main
// module, so Cloudflare can find it by the class_name in wrangler.jsonc.
export { UserState } from "./user-state";

// Step 13: the Workflow class, exported for the same reason. wrangler.jsonc
// binds it as SALES_REPORT, and the report tools start and track it.
export { SalesReportWorkflow } from "./report-workflow";

// Step 20: each company's usage meter, a Durable Object named org:<orgId>.
export { UsageMeter } from "./usage-meter";

/**
 * /mcp is protected. requireMcpAuth checks the bearer token's signature,
 * issuer, audience (exactly MCP_RESOURCE) and expiry. Without a valid token it
 * answers 401 with a WWW-Authenticate header pointing at
 * /.well-known/oauth-protected-resource, which is how Claude and ChatGPT find
 * out where to sign the user in.
 */
/** A JSON-RPC error reply, the shape every /mcp refusal uses. */
function rpcError(status: number, code: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code, message } }, { status, headers });
}

/**
 * Step 16: the endpoints a stranger can hit without a token, where guessing or
 * spamming is the attack: signing in, signing up, and registering an OAuth client.
 */
const AUTH_ABUSE_PATHS = ["/api/auth/sign-in/", "/api/auth/sign-up/", "/api/auth/oauth2/register"];

/**
 * Step 16: headers every reply gets. nosniff stops a browser from guessing
 * that a JSON reply is HTML, no-referrer keeps OAuth query strings out of
 * other sites' logs, and DENY stops our sign-in pages from being framed by
 * another site (clickjacking). Widgets are served as MCP resources inside the
 * host's own sandbox, never as pages of this Worker, so DENY does not touch them.
 */
function withSecurityHeaders(response: Response): Response {
  const secured = new Response(response.body, response);
  secured.headers.set("X-Content-Type-Options", "nosniff");
  secured.headers.set("Referrer-Policy", "no-referrer");
  secured.headers.set("X-Frame-Options", "DENY");
  return secured;
}

/** Every request, routed by path. fetch() below adds the security headers to whatever this returns. */
async function route(request: Request, _workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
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
            return rpcError(403, -32001, "You are no longer a member of this company. Reconnect the server to sign in again.");
          }
          // Step 16: per-user rate limit, keyed by the VERIFIED company and
          // user (never by anything in the request body), and checked before
          // a database connection is opened.
          const { success } = await env.MCP_RATE_LIMIT.limit({ key: tenantObjectName(tenant) });
          if (!success) {
            return rpcError(429, -32003, "Too many requests from this account. Wait a minute, then try again.", {
              "Retry-After": "60",
            });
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
            return rpcError(503, -32002, "Your company's database is not available right now. Contact Stockroom support.");
          }
          opened.push(sql);
          // NO TOKEN PASSTHROUGH. The token was checked above (issuer,
          // audience = exactly MCP_RESOURCE, expiry, signature) and is used
          // for nothing else: it is not put into authInfo, so no tool can
          // read it or forward it to another service. Anything this server
          // calls (Neon, Workers AI, webhooks) it calls with its OWN
          // credentials. The scopes travel on, so src/guard.ts can narrow
          // what this connection may do.
          return mcpHandler.fetch(authenticated, { authInfo: toAuthInfo(tenant, claims, sql) });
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
    // Step 16: per-IP limit on the endpoints a stranger can abuse. Cloudflare
    // sets CF-Connecting-IP itself; a client cannot forge it.
    if (request.method === "POST" && AUTH_ABUSE_PATHS.some((p) => pathname.startsWith(p))) {
      const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
      const { success } = await env.AUTH_RATE_LIMIT.limit({ key: `ip:${ip}` });
      if (!success) {
        return Response.json({ error: "too_many_requests", error_description: "Too many attempts. Wait a minute." }, {
          status: 429,
          headers: { "Retry-After": "60" },
        });
      }
    }
    return auth.handler(request);
  }

  // Step 20: Stripe's webhook (signed by Stripe, no user token) and the page
  // Stripe Checkout sends the user back to. Neither is under /mcp.
  if (pathname === "/stripe/webhook" && request.method === "POST") return handleStripeWebhook(request);
  if (pathname === "/billing/done" && request.method === "GET") return billingDonePage(request);

  if (pathname === "/login" && request.method === "GET") return loginPage();
  if (pathname === "/consent" && request.method === "GET") return consentPage();
  if (pathname === "/choose-company" && request.method === "GET") return chooseCompanyPage();
  if (pathname === "/accept-invitation" && request.method === "GET") return acceptInvitationPage();

  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(request, workerEnv, ctx) {
    return withSecurityHeaders(await route(request, workerEnv, ctx));
  },

  // Step 12: the queue CONSUMER. Cloudflare calls this with batches from
  // order-imports (and from its dead-letter queue) in the background, after
  // bulk_import_orders has already answered. Same Worker, same bindings.
  // Step 15: one Worker has one queue() handler, so it routes by queue name;
  // events and their deliveries arrive on the events queue.
  async queue(batch) {
    if (isEventQueue(batch.queue)) await handleEventQueue(batch);
    else await handleImportQueue(batch);
  },
} satisfies ExportedHandler<Env>;
