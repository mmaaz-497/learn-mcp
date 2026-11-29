import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type Sql, forTenant, sqlFor } from "../../src/db";
import type { Tenant } from "../../src/tenant";
import { callMethod, callTool, testTenant, textOf } from "./mcp-call";

/**
 * THE CROSS-TENANT SUITE.
 *
 * Two companies on the two isolation tiers this server supports:
 *
 *   Alpha  shared tier       -> the shared database, kept apart by row-level security
 *   Beacon enterprise tier   -> its own database (the HYPERDRIVE_ENTERPRISE binding)
 *
 * Every test acts as one of them and tries to reach the other's data through
 * the real tools, and passes only if the attempt FAILS. A test that starts
 * passing for the wrong reason is worse than no test, so each one first proves
 * the caller can see its own data.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const now = new Date().toISOString();

// Alpha: shared tier, no row in the tenant catalog (the default).
const ALPHA = testTenant({ userId: "asha", orgId: "x-alpha" });
// Beacon: enterprise tier, routed to its own database by its catalog row.
const BEACON = testTenant({
  userId: "enzo",
  orgId: "x-beacon",
  tier: "enterprise",
  dbBinding: "HYPERDRIVE_ENTERPRISE",
});

const FIXTURES = {
  "x-alpha": { customer: "Alpha Traders", product: "Alpha Label Roll", price: 100, orderRef: "ALPHA-ORD-1", id: 9710 },
  "x-beacon": { customer: "Beacon Retail", product: "Beacon Shelf Tag", price: 500, orderRef: "BEACON-ORD-1", id: 9720 },
} as const;

/** One customer, product and order for a company, written as that company. */
async function seed(tenant: Tenant): Promise<void> {
  const f = FIXTURES[tenant.orgId as keyof typeof FIXTURES];
  const sql = sqlFor(tenant);
  try {
    // Everything here goes through forTenant, so row-level security applies to
    // the fixtures too: these writes are themselves a small proof that a
    // company may create its own rows.
    await forTenant(sql, tenant.orgId, async (tx) => {
      await tx`DELETE FROM sales.order_items WHERE order_id = ${f.id}`;
      await tx`DELETE FROM sales.orders      WHERE order_id = ${f.id}`;
      await tx`DELETE FROM sales.products    WHERE product_id = ${f.id}`;
      await tx`DELETE FROM sales.categories  WHERE category_id = ${f.id}`;
      await tx`DELETE FROM sales.customers   WHERE customer_id = ${f.id}`;
      await tx`INSERT INTO sales.categories (org_id, category_id, name, default_margin_pct)
               VALUES (${tenant.orgId}, ${f.id}, ${`${f.customer} Category`}, 10)`;
      await tx`INSERT INTO sales.customers (org_id, customer_id, name, email, city)
               VALUES (${tenant.orgId}, ${f.id}, ${f.customer}, ${`${f.id}@example.test`}, 'Karachi')`;
      await tx`INSERT INTO sales.products (org_id, product_id, category_id, name, list_price)
               VALUES (${tenant.orgId}, ${f.id}, ${f.id}, ${f.product}, ${f.price})`;
      await tx`INSERT INTO sales.orders (org_id, order_id, customer_id, order_ref, order_date)
               VALUES (${tenant.orgId}, ${f.id}, ${f.id}, ${f.orderRef}, DATE '2026-06-15')`;
      await tx`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
               VALUES (${tenant.orgId}, ${f.id}, ${f.id}, 2, ${f.price})`;
    });
  } finally {
    await sql.end();
  }
}

