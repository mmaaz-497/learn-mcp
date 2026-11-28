/**
 * A tiny migration runner: applies every .sql file in db/migrations/ once, in
 * filename order, and records which ones ran.
 *
 *   npm run migrate          -> the dev branch (DATABASE_URL)
 *   npm run migrate:prod     -> the production branch (DATABASE_URL_PROD)
 *
 * It connects as the OWNER role, the only role allowed to change the schema.
 * The Worker never uses this connection string.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";
import { ownerUrl, projectRoot, targetsProd } from "./db-url.ts";

console.log(`Migrating the ${targetsProd() ? "PRODUCTION" : "dev"} branch.`);

const sql = postgres(ownerUrl(), { max: 1, onnotice: () => {} });

try {
  await sql`CREATE TABLE IF NOT EXISTS schema_migrations (
    filename   text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;

  const applied = new Set((await sql`SELECT filename FROM schema_migrations`).map((row) => row.filename as string));

  const migrationsDir = join(projectRoot, "db", "migrations");
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort(); // 0001_, 0002_, ... so alphabetical order is the right order

  let ran = 0;
  for (const file of files) {
    if (applied.has(file)) {
      console.log(`  skip  ${file} (already applied)`);
      continue;
    }
    console.log(`  apply ${file}`);
    const text = readFileSync(join(migrationsDir, file), "utf8");
    // One transaction per file: either the whole migration lands, or none of
    // it, so a failure never leaves the schema half-changed. postgres.js sends
    // the file as one script, so no statement splitting is needed.
    await sql.begin(async (tx) => {
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations (filename) VALUES (${file})`;
    });
    ran++;
  }

  console.log(ran === 0 ? "Database is up to date." : `Applied ${ran} migration(s).`);
} finally {
  await sql.end();
}
