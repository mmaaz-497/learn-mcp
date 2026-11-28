import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import type { Sql } from "./db";

/**
 * The tenant context: who is calling, for which company, with which role.
 *
 * It is built ONCE per request, from two trusted sources only:
 * - the verified access token (signature, issuer, audience and expiry already
 *   checked by requireMcpAuth): the user (`sub`) and the company they chose
 *   when they connected (`org_id`, added when the token was issued);
 * - the `member` table in D1, read again on EVERY request, so a user removed
 *   from the company, or demoted, loses access on their very next call.
 *
 * No tool, resource or prompt ever takes a company or user id as input.
 */
export type Role = "admin" | "member";

export interface Tenant {
  userId: string;
  orgId: string;
  role: Role;
}

/** Better Auth's default roles are owner, admin and member; owner counts as admin here. */
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("owner") || roles.includes("admin") ? "admin" : "member";
}

/**
 * Turns verified token claims into a tenant, or null when the user is no
 * longer a member of the company in the token.
 */
export async function resolveTenant(db: D1Database, claims: JWTPayload): Promise<Tenant | null> {
  const userId = claims.sub;
  const orgId = claims.org_id;
  if (typeof userId !== "string" || typeof orgId !== "string") return null;

  const row = await db
    .prepare("SELECT role FROM member WHERE organizationId = ? AND userId = ?")
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;

  return { userId, orgId, role: toRole(row.role) };
}

/**
 * The tenant, and this request's database client, are passed to the MCP server
 * through the SDK's AuthInfo.extra. The client is per request because a Worker
 * cannot keep a connection alive between requests; index.ts closes it when the
 * response is on its way.
 */
export function toAuthInfo(tenant: Tenant, claims: JWTPayload, token: string, sql: unknown): AuthInfo {
  return {
    token,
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
