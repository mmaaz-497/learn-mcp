import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import type { Sql } from "./db";

/**
 * The tenant context: who is calling, for which company, with which role, and
 * on which isolation tier.
 *
 * It is built ONCE per request, from two trusted sources only:
 * - the verified access token (signature, issuer, audience and expiry already
 *   checked by requireMcpAuth): the user (`sub`) and the company they chose
 *   when they connected (`org_id`, added when the token was issued). A token
 *   speaks for that one company for its whole life; to work in another
 *   company, the user reconnects and picks it.
 * - D1, read again on EVERY request: the `member` table (is this user still in
 *   this company, and with which role?) and the `tenant` catalog (which tier,
 *   and which database?). A removed member, or a demoted admin, is affected on
 *   their very next call, not when their token runs out.
 *
 * Membership decides which company's data a call may touch; the role decides
 * what the call may do there. No tool, resource or prompt ever takes a company
 * or user id as input.
 */
export type Role = "admin" | "member";

/** shared: shared tables with row-level security. enterprise: its own Neon database. */
export type Tier = "shared" | "enterprise";

export interface Tenant {
  userId: string;
  orgId: string;
  role: Role;
  tier: Tier;
  /** The Hyperdrive binding that reaches this company's business database. */
  dbBinding: string;
  /** Ties together everything this one request does, including background work it starts. */
  requestId: string;
}

/** Better Auth's default roles are owner, admin and member; owner counts as admin here. */
export function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("owner") || roles.includes("admin") ? "admin" : "member";
}

/**
 * Turns verified token claims into a tenant, or null when the user is no
 * longer a member of the company in the token.
 *
 * One query answers all three questions (member? role? tier?), so re-checking
 * them on every request costs a single D1 round trip.
 */
export async function resolveTenant(db: D1Database, claims: JWTPayload, requestId: string): Promise<Tenant | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string") return null;

  const row = await db
    .prepare(
      `SELECT m.role AS role, t.tier AS tier, t.db_binding AS dbBinding
         FROM member m
         LEFT JOIN tenant t ON t.org_id = m.organizationId
        WHERE m.organizationId = ? AND m.userId = ?`,
    )
    .bind(orgId, userId)
    .first<{ role: string; tier: string | null; dbBinding: string | null }>();
  if (!row) return null;

  // No catalog row means the default: shared tables on the shared database.
  const tier: Tier = row.tier === "enterprise" ? "enterprise" : "shared";
  return { userId, orgId, role: toRole(row.role), tier, dbBinding: row.dbBinding ?? "HYPERDRIVE", requestId };
}

/** The companies a user belongs to, oldest membership first. Used at sign-in. */
export async function companiesOf(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt")
    .bind(userId)
    .all<{ organizationId: string }>();
  return results.map((r) => r.organizationId);
}

// ---------------------------------------------------------------------------
// Tenant-scoped names. Every later step uses these, so a KV entry, a Durable
// Object or a background message can never be shared by two companies.
// ---------------------------------------------------------------------------

/**
 * Only letters, digits, dot, dash and underscore. The colon is what separates
 * the parts of a name, so a part containing one could forge another company's
 * name: tenantKey(A, "x:org:B") would otherwise start to look like B's key.
 */
const SAFE_PART = /^[A-Za-z0-9_.-]{1,128}$/;

function checkPart(part: string): string {
  if (!SAFE_PART.test(part)) {
    throw new Error(`Not a safe name part: ${JSON.stringify(part)}. Use letters, digits, dot, dash or underscore.`);
  }
  return part;
}

/** A KV key for this company: tenantKey(ctx, "settings") -> "org:<orgId>:settings". */
export function tenantKey(ctx: Pick<Tenant, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("A tenant key needs at least one part after the company.");
  return ["org", checkPart(ctx.orgId), ...parts.map(checkPart)].join(":");
}

/**
 * A Durable Object name (step 11). "user" scopes it to one person in one
 * company, which is what drafts and rate limits need; "company" is for state
 * the whole company shares. Always built from the verified tenant, never from
 * tool input.
 */
export function tenantObjectName(ctx: Pick<Tenant, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const company = `org:${checkPart(ctx.orgId)}`;
  return scope === "company" ? company : `${company}:user:${checkPart(ctx.userId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12 to
 * 15). The handler that receives it re-checks the company and user against
 * the database before touching any data, because the person may have been
 * removed or demoted since the work was started.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export function envelopeFor(ctx: Tenant): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

// ---------------------------------------------------------------------------
// Passing the tenant from index.ts to the MCP server
// ---------------------------------------------------------------------------

/**
 * The tenant, and this request's database client, are passed to the MCP server
 * through the SDK's AuthInfo.extra. The client is per request because a Worker
 * cannot keep a connection alive between requests; index.ts closes it when the
 * response is on its way.
 */
export function toAuthInfo(tenant: Tenant, claims: JWTPayload, sql: unknown): AuthInfo {
  return {
    // Step 16: the user's access token is NOT handed to the MCP server. It was
    // verified in index.ts and is needed for nothing after that, and a token
    // that no tool can read is a token no tool can leak or pass on to another
    // service (token passthrough, MCP security best practices).
    token: "",
    clientId: typeof claims.azp === "string" ? claims.azp : "unknown",
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
    expiresAt: claims.exp,
    extra: { tenant, sql },
  };
}

/** Reads the tenant back inside the server factory. */
export function tenantFrom(authInfo: AuthInfo | undefined): Tenant {
  const tenant = authInfo?.extra?.tenant as Tenant | undefined;
  // index.ts only calls the MCP handler after resolving a tenant, so this
  // never happens in practice; failing closed is still the safe default.
  if (!tenant) throw new Error("No tenant on this request.");
  return tenant;
}

/** Reads this request's database client back inside the server factory. */
export function sqlFrom(authInfo: AuthInfo | undefined): Sql {
  const sql = authInfo?.extra?.sql as Sql | undefined;
  if (!sql) throw new Error("No database client on this request.");
  return sql;
}
