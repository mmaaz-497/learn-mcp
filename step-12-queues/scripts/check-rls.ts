/**
 * Proves row-level security works, connecting exactly as the Worker does.
 *
 *   npm run check:rls
 *
 * It is a quick smoke test for a human; the real proof is the data matrix in
 * test/data-matrix.test.ts, which tries every table and every tool.
 */
import postgres from "postgres";
import { requireDevVar } from "./db-url.ts";

const sql = postgres(
  requireDevVar("WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE", "Run `npm run create:role` first."),
  { max: 1, onnotice: () => {} },
);

const TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

async function countsFor(orgId: string | null) {
  return sql.begin(async (tx) => {
    if (orgId !== null) await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      const [row] = await tx.unsafe(`SELECT count(*)::int AS n FROM sales.${table}`);
      counts[table] = row?.n as number;
    }
    return counts;
  }) as unknown as Promise<Record<string, number>>;
}

try {
  console.log("No company set (the failing-closed case):");
  console.table(await countsFor(null));

  console.log("\nAs the demo company:");
  console.table(await countsFor("demo"));

  console.log("\nAs a company that does not exist:");
  console.table(await countsFor("not-a-real-company"));

  console.log("\nCan the connector write a row for another company?");
  try {
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('app.tenant_id', 'demo', true)`;
      await tx`INSERT INTO sales.categories (org_id, name, default_margin_pct)
               VALUES ('someone-else', 'Smuggled', 10)`;
    });
    console.log("  PROBLEM: the insert succeeded. WITH CHECK is not doing its job.");
  } catch (error) {
    console.log(`  Refused, as it should be: ${(error as Error).message}`);
  }

  console.log("\nCan the connector change the schema?");
  try {
    await sql`CREATE TABLE sales.should_not_exist (id int)`;
    console.log("  PROBLEM: the connector role can create tables.");
  } catch (error) {
    console.log(`  Refused, as it should be: ${(error as Error).message}`);
  }

  console.log("\nCan the connector TRUNCATE (which ignores row-level security)?");
  try {
    await sql`TRUNCATE sales.order_items`;
    console.log("  PROBLEM: the connector role can TRUNCATE.");
  } catch (error) {
    console.log(`  Refused, as it should be: ${(error as Error).message}`);
  }
} finally {
  await sql.end();
}
