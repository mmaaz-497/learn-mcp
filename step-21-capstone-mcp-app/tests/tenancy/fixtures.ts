import { forTenant, sqlFor } from "../../src/db";

/**
 * A tiny stockroom for one test company: one supplier, two products with
 * opening stock, and one purchase order waiting for approval. Written as the
 * CONNECTOR role inside forTenant, exactly the way the tools write, so the
 * fixtures themselves go through row-level security.
 *
 * Both test companies get the SAME SKU and the SAME PO number on purpose: if
 * isolation broke anywhere, a query would find the other company's row with
 * an identical key, so a leak shows up as the wrong supplier name.
 */
export async function seedTestCompany(orgId: string, supplier: string, opts: { terms?: string } = {}): Promise<void> {
  const sql = sqlFor();
  try {
    await forTenant(sql, orgId, async (tx) => {
      const [s] = await tx`
        INSERT INTO inventory.suppliers (org_id, name, email, lead_time_days, terms)
        VALUES (${orgId}, ${supplier}, ${"orders@" + supplier.toLowerCase().replace(/\W+/g, "") + ".example"}, 5, ${opts.terms ?? null})
        RETURNING supplier_id`;
      for (const [sku, name, stock] of [
        ["TST-TAPE", `${supplier} tape`, 5],
        ["TST-BOX", `${supplier} box`, 50],
      ] as const) {
        const [p] = await tx`
          INSERT INTO inventory.products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
          VALUES (${orgId}, ${sku}, ${name}, 'box', 100, 10, 20, ${s!.supplier_id}) RETURNING product_id`;
        await tx`
          INSERT INTO inventory.stock_movements (org_id, product_id, qty_change, kind, created_by)
          VALUES (${orgId}, ${p!.product_id}, ${stock}, 'opening', 'test')`;
      }
      const [po] = await tx`
        INSERT INTO inventory.purchase_orders (org_id, po_ref, supplier_id, status, created_by)
        VALUES (${orgId}, 'PO-1001', ${s!.supplier_id}, 'pending_approval', 'test') RETURNING po_id`;
      await tx`
        INSERT INTO inventory.purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
        SELECT ${orgId}, ${po!.po_id}, product_id, 20, 100 FROM inventory.products WHERE org_id = ${orgId} AND sku = 'TST-TAPE'`;
    });
  } finally {
    await sql.end();
  }
}
