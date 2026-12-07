import { env } from "cloudflare:workers";
import postgres from "postgres";
import { inSpan } from "./observe";
import type { Tenant } from "./tenant";

/**
 * The business database: Neon Postgres, reached through Cloudflare Hyperdrive.
 *
 * WHY HYPERDRIVE. A Worker handles many short, concurrent requests, and each
 * one would otherwise open its own Postgres connection, pay the TLS and
 * authentication round trips, then throw it away. Neon would also run out of
 * connections under load. Hyperdrive keeps a pool of warm connections near the
 * database and hands one to each request, so a tool call starts querying
 * almost immediately.
 *
 * Its query cache is OFF for this database. A cache keyed on the SQL text
 * alone does not know which company `app.tenant_id` was set to for the
 * transaction that produced the rows, so it could answer one company with
 * another company's data (book lesson 19.9).
 *
 * WHY postgres.js AND NOT THE NEON HTTP DRIVER. Hyperdrive speaks the Postgres
 * wire protocol, and row-level security needs a real transaction: the company
 * is set with `set_config(..., true)`, which lasts exactly as long as the
 * transaction. Over HTTP every statement is its own transaction, so the
 * setting would be gone before the next query ran.
 */

export type Sql = postgres.Sql<Record<string, never>>;
/** The handle inside a transaction, which is what tool code actually receives. */
export type Tx = postgres.TransactionSql<Record<string, never>>;

// ---------------------------------------------------------------------------
// The tenant router (step 07)
// ---------------------------------------------------------------------------

/**
 * Every business database the Worker may reach, by Hyperdrive binding name.
 * This is an allowlist: the tenant catalog in D1 names a binding, and only a
 * name listed here is ever used. Keep it in step with
 * scripts/tenant-databases.ts and the hyperdrive list in wrangler.jsonc.
 */
const DATABASES = {
  HYPERDRIVE: () => env.HYPERDRIVE,
  HYPERDRIVE_ENTERPRISE: () => env.HYPERDRIVE_ENTERPRISE,
} as const;

export type DbBinding = keyof typeof DATABASES;

/** A company whose database cannot be chosen safely. The request is refused. */
export class TenantRoutingError extends Error {}

/**
 * The one place that turns a tenant into a database.
 *
 * - A shared-tier company always uses the shared database, whatever its
 *   catalog row says, so a typo in the catalog can never move it.
 * - An enterprise company must name its own database, from the allowlist. If
 *   it names the shared one, or one the Worker doesn't have, the request is
 *   refused rather than quietly sent to the shared database: the router fails
 *   closed, exactly like row-level security does.
 */
export function chooseBinding(tenant: Pick<Tenant, "tier" | "dbBinding">): DbBinding {
  if (tenant.tier === "shared") return "HYPERDRIVE";
  if (tenant.dbBinding !== "HYPERDRIVE" && Object.hasOwn(DATABASES, tenant.dbBinding)) {
    return tenant.dbBinding as DbBinding;
  }
  throw new TenantRoutingError(`No dedicated database is configured for binding "${tenant.dbBinding}".`);
}

/**
 * This request's database client, for this tenant. Tools never call this and
 * never learn which tier they are on: index.ts calls it once and hands the
 * client to the MCP server, and every tool uses that client with forTenant.
 */
export function sqlFor(tenant: Pick<Tenant, "tier" | "dbBinding">): Sql {
  return createSql(DATABASES[chooseBinding(tenant)]());
}

/**
 * One client for one request. index.ts creates it, every tool call in that
 * request shares it, and it is closed with waitUntil once the response is on
 * its way. A Worker cannot hold a connection between requests, so there is
 * nothing to reuse beyond that.
 */
function createSql(hyperdrive: Hyperdrive): Sql {
  return postgres(hyperdrive.connectionString, {
    // Hyperdrive already pools in front of Neon; the Worker needs one socket.
    max: 1,
    // Prepared statements are per connection, and Hyperdrive may hand this
    // request a different one, so they would be re-prepared every time.
    prepare: false,
    // Postgres notices are not errors and have no place in tool output.
    onnotice: () => {},
  });
}

/**
 * Runs `work` inside one transaction bound to the caller's company.
 *
 * Every tool goes through here. The first statement sets `app.tenant_id` to
 * the company from the VERIFIED TOKEN, as a bound parameter, and the `true`
 * makes it local to this transaction: when the transaction ends the setting is
 * gone, so the next request on the same pooled connection can never inherit
 * it. Row-level security then filters every query inside `work` to that
 * company, and refuses to write a row belonging to anyone else.
 *
 * A query that runs outside this helper has no company set. Because
 * `current_setting('app.tenant_id', true)` returns NULL then, it sees no rows
 * at all: the design fails closed.
 */
export function forTenant<T>(sql: Sql, orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  // Step 17: every business query runs here, so this one span shows each Neon
  // transaction (and how long it took) under the tool that ran it.
  return inSpan("db.transaction", { orgId }, () =>
    sql.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
      return work(tx as Tx);
    }) as Promise<T>,
  );
}
