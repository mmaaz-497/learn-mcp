import type { Tx } from "./db";
import type { Tenant } from "./tenant";

/*
 * STOCKROOM INVENTORY: the queries behind every tool.
 *
 * Every function here runs INSIDE forTenant (src/db.ts), so row-level
 * security already limits each statement to the caller's company. The queries
 * still filter on org_id themselves: the filter says what we meant, the policy
 * catches the day a filter is forgotten (two guards).
 *
 * The model never writes SQL. It picks a tool and fills in values; every value
 * reaches Postgres as a bound parameter.
 */

/** A problem the caller can fix (unknown SKU, wrong status...). Tools turn it into a recoverable error. */
export class InventoryError extends Error {}

const money = (value: unknown) => Number(value ?? 0);

// ---------------------------------------------------------------------------
// Stock
// ---------------------------------------------------------------------------

export interface StockRow {
  sku: string;
  name: string;
  unit: string;
  onHand: number;
  reorderPoint: number;
  reorderQty: number;
  unitCost: number;
  supplier: string;
  status: "ok" | "low" | "out";
}

function statusOf(onHand: number, reorderPoint: number): StockRow["status"] {
  if (onHand <= 0) return "out";
  return onHand <= reorderPoint ? "low" : "ok";
}

function toStockRow(r: Record<string, unknown>): StockRow {
  const onHand = Number(r.on_hand);
  const reorderPoint = Number(r.reorder_point);
  return {
    sku: r.sku as string,
    name: r.name as string,
    unit: r.unit as string,
    onHand,
    reorderPoint,
    reorderQty: Number(r.reorder_qty),
    unitCost: money(r.unit_cost),
    supplier: r.supplier as string,
    status: statusOf(onHand, reorderPoint),
  };
}

/**
 * One page of stock levels, ordered by SKU. The cursor is the last SKU of the
 * previous page (keyset pagination): stable while stock changes, and it can
 * only ever name a row the caller's company can already see.
 */
export async function listStock(
  tx: Tx,
  orgId: string,
  opts: { search?: string; lowOnly?: boolean; supplier?: string; after?: string; limit: number },
): Promise<{ items: StockRow[]; nextCursor: string | null }> {
  const search = opts.search ? `%${opts.search}%` : null;
  const supplier = opts.supplier ? `%${opts.supplier}%` : null;
  const rows = await tx`
    SELECT s.sku, s.name, s.unit, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost, sup.name AS supplier
    FROM inventory.stock_levels s
    JOIN inventory.suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
    WHERE s.org_id = ${orgId}
      AND (${search}::text IS NULL OR s.name ILIKE ${search} OR s.sku ILIKE ${search})
      AND (${supplier}::text IS NULL OR sup.name ILIKE ${supplier})
      AND (${opts.lowOnly ?? false} = false OR s.on_hand <= s.reorder_point)
      AND (${opts.after ?? null}::text IS NULL OR s.sku > ${opts.after ?? null})
    ORDER BY s.sku
    LIMIT ${opts.limit + 1}`;
  const items = rows.slice(0, opts.limit).map(toStockRow);
  return { items, nextCursor: rows.length > opts.limit ? (items.at(-1)?.sku ?? null) : null };
}

/** A product by SKU or exact name, with its last ten movements. */
export async function getProduct(tx: Tx, orgId: string, ref: string) {
  const [row] = await tx`
    SELECT s.product_id, s.sku, s.name, s.unit, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost,
           sup.name AS supplier, sup.lead_time_days
    FROM inventory.stock_levels s
    JOIN inventory.suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
    WHERE s.org_id = ${orgId} AND (s.sku = ${ref.toUpperCase()} OR lower(s.name) = lower(${ref}))`;
  if (!row) throw new InventoryError(`No product with SKU or name "${ref}" in your company. Use show_stock to find the right SKU.`);
  const movements = await tx`
    SELECT kind, qty_change, note, created_at::text AS at
    FROM inventory.stock_movements
    WHERE org_id = ${orgId} AND product_id = ${row.product_id}
    ORDER BY created_at DESC, movement_id DESC
    LIMIT 10`;
  return {
    ...toStockRow(row),
    leadTimeDays: Number(row.lead_time_days),
    recentMovements: movements.map((m) => ({
      kind: m.kind as string,
      change: Number(m.qty_change),
      note: (m.note as string | null) ?? null,
      at: m.at as string,
    })),
  };
}

