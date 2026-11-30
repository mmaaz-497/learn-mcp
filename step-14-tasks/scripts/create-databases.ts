/**
 * Creates every dedicated tenant database that does not exist yet, on the
 * branch this command targets. Existing databases are left alone, so it is
 * safe to run again.
 *
 *   npm run create:databases          -> the dev branch (DATABASE_URL)
 *   npm run create:databases -- prod  -> the production branch (DATABASE_URL_PROD)
 *
 * Doing this from the same connection string the other scripts use means the
 * database lands on exactly the branch they will migrate, which is easy to get
 * wrong by hand in the Neon console when there are several branches.
 *
 * Runs as the OWNER role: creating a database is a schema-level change.
 */
import postgres from "postgres";
import { ownerUrl, targetsProd } from "./db-url.ts";
import { TENANT_DATABASES } from "./tenant-databases.ts";

const url = ownerUrl();
console.log(`On the ${targetsProd() ? "PRODUCTION" : "dev"} branch (endpoint ${new URL(url).hostname.split(".")[0]}).`);

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  for (const db of TENANT_DATABASES) {
    if (!db.database) continue; // the shared database is the branch's own
    const [exists] = await sql`SELECT 1 FROM pg_database WHERE datname = ${db.database}`;
    if (exists) {
      console.log(`  ${db.database}: already exists`);
      continue;
    }
    // CREATE DATABASE cannot take a bound parameter or run in a transaction.
    // The name comes from our own list, never from input, and is checked to be
    // a plain identifier before it is used.
    if (!/^[a-z_][a-z0-9_]*$/.test(db.database)) throw new Error(`Unsafe database name: ${db.database}`);
    await sql.unsafe(`CREATE DATABASE ${db.database}`);
    console.log(`  ${db.database}: created`);
  }
} finally {
  await sql.end();
}
