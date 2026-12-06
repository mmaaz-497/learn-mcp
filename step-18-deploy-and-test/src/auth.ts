import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { env } from "cloudflare:workers";
import { companiesOf } from "./tenant";

/**
 * The company the picker set on the session (Better Auth's organization plugin
 * stores it as activeOrganizationId), but only if the user is still a member
 * of it. Anything else is treated as "not chosen".
 */
function chosenCompany(session: Record<string, unknown>, companies: string[]): string | null {
  const active = session.activeOrganizationId;
  return typeof active === "string" && companies.includes(active) ? active : null;
}

/**
 * Better Auth: the OAuth authorization server for this MCP server.
 *
 * It runs inside the same Worker, stores its data in D1 (users, sessions,
 * companies, members, OAuth clients and tokens), and serves:
 * - /api/auth/*  the sign-in, sign-up, OAuth authorize, token, register and
 *                consent endpoints;
 * - /.well-known/oauth-protected-resource and
 *   /.well-known/oauth-authorization-server/api/auth, the discovery documents
 *   Claude and ChatGPT read after their first 401 from /mcp.
 *
 * The auth instance holds configuration only, never request data, so it is
 * safe to create once per Worker copy.
 */

// The public origin of this Worker: http://localhost:8787 in local dev (from
// .dev.vars) and the workers.dev URL in production (from wrangler.jsonc vars).
const baseURL = env.BETTER_AUTH_URL;

/** The MCP endpoint. Every access token is audience-bound to exactly this URL. */
export const MCP_RESOURCE = `${baseURL}/mcp`;

export const auth = betterAuth({
  baseURL,
  // Signs cookies and the signed OAuth query. A Worker secret, never in code.
  secret: env.BETTER_AUTH_SECRET,
  // D1 binding, used through Better Auth's built-in Kysely adapter.
  database: env.DB,
  // The JWT plugin's own /token endpoint is not needed: OAuth clients get
  // their tokens from /oauth2/token.
  disabledPaths: ["/token"],

  // People sign in with an email and a password on our own /login page.
  // Email verification is off because this bootcamp server sends no email.
  emailAndPassword: { enabled: true, minPasswordLength: 10, maxPasswordLength: 128 },

  databaseHooks: {
    user: {
      create: {
        // Every new user gets a personal company and is its admin, so every
        // user always belongs to a tenant.
        after: async (user) => {
          await auth.api.createOrganization({
            body: {
              name: `${user.name || user.email}'s company`,
              slug: `personal-${user.id.toLowerCase()}`,
              userId: user.id,
            },
          });
        },
      },
    },
  },

  plugins: [
    // Signing keys for access tokens, published at /api/auth/jwks.
    jwt({ disableSettingJwtHeader: true }),

    // Companies (tenants), members and roles. The creator of a company is its
    // admin, so this server only has two roles: admin and member.
    organization({ creatorRole: "admin" }),

    // The OAuth 2.1 authorization server for MCP.
    mcp({
      // Our own pages (see pages.ts). Better Auth sends the user here with a
      // signed copy of the authorize request.
      loginPage: "/login",
      consentPage: "/consent",
      // Tokens are only valid for this server's /mcp endpoint (RFC 8707).
      resource: MCP_RESOURCE,
      scopes: ["openid", "profile", "email", "offline_access"],
      // On Workers the auth instance is rebuilt per isolate, and the database
      // cannot be touched while the module is first evaluated. "process" lets
      // the one-time `resources` seed run on the first request instead.
      resourceSeedScope: "process",

      // Client registration. Claude and ChatGPT register themselves when a
      // user adds the connector. The 2026-07-28 spec prefers Client ID
      // Metadata Documents (CIMD), but Better Auth's CIMD plugin needs a
      // DNS-pinned network transport that Workers' fetch cannot provide, so
      // this server offers the fallback the spec still allows: Dynamic Client
      // Registration (RFC 7591) at /api/auth/oauth2/register. Registration is
      // open (MCP clients register before anyone signs in); a client still
      // needs a signed-in user's consent before it gets any token, and its
      // redirect URIs are fixed at registration.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,

      // The company picker. After signing in, someone who belongs to more than
      // one company is sent to /choose-company. The company they pick there
      // becomes the token's org_id, and the token speaks for that company for
      // its whole life: to work in another company, they reconnect.
      postLogin: {
        page: "/choose-company",
        shouldRedirect: async ({ user, session, isContinuation }) => {
          const companies = await companiesOf(env.DB, user.id);
          // One company (every new user has their own): nothing to choose.
          if (companies.length <= 1) return false;
          // Every new connection asks, so a token never silently inherits the
          // company the user happened to pick last time.
          if (!isContinuation) return true;
          // The picker page sends the continue request itself, so it proves
          // nothing on its own. Only a company the user really belongs to
          // counts as a choice; anything else sends them back to choose.
          return chosenCompany(session, companies) === null;
        },
        // Consent is stored per company, and this same value becomes the
        // token's org_id claim. The membership table is read rather than
        // trusting the session alone, because on a brand-new sign-up the
        // session is created before the personal company exists.
        consentReferenceId: async ({ user, session }) => {
          const companies = await companiesOf(env.DB, user.id);
          if (companies.length === 0) throw new Error("This account has no company, so it cannot connect.");
          if (companies.length === 1) return companies[0];
          const chosen = chosenCompany(session, companies);
          if (!chosen) throw new Error("Choose a company before connecting.");
          return chosen;
        },
      },

      // Put the company the user connected with into the access token. The
      // MCP server reads it from the verified token, never from tool input.
      customAccessTokenClaims: ({ referenceId }) => {
        if (!referenceId) throw new Error("A token must belong to a company.");
        return { org_id: referenceId };
      },
    }),
  ],
});