export type MovementKind = "receipt" | "sale" | "adjustment";

/**
 * Records one change to stock. Sales are given as a positive quantity and
 * stored as negative; adjustments carry their own sign (a count correction or
 * a write-off). Stock can never go below zero.
 */
export async function recordMovement(
  tx: Tx,
  tenant: Tenant,
  input: { sku: string; kind: MovementKind; quantity: number; note?: string },
): Promise<{ sku: string; name: string; change: number; onHand: number }> {
  const product = await getProduct(tx, tenant.orgId, input.sku);
  const change = input.kind === "sale" ? -Math.abs(input.quantity) : input.kind === "receipt" ? Math.abs(input.quantity) : input.quantity;
  if (product.onHand + change < 0) {
    throw new InventoryError(
      `${product.name} has ${product.onHand} ${product.unit} on hand, so it cannot go down by ${Math.abs(change)}. Nothing was recorded.`,
    );
  }
  await tx`
    INSERT INTO inventory.stock_movements (org_id, product_id, qty_change, kind, note, created_by)
    SELECT ${tenant.orgId}, product_id, ${change}, ${input.kind}, ${input.note ?? null}, ${tenant.userId}
    FROM inventory.products WHERE org_id = ${tenant.orgId} AND sku = ${product.sku}`;
  return { sku: product.sku, name: product.name, change, onHand: product.onHand + change };
}

// ---------------------------------------------------------------------------
// Suppliers and reorder suggestions
// ---------------------------------------------------------------------------

export async function listSuppliers(tx: Tx, orgId: string, search: string | null, limit: number) {
  const pattern = search ? `%${search}%` : null;
  const rows = await tx`
    SELECT sup.name, sup.email, sup.lead_time_days, sup.terms, count(p.product_id)::int AS products
    FROM inventory.suppliers sup
    LEFT JOIN inventory.products p ON p.org_id = sup.org_id AND p.supplier_id = sup.supplier_id
    WHERE sup.org_id = ${orgId} AND (${pattern}::text IS NULL OR sup.name ILIKE ${pattern})
    GROUP BY sup.org_id, sup.supplier_id
    ORDER BY sup.name
    LIMIT ${limit}`;
  return rows.map((r) => ({
    name: r.name as string,
    email: r.email as string,
    leadTimeDays: Number(r.lead_time_days),
    terms: (r.terms as string | null) ?? null,
    products: Number(r.products),
  }));
}

/**
 * Products at or below their reorder point, grouped by supplier, with a
 * suggested quantity: the product's reorder quantity, plus whatever is needed
 * to get back up to the reorder point first.
 */
export async function reorderSuggestions(tx: Tx, orgId: string, supplier: string | null) {
  const pattern = supplier ? `%${supplier}%` : null;
  const rows = await tx`
    SELECT s.sku, s.name, s.unit, s.on_hand, s.reorder_point, s.reorder_qty, s.unit_cost, sup.name AS supplier
    FROM inventory.stock_levels s
    JOIN inventory.suppliers sup ON sup.org_id = s.org_id AND sup.supplier_id = s.supplier_id
    WHERE s.org_id = ${orgId} AND s.on_hand <= s.reorder_point
      AND (${pattern}::text IS NULL OR sup.name ILIKE ${pattern})
    ORDER BY sup.name, s.on_hand - s.reorder_point, s.sku
    LIMIT 60`;
  const bySupplier = new Map<string, { supplier: string; lines: (StockRow & { suggestedQty: number })[] }>();
  for (const r of rows) {
    const row = toStockRow(r);
    const suggestedQty = row.reorderQty + Math.max(0, row.reorderPoint - Math.max(row.onHand, 0));
    const group = bySupplier.get(row.supplier) ?? { supplier: row.supplier, lines: [] };
    group.lines.push({ ...row, suggestedQty });
    bySupplier.set(row.supplier, group);
  }
  return [...bySupplier.values()];
}

// ---------------------------------------------------------------------------
// Purchase orders
// ---------------------------------------------------------------------------

export type PoStatus = "pending_approval" | "approved" | "received" | "cancelled";

