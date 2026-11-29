/**
 * Creates the least-privilege database role the Worker connects as.
 *
 *   npm run create:role          -> on the dev branch (DATABASE_URL)
 *   npm run create:role -- prod  -> on the production branch (DATABASE_URL_PROD)
 *
 * Two roles, two jobs (book lesson 19.10):
 *
 *   neondb_owner         owns the tables and runs migrations. Only the scripts
 *                        in this folder ever connect as it.
 *   stockroom_connector  what the Worker uses. It can read and write rows in
 *                        the sales schema and nothing else: it cannot create,
 *                        alter or drop a table, cannot TRUNCATE (row-level
 *                        security does not apply to TRUNCATE, so the right has
 *                        to be withheld), and has no BYPASSRLS, so no bug in
 *                        our code can make it step around a policy.
 *
 * The password is generated here and written straight into .dev.vars. It is
 * never printed, so it cannot end up in a terminal history or a screenshot.
 */
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { fromDevVars, ownerUrl, setDevVar, targetsProd, withCredentials } from "./db-url.ts";
import { TENANT_DATABASES, type TenantDatabase, withDatabase } from "./tenant-databases.ts";

const useProd = targetsProd();

const ROLE = "stockroom_connector";
const PASSWORD_VAR = "CONNECTOR_PASSWORD";

// Reuse the password if one was already generated, so running this twice (once
// per branch) gives both branches the same connector credentials.
const password = fromDevVars(PASSWORD_VAR) ?? randomBytes(24).toString("base64url");

// Step 07: one role, every tenant database. In Postgres a role belongs to the
// whole server (here, the Neon branch), but grants belong to one database, so
// the role is created once and its grants are given in each database.
for (const db of TENANT_DATABASES) {
  await prepareDatabase(db);
}

async function prepareDatabase(db: TenantDatabase): Promise<void> {
  const url = withDatabase(ownerUrl(), db.database);
  console.log(`\n[${db.label}: ${db.database ?? "default database"}]`);
  const sql = postgres(url, { max: 1, onnotice: () => {} });

  try {
    // CREATE ROLE has no IF NOT EXISTS, so create it only when it is missing,
    // and always reset the password so both branches match.
    const existing = await sql`SELECT 1 FROM pg_roles WHERE rolname = ${ROLE}`;
    if (existing.length === 0) {
      await sql.unsafe(`CREATE ROLE ${ROLE} LOGIN`);
    }
    // The password cannot be a bound parameter in ALTER ROLE, so it is quoted by
    // the driver's literal escaper rather than pasted in raw.
    // NOSUPERUSER and NOBYPASSRLS are not written here: Postgres lets only a
    // superuser touch those two attributes, and Neon's owner role is not one.
    // They are already the defaults for a new role, and the check below proves
    // this role really does have neither.
    await sql.unsafe(`ALTER ROLE ${ROLE} WITH LOGIN NOCREATEDB NOCREATEROLE PASSWORD ${literal(password)}`);

    // Exactly the rights the tools need, and nothing more.
    await sql.unsafe(`GRANT USAGE ON SCHEMA sales TO ${ROLE}`);
    await sql.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA sales TO ${ROLE}`);
    await sql.unsafe(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA sales TO ${ROLE}`);
    // Tables added by a later migration should follow the same rules.
    await sql.unsafe(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA sales GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ROLE}`,
    );
    await sql.unsafe(`ALTER DEFAULT PRIVILEGES IN SCHEMA sales GRANT USAGE, SELECT ON SEQUENCES TO ${ROLE}`);

    // Withheld on purpose. TRUNCATE ignores row-level security, so the connector
    // must never have it, and the staging schema is history the tools never read.
    await sql.unsafe(`REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON SCHEMA staging FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON SCHEMA public FROM ${ROLE}`);

    // Prove the two attributes that matter are off. If either were on, the role
    // could step around every row-level security policy, so this fails loudly
    // rather than leaving a quiet hole.
    const [attributes] = await sql`
      SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole
      FROM pg_roles WHERE rolname = ${ROLE}`;
    if (attributes?.rolsuper || attributes?.rolbypassrls) {
      throw new Error(`${ROLE} must have neither SUPERUSER nor BYPASSRLS, but has: ${JSON.stringify(attributes)}`);
    }
    console.log("Checked:", attributes);

    const connectorUrl = withCredentials(url, ROLE, password);
    setDevVar(PASSWORD_VAR, password);
    if (useProd) {
      setDevVar(db.prodVar, connectorUrl);
      console.log(`Role ${ROLE} is ready on the production branch.`);
      console.log(`Its connection string was written to .dev.vars as ${db.prodVar},`);
      console.log(`for \`npx wrangler hyperdrive create\` (binding ${db.binding}). It is not printed here.`);
    } else {
      setDevVar(db.localVar, connectorUrl);
      console.log(`Role ${ROLE} is ready on the dev branch.`);
      console.log(`Its connection string was written to .dev.vars as ${db.localVar}, so \`wrangler dev\``);
      console.log(`uses it in place of the ${db.binding} binding and local runs behave like production.`);
    }
  } finally {
    await sql.end();
  }
}

/** Quotes a string as a Postgres literal, doubling any single quotes. */
function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
