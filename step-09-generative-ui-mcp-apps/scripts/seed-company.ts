/**
 * Copies the demo sales data into one of your own companies, so the account
 * you sign in with from Claude or ChatGPT actually sees something.
 *
 *   npm run seed:company -- <org-id>
 *   npm run seed:company -- <org-id> --prod
 *   npm run seed:company -- <org-id> --enterprise [--prod]
 *
 * --enterprise writes the company into the dedicated enterprise database
 * instead of the shared one (step 07). The demo data is still read from the
 * shared database. The same numbered migrations put a copy of the step 05
 * sample data (the 'demo' company and the staging spreadsheet) into every
 * database, so this also removes that copy from the enterprise database and
 * proves none is left: a dedicated database must hold its company's rows only.
 *
 * Find your company's id in the auth database (D1):
 *   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
 *
 * Note how this script works now that row-level security is on. It cannot read
 * the demo company and write your company in one transaction, because a
 * transaction belongs to exactly one company. So it reads under 'demo', then
 * writes under your company id, each in its own transaction.
 *
 * It connects as the CONNECTOR role, not the owner. Neon's `neondb_owner` has
 * the BYPASSRLS attribute, which beats `FORCE ROW LEVEL SECURITY`: as the
 * owner, `set_config('app.tenant_id', ...)` is ignored and every read returns
 * every company's rows. Running as the connector keeps this script inside the
 * same boundary the tools live in, and makes the two transactions mean what
 * they say.
 */
import postgres from "postgres";
import { connectorUrl, ownerUrl } from "./db-url.ts";
import { SHARED, tenantDatabase, withDatabase } from "./tenant-databases.ts";

const orgId = process.argv[2];
if (!orgId || orgId.startsWith("--")) {
  console.error("Usage: npm run seed:company -- <org-id> [--enterprise] [--prod]");
  process.exit(1);
}
if (orgId === "demo") {
  console.error("'demo' is the source company. Pass your own company's id.");
  process.exit(1);
}

const target = process.argv.includes("--enterprise") ? tenantDatabase("enterprise") : SHARED;
console.log(`Seeding ${orgId} into the ${target.label} database.`);

// Read from the shared database, write to the target. Both as the connector.
const source = postgres(connectorUrl(SHARED), { max: 1, onnotice: () => {} });
const sql = target === SHARED ? source : postgres(connectorUrl(target), { max: 1, onnotice: () => {} });

/** Runs `fn` in one transaction belonging to one company, exactly like the server does. */
async function asCompany<T>(id: string, fn: (tx: postgres.TransactionSql) => Promise<T>, db = sql): Promise<T> {
  return db.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${id}, true)`;
    return fn(tx);
  }) as Promise<T>;
}

// 1. Read the demo company.
const demo = await asCompany("demo", async (tx) => ({
  categories: await tx`SELECT category_id, name, default_margin_pct FROM sales.categories`,
  customers: await tx`SELECT customer_id, name, email, city FROM sales.customers`,
  products: await tx`SELECT product_id, category_id, name, list_price FROM sales.products`,
  orders: await tx`SELECT order_id, customer_id, order_ref, order_date FROM sales.orders`,
  items: await tx`SELECT order_id, product_id, quantity, unit_price FROM sales.order_items`,
}), source);

if (demo.customers.length === 0) {
  console.error("The demo company has no data. Run `npm run migrate` first.");
  process.exit(1);
}

// 2. Write your company, keeping the same ids so the relationships line up.
await asCompany(orgId, async (tx) => {
  // Clear this company only, children first because of the foreign keys.
  await tx`DELETE FROM sales.order_items`;
  await tx`DELETE FROM sales.orders`;
  await tx`DELETE FROM sales.products`;
  await tx`DELETE FROM sales.categories`;
  await tx`DELETE FROM sales.customers`;

  for (const c of demo.categories) {
    await tx`INSERT INTO sales.categories (org_id, category_id, name, default_margin_pct)
             VALUES (${orgId}, ${c.category_id}, ${c.name}, ${c.default_margin_pct})`;
  }
  for (const c of demo.customers) {
    await tx`INSERT INTO sales.customers (org_id, customer_id, name, email, city)
             VALUES (${orgId}, ${c.customer_id}, ${c.name}, ${c.email}, ${c.city})`;
  }
  for (const p of demo.products) {
    await tx`INSERT INTO sales.products (org_id, product_id, category_id, name, list_price)
             VALUES (${orgId}, ${p.product_id}, ${p.category_id}, ${p.name}, ${p.list_price})`;
  }
  for (const o of demo.orders) {
    await tx`INSERT INTO sales.orders (org_id, order_id, customer_id, order_ref, order_date)
             VALUES (${orgId}, ${o.order_id}, ${o.customer_id}, ${o.order_ref}, ${o.order_date})`;
  }
  for (const i of demo.items) {
    await tx`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
             VALUES (${orgId}, ${i.order_id}, ${i.product_id}, ${i.quantity}, ${i.unit_price})`;
  }
});

console.log(`Seeded company ${orgId}:`, {
  customers: demo.customers.length,
  categories: demo.categories.length,
  products: demo.products.length,
  orders: demo.orders.length,
  order_items: demo.items.length,
});

// 3. A dedicated database holds its own company only. Remove the sample copy
//    the migrations put there, then prove nothing of it is left.
if (target !== SHARED) {
  // The demo rows, as the connector under the 'demo' company, so row-level
  // security confines the delete to exactly those rows (book lesson 19.11:
  // offboarding deletes by company, then proves zero rows remain).
  await asCompany("demo", async (tx) => {
    await tx`DELETE FROM sales.order_items`;
    await tx`DELETE FROM sales.orders`;
    await tx`DELETE FROM sales.products`;
    await tx`DELETE FROM sales.categories`;
    await tx`DELETE FROM sales.customers`;
  });

  // The staging spreadsheet has no org_id, so no policy covers it and the
  // connector has no access to it. Only the owner can clear it, and only the
  // owner (which bypasses row-level security) can prove the counts are zero.
  const owner = postgres(withDatabase(ownerUrl(), target.database), { max: 1, onnotice: () => {} });
  try {
    await owner`DELETE FROM staging.flat_sales`;
    const [left] = await owner`
      SELECT (SELECT count(*) FROM sales.customers   WHERE org_id <> ${orgId})::int
           + (SELECT count(*) FROM sales.categories  WHERE org_id <> ${orgId})::int
           + (SELECT count(*) FROM sales.products    WHERE org_id <> ${orgId})::int
           + (SELECT count(*) FROM sales.orders      WHERE org_id <> ${orgId})::int
           + (SELECT count(*) FROM sales.order_items WHERE org_id <> ${orgId})::int
           + (SELECT count(*) FROM staging.flat_sales)::int AS other_rows`;
    if (left?.other_rows !== 0) {
      throw new Error(`The ${target.label} database still holds ${left?.other_rows} row(s) of another company.`);
    }
    console.log(`Checked as the owner: the ${target.label} database holds ${orgId}'s rows and nothing else.`);
  } finally {
    await owner.end();
  }
}

await sql.end();
if (sql !== source) await source.end();
