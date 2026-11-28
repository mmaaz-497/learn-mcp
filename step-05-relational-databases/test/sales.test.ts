import { neon } from "@neondatabase/serverless";
import { env, exports } from "cloudflare:workers";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { mcpHandler } from "../src/mcp";
import { resolveTenant, toAuthInfo } from "../src/tenant";

const PROTOCOL_VERSION = "2026-07-28";
const testEnv = env as unknown as { DB: D1Database; DATABASE_URL: string };
const db = testEnv.DB;

// The Neon tests need a real connection string in .dev.vars. Without one they
// skip, so the auth and schema tests still run (for example in CI).
const hasNeon = Boolean(testEnv.DATABASE_URL);
const neonIt = hasNeon ? it : it.skip;

// Two throwaway companies, so nothing here can touch the demo data or yours.
const ORG_A = "test-org-a";
const ORG_B = "test-org-b";
const adminA = { sub: "user-a", org_id: ORG_A };
const memberA = { sub: "user-a2", org_id: ORG_A };
const adminB = { sub: "user-b", org_id: ORG_B };

// ---------- helpers ----------

async function seedMember(orgId: string, userId: string, role: "admin" | "member") {
  const now = new Date().toISOString();
  await db
    .prepare(`INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(userId, `User ${userId}`, `${userId}@example.com`, now, now)
    .run();
  await db
    .prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`)
    .bind(orgId, `Company ${orgId}`, `slug-${orgId}`, now)
    .run();
  await db
    .prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM member WHERE organizationId = ? AND userId = ?)`,
    )
    .bind(crypto.randomUUID(), orgId, userId, role, now, orgId, userId)
    .run();
}

let nextId = 1;

/** Calls the MCP handler the way index.ts does once a token has been verified. */
async function rpcAs(user: { sub: string; org_id: string }, method: string, params: Record<string, unknown> = {}, name?: string) {
  const tenant = await resolveTenant(db, user);
  if (!tenant) throw new Error(`${user.sub} is not a member of ${user.org_id}`);
  const response = await mcpHandler.fetch(
    new Request("http://localhost:8787/mcp", {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": method,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    { authInfo: toAuthInfo(tenant, user, "test-token") },
  );
  expect(response.status).toBe(200);
  // `any` because this one helper reads several result shapes; each test checks
  // the fields it needs.
  return (await response.json()) as { result?: any; error?: { code: number; message: string } };
}

const callToolAs = (user: { sub: string; org_id: string }, tool: string, args: Record<string, unknown> = {}) =>
  rpcAs(user, "tools/call", { name: tool, arguments: args }, tool);

// ---------- test data in Neon ----------

async function seedSales(orgId: string, customer: string, city: string, product: string, price: number, quantity: number) {
  const sql = neon(testEnv.DATABASE_URL);
  await sql.transaction([
    sql`DELETE FROM sales.order_items WHERE org_id = ${orgId}`,
    sql`DELETE FROM sales.orders      WHERE org_id = ${orgId}`,
    sql`DELETE FROM sales.products    WHERE org_id = ${orgId}`,
    sql`DELETE FROM sales.categories  WHERE org_id = ${orgId}`,
    sql`DELETE FROM sales.customers   WHERE org_id = ${orgId}`,
  ]);
  await sql.transaction([
    sql`INSERT INTO sales.categories (org_id, category_id, name, default_margin_pct) VALUES (${orgId}, 1, 'Test Category', 10)`,
    sql`INSERT INTO sales.customers (org_id, customer_id, name, email, city)
        VALUES (${orgId}, 1, ${customer}, ${`${orgId}@example.com`}, ${city})`,
    sql`INSERT INTO sales.products (org_id, product_id, category_id, name, list_price)
        VALUES (${orgId}, 1, 1, ${product}, ${price})`,
    sql`INSERT INTO sales.orders (org_id, order_id, customer_id, order_ref, order_date)
        VALUES (${orgId}, 1, 1, ${`${orgId}-ORD-1`}, DATE '2026-06-15')`,
    sql`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
        VALUES (${orgId}, 1, 1, ${quantity}, ${price})`,
  ]);
}

beforeAll(async () => {
  await seedMember(ORG_A, "user-a", "admin");
  await seedMember(ORG_A, "user-a2", "member");
  await seedMember(ORG_B, "user-b", "admin");
  if (hasNeon) {
    await seedSales(ORG_A, "Alpha Foods", "Karachi", "Alpha Widget", 100, 2);
    await seedSales(ORG_B, "Beta Traders", "Lahore", "Beta Widget", 500, 3);
  }
});

afterAll(async () => {
  if (!hasNeon) return;
  const sql = neon(testEnv.DATABASE_URL);
  for (const orgId of [ORG_A, ORG_B]) {
    await sql.transaction([
      sql`DELETE FROM sales.order_items WHERE org_id = ${orgId}`,
      sql`DELETE FROM sales.orders      WHERE org_id = ${orgId}`,
      sql`DELETE FROM sales.products    WHERE org_id = ${orgId}`,
      sql`DELETE FROM sales.categories  WHERE org_id = ${orgId}`,
      sql`DELETE FROM sales.customers   WHERE org_id = ${orgId}`,
    ]);
  }
});

// ---------- tenant isolation: the point of the whole design ----------

describe("tenant isolation in the sales database", () => {
  neonIt("a company's questions only ever return its own rows", async () => {
    const aCustomers = await callToolAs(adminA, "answer_business_question", { question: "top_customers" });
    const aText = JSON.stringify(aCustomers.result.structuredContent);
    expect(aText).toContain("Alpha Foods");
    expect(aText).not.toContain("Beta Traders");

    const bProducts = await callToolAs(adminB, "answer_business_question", { question: "top_products" });
    const bText = JSON.stringify(bProducts.result.structuredContent);
    expect(bText).toContain("Beta Widget");
    expect(bText).not.toContain("Alpha Widget");
  });

  neonIt("revenue is counted per company, not across companies", async () => {
    const a = await callToolAs(adminA, "answer_business_question", { question: "average_order_value" });
    const b = await callToolAs(adminB, "answer_business_question", { question: "average_order_value" });
    // 2 x 100 for company A, 3 x 500 for company B. Neither sees the other.
    expect(Number(a.result.structuredContent.rows[0].average_order_value)).toBe(200);
    expect(Number(b.result.structuredContent.rows[0].average_order_value)).toBe(1500);
  });

  neonIt("the database itself refuses a row that points at another company", async () => {
    const sql = neon(testEnv.DATABASE_URL);
    // An order line in company A pointing at company B's product. The foreign
    // key includes org_id, so Postgres rejects it.
    await expect(
      sql`INSERT INTO sales.order_items (org_id, order_id, product_id, quantity, unit_price)
          VALUES (${ORG_A}, 1, 999, 1, 1)`,
    ).rejects.toThrow();
  });
});

// ---------- the tools ----------

describe("the sales tools", () => {
  neonIt("describe_schema returns the five tables with their keys", async () => {
    const result = await callToolAs(adminA, "describe_schema");
    const tables = result.result.structuredContent.tables as { table: string; primaryKey: string[] }[];
    expect(tables.map((t) => t.table).sort()).toEqual([
      "categories",
      "customers",
      "order_items",
      "orders",
      "products",
    ]);
    // Every primary key starts with the company.
    for (const table of tables) expect(table.primaryKey[0]).toBe("org_id");
  });

  neonIt("compare_designs shows the spreadsheet's duplicate cities", async () => {
    const result = await callToolAs(adminA, "compare_designs", { comparison: "customer_cities" });
    const { flat, normalized, finding } = result.result.structuredContent;
    // Karachi Foods has two cities in the spreadsheet, one in the tables.
    expect((flat as unknown[]).length).toBeGreaterThan(0);
    expect((normalized as { cities: number }[]).every((row) => Number(row.cities) === 1)).toBe(true);
    expect(finding).toContain("UNIQUE");
  });

  it("refuses a question that is not in the list", async () => {
    const result = await callToolAs(adminA, "answer_business_question", { question: "DROP TABLE sales.orders" });
    expect(result.result.isError).toBe(true);
  });

  it("a member cannot call the admin-only tool", async () => {
    const result = await callToolAs(memberA, "list_company_members");
    expect(result.result.isError).toBe(true);
    expect(result.result.content[0].text).toContain("Forbidden (403)");
  });
});

// ---------- auth is still in front of everything ----------

describe("OAuth protection", () => {
  it("/mcp without a token answers 401 with a challenge", async () => {
    const response = await exports.default.fetch(
      new Request("http://localhost:8787/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("a removed member is refused on the next request", async () => {
    expect(await resolveTenant(db, memberA)).not.toBeNull();
    await db.prepare("DELETE FROM member WHERE userId = ?").bind("user-a2").run();
    expect(await resolveTenant(db, memberA)).toBeNull();
  });
});
