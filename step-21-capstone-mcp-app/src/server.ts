import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { registerBillingTools } from "./billing";
import { readSettings, registerCompanyTools } from "./company";
import { type ConfirmContext, confirmFirst, confirmationOutput, confirmationTokenField } from "./confirm";
import { forTenant } from "./db";
import { noteField, placePurchaseOrder, poOutput, registerDraftTools, skuField } from "./draft";
import { guardTools } from "./guard";
import {
  InventoryError,
  type PoStatus,
  approvePurchaseOrder,
  cancelPurchaseOrder,
  dashboard,
  getProduct,
  getPurchaseOrder,
  listPurchaseOrders,
  listStock,
  listSuppliers,
  receivePurchaseOrder,
  recordMovement,
  reorderSuggestions,
} from "./inventory";
import { sqlFrom, tenantFrom } from "./tenant";
import { asText, toolError } from "./tool-result";
import { checkWriteLimit } from "./user-state";
import { WIDGET_URIS, registerWidgets } from "./widgets";

/*
 * STOCKROOM INVENTORY: the MCP server.
 *
 * Staff and managers of small distributors run their stockroom by asking
 * Claude or ChatGPT. Every tool runs its queries inside forTenant(), which
 * opens one transaction and sets app.tenant_id from the VERIFIED TOKEN, so
 * row-level security limits every statement to the caller's company. No tool
 * takes a company or user id.
 *
 * Four screens, chosen by the model from the user's intent:
 *   show_stock                -> stock table      ("what's low?", "how much tape do we have?")
 *   open_reorder_form         -> reorder form     ("let's reorder", "what should I order?")
 *   show_purchase_order       -> purchase-order card ("show PO-1003")
 *   show_inventory_dashboard  -> KPI dashboard    ("how is the stockroom doing?")
 * Every tool also returns plain text, so a client without MCP Apps still works.
 */

const limit = z.number().int().min(1).max(50).default(20).describe("How many rows to return, 1 to 50. Defaults to 20.");
const poRef = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^PO-[0-9]{4,10}$/, "A purchase-order number such as PO-1003.")
  .describe("The purchase-order number, such as PO-1003.");

const stockRow = z.object({
  sku: z.string(),
  name: z.string(),
  unit: z.string(),
  onHand: z.number(),
  reorderPoint: z.number(),
  reorderQty: z.number(),
  unitCost: z.number(),
  supplier: z.string(),
  status: z.enum(["ok", "low", "out"]),
});

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

/** Turns a fixable InventoryError into a recoverable tool error; anything else is a real fault and is rethrown. */
function fixable(error: unknown) {
  if (error instanceof InventoryError) return toolError(error.message);
  throw error;
}