export interface PurchaseOrder {
  poRef: string;
  supplier: string;
  supplierEmail: string;
  status: PoStatus;
  note: string | null;
  createdAt: string;
  createdBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  receivedAt: string | null;
  lines: { sku: string; name: string; quantity: number; unitCost: number; lineTotal: number }[];
  total: number;
}

export async function getPurchaseOrder(tx: Tx, orgId: string, poRef: string): Promise<PurchaseOrder> {
  const [po] = await tx`
    SELECT po.po_id, po.po_ref, po.status, po.note, po.created_at::text AS created_at, po.created_by,
           po.decided_by, po.decided_at::text AS decided_at, po.received_at::text AS received_at,
           sup.name AS supplier, sup.email AS supplier_email
    FROM inventory.purchase_orders po
    JOIN inventory.suppliers sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
    WHERE po.org_id = ${orgId} AND po.po_ref = ${poRef.toUpperCase()}`;
  if (!po) throw new InventoryError(`No purchase order ${poRef} in your company. Use list_purchase_orders to find it.`);
  const lines = await tx`
    SELECT p.sku, p.name, l.quantity, l.unit_cost
    FROM inventory.purchase_order_lines l
    JOIN inventory.products p ON p.org_id = l.org_id AND p.product_id = l.product_id
    WHERE l.org_id = ${orgId} AND l.po_id = ${po.po_id}
    ORDER BY p.sku`;
  const mapped = lines.map((l) => {
    const quantity = Number(l.quantity);
    const unitCost = money(l.unit_cost);
    return { sku: l.sku as string, name: l.name as string, quantity, unitCost, lineTotal: Math.round(quantity * unitCost * 100) / 100 };
  });
  return {
    poRef: po.po_ref as string,
    supplier: po.supplier as string,
    supplierEmail: po.supplier_email as string,
    status: po.status as PoStatus,
    note: (po.note as string | null) ?? null,
    createdAt: po.created_at as string,
    createdBy: po.created_by as string,
    decidedBy: (po.decided_by as string | null) ?? null,
    decidedAt: (po.decided_at as string | null) ?? null,
    receivedAt: (po.received_at as string | null) ?? null,
    lines: mapped,
    total: Math.round(mapped.reduce((sum, l) => sum + l.lineTotal, 0) * 100) / 100,
  };
}

export async function listPurchaseOrders(tx: Tx, orgId: string, status: PoStatus | null, limit: number) {
  const rows = await tx`
    SELECT po.po_ref, po.status, po.created_at::text AS created_at, sup.name AS supplier,
           count(l.product_id)::int AS lines, COALESCE(sum(l.quantity * l.unit_cost), 0)::float8 AS total
    FROM inventory.purchase_orders po
    JOIN inventory.suppliers sup ON sup.org_id = po.org_id AND sup.supplier_id = po.supplier_id
    LEFT JOIN inventory.purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
    WHERE po.org_id = ${orgId} AND (${status}::text IS NULL OR po.status = ${status})
    GROUP BY po.org_id, po.po_id, sup.name
    ORDER BY po.created_at DESC, po.po_id DESC
    LIMIT ${limit}`;
  return rows.map((r) => ({
    poRef: r.po_ref as string,
    supplier: r.supplier as string,
    status: r.status as PoStatus,
    lines: Number(r.lines),
    total: money(r.total),
    createdAt: r.created_at as string,
  }));
}

/**
 * Raises a purchase order to ONE supplier. Every product must belong to that
 * supplier, so an order can be sent as it is. The cost is today's unit cost,
 * saved on the line. At or below the company's auto-approve limit it is
 * approved at once; otherwise it waits for a manager.
 */
