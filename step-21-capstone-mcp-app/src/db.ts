import { env } from "cloudflare:workers";
import postgres from "postgres";
import { inSpan } from "./observe";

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

/**
 * This request's database client. index.ts calls it once, after the tenant is
 * known, and hands the client to the MCP server; every tool uses it through
 * forTenant. One shared database: every company's rows sit in the same tables,
 * kept apart by row-level security.
 */
export function sqlFor(): Sql {
  return createSql(env.HYPERDRIVE);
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
