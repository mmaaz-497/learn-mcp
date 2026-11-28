/**
 * Copies the demo sales data into one of your own companies, so the account
 * you sign in with from Claude or ChatGPT actually sees something.
 *
 *   npm run seed:company -- <org-id>
 *   npm run seed:company -- <org-id> --prod
 *
 * Find your company's id in the auth database (D1):
 *   npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"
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
import { connectorUrl } from "./db-url.ts";

const orgId = process.argv[2];
if (!orgId || orgId.startsWith("--")) {
  console.error("Usage: npm run seed:company -- <org-id> [--prod]");
  process.exit(1);
}
if (orgId === "demo") {
  console.error("'demo' is the source company. Pass your own company's id.");
  process.exit(1);
}

const sql = postgres(connectorUrl(), { max: 1, onnotice: () => {} });

/** Runs `fn` in one transaction belonging to one company, exactly like the server does. */
async function asCompany<T>(id: string, fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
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
}));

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
await sql.end();
