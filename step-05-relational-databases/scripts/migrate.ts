/**
 * A tiny migration runner: applies every .sql file in db/migrations/ once, in
 * filename order, and records which ones ran.
 *
 * Run it with `npm run migrate`. It reads DATABASE_URL from the environment,
 * or from .dev.vars, so the connection string never has to be typed out or
 * committed.
 *
 * Why write this instead of installing a migration tool: it is about forty
 * lines, you can read all of them, and it does exactly what book lesson 19.6
 * describes — numbered files, applied once, in order, so every database ends
 * up the same.
 */
import { neon } from "@neondatabase/serverless";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** DATABASE_URL from the environment, else from .dev.vars (KEY=value lines). */
function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  try {
    const devVars = readFileSync(join(projectRoot, ".dev.vars"), "utf8");
    for (const line of devVars.split("\n")) {
      const match = /^\s*DATABASE_URL\s*=\s*(.+?)\s*$/.exec(line);
      if (match?.[1]) return match[1].replace(/^["']|["']$/g, "");
    }
  } catch {
    // .dev.vars is optional; the error below explains what to do.
  }
  throw new Error("No DATABASE_URL. Put your Neon connection string in .dev.vars, or set DATABASE_URL.");
}

const sql = neon(databaseUrl());

// One row per applied file, so a second run is a no-op.
await sql`CREATE TABLE IF NOT EXISTS schema_migrations (
  filename   text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

const applied = new Set(
  (await sql`SELECT filename FROM schema_migrations`).map((row) => row.filename as string),
);

const migrationsDir = join(projectRoot, "db", "migrations");
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith(".sql"))
  .sort(); // 0001_, 0002_, ... so plain alphabetical order is the right order

/**
 * Splits a file into single statements, because Neon's HTTP driver sends one
 * statement per request. We split on a semicolon at the end of a line, which is
 * correct for the files in this project (none of them contain a semicolon at
 * the end of a line inside a string literal). A migration tool would use a real
 * SQL parser; this is deliberately small enough to read.
 */
function statementsIn(sqlText: string): string[] {
  return sqlText
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter(hasSql);
}

/**
 * True when a chunk contains anything other than blank lines and `--` comments.
 * Written as a line scan on purpose: the obvious regex for "only comments",
 * `/^(--[^\n]*\n?)+$/`, backtracks exponentially on a long comment header and
 * hangs the script.
 */
function hasSql(chunk: string): boolean {
  return chunk.split("\n").some((line) => {
    const trimmed = line.trim();
    return trimmed !== "" && !trimmed.startsWith("--");
  });
}

let ran = 0;
for (const file of files) {
  if (applied.has(file)) {
    console.log(`  skip  ${file} (already applied)`);
    continue;
  }
  const statements = statementsIn(readFileSync(join(migrationsDir, file), "utf8"));
  console.log(`  apply ${file} (${statements.length} statements)`);
  // One transaction per file: either the whole migration lands, or none of it,
  // so a failure never leaves the schema half-changed.
  await sql.transaction(statements.map((statement) => sql.query(statement)));
  await sql`INSERT INTO schema_migrations (filename) VALUES (${file})`;
  ran++;
}

console.log(ran === 0 ? "Database is up to date." : `Applied ${ran} migration(s).`);
