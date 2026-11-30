import { readFileSync } from "node:fs";
import postgres from "postgres";

/**
 * Shared setup for the database tests.
 *
 * These run in Node, against the real Neon dev branch, using the two roles the
 * design defines:
 *
 *   connector()  what the Worker uses, through Hyperdrive in production. It
 *                has no BYPASSRLS, so every policy applies to it.
 *   owner()      only for the fixtures and for planting the deliberate bugs.
 *                The Worker never has this connection string.
 */

function fromDevVars(name: string): string {
  if (process.env[name]) return process.env[name] as string;
  try {
    const devVars = readFileSync("./.dev.vars", "utf8");
    for (const line of devVars.split("\n")) {
      const match = new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`).exec(line);
      if (match?.[1]) return match[1].replace(/^["']|["']$/g, "");
    }
  } catch {
    // .dev.vars is optional.
  }
  return "";
}

const CONNECTOR_URL = fromDevVars("WRANGLER_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
const OWNER_URL = fromDevVars("DATABASE_URL");

/** Without a database the suite skips rather than failing for the wrong reason. */
export const hasDb = Boolean(CONNECTOR_URL && OWNER_URL);

export const connector = () => postgres(CONNECTOR_URL, { max: 1, onnotice: () => {} });
export const owner = () => postgres(OWNER_URL, { max: 1, onnotice: () => {} });

export type Tx = postgres.TransactionSql<Record<string, never>>;

/**
 * The same thing src/db.ts does: one transaction, with the company set for
 * that transaction only. The tests go through this so they exercise the real
 * mechanism rather than a shortcut.
 */
export function forTenant<T>(sql: postgres.Sql, orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    return work(tx as Tx);
  }) as Promise<T>;
}

/** Runs one transaction as one company on a fresh connector connection. */
export async function asCompany<T>(orgId: string, work: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = connector();
  try {
    return await forTenant(sql, orgId, work);
  } finally {
    await sql.end();
  }
}

/** The business tables the fixtures fill, used by the row-by-row checks. */
export const TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

/**
 * Every table in the sales schema that must be guarded by a policy. The schema
 * checks compare against this exact list, so a new table added without row-level
 * security fails the suite instead of quietly going unprotected.
 * company_settings (step 07), the two policy tables (step 08) and
 * company_playbook (step 10) are not in TABLES, which the fixtures seed with
 * sales data, but they must be guarded just the same: policy_passages and
 * company_playbook hold the company's own writing.
 */
export const RLS_TABLES = [
  ...TABLES,
  "company_settings",
  "policy_documents",
  "policy_passages",
  "company_playbook",
  // Step 12: the import tracking tables.
  "imports",
  "import_batches",
  "import_rows",
  // Step 13: the year-end reports the Workflow builds.
  "reports",
] as const;

export interface Fixture {
  customer: string;
  email: string;
  city: string;
  product: string;
  price: number;
  qty: number;
}

/**
 * Creates one company's rows as that company, through the connector role.
 * A tenant can set up its own data; no owner connection is needed, which is
 * itself a small proof that the policies allow the right writes.
 */
export async function seedCompany(orgId: string, f: Fixture, id = 9001): Promise<void> {
  await asCompany(orgId, async (tx) => {
    await tx`DELETE FROM sales.order_items`;
    await tx`DELETE FROM sales.orders`;
    await tx`DELETE FROM sales.products`;
    await tx`DELETE FROM sales.categories`;
    await tx`DELETE FROM sales.customers`;
    await tx`INSERT INTO sales.categories (org_id, category_id, name, default_margin_pct)
             VALUES (${orgId}, ${id}, ${`${f.customer} Category`}, 10)`;
    await tx`INSERT INTO sales.customers (org_id, customer_id, name, email, city)
             VALUES (${orgId}, ${id}, ${f.customer}, ${f.email}, ${f.city})`;
    await tx`INSERT INTO sales.products (org_id, product_id, category_id, name, list_price)
             VALUES (${orgId}, ${id}, ${id}, ${f.product}, ${f.price})`;
    await tx`INSERT INTO sales.orders (org_id, order_id, customer_id, order_ref, order_date)
             VALUES (${orgId}, ${id}, ${id}, ${`${orgId}-ORD-1`}, DATE '2026-06-15')`;
    await tx`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
             VALUES (${orgId}, ${id}, ${id}, ${f.qty}, ${f.price})`;
  });
}

export async function clearCompany(orgId: string): Promise<void> {
  await asCompany(orgId, async (tx) => {
    await tx`DELETE FROM sales.order_items`;
    await tx`DELETE FROM sales.orders`;
    await tx`DELETE FROM sales.products`;
    await tx`DELETE FROM sales.categories`;
    await tx`DELETE FROM sales.customers`;
  });
}
