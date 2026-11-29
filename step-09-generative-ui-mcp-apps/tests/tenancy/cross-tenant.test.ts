import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { type Sql, forTenant, sqlFor } from "../../src/db";
import { testEmbedder, toVectorLiteral } from "../../src/embed";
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

/**
 * Step 08. The policy passages hold each company's own writing, and they are
 * reached by nearest-neighbour search rather than by a WHERE clause the caller
 * can see, so this is the test that search by meaning opened no new door.
 *
 * The questions are asked with the OTHER company's exact wording, which is the
 * hardest case: whatever vector that produces, its nearest passage in the whole
 * table is the other company's rule. The only thing keeping it out of the
 * answer is row-level security.
 */
const POLICIES = {
  "x-alpha": { document: "discounts", rule: "Alpha allows up to 11 percent off the list price." },
  "x-beacon": { document: "discounts", rule: "Beacon allows up to 29 percent off the list price." },
} as const;

async function seedPolicy(tenant: Tenant): Promise<void> {
  const p = POLICIES[tenant.orgId as keyof typeof POLICIES];
  // Embedded with the test embedder, the same one the tools use under vitest.
  const [vector] = await testEmbedder()([p.rule]);
  const sql = sqlFor(tenant);
  try {
    await forTenant(sql, tenant.orgId, async (tx) => {
      await tx`DELETE FROM sales.policy_documents WHERE document_id = ${p.document}`;
      await tx`INSERT INTO sales.policy_documents (org_id, document_id, title, updated_by)
               VALUES (${tenant.orgId}, ${p.document}, 'Discount approval', 'cross-tenant test')`;
      await tx`INSERT INTO sales.policy_passages (org_id, document_id, line, content, embedding)
               VALUES (${tenant.orgId}, ${p.document}, 1, ${p.rule},
                       ${toVectorLiteral(vector as number[])}::vector)`;
    });
  } finally {
    await sql.end();
  }
}

