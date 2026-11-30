import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RLS_TABLES, TABLES, asCompany, clearCompany, connector, hasDb, owner, seedCompany } from "./helpers";

/**
 * THE DATA MATRIX (book lesson 19.12).
 *
 * One company acts against every table and every route, and must find nothing
 * belonging to the other. A single leak anywhere fails the step.
 *
 * Everything here runs as the connector role, the same least-privilege role
 * the Worker uses through Hyperdrive, inside the same forTenant transaction.
 */

const dbIt = hasDb ? it : it.skip;

const ORG_A = "matrix-org-a";
const ORG_B = "matrix-org-b";

const FIXTURES = {
  [ORG_A]: { customer: "Alpha Foods", email: "alpha@example.com", city: "Karachi", product: "Alpha Widget", price: 100, qty: 2 },
  [ORG_B]: { customer: "Beta Traders", email: "beta@example.com", city: "Lahore", product: "Beta Gadget", price: 500, qty: 3 },
};

beforeAll(async () => {
  if (!hasDb) return;
  await seedCompany(ORG_A, FIXTURES[ORG_A]);
  await seedCompany(ORG_B, FIXTURES[ORG_B]);
});

afterAll(async () => {
  if (!hasDb) return;
  await clearCompany(ORG_A);
  await clearCompany(ORG_B);
});

// ---------------------------------------------------------------------------
// Every table, read from the other company
// ---------------------------------------------------------------------------