export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  const orgId = tenant.orgId;
  const sql = sqlFrom(ctx.authInfo);
  const server = new McpServer({ name: "stockroom-inventory", version: "1.0.0" });

  // One gate in front of every tool: permission, plan units, audit, traces.
  // Installed FIRST, so no tool registered below can skip it.
  guardTools(server, tenant, ctx.authInfo?.scopes ?? [], sql);
  registerWidgets(server);

  // ---- Stock ---------------------------------------------------------------

  registerAppTool(
    server,
    "show_stock",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.stockTable } },
      title: "Show stock levels",
      description:
        "Show your company's products with stock on hand, reorder point and status (ok, low or out), as a table in the chat. " +
        "Use this for \"what's low?\", \"how much tape do we have?\", \"show stock from Lahore Packaging\". " +
        "Filter by part of a name or SKU, by supplier, or lowOnly for items at or below their reorder point. " +
        "One page at a time with a nextCursor. For ONE product's history use get_product; to order use open_reorder_form; " +
        "for an overview of the whole stockroom use show_inventory_dashboard.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(100).optional().describe("Part of a product name or SKU, e.g. \"tape\"."),
        supplier: z.string().trim().min(1).max(120).optional().describe("Part of a supplier's name."),
        lowOnly: z.boolean().default(false).describe("Only products at or below their reorder point (low or out)."),
        cursor: skuField.optional().describe("The nextCursor from the previous page. Leave out for the first page."),
        limit,
      }),
      outputSchema: z.object({ items: z.array(stockRow), nextCursor: z.string().nullable(), currency: z.string() }),
      annotations: READ_ONLY,
    },
    async ({ search, supplier, lowOnly, cursor, limit }) => {
      const { settings } = await readSettings(sql, tenant);
      const page = await forTenant(sql, orgId, (tx) => listStock(tx, orgId, { search, supplier, lowOnly, after: cursor, limit }));
      if (page.items.length === 0) {
        return toolError(lowOnly ? "Nothing is at or below its reorder point. Stock is healthy." : "No products match. Try show_stock with no filters.");
      }
      const low = page.items.filter((i) => i.status !== "ok").length;
      const more = page.nextCursor ? ` More: call again with cursor "${page.nextCursor}".` : "";
      return {
        content: [{ type: "text", text: `${page.items.length} product(s), ${low} low or out.${more}\n${asText(page.items)}` }],
        structuredContent: { ...page, currency: settings.currency },
      };
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get one product",
      description:
        "One product by SKU or exact name: stock on hand, reorder settings, supplier and lead time, and its last ten stock movements. " +
        "Use it for \"why is the tape low?\" or \"when did we last receive cartons?\".",
      inputSchema: z.object({ product: z.string().trim().min(1).max(120).describe("The SKU (PK-TAPE-48) or the exact product name.") }),
      outputSchema: stockRow.extend({
        leadTimeDays: z.number(),
        recentMovements: z.array(z.object({ kind: z.string(), change: z.number(), note: z.string().nullable(), at: z.string() })),
      }),
      annotations: READ_ONLY,
    },
    async ({ product }) => {
      try {
        const found = await forTenant(sql, orgId, (tx) => getProduct(tx, orgId, product));
        return {
          content: [{ type: "text", text: `${found.name} (${found.sku}): ${found.onHand} ${found.unit} on hand.\n${asText(found)}` }],
          structuredContent: found,
        };
      } catch (error) {
        return fixable(error);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record a stock movement",
      description:
        "Record one change to a product's stock: a sale (stock goes out), a receipt that is NOT on a purchase order " +
        "(for a purchase order use receive_purchase_order), or an adjustment after a count (positive or negative). " +
        "Stock can never go below zero. A negative adjustment is a write-off and the user confirms it first. " +
        "Use show_stock or get_product first if you are unsure of the SKU.",
      inputSchema: z.object({
        sku: skuField,
        kind: z.enum(["sale", "receipt", "adjustment"]).describe("sale: stock out. receipt: stock in, not on a purchase order. adjustment: a count correction or write-off."),
        quantity: z
          .number()
          .int()
          .min(-100_000)
          .max(100_000)
          .refine((q) => q !== 0, "The quantity cannot be zero.")
          .describe("Units. Positive for sale and receipt. For adjustment, negative to remove (write-off) and positive to add."),
        note: noteField.optional().describe("Why, e.g. \"2 cartons water-damaged\". Up to 500 characters."),
        confirmationToken: confirmationTokenField,
      }),
      outputSchema: z.object({ sku: z.string().optional(), name: z.string().optional(), change: z.number().optional(), onHand: z.number().optional(), ...confirmationOutput }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (args, ctx) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const { sku, kind, quantity, note } = args;
      if (kind !== "adjustment" && quantity < 0) return toolError(`For a ${kind}, give a positive quantity.`);
      if (kind === "adjustment" && quantity < 0) {
        // A write-off removes stock from the books; the user confirms it.
        const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
          tool: "record_stock_movement",
          args,
          summary: `This writes off ${Math.abs(quantity)} unit(s) of ${sku}${note ? ` (${note})` : ""}.`,
          typeToConfirm: "WRITE OFF",
        });
        if (gate) return gate as never;
      }
      try {
        const moved = await forTenant(sql, orgId, (tx) => recordMovement(tx, tenant, { sku, kind, quantity, note }));
        return {
          content: [{ type: "text", text: `Recorded ${kind} of ${moved.change > 0 ? "+" : ""}${moved.change} for ${moved.name}. On hand now: ${moved.onHand}.` }],
          structuredContent: moved,
        };
      } catch (error) {
        return fixable(error);
      }
    },
  );

  // ---- Suppliers and reordering --------------------------------------------

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers",
      description:
        "List your company's suppliers with email, lead time in days, their terms (as the supplier wrote them) and how many " +
        "products each supplies. Use it to find a supplier's exact name for a purchase order.",
      inputSchema: z.object({ search: z.string().trim().min(1).max(120).optional().describe("Part of a supplier's name."), limit }),
      outputSchema: z.object({
        suppliers: z.array(z.object({ name: z.string(), email: z.string(), leadTimeDays: z.number(), terms: z.string().nullable(), products: z.number() })),
      }),
      annotations: READ_ONLY,
    },
    async ({ search, limit }) => {
      const suppliers = await forTenant(sql, orgId, (tx) => listSuppliers(tx, orgId, search ?? null, limit));
      if (suppliers.length === 0) return toolError(search ? `No supplier matches "${search}".` : "Your company has no suppliers yet.");
      return { content: [{ type: "text", text: `${suppliers.length} supplier(s):\n${asText(suppliers)}` }], structuredContent: { suppliers } };
    },
  );

  registerAppTool(
    server,
    "open_reorder_form",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.reorderForm } },
      title: "Open the reorder form",
      description:
        "Show a reorder form in the chat with every low or out-of-stock product, grouped by supplier, with a suggested " +
        "quantity the user can change before raising one purchase order per supplier. Use it for \"let's reorder\", " +
        "\"what should I order?\", \"reorder from Lahore Packaging\". Opening it orders nothing: the form calls " +
        "create_purchase_order when the user presses Raise. To build an order by chat instead, use add_to_po_draft.",
      inputSchema: z.object({ supplier: z.string().trim().min(1).max(120).optional().describe("Only this supplier's low products.") }),
      outputSchema: z.object({
        currency: z.string(),
        autoApproveLimit: z.number(),
        groups: z.array(z.object({ supplier: z.string(), lines: z.array(stockRow.extend({ suggestedQty: z.number() })) })),
      }),
      annotations: READ_ONLY,
    },
    async ({ supplier }) => {
      const { settings } = await readSettings(sql, tenant);
      const groups = await forTenant(sql, orgId, (tx) => reorderSuggestions(tx, orgId, supplier ?? null));
      if (groups.length === 0) return toolError("Nothing is at or below its reorder point, so there is nothing to reorder.");
      const lines = groups.reduce((n, g) => n + g.lines.length, 0);
      return {
        content: [
          {
            type: "text",
            text:
              `Reorder form: ${lines} product(s) from ${groups.length} supplier(s). Nothing is ordered until the user presses Raise. ` +
              `If no form is visible, confirm the quantities with the user, then call create_purchase_order per supplier.\n${asText(groups)}`,
          },
        ],
        structuredContent: { currency: settings.currency, autoApproveLimit: settings.autoApproveLimit, groups },
      };
    },
  );

  // ---- Purchase orders -------------------------------------------------------

  server.registerTool(
    "create_purchase_order",
    {
      title: "Create a purchase order",
      description:
        "Raise a purchase order to ONE supplier when the user has given the supplier and every SKU with its quantity in one go " +
        "(the reorder form also calls this). Every SKU must be supplied by that supplier. At or below the company's auto-approve " +
        "limit it is approved at once; otherwise it waits for a manager. When the order is built over several messages use add_to_po_draft.",
      inputSchema: z.object({
        supplier: z.string().trim().min(1).max(120).describe("The supplier's exact name, as list_suppliers shows it."),
        lines: z
          .array(z.object({ sku: skuField, quantity: z.number().int().min(1).max(100_000).describe("Units to order.") }))
          .min(1)
          .max(50)
          .describe("The lines, 1 to 50, each SKU once."),
        note: noteField.optional().describe("An optional note for the supplier or the approver. Up to 500 characters."),
      }),
      outputSchema: poOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ supplier, lines, note }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      return placePurchaseOrder(sql, tenant, supplier, lines, note);
    },
  );

  server.registerTool(
    "list_purchase_orders",
    {
      title: "List purchase orders",
      description:
        "List your company's purchase orders, newest first, with supplier, status, line count and total. Filter by status: " +
        "pending_approval (waiting for a manager), approved (sent, waiting for delivery), received or cancelled. " +
        "To show one order as a card use show_purchase_order.",
      inputSchema: z.object({
        status: z.enum(["pending_approval", "approved", "received", "cancelled"]).optional().describe("Only orders with this status."),
        limit,
      }),
      outputSchema: z.object({
        orders: z.array(z.object({ poRef: z.string(), supplier: z.string(), status: z.string(), lines: z.number(), total: z.number(), createdAt: z.string() })),
      }),
      annotations: READ_ONLY,
    },
    async ({ status, limit }) => {
      const orders = await forTenant(sql, orgId, (tx) => listPurchaseOrders(tx, orgId, (status as PoStatus | undefined) ?? null, limit));
      if (orders.length === 0) return toolError(status ? `No purchase orders are ${status.replace("_", " ")}.` : "Your company has no purchase orders yet.");
      return { content: [{ type: "text", text: `${orders.length} purchase order(s):\n${asText(orders)}` }], structuredContent: { orders } };
    },
  );

  registerAppTool(
    server,
    "show_purchase_order",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.poCard } },
      title: "Show a purchase order",
      description:
        "Show one purchase order as a card in the chat: supplier, status, every line with cost, the total, and who raised and " +
        "decided it. Use it for \"show PO-1003\" or right after raising, approving or receiving an order.",
      inputSchema: z.object({ poRef }),
      outputSchema: poOutput.extend({ currency: z.string(), canDecide: z.boolean() }),
      annotations: READ_ONLY,
    },
    async ({ poRef }) => {
      try {
        const { settings } = await readSettings(sql, tenant);
        const po = await forTenant(sql, orgId, (tx) => getPurchaseOrder(tx, orgId, poRef));
        return {
          content: [{ type: "text", text: `${po.poRef} to ${po.supplier}: ${po.status}, total ${settings.currency} ${po.total}.\n${asText(po)}` }],
          structuredContent: { ...po, currency: settings.currency, canDecide: tenant.role === "admin" },
        };
      } catch (error) {
        return fixable(error);
      }
    },
  );

  server.registerTool(
    "approve_purchase_order",
    {
      title: "Approve a purchase order",
      description:
        "Approve a purchase order that is waiting for a manager, which commits the company to paying the supplier. " +
        "Managers only. The manager confirms first: the server asks them to type the PO number, or (in a client without " +
        "forms) returns a confirmationToken to send back after their explicit yes.",
      inputSchema: z.object({ poRef, confirmationToken: confirmationTokenField }),
      outputSchema: poOutput.partial().extend(confirmationOutput),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // The guard already refused staff; this is the second, independent check.
      if (tenant.role !== "admin") return toolError("Forbidden (403): only managers can approve purchase orders. Ask a manager.");
      try {
        const { settings } = await readSettings(sql, tenant);
        const po = await forTenant(sql, orgId, (tx) => getPurchaseOrder(tx, orgId, args.poRef));
        if (po.status !== "pending_approval") return toolError(`${po.poRef} is ${po.status.replace("_", " ")}, so there is nothing to approve.`);
        const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
          tool: "approve_purchase_order",
          args,
          summary: `This approves ${po.poRef} to ${po.supplier} for ${settings.currency} ${po.total} (${po.lines.length} line(s)).`,
          typeToConfirm: po.poRef,
          kind: "cost",
        });
        if (gate) return gate as never;
        const approved = await forTenant(sql, orgId, (tx) => approvePurchaseOrder(tx, tenant, po.poRef));
        return {
          content: [{ type: "text", text: `Approved ${approved.poRef}. Send it to ${approved.supplierEmail}; when the goods arrive, call receive_purchase_order.` }],
          structuredContent: approved,
        };
      } catch (error) {
        return fixable(error);
      }
    },
  );

  server.registerTool(
    "cancel_purchase_order",
    {
      title: "Cancel a purchase order",
      description:
        "Cancel a purchase order that is waiting for approval or approved but not yet received. Managers only, and it " +
        "cannot be undone. The manager confirms first by typing the PO number (or, without forms, with a confirmationToken).",
      inputSchema: z.object({ poRef, confirmationToken: confirmationTokenField }),
      outputSchema: poOutput.partial().extend(confirmationOutput),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args, ctx) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") return toolError("Forbidden (403): only managers can cancel purchase orders. Ask a manager.");
      try {
        const po = await forTenant(sql, orgId, (tx) => getPurchaseOrder(tx, orgId, args.poRef));
        if (po.status === "received" || po.status === "cancelled") return toolError(`${po.poRef} is already ${po.status}.`);
        const gate = await confirmFirst(ctx as ConfirmContext, tenant, {
          tool: "cancel_purchase_order",
          args,
          summary: `This cancels ${po.poRef} to ${po.supplier} (${po.status.replace("_", " ")}, ${po.lines.length} line(s)).`,
          typeToConfirm: po.poRef,
        });
        if (gate) return gate as never;
        const cancelled = await forTenant(sql, orgId, (tx) => cancelPurchaseOrder(tx, tenant, po.poRef));
        return {
          content: [{ type: "text", text: `Cancelled ${cancelled.poRef}. Tell ${cancelled.supplierEmail} if it was already sent.` }],
          structuredContent: cancelled,
        };
      } catch (error) {
        return fixable(error);
      }
    },
  );

  server.registerTool(
    "receive_purchase_order",
    {
      title: "Receive a purchase order",
      description:
        "Record that an approved purchase order's goods have arrived: every line is added to stock and the order is marked " +
        "received. It can only happen once per order. Use it for \"the Lahore Packaging delivery came in\" or \"we received PO-1003\".",
      inputSchema: z.object({ poRef }),
      outputSchema: poOutput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ poRef }) => {
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      try {
        const po = await forTenant(sql, orgId, (tx) => receivePurchaseOrder(tx, tenant, poRef));
        const units = po.lines.reduce((n, l) => n + l.quantity, 0);
        return {
          content: [{ type: "text", text: `Received ${po.poRef}: ${units} unit(s) across ${po.lines.length} product(s) added to stock.` }],
          structuredContent: po,
        };
      } catch (error) {
        return fixable(error);
      }
    },
  );

  // ---- The dashboard ------------------------------------------------------------

  registerAppTool(
    server,
    "show_inventory_dashboard",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.dashboard } },
      title: "Show the inventory dashboard",
      description:
        "Show a KPI dashboard of the whole stockroom: stock value, products low and out of stock, purchase orders waiting for " +
        "approval or delivery, units sold per week for 8 weeks, top sellers this month, and the lowest items. Use it for " +
        "overview questions: \"how is the stockroom doing?\", \"give me the weekly picture\", \"what needs my attention?\". " +
        "For a list of individual products use show_stock.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        kpis: z.object({
          products: z.number(),
          stockValue: z.number(),
          lowStock: z.number(),
          outOfStock: z.number(),
          pendingApproval: z.number(),
          awaitingDelivery: z.number(),
          openOrderValue: z.number(),
        }),
        lowStock: z.array(z.object({ sku: z.string(), name: z.string(), onHand: z.number(), reorderPoint: z.number() })),
        weeklySales: z.array(z.object({ week: z.string(), units: z.number() })),
        topSellers: z.array(z.object({ sku: z.string(), name: z.string(), units: z.number() })),
      }),
      annotations: READ_ONLY,
    },
    async () => {
      const { settings } = await readSettings(sql, tenant);
      const data = await forTenant(sql, orgId, (tx) => dashboard(tx, orgId));
      const k = data.kpis;
      return {
        content: [
          {
            type: "text",
            text:
              `Stock value ${settings.currency} ${k.stockValue} across ${k.products} products; ${k.lowStock} low and ${k.outOfStock} out of stock; ` +
              `${k.pendingApproval} purchase order(s) waiting for approval and ${k.awaitingDelivery} for delivery.\n${asText(data)}`,
          },
        ],
        structuredContent: { currency: settings.currency, ...data },
      };
    },
  );

  // ---- Members (managers only), drafts, billing, company -------------------

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: "List the people in your company with their email and role (admin = manager, member = staff). Managers only.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })) }),
      annotations: READ_ONLY,
    },
    async () => {
      if (tenant.role !== "admin") return toolError("Forbidden (403): only managers can list members.");
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ? ORDER BY m.createdAt LIMIT 100`,
      )
        .bind(orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((m) => ({ ...m, joinedAt: String(m.joinedAt) }));
      return { content: [{ type: "text", text: `${members.length} member(s):\n${asText(members)}` }], structuredContent: { members } };
    },
  );

  registerDraftTools(server, tenant, sql);
  registerBillingTools(server, tenant);
  registerCompanyTools(server, tenant, sql);

  return server;
}