describe("search by meaning stays inside one company", () => {
  beforeAll(async () => {
    await seedPolicy(ALPHA);
    await seedPolicy(BEACON);
  });

  it("asking in the other company's own words returns your rule, never theirs", async () => {
    for (const [caller, own, other] of [
      [ALPHA, POLICIES["x-alpha"], POLICIES["x-beacon"]],
      [BEACON, POLICIES["x-beacon"], POLICIES["x-alpha"]],
    ] as const) {
      const result = await callTool(caller, "search_sales_policy", { question: other.rule });
      const passages = result.structuredContent.passages as { content: string }[];

      // First prove the search works at all for this caller, so a pass can
      // never come from a search that silently returned nothing.
      expect(result.structuredContent.abstained, `${caller.orgId} should find its own rule`).toBe(false);
      expect(passages.length).toBeGreaterThan(0);
      expect(passages.every((p) => p.content === own.rule)).toBe(true);

      // The other company's rule is a real row, and the nearest one in the
      // table to this question. It must appear nowhere in the reply.
      expect(passages.some((p) => p.content === other.rule)).toBe(false);
      expect(textOf(result)).not.toContain(other.rule);
    }
  });

  it("add_policy_document is admin-only, replaces a whole document, and refuses broken numbering", async () => {
    // A different document from the one the search test above relies on.
    const member = testTenant({ userId: "asha", orgId: "x-alpha", role: "member" });

    // Start from nothing stored, so rulesReplaced means what it says. Without
    // this the test passes on a fresh database and fails on the second run,
    // which is the worst way for a test to be wrong.
    const before = sqlFor(ALPHA);
    try {
      await forTenant(before, ALPHA.orgId, (tx) => tx`
        DELETE FROM sales.policy_documents WHERE org_id = ${ALPHA.orgId} AND document_id = 'returns'`);
    } finally {
      await before.end();
    }

    const first = "# Taking goods back\n\n1. Sealed goods come back within 14 days.\n2. Opened goods are not taken back.\n";

    const refused = await callTool(member, "add_policy_document", { document: "returns", text: first });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("only company admins");

    const stored = await callTool(ALPHA, "add_policy_document", { document: "returns", text: first });
    expect(stored.isError).toBeFalsy();
    expect(stored.structuredContent).toMatchObject({ document: "returns", rulesStored: 2, rulesReplaced: 0 });

    // Replacing with one rule must leave ONE rule, not three: the document is
    // replaced as a whole, so a dropped rule really is dropped.
    const replaced = await callTool(ALPHA, "add_policy_document", {
      document: "returns",
      text: "# Taking goods back\n\n1. Nothing is taken back once it leaves the shop.\n",
    });
    expect(replaced.structuredContent).toMatchObject({ rulesStored: 1, rulesReplaced: 2 });

    // The number IS the citation, so a gap in the numbering is refused rather
    // than stored as "rule 3" pointing at the second rule.
    const broken = await callTool(ALPHA, "add_policy_document", {
      document: "returns",
      text: "# Taking goods back\n\n1. First rule.\n3. Third rule.\n",
    });
    expect(broken.isError).toBe(true);
    expect(textOf(broken)).toContain("numbered 1, 2, 3");

    // And the refused document changed nothing. This reads the rows rather
    // than searching for them on purpose: under vitest the embedder is the
    // deterministic one, whose similarities are lexical, so a search here
    // would be testing the threshold rather than the replacement.
    const stored2 = sqlFor(ALPHA);
    try {
      const rows = await forTenant(stored2, ALPHA.orgId, (tx) => tx`
        SELECT line, content FROM sales.policy_passages
        WHERE org_id = ${ALPHA.orgId} AND document_id = 'returns' ORDER BY line`);
      expect(rows.map((row) => row.content)).toEqual(["Nothing is taken back once it leaves the shop."]);
    } finally {
      await stored2.end();
    }
  });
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

  it("no company data is readable by URI: the only resources are widget code, the same for every company", async () => {
    // Every answer this server gives comes from a tool, which always runs
    // inside the caller's company. A resource or prompt is addressed by a URI
    // or a name, which a model can guess, so none may hold company data.
    // Step 09 adds the ui:// widgets: code only, the data arrives in the tool
    // result. So the rule is now "widgets only, and identical for everyone".
    const listed = async (tenant: Tenant) =>
      ((await callMethod(tenant, "resources/list")).resources ?? []) as { uri: string; mimeType: string }[];
    const alpha = await listed(ALPHA);
    expect(alpha.length).toBeGreaterThan(0);
    for (const resource of alpha) {
      expect(resource.uri).toMatch(/^ui:\/\//);
      expect(resource.mimeType).toBe("text/html;profile=mcp-app");
      const read = async (tenant: Tenant) =>
        JSON.stringify(await callMethod(tenant, "resources/read", { uri: resource.uri }));
      expect(await read(ALPHA), resource.uri).toBe(await read(BEACON));
    }
    expect(await listed(BEACON)).toEqual(alpha);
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

/**
 * Step 09. The widgets add one new tool that returns data, open_order_form,
 * and three ui:// resources. Two checks, kept deliberately few:
 * the wiring a host relies on, and that the form only ever lists the caller's
 * own customers and products.
 */
describe("widgets (step 09)", () => {
  it("each widget tool points at a ui:// resource that serves MCP Apps HTML", async () => {
    const { tools } = (await callMethod(ALPHA, "tools/list")) as {
      tools: { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
    };
    for (const name of ["list_orders", "get_sales_summary", "open_order_form"]) {
      const uri = tools.find((t) => t.name === name)?._meta?.ui?.resourceUri;
      expect(uri, `${name} has a widget`).toMatch(/^ui:\/\//);

      const { contents } = (await callMethod(ALPHA, "resources/read", { uri })) as {
        contents: { mimeType: string; text: string }[];
      };
      // This MIME type is what makes a host render the HTML instead of showing it.
      expect(contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
      expect(contents[0]?.text).toContain("<script");
    }
  });

  it("the order form lists only the caller's own customers and products", async () => {
    for (const [caller, other] of [
      [ALPHA, BEACON],
      [BEACON, ALPHA],
    ] as const) {
      const mine = FIXTURES[caller.orgId as keyof typeof FIXTURES];
      const theirs = FIXTURES[other.orgId as keyof typeof FIXTURES];
      const result = await callTool(caller, "open_order_form");
      const form = result.structuredContent as {
        customers: { name: string }[];
        products: { name: string }[];
      };
      // First prove it sees its own data, so the "not theirs" check means something.
      expect(form.customers.map((c) => c.name)).toContain(mine.customer);
      expect(form.products.map((p) => p.name)).toContain(mine.product);
      expect(JSON.stringify(result)).not.toContain(theirs.customer);
      expect(JSON.stringify(result)).not.toContain(theirs.product);
    }
  });
});