export async function createPurchaseOrder(
  tx: Tx,
  tenant: Tenant,
  input: { supplier: string; lines: { sku: string; quantity: number }[]; note?: string; autoApproveLimit: number },
): Promise<PurchaseOrder> {
  const orgId = tenant.orgId;
  const skus = input.lines.map((l) => l.sku.toUpperCase());
  const repeated = skus.filter((sku, i) => skus.indexOf(sku) !== i);
  if (repeated.length > 0) throw new InventoryError(`Each SKU may appear once. Repeated: ${[...new Set(repeated)].join(", ")}.`);

  const [supplier] = await tx`
    SELECT supplier_id, name FROM inventory.suppliers
    WHERE org_id = ${orgId} AND lower(name) = lower(${input.supplier})`;
  if (!supplier) throw new InventoryError(`No supplier named "${input.supplier}" in your company. Use list_suppliers for the exact name.`);

  const products = await tx`
    SELECT product_id, sku, supplier_id, unit_cost FROM inventory.products
    WHERE org_id = ${orgId} AND sku = ANY(${skus})`;
  const missing = skus.filter((sku) => !products.some((p) => p.sku === sku));
  if (missing.length > 0) throw new InventoryError(`Unknown SKU(s): ${missing.join(", ")}. Use show_stock to find the right ones.`);
  const otherSupplier = products.filter((p) => p.supplier_id !== supplier.supplier_id).map((p) => p.sku as string);
  if (otherSupplier.length > 0) {
    throw new InventoryError(
      `${otherSupplier.join(", ")} not supplied by ${supplier.name as string}. Put them on a purchase order to their own supplier.`,
    );
  }

  const total = input.lines.reduce((sum, line) => {
    const p = products.find((x) => x.sku === line.sku.toUpperCase());
    return sum + line.quantity * money(p?.unit_cost);
  }, 0);
  const autoApproved = input.autoApproveLimit > 0 && total <= input.autoApproveLimit;

  // Numbers run per company (PO-1001, PO-1002...). The lock is per company and
  // ends with the transaction, so two orders raised at once cannot take the
  // same number, and one company's count never reveals another's.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`po:${orgId}`}))`;
  const [next] = await tx`
    SELECT COALESCE(max(substring(po_ref FROM 4)::int), 1000) + 1 AS n
    FROM inventory.purchase_orders WHERE org_id = ${orgId}`;
  const poRef = `PO-${Number(next?.n ?? 1001)}`;

  const [po] = await tx`
    INSERT INTO inventory.purchase_orders (org_id, po_ref, supplier_id, status, note, created_by, decided_by, decided_at)
    VALUES (${orgId}, ${poRef}, ${supplier.supplier_id}, ${autoApproved ? "approved" : "pending_approval"}, ${input.note ?? null},
            ${tenant.userId}, ${autoApproved ? "auto-approve limit" : null}, ${autoApproved ? new Date().toISOString() : null})
    RETURNING po_id`;
  for (const line of input.lines) {
    const p = products.find((x) => x.sku === line.sku.toUpperCase());
    await tx`
      INSERT INTO inventory.purchase_order_lines (org_id, po_id, product_id, quantity, unit_cost)
      VALUES (${orgId}, ${po!.po_id}, ${p!.product_id}, ${line.quantity}, ${p!.unit_cost})`;
  }
  return getPurchaseOrder(tx, orgId, poRef);
}

/** Moves a purchase order from one status to another, refusing any other starting status. */
async function changeStatus(tx: Tx, tenant: Tenant, poRef: string, from: PoStatus[], to: PoStatus): Promise<PurchaseOrder> {
  const current = await getPurchaseOrder(tx, tenant.orgId, poRef);
  if (!from.includes(current.status)) {
    throw new InventoryError(`${current.poRef} is ${current.status.replace("_", " ")}, so it cannot become ${to.replace("_", " ")}.`);
  }
  await tx`
    UPDATE inventory.purchase_orders
    SET status = ${to}, decided_by = ${tenant.userId}, decided_at = now()
    WHERE org_id = ${tenant.orgId} AND po_ref = ${current.poRef} AND status = ANY(${from})`;
  return { ...current, status: to, decidedBy: tenant.userId, decidedAt: new Date().toISOString() };
}

export const approvePurchaseOrder = (tx: Tx, tenant: Tenant, poRef: string) =>
  changeStatus(tx, tenant, poRef, ["pending_approval"], "approved");

export const cancelPurchaseOrder = (tx: Tx, tenant: Tenant, poRef: string) =>
  changeStatus(tx, tenant, poRef, ["pending_approval", "approved"], "cancelled");

/**
 * The delivery arrived: every line becomes a receipt movement linked to the
 * order, and the order is marked received. The unique key on (order, product)
 * in stock_movements means a second receipt of the same order is impossible,
 * even if two people press "received" at the same moment.
 */
