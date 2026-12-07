/**
 * Fills one company with Stockroom Inventory demo data, so the account you
 * sign in with from Claude or ChatGPT actually sees a stockroom.
 *
 *   npm run seed:company -- <org-id> [distributor|retailer]            (dev branch)
 *   npm run seed:company -- <org-id> [distributor|retailer] --staging
 *   npm run seed:company -- <org-id> [distributor|retailer] --prod
 *
 * Two shapes of demo company, so the two sample companies look different and
 * a leak between them would be easy to see:
 *   distributor  Indus Packaging Supply: packaging sold to shops (default)
 *   retailer     Corner Mart Karachi: a small grocery shop
 *
 * Find a company's id in the auth database (D1):
 *   npx wrangler d1 execute learn-mcp-step-21-auth --env production --remote --command "SELECT id, name FROM organization"
 *
 * It connects as the CONNECTOR role, inside one transaction with the company
 * set, exactly like the server. Neon's owner role has BYPASSRLS, so the
 * connector keeps even this script inside the same boundary the tools live in.
 * It replaces the company's suppliers, products and orders, so run it only on
 * a demo company. Stock movements and the audit log are append-only for the
 * connector, so a company that already has movements is refused, not wiped.
 */
import postgres from "postgres";
import { connectorUrl, targetLabel } from "./db-url.ts";

const orgId = process.argv[2];
const shape = process.argv.includes("retailer") ? "retailer" : "distributor";
if (!orgId || orgId.startsWith("-") || !/^[A-Za-z0-9_.-]{1,128}$/.test(orgId)) {
  console.error("Usage: npm run seed:company -- <org-id> [distributor|retailer] [--staging|--prod]");
  process.exit(1);
}

type Supplier = { name: string; email: string; lead: number; terms: string };
type Product = { sku: string; name: string; unit: string; cost: number; reorderAt: number; reorderQty: number; supplier: number; stock: number; weeklySales: number };

const DATA: Record<string, { suppliers: Supplier[]; products: Product[] }> = {
  distributor: {
    suppliers: [
      { name: "Lahore Packaging", email: "orders@lahorepack.example", lead: 5, terms: "Net 30. Free delivery over PKR 50,000." },
      { name: "Karachi Paper Mills", email: "sales@kpm.example", lead: 10, terms: "50% advance, balance on delivery." },
      { name: "Sialkot Plastics", email: "supply@sialkotplastics.example", lead: 7, terms: "Net 15. Returns within 7 days if unopened." },
    ],
    products: [
      { sku: "PK-TAPE-48", name: "Packing tape 48mm", unit: "box", cost: 1450, reorderAt: 40, reorderQty: 60, supplier: 0, stock: 18, weeklySales: 14 },
      { sku: "PK-BOX-S", name: "Carton small", unit: "carton", cost: 2200, reorderAt: 30, reorderQty: 50, supplier: 0, stock: 75, weeklySales: 12 },
      { sku: "PK-BOX-M", name: "Carton medium", unit: "carton", cost: 2900, reorderAt: 30, reorderQty: 50, supplier: 0, stock: 24, weeklySales: 15 },
      { sku: "PK-BOX-L", name: "Carton large", unit: "carton", cost: 3600, reorderAt: 20, reorderQty: 40, supplier: 0, stock: 0, weeklySales: 8 },
      { sku: "PP-A4-80", name: "A4 paper 80gsm", unit: "box", cost: 5200, reorderAt: 25, reorderQty: 40, supplier: 1, stock: 60, weeklySales: 9 },
      { sku: "PP-KRAFT", name: "Kraft paper roll", unit: "each", cost: 3100, reorderAt: 15, reorderQty: 25, supplier: 1, stock: 12, weeklySales: 4 },
      { sku: "PP-TISSUE", name: "Tissue wrap", unit: "box", cost: 1800, reorderAt: 20, reorderQty: 30, supplier: 1, stock: 44, weeklySales: 5 },
      { sku: "PL-BUBBLE", name: "Bubble wrap roll", unit: "each", cost: 2600, reorderAt: 20, reorderQty: 30, supplier: 2, stock: 35, weeklySales: 7 },
      { sku: "PL-STRETCH", name: "Stretch film", unit: "each", cost: 2100, reorderAt: 25, reorderQty: 40, supplier: 2, stock: 21, weeklySales: 10 },
      { sku: "PL-BAG-M", name: "Poly bag medium", unit: "carton", cost: 1350, reorderAt: 30, reorderQty: 50, supplier: 2, stock: 90, weeklySales: 11 },
    ],
  },
  retailer: {
    suppliers: [
      { name: "Metro Wholesale", email: "trade@metro.example", lead: 2, terms: "Cash on delivery." },
      { name: "Fresh Dairy Co", email: "orders@freshdairy.example", lead: 1, terms: "Daily delivery before 8 am. Net 7." },
    ],
    products: [
      { sku: "GR-RICE-5", name: "Basmati rice 5kg", unit: "each", cost: 1850, reorderAt: 15, reorderQty: 30, supplier: 0, stock: 9, weeklySales: 10 },
      { sku: "GR-OIL-1", name: "Cooking oil 1 litre", unit: "each", cost: 620, reorderAt: 24, reorderQty: 48, supplier: 0, stock: 40, weeklySales: 20 },
      { sku: "GR-SUGAR-1", name: "Sugar 1kg", unit: "each", cost: 165, reorderAt: 30, reorderQty: 60, supplier: 0, stock: 33, weeklySales: 25 },
      { sku: "GR-TEA-450", name: "Black tea 450g", unit: "each", cost: 1150, reorderAt: 12, reorderQty: 24, supplier: 0, stock: 5, weeklySales: 8 },
      { sku: "DY-MILK-1", name: "Milk 1 litre", unit: "each", cost: 260, reorderAt: 40, reorderQty: 80, supplier: 1, stock: 52, weeklySales: 60 },
      { sku: "DY-YOG-500", name: "Yoghurt 500g", unit: "each", cost: 210, reorderAt: 20, reorderQty: 40, supplier: 1, stock: 14, weeklySales: 25 },
    ],
  },
};

