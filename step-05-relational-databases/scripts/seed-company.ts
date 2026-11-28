/**
 * Copies the demo sales data into one of your own companies, so the account
 * you sign in with from Claude or ChatGPT actually sees something.
 *
 *   npm run seed:company -- <org-id>
 *
 * Find your company's id in the auth database (D1):
 *
 *   npx wrangler d1 execute learn-mcp-auth --remote --command "SELECT id, name FROM organization"
 *
 * Running it twice is safe: it clears that company's rows first, then copies
 * the demo rows again. It never touches any other company.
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

const orgId = process.argv[2];
if (!orgId) {
  console.error("Usage: npm run seed:company -- <org-id>");
  process.exit(1);
}
if (orgId === "demo") {
  console.error("'demo' is the source company. Pass your own company's id.");
  process.exit(1);
}

const sql = neon(databaseUrl());

// Clear this company only, children first because of the foreign keys.
await sql.transaction([
  sql`DELETE FROM sales.order_items WHERE org_id = ${orgId}`,
  sql`DELETE FROM sales.orders      WHERE org_id = ${orgId}`,
  sql`DELETE FROM sales.products    WHERE org_id = ${orgId}`,
  sql`DELETE FROM sales.categories  WHERE org_id = ${orgId}`,
  sql`DELETE FROM sales.customers   WHERE org_id = ${orgId}`,
]);

// Copy the demo rows, keeping the same ids so the relationships still line up.
await sql.transaction([
  sql`INSERT INTO sales.categories (org_id, category_id, name, default_margin_pct)
      SELECT ${orgId}, category_id, name, default_margin_pct FROM sales.categories WHERE org_id = 'demo'`,
  sql`INSERT INTO sales.customers (org_id, customer_id, name, email, city)
      SELECT ${orgId}, customer_id, name, email, city FROM sales.customers WHERE org_id = 'demo'`,
  sql`INSERT INTO sales.products (org_id, product_id, category_id, name, list_price)
      SELECT ${orgId}, product_id, category_id, name, list_price FROM sales.products WHERE org_id = 'demo'`,
  sql`INSERT INTO sales.orders (org_id, order_id, customer_id, order_ref, order_date)
      SELECT ${orgId}, order_id, customer_id, order_ref, order_date FROM sales.orders WHERE org_id = 'demo'`,
  sql`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
      SELECT ${orgId}, order_id, product_id, quantity, unit_price FROM sales.order_items WHERE org_id = 'demo'`,
]);

const [counts] = await sql`
  SELECT (SELECT count(*) FROM sales.customers   WHERE org_id = ${orgId}) AS customers,
         (SELECT count(*) FROM sales.products    WHERE org_id = ${orgId}) AS products,
         (SELECT count(*) FROM sales.orders      WHERE org_id = ${orgId}) AS orders,
         (SELECT count(*) FROM sales.order_items WHERE org_id = ${orgId}) AS order_items`;

console.log(`Seeded company ${orgId}:`, counts);
