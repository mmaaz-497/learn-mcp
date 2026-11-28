import { requireMcpAuth } from "@better-auth/mcp";
import { env } from "cloudflare:workers";
import { MCP_RESOURCE, auth } from "./auth";
import { mcpHandler } from "./mcp";
import { consentPage, loginPage } from "./pages";
import { resolveTenant, toAuthInfo } from "./tenant";

/**
 * /mcp is protected. requireMcpAuth checks the bearer token's signature,
 * issuer, audience (must be exactly MCP_RESOURCE) and expiry. Without a valid
 * token it answers 401 with a WWW-Authenticate header that points to
 * /.well-known/oauth-protected-resource, which is how Claude and ChatGPT find
 * out where to sign the user in.
 */
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    // The company comes from the verified token; the role is read again from
    // the membership table on every request.
    const tenant = await resolveTenant(env.DB, claims);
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
    const token = request.headers.get("Authorization")?.replace(/^(Bearer|DPoP)\s+/i, "") ?? "";
    return mcpHandler.fetch(request, { authInfo: toAuthInfo(tenant, claims, token) });
  },
  { resource: MCP_RESOURCE },
);

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") return protectedMcp(request);

    // Better Auth: its API plus the OAuth discovery documents.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    if (pathname === "/login" && request.method === "GET") return loginPage();
    if (pathname === "/consent" && request.method === "GET") return consentPage();

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