const demo = DATA[shape]!;
const sql = postgres(connectorUrl(), { max: 1, onnotice: () => {} });
console.log(`Seeding ${orgId} as a ${shape} on the ${targetLabel()} branch.`);

try {
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${orgId}, true)`;
    const [moved] = await tx`SELECT count(*)::int AS n FROM inventory.stock_movements WHERE org_id = ${orgId}`;
    if ((moved?.n ?? 0) > 0) {
      throw new Error(`Company ${orgId} already has ${moved?.n} stock movements. Movements are append-only, so it is not re-seeded.`);
    }
    await tx`DELETE FROM inventory.purchase_orders WHERE org_id = ${orgId}`; // lines go with them (ON DELETE CASCADE)
    await tx`DELETE FROM inventory.products WHERE org_id = ${orgId}`;
    await tx`DELETE FROM inventory.suppliers WHERE org_id = ${orgId}`;

    const supplierIds: number[] = [];
    for (const s of demo.suppliers) {
      const [row] = await tx`
        INSERT INTO inventory.suppliers (org_id, name, email, lead_time_days, terms)
        VALUES (${orgId}, ${s.name}, ${s.email}, ${s.lead}, ${s.terms}) RETURNING supplier_id`;
      supplierIds.push(row!.supplier_id as number);
    }

    const now = Date.now();
    const DAY = 86_400_000;
    for (const p of demo.products) {
      const [row] = await tx`
        INSERT INTO inventory.products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
        VALUES (${orgId}, ${p.sku}, ${p.name}, ${p.unit}, ${p.cost}, ${p.reorderAt}, ${p.reorderQty}, ${supplierIds[p.supplier]!})
        RETURNING product_id`;
      const id = row!.product_id as number;
      // Eight weeks of history that ends at today's stock: an opening count
      // eight weeks ago, then two sales a week.
      const sales: { at: number; qty: number }[] = [];
      for (let week = 8; week >= 1; week--) {
        const perWeek = Math.max(1, Math.round(p.weeklySales * (0.8 + ((week * 7 + p.sku.length) % 5) / 10)));
        const first = Math.ceil(perWeek / 2);
        sales.push({ at: now - week * 7 * DAY + 2 * DAY, qty: first }, { at: now - week * 7 * DAY + 5 * DAY, qty: perWeek - first });
      }
      const sold = sales.reduce((n, s) => n + s.qty, 0);
      await tx`
        INSERT INTO inventory.stock_movements (org_id, product_id, qty_change, kind, note, created_by, created_at)
        VALUES (${orgId}, ${id}, ${p.stock + sold}, 'opening', 'Opening count', 'seed', ${new Date(now - 57 * DAY).toISOString()})`;
      for (const s of sales.filter((s) => s.qty > 0)) {
        await tx`
          INSERT INTO inventory.stock_movements (org_id, product_id, qty_change, kind, created_by, created_at)
          VALUES (${orgId}, ${id}, ${-s.qty}, 'sale', 'seed', ${new Date(s.at).toISOString()})`;
      }
    }

    // Two purchase orders: one waiting for a manager, one approved and on its way.
    const productId = async (sku: string) =>
      ((await tx`SELECT product_id FROM inventory.products WHERE org_id = ${orgId} AND sku = ${sku}`)[0]!.product_id as number);
    const orders = shape === "distributor"
      ? [
          { ref: "PO-1001", supplier: 1, status: "approved", lines: [["PP-KRAFT", 25]] as const },
          { ref: "PO-1002", supplier: 2, status: "pending_approval", lines: [["PL-STRETCH", 40]] as const },
        ]
      : [{ ref: "PO-1001", supplier: 0, status: "pending_approval", lines: [["GR-TEA-450", 24]] as const }];
    for (const o of orders) {
      const [po] = await tx`
        INSERT INTO inventory.purchase_orders (org_id, po_ref, supplier_id, status, created_by, decided_by, decided_at)
        VALUES (${orgId}, ${o.ref}, ${supplierIds[o.supplier]!}, ${o.status}, 'seed',
                ${o.status === "approved" ? "seed" : null}, ${o.status === "approved" ? new Date(now - DAY).toISOString() : null})
        RETURNING po_id`;
      for (const [sku, qty] of o.lines) {
        const product = demo.products.find((p) => p.sku === sku)!;
        await tx`
          INSERT INTO inventory.purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
          VALUES (${orgId}, ${po!.po_id}, ${await productId(sku)}, ${qty}, ${product.cost})`;
      }
    }
  });
  console.log(`Seeded ${orgId}: ${demo.suppliers.length} suppliers, ${demo.products.length} products, 8 weeks of movements, purchase orders.`);
} finally {
  await sql.end();
}