describe("every table, from the other company", () => {
  for (const table of TABLES) {
    dbIt(`sales.${table}: company A sees its own rows and none of company B's`, async () => {
      const rows = (await asCompany(ORG_A, (tx) =>
        tx.unsafe(`SELECT org_id FROM sales.${table}`),
      )) as unknown as { org_id: string }[];
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((row) => row.org_id === ORG_A)).toBe(true);
    });
  }

  dbIt("a query with no company set returns nothing, from every table", async () => {
    // Failing closed: current_setting('app.tenant_id', true) is NULL, and
    // org_id = NULL is never true.
    const sql = connector();
    try {
      for (const table of TABLES) {
        const rows = await sql.unsafe(`SELECT count(*)::int AS n FROM sales.${table}`);
        expect(rows[0]?.n, `sales.${table} with no company set`).toBe(0);
      }
    } finally {
      await sql.end();
    }
  });

  dbIt("a company that does not exist sees nothing", async () => {
    const rows = await asCompany("no-such-company", (tx) => tx`SELECT org_id FROM sales.orders`);
    expect(rows.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Writes aimed at the other company
// ---------------------------------------------------------------------------

describe("writes aimed at the other company", () => {
  dbIt("company A cannot insert a row owned by company B, in any table", async () => {
    const attempts: Record<string, () => Promise<unknown>> = {
      customers: () =>
        asCompany(ORG_A, (tx) => tx`INSERT INTO sales.customers (org_id, name, email, city)
                                    VALUES (${ORG_B}, 'Smuggled', 'smuggled@example.com', 'Nowhere')`),
      categories: () =>
        asCompany(ORG_A, (tx) => tx`INSERT INTO sales.categories (org_id, name, default_margin_pct)
                                    VALUES (${ORG_B}, 'Smuggled', 10)`),
      products: () =>
        asCompany(ORG_A, (tx) => tx`INSERT INTO sales.products (org_id, category_id, name, list_price)
                                    VALUES (${ORG_B}, 9001, 'Smuggled', 1)`),
      orders: () =>
        asCompany(ORG_A, (tx) => tx`INSERT INTO sales.orders (org_id, customer_id, order_ref, order_date)
                                    VALUES (${ORG_B}, 9001, 'SMUGGLED', DATE '2026-07-01')`),
      order_items: () =>
        asCompany(ORG_A, (tx) => tx`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
                                    VALUES (${ORG_B}, 9001, 9001, 1, 1)`),
    };
    for (const [table, attempt] of Object.entries(attempts)) {
      await expect(attempt(), `insert into sales.${table} for another company`).rejects.toThrow();
    }
  });

  dbIt("company A cannot update or delete company B's rows", async () => {
    const updated = (await asCompany(
      ORG_A,
      (tx) => tx`UPDATE sales.customers SET city = 'Hijacked' WHERE org_id = ${ORG_B} RETURNING customer_id`,
    )) as readonly unknown[];
    expect(updated.length).toBe(0);

    const deleted = (await asCompany(
      ORG_A,
      (tx) => tx`DELETE FROM sales.orders WHERE org_id = ${ORG_B} RETURNING order_id`,
    )) as readonly unknown[];
    expect(deleted.length).toBe(0);

    const stillThere = (await asCompany(ORG_B, (tx) => tx`SELECT city FROM sales.customers`)) as unknown as {
      city: string;
    }[];
    expect(stillThere[0]?.city).toBe(FIXTURES[ORG_B].city);
  });

  dbIt("company A cannot move its own row to company B", async () => {
    // WITH CHECK, not USING: the row is visible, but the new value is refused.
    await expect(
      asCompany(ORG_A, (tx) => tx`UPDATE sales.customers SET org_id = ${ORG_B}`),
    ).rejects.toThrow(/row-level security/i);
  });
});

// ---------------------------------------------------------------------------
// The gaps row-level security does not cover (book lesson 19.10)
// ---------------------------------------------------------------------------

describe("the gaps around row-level security", () => {
  dbIt("every business table has row-level security ENABLED and FORCED", async () => {
    const sql = owner();
    try {
      const rows = (await sql`
        SELECT relname, relrowsecurity, relforcerowsecurity
        FROM pg_class
        WHERE relnamespace = 'sales'::regnamespace AND relkind = 'r'
        ORDER BY relname`) as unknown as {
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }[];
      expect(rows.map((row) => row.relname).sort()).toEqual([...RLS_TABLES].sort());
      for (const row of rows) {
        expect(row.relrowsecurity, `${row.relname} ENABLE ROW LEVEL SECURITY`).toBe(true);
        // Without FORCE, the table's owner skips every policy, and the owner
        // is exactly the role that runs migrations and seeds.
        expect(row.relforcerowsecurity, `${row.relname} FORCE ROW LEVEL SECURITY`).toBe(true);
      }
    } finally {
      await sql.end();
    }
  });

  dbIt("every table has a policy with both USING and WITH CHECK", async () => {
    const sql = owner();
    try {
      const policies = (await sql`
        SELECT tablename, policyname, qual, with_check
        FROM pg_policies WHERE schemaname = 'sales'`) as unknown as {
        tablename: string;
        qual: string | null;
        with_check: string | null;
      }[];
      expect(policies.map((p) => p.tablename).sort()).toEqual([...RLS_TABLES].sort());
      for (const policy of policies) {
        expect(policy.qual, `${policy.tablename} USING`).toContain("current_tenant");
        expect(policy.with_check, `${policy.tablename} WITH CHECK`).toContain("current_tenant");
      }
    } finally {
      await sql.end();
    }
  });

  dbIt("there is no SECURITY DEFINER function and no view that skips the policies", async () => {
    const sql = owner();
    try {
      const definers = await sql`SELECT proname FROM pg_proc
                                 WHERE pronamespace = 'sales'::regnamespace AND prosecdef`;
      expect(definers.map((row) => row.proname)).toEqual([]);

      const views = (await sql`SELECT relname, reloptions FROM pg_class
                               WHERE relnamespace = 'sales'::regnamespace AND relkind IN ('v', 'm')`) as unknown as {
        relname: string;
        reloptions: string[] | null;
      }[];
      // A view runs as its owner unless it is security_invoker, and a
      // materialized view cannot be made safe at all.
      for (const view of views) {
        expect(view.reloptions ?? [], `${view.relname} must be security_invoker`).toContain("security_invoker=true");
      }
    } finally {
      await sql.end();
    }
  });

  dbIt("the connector role has neither SUPERUSER nor BYPASSRLS", async () => {
    const sql = owner();
    try {
      const [role] = await sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'stockroom_connector'`;
      expect(role?.rolsuper).toBe(false);
      expect(role?.rolbypassrls).toBe(false);
    } finally {
      await sql.end();
    }
  });

  dbIt("the connector role cannot change the schema or TRUNCATE", async () => {
    const sql = connector();
    try {
      await expect(sql`CREATE TABLE sales.should_not_exist (id int)`).rejects.toThrow();
      // TRUNCATE ignores row-level security entirely, so the right is withheld.
      await expect(sql`TRUNCATE sales.order_items`).rejects.toThrow();
      await expect(sql`ALTER TABLE sales.orders DISABLE ROW LEVEL SECURITY`).rejects.toThrow();
    } finally {
      await sql.end();
    }
  });

  dbIt("the connector role cannot read the staging schema, which has no org_id", async () => {
    const sql = connector();
    try {
      await expect(sql`SELECT count(*) FROM staging.flat_sales`).rejects.toThrow();
    } finally {
      await sql.end();
    }
  });
});
