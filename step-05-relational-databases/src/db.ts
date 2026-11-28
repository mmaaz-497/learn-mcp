import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";

/**
 * The business database: Neon Postgres.
 *
 * Two databases, two jobs:
 * - D1 (`env.DB`) holds auth data only: users, sessions, companies, members.
 * - Neon (`env.DATABASE_URL`) holds the business data: customers, products,
 *   orders. This is the system of record from here on.
 *
 * We use Neon's own driver over HTTP. Cloudflare Workers cannot open raw TCP
 * sockets, so the ordinary `pg` driver does not work here; `neon()` sends each
 * query as an HTTPS request to Neon's SQL endpoint instead.
 *
 * `sql` is a tagged template: everything you interpolate becomes a bound
 * parameter, never text pasted into the statement, so a value can never change
 * what the query does. No tool ever accepts SQL from the model.
 */
export function db() {
  return neon(env.DATABASE_URL);
}

/** Rows come back as plain objects; each query says what it expects. */
export type Row = Record<string, unknown>;