export async function receivePurchaseOrder(tx: Tx, tenant: Tenant, poRef: string): Promise<PurchaseOrder> {
  const current = await getPurchaseOrder(tx, tenant.orgId, poRef);
  if (current.status !== "approved") {
    throw new InventoryError(
      current.status === "pending_approval"
        ? `${current.poRef} has not been approved yet. A manager approves it first (approve_purchase_order).`
        : `${current.poRef} is ${current.status}, so it cannot be received.`,
    );
  }
  await tx`
    INSERT INTO inventory.stock_movements (org_id, product_id, qty_change, kind, po_id, note, created_by)
    SELECT l.org_id, l.product_id, l.quantity, 'receipt', l.po_id, ${`Received on ${current.poRef}`}, ${tenant.userId}
    FROM inventory.purchase_order_lines l
    JOIN inventory.purchase_orders po ON po.org_id = l.org_id AND po.po_id = l.po_id
    WHERE l.org_id = ${tenant.orgId} AND po.po_ref = ${current.poRef}`;
  await tx`
    UPDATE inventory.purchase_orders SET status = 'received', received_at = now()
    WHERE org_id = ${tenant.orgId} AND po_ref = ${current.poRef}`;
  return { ...current, status: "received", receivedAt: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// The dashboard
// ---------------------------------------------------------------------------

export async function dashboard(tx: Tx, orgId: string) {
  const [kpi] = await tx`
    SELECT count(*)::int AS products,
           COALESCE(sum(GREATEST(on_hand, 0) * unit_cost), 0)::float8 AS stock_value,
           count(*) FILTER (WHERE on_hand <= 0)::int AS out_of_stock,
           count(*) FILTER (WHERE on_hand > 0 AND on_hand <= reorder_point)::int AS low_stock
    FROM inventory.stock_levels WHERE org_id = ${orgId}`;
  const [open] = await tx`
    SELECT count(DISTINCT po.po_id) FILTER (WHERE po.status = 'pending_approval')::int AS pending,
           count(DISTINCT po.po_id) FILTER (WHERE po.status = 'approved')::int AS approved,
           COALESCE(sum(l.quantity * l.unit_cost) FILTER (WHERE po.status IN ('pending_approval', 'approved')), 0)::float8 AS open_value
    FROM inventory.purchase_orders po
    LEFT JOIN inventory.purchase_order_lines l ON l.org_id = po.org_id AND l.po_id = po.po_id
    WHERE po.org_id = ${orgId}`;
  const low = await tx`
    SELECT sku, name, on_hand, reorder_point FROM inventory.stock_levels
    WHERE org_id = ${orgId} AND on_hand <= reorder_point
    ORDER BY on_hand - reorder_point, sku LIMIT 5`;
  // Units sold per week, last 8 weeks, from the sale movements.
  const weekly = await tx`
    SELECT to_char(date_trunc('week', created_at), 'YYYY-MM-DD') AS week, (-sum(qty_change))::int AS units
    FROM inventory.stock_movements
    WHERE org_id = ${orgId} AND kind = 'sale' AND created_at >= date_trunc('week', now()) - interval '7 weeks'
    GROUP BY 1 ORDER BY 1`;
  const top = await tx`
    SELECT p.sku, p.name, (-sum(m.qty_change))::int AS units
    FROM inventory.stock_movements m
    JOIN inventory.products p ON p.org_id = m.org_id AND p.product_id = m.product_id
    WHERE m.org_id = ${orgId} AND m.kind = 'sale' AND m.created_at >= now() - interval '30 days'
    GROUP BY p.sku, p.name ORDER BY units DESC LIMIT 5`;
  return {
    kpis: {
      products: Number(kpi?.products ?? 0),
      stockValue: Math.round(money(kpi?.stock_value)),
      lowStock: Number(kpi?.low_stock ?? 0),
      outOfStock: Number(kpi?.out_of_stock ?? 0),
      pendingApproval: Number(open?.pending ?? 0),
      awaitingDelivery: Number(open?.approved ?? 0),
      openOrderValue: Math.round(money(open?.open_value)),
    },
    lowStock: low.map((r) => ({ sku: r.sku as string, name: r.name as string, onHand: Number(r.on_hand), reorderPoint: Number(r.reorder_point) })),
    weeklySales: weekly.map((r) => ({ week: r.week as string, units: Number(r.units) })),
    topSellers: top.map((r) => ({ sku: r.sku as string, name: r.name as string, units: Number(r.units) })),
  };
}
