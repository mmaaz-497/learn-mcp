import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Tx, forTenant, sqlFor } from "../../src/db";
import { processImportMessage } from "../../src/import-consumer";
import { type ImportRow, createImport, importStatus, parseCsv } from "../../src/imports";
import type { Tenant } from "../../src/tenant";
import { callTool, testTenant, textOf } from "./mcp-call";

/*
 * Step 12. Three tests for the order import, on the consumer itself.
 *
 * The tests call processImportMessage directly with the messages
 * createImport built, instead of going through a real queue: that way each
 * test decides exactly when a batch is delivered, and can deliver one twice.
 * Every id is fresh, so a run never meets an earlier run's rows.
 */

const db = (env as unknown as { DB: D1Database }).DB;
const now = new Date().toISOString();
const run = crypto.randomUUID().slice(0, 8);

const TENANT = testTenant({ userId: `imp-user-${run}`, orgId: `imp-org-${run}` });
const OTHER = testTenant({ userId: `imp-other-${run}`, orgId: `imp-other-org-${run}` });
const CUSTOMER = "Import Test Traders";
const PRODUCT = "Import Test Widget";

async function addMember(tenant: Tenant) {
  await db.prepare(`INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(tenant.orgId, tenant.orgId, tenant.orgId, now).run();
  await db
    .prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 0, ?, ?)`)
    .bind(tenant.userId, tenant.userId, `${tenant.userId}@example.test`, now, now)
    .run();
  await db
    .prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(`${tenant.orgId}-${tenant.userId}`, tenant.orgId, tenant.userId, now)
    .run();
}

/** Runs one query as the test company, through row-level security. */
async function asTenant<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = sqlFor(TENANT);
  try {
    return await forTenant(sql, TENANT.orgId, work);
  } finally {
    await sql.end();
  }
}

async function startImport(rows: ImportRow[], batchRows?: number) {
  const sql = sqlFor(TENANT);
  try {
    return await createImport(sql, TENANT, rows, batchRows);
  } finally {
    await sql.end();
  }
}

async function ordersWithRef(ref: string): Promise<number> {
  const rows = await asTenant((tx) => tx`SELECT 1 FROM sales.orders WHERE org_id = ${TENANT.orgId} AND order_ref = ${ref}`);
  return rows.length;
}

const csvRows = (text: string): ImportRow[] => {
  const parsed = parseCsv(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.rows;
};

beforeAll(async () => {
  await addMember(TENANT);
  await addMember(OTHER);
  await asTenant(async (tx) => {
    const [category] = await tx`
      INSERT INTO sales.categories (org_id, name, default_margin_pct)
      VALUES (${TENANT.orgId}, 'Import Test Category', 10) RETURNING category_id`;
    await tx`INSERT INTO sales.customers (org_id, name, email, city)
             VALUES (${TENANT.orgId}, ${CUSTOMER}, ${`imp-${run}@example.test`}, 'Karachi')`;
    await tx`INSERT INTO sales.products (org_id, category_id, name, list_price)
             VALUES (${TENANT.orgId}, ${category!.category_id}, ${PRODUCT}, 10)`;
  });
});

afterAll(async () => {
  // Leave the dev branch as it was: this run's company only.
  await asTenant(async (tx) => {
    await tx`DELETE FROM sales.imports     WHERE org_id = ${TENANT.orgId}`;
    await tx`DELETE FROM sales.order_items WHERE org_id = ${TENANT.orgId}`;
    await tx`DELETE FROM sales.orders      WHERE org_id = ${TENANT.orgId}`;
    await tx`DELETE FROM sales.products    WHERE org_id = ${TENANT.orgId}`;
    await tx`DELETE FROM sales.categories  WHERE org_id = ${TENANT.orgId}`;
    await tx`DELETE FROM sales.customers   WHERE org_id = ${TENANT.orgId}`;
  });
});

describe("bulk order import through a queue (step 12)", () => {
  let firstImportId = "";

  it("writes a batch delivered twice only once, and reports the bad row", async () => {
    const ref = `IMP-${run}-1`;
    const rows = csvRows(
      `order_ref,order_date,customer,product,quantity\n` +
        `${ref},2026-11-01,${CUSTOMER},${PRODUCT},3\n` +
        `IMP-${run}-BAD,2026-11-01,${CUSTOMER},No Such Product,1\n`,
    );
    const { importId, messages } = await startImport(rows);
    firstImportId = importId;
    expect(messages).toHaveLength(1);

    // At-least-once delivery: the same message arrives twice.
    expect(await processImportMessage(messages[0]!)).toBe("written");
    expect(await processImportMessage(messages[0]!)).toBe("duplicate");

    expect(await ordersWithRef(ref)).toBe(1);
    const status = await asTenant((tx) => importStatus(tx, TENANT.orgId, TENANT.userId, importId));
    expect(status).toMatchObject({ status: "done", finished: true, rowsSaved: 1, rowsFailed: 1 });
    expect(status!.failures[0]).toMatchObject({ row: 3 });
    expect(status!.failures[0]!.error).toContain("No Such Product");
  });

  it("refuses the remaining batches once the user is removed mid-import", async () => {
    const rows = csvRows(
      `order_ref,order_date,customer,product,quantity\n` +
        `IMP-${run}-A,2026-11-02,${CUSTOMER},${PRODUCT},1\n` +
        `IMP-${run}-B,2026-11-02,${CUSTOMER},${PRODUCT},1\n`,
    );
    // One row per batch, so the import has two batches to deliver.
    const { importId, messages } = await startImport(rows, 1);
    expect(messages).toHaveLength(2);

    expect(await processImportMessage(messages[0]!)).toBe("written");
    // The user is removed from the company between the two batches.
    await db.prepare("DELETE FROM member WHERE organizationId = ? AND userId = ?").bind(TENANT.orgId, TENANT.userId).run();
    expect(await processImportMessage(messages[1]!)).toBe("refused");

    expect(await ordersWithRef(`IMP-${run}-A`)).toBe(1);
    expect(await ordersWithRef(`IMP-${run}-B`)).toBe(0);
    const status = await asTenant((tx) => importStatus(tx, TENANT.orgId, TENANT.userId, importId));
    expect(status).toMatchObject({ status: "refused", finished: true, rowsSaved: 1 });
    expect(status!.refusedReason).toContain("no longer a member");
  });

  it("never shows one company's import to another company", async () => {
    // The owner sees it (so the test cannot pass for the wrong reason)...
    const own = await callTool(TENANT, "get_import_status", { importId: firstImportId });
    expect(own.isError).toBeFalsy();
    expect(own.structuredContent).toMatchObject({ importId: firstImportId, rowsSaved: 1 });

    // ...another company, given the same ID, sees nothing at all.
    const other = await callTool(OTHER, "get_import_status", { importId: firstImportId });
    expect(other.isError).toBe(true);
    expect(textOf(other)).toContain(`No import ${firstImportId}`);
  });
});
