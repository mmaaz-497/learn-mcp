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
import { forTarget, fromDevVars, ownerUrl, setDevVar, target, targetsProd, withCredentials } from "./db-url.ts";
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
    // Step 16: the two logs are append-only. The broad grant above gave the
    // connector UPDATE and DELETE on them, so they are taken back here: the
    // server can add a line and read it, never rewrite or remove one.
    await sql.unsafe(`REVOKE UPDATE, DELETE ON sales.audit_log, sales.events FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON SCHEMA staging FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON SCHEMA public FROM ${ROLE}`);

    // Step 08: pgvector is installed in `public`, so the `vector` type and the
    // `<=>` distance operator are named public.vector and public.<=>. A role
    // cannot use a type it cannot even name, so USAGE on that schema has to go
    // back. USAGE is the narrow one of the two schema rights: it allows looking
    // objects up by name and grants nothing on any object. CREATE stays revoked
    // above, so the connector cannot add anything here.
    //
    // public is not empty: the migration runner keeps its schema_migrations
    // table there. That is fine, and the check below is what makes it fine. The
    // invariant is not "public holds nothing" but "the connector can reach
    // nothing in public", so the rights are revoked and then every table is
    // asked, one privilege at a time, whether this role still has it.
    await sql.unsafe(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${ROLE}`);
    await sql.unsafe(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${ROLE}`);
    await sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);

    const reachable = await sql`
      SELECT c.relname, p.privilege
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS p(privilege)
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'v', 'm', 'p', 'f')
        AND has_table_privilege(${ROLE}, c.oid, p.privilege)`;
    if (reachable.length > 0) {
      const found = reachable.map((row) => `${row.relname as string}.${row.privilege as string}`).join(", ");
      throw new Error(
        `${ROLE} is granted USAGE on schema public so it can name the vector type, ` +
          `but it must have no rights on anything in that schema. It still has: ${found}.`,
      );
    }
    console.log(`Schema public: USAGE only, and no rights on any of its tables.`);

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
      setDevVar(forTarget(db.prodVar), connectorUrl);
      console.log(`Role ${ROLE} is ready on the ${target()} branch.`);
      console.log(`Its connection string was written to .dev.vars as ${forTarget(db.prodVar)},`);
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
