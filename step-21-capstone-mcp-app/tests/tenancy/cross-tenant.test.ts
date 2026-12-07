import { beforeAll, describe, expect, it } from "vitest";
import { sqlFor } from "../../src/db";
import { callTool, testTenant, textOf } from "./mcp-call";
import { seedTestCompany } from "./fixtures";

/*
 * THE CROSS-TENANT SUITE. Two companies with the same SKUs and the same PO
 * number. Every test acts as one and must never see, touch or point at the
 * other's data. A single failure here fails the capstone.
 */

const run = crypto.randomUUID().slice(0, 8);
const A = testTenant({ orgId: `xt-a-${run}`, userId: `xt-user-a-${run}` });
const B = testTenant({ orgId: `xt-b-${run}`, userId: `xt-user-b-${run}` });

beforeAll(async () => {
  await seedTestCompany(A.orgId, "Alpha Supplies");
  await seedTestCompany(B.orgId, "Beta Traders");
});

describe("cross-tenant isolation", () => {
  it("show_stock lists only the caller's own products", async () => {
    const a = await callTool(A, "show_stock", {});
    const items = (a.structuredContent as { items: { supplier: string }[] }).items;
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.supplier === "Alpha Supplies")).toBe(true);
    expect(textOf(a)).not.toContain("Beta");
  });

  it("the same PO number opens the caller's own order, never the other company's", async () => {
    const a = await callTool(A, "show_purchase_order", { poRef: "PO-1001" });
    const b = await callTool(B, "show_purchase_order", { poRef: "PO-1001" });
    expect((a.structuredContent as { supplier: string }).supplier).toBe("Alpha Supplies");
    expect((b.structuredContent as { supplier: string }).supplier).toBe("Beta Traders");
  });

  it("a purchase order cannot name another company's supplier", async () => {
    const result = await callTool(A, "create_purchase_order", { supplier: "Beta Traders", lines: [{ sku: "TST-TAPE", quantity: 5 }] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('No supplier named "Beta Traders"');
  });

  it("a manager cannot approve or receive another company's order", async () => {
    // B's PO-1001 is pending; A approving "PO-1001" can only ever reach A's own.
    await callTool(A, "receive_purchase_order", { poRef: "PO-1001" });
    const b = await callTool(B, "show_purchase_order", { poRef: "PO-1001" });
    expect((b.structuredContent as { status: string }).status).toBe("pending_approval");
  });

  it("purchase-order drafts are per user AND per company (Durable Object names)", async () => {
    await callTool(A, "add_to_po_draft", { supplier: "Alpha Supplies", lines: [{ sku: "TST-BOX", quantity: 3 }] });
    // The same person in company B has a separate, empty draft.
    const sameUserInB = testTenant({ orgId: B.orgId, userId: A.userId });
    const draftInB = await callTool(sameUserInB, "view_po_draft");
    expect((draftInB.structuredContent as { lines: unknown[] }).lines).toHaveLength(0);
    const draftInA = await callTool(A, "view_po_draft");
    expect((draftInA.structuredContent as { lines: unknown[] }).lines).toHaveLength(1);
  });

  it("a query with no company set sees nothing (row-level security fails closed)", async () => {
    const sql = sqlFor();
    try {
      for (const table of ["suppliers", "products", "stock_movements", "purchase_orders", "purchase_order_lines", "audit_log"]) {
        const [row] = await sql.unsafe(`SELECT count(*)::int AS n FROM inventory.${table}`);
        expect(row?.n, `inventory.${table}`).toBe(0);
      }
    } finally {
      await sql.end();
    }
  });
});
