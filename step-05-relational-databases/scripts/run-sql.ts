/**
 * Runs a read-only .sql file and prints each statement's result as a table.
 *
 *   npm run anomalies           -> runs db/anomalies.sql
 *   node scripts/run-sql.ts db/some-other-file.sql
 *
 * Used for the teaching queries (the anomalies), not for migrations: migrations
 * go through scripts/migrate.ts, which records what it applied.
 */
import { neon } from "@neondatabase/serverless";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVars = readFileSync(join(projectRoot, ".dev.vars"), "utf8");
  for (const line of devVars.split("\n")) {
    const match = /^\s*DATABASE_URL\s*=\s*(.+?)\s*$/.exec(line);
    if (match?.[1]) return match[1].replace(/^["']|["']$/g, "");
  }
  throw new Error("No DATABASE_URL. Put your Neon connection string in .dev.vars, or set DATABASE_URL.");
}

const file = process.argv[2] ?? join("db", "anomalies.sql");
const text = readFileSync(join(projectRoot, file), "utf8");

// Split into statements, and keep the comment block above each one so the
// printed output explains itself.
const chunks = text
  .split(/;\s*$/m)
  .map((chunk) => chunk.trim())
  // Keep only chunks that contain real SQL. A line scan, not a regex: the
  // obvious `/^(--[^\n]*\n?)+$/` backtracks exponentially on a long comment
  // header and never returns.
  .filter((chunk) =>
    chunk.split("\n").some((line) => line.trim() !== "" && !line.trim().startsWith("--")),
  );

const sql = neon(databaseUrl());

for (const chunk of chunks) {
  const heading = chunk
    .split("\n")
    .filter((line) => line.startsWith("--") && !/^--\s*-+$/.test(line))
    .map((line) => line.replace(/^--\s?/, ""))
    .join("\n");
  const statement = chunk
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .trim();
  if (!statement) continue;

  if (heading) console.log(`\n${heading}\n`);
  console.table(await sql.query(statement));
}