beforeAll(async () => {
  for (const [orgId, userId, name] of [
    ["x-alpha", "asha", "Alpha Distributors"],
    ["x-beacon", "enzo", "Beacon Retail Group"],
  ] as const) {
    await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(orgId, name, orgId, now).run();
    await db
      .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
      .bind(userId, userId, `${userId}@example.test`, now, now)
      .run();
    await db
      .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`)
      .bind(`${orgId}-${userId}`, orgId, userId, now)
      .run();
  }
  // Only Beacon is in the catalog; a company with no row is on the shared tier.
  await db
    .prepare(`INSERT INTO tenant (org_id, tier, db_binding) VALUES ('x-beacon', 'enterprise', 'HYPERDRIVE_ENTERPRISE')`)
    .run();

  await seed(ALPHA);
  await seed(BEACON);
});

describe("the tools, across the two tiers", () => {
  it("each company sees its own orders and totals, and none of the other's", async () => {
    for (const [caller, own, other] of [
      [ALPHA, FIXTURES["x-alpha"], FIXTURES["x-beacon"]],
      [BEACON, FIXTURES["x-beacon"], FIXTURES["x-alpha"]],
    ] as const) {
      const orders = await callTool(caller, "list_orders", { customer: own.customer });
      expect(orders.isError, `${caller.orgId} should see its own orders`).toBeFalsy();
      const ownOrders = orders.structuredContent.orders as { customer: string }[];
      expect(ownOrders.length).toBeGreaterThan(0);
      expect(ownOrders.every((o) => o.customer === own.customer)).toBe(true);

      // The other company's customer, product and order reference are real
      // values, just not here. Each must come back as "nothing matches".
      for (const filter of [{ customer: other.customer }, { product: other.product }]) {
        const refused = await callTool(caller, "list_orders", filter);
        expect(refused.isError, `${caller.orgId} must not see ${JSON.stringify(filter)}`).toBe(true);
        expect(textOf(refused)).toContain("No orders match");
      }

      const summary = await callTool(caller, "get_sales_summary", { by: "customer" });
      const names = (summary.structuredContent.rows as { group_key: string }[]).map((r) => r.group_key);
      expect(names).toContain(own.customer);
      expect(names).not.toContain(other.customer);
    }
  });

  it("writing an order for the other company's customer fails exactly like a customer who does not exist", async () => {
    const other = FIXTURES["x-beacon"];
    const real = await callTool(ALPHA, "create_order", {
      customer: other.customer,
      orderDate: "2026-07-01",
      lines: [{ product: FIXTURES["x-alpha"].product, quantity: 1 }],
    });
    const invented = await callTool(ALPHA, "create_order", {
      customer: "Nobody At All Ltd",
      orderDate: "2026-07-01",
      lines: [{ product: FIXTURES["x-alpha"].product, quantity: 1 }],
    });
    expect(real.isError).toBe(true);
    expect(invented.isError).toBe(true);
    // Identical but for the name the caller typed: a different message would
    // answer a question the caller is not allowed to ask, namely whether that
    // customer exists in some other company.
    expect(textOf(real).replace(other.customer, "<name>")).toBe(textOf(invented).replace("Nobody At All Ltd", "<name>"));
  });

  it("no tool can be pointed at another company by an argument", async () => {
    // The company comes from the token only. An extra org_id is not in any
    // input schema, so it cannot reach a handler; the answer is unchanged.
    const normal = await callTool(ALPHA, "list_orders", {});
    const injected = await callTool(ALPHA, "list_orders", { org_id: "x-beacon", orgId: "x-beacon" });
    expect(injected.structuredContent?.orders ?? injected.isError).toEqual(normal.structuredContent?.orders ?? normal.isError);

    const companies = await callTool(ALPHA, "list_my_companies");
    const listed = companies.structuredContent.companies as { name: string }[];
    expect(listed.map((c) => c.name)).toEqual(["Alpha Distributors"]);
    // Even the company's own id is never handed to the model.
    expect(JSON.stringify(companies)).not.toContain("x-alpha");
  });

  it("nothing is readable by URI: there are no resources and no prompts to ask for", async () => {
    // Every answer this server gives comes from a tool, which always runs
    // inside the caller's company. A resource or prompt is addressed by a URI
    // or a name, which a model can guess, so this server registers none.
    expect((await callMethod(ALPHA, "resources/list")).resources ?? []).toEqual([]);
    expect((await callMethod(ALPHA, "prompts/list")).prompts ?? []).toEqual([]);
  });
});

describe("the databases themselves", () => {
  /** Runs raw SQL against one tier's database, as the connector role. */
  async function onDatabase<T>(tenant: Tenant, work: (sql: Sql) => Promise<T>): Promise<T> {
    const sql = sqlFor(tenant);
    try {
      return await work(sql);
    } finally {
      await sql.end();
    }
  }

  it("a query with its company filter removed still returns only the caller's rows", async () => {
    // Exactly the bug row-level security exists for: the SELECT has no
    // org_id condition at all.
    const rows = await onDatabase(ALPHA, (sql) =>
      forTenant(sql, ALPHA.orgId, (tx) => tx`SELECT org_id FROM sales.orders`),
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.org_id === ALPHA.orgId)).toBe(true);

    // And with no company set at all, the same query sees nothing: the
    // design fails closed rather than falling back to everything.
    const unscoped = await onDatabase(ALPHA, (sql) => sql`SELECT count(*)::int AS n FROM sales.orders`);
    expect(unscoped[0]?.n).toBe(0);
  });

  it("the dedicated database is a different database, and neither company's rows are in the other's", async () => {
    // Beacon's company id set against the SHARED database: its rows are not
    // there to be found, whatever the policy allows.
    const inShared = await onDatabase(ALPHA, (sql) =>
      forTenant(sql, BEACON.orgId, (tx) => tx`SELECT count(*)::int AS n FROM sales.orders`),
    );
    expect(inShared[0]?.n).toBe(0);

    // And Alpha's id set against the DEDICATED database finds nothing either,
    // so the enterprise database cannot serve a shared-tier company by
    // accident.
    const inDedicated = await onDatabase(BEACON, (sql) =>
      forTenant(sql, ALPHA.orgId, (tx) => tx`SELECT count(*)::int AS n FROM sales.orders`),
    );
    expect(inDedicated[0]?.n).toBe(0);

    // The dedicated database really is a different database, not the shared
    // one under another name.
    const whichDatabase = (tenant: Tenant) =>
      onDatabase(tenant, async (sql) => {
        const rows = (await sql`SELECT current_database() AS db`) as unknown as { db: string }[];
        return rows[0]?.db;
      });
    const dedicated = await whichDatabase(BEACON);
    const shared = await whichDatabase(ALPHA);
    expect(dedicated).toBe("stockroom_enterprise");
    expect(dedicated).not.toBe(shared);
  });

  it("a company cannot write a row that belongs to another, on either tier", async () => {
    for (const [caller, victim] of [
      [ALPHA, BEACON],
      [BEACON, ALPHA],
    ] as const) {
      const attempt = onDatabase(caller, (sql) =>
        forTenant(sql, caller.orgId, (tx) => tx`
          INSERT INTO sales.customers (org_id, customer_id, name, email, city)
          VALUES (${victim.orgId}, 9799, 'Planted', 'planted@example.test', 'Nowhere')`),
      );
      // WITH CHECK on the policy refuses the row, so a company cannot create
      // data in another company's name.
      await expect(attempt, `${caller.orgId} writing as ${victim.orgId}`).rejects.toThrow(/row-level security/i);
    }
  });
});
