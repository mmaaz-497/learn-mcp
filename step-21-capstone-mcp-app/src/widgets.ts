/**
 * The widgets, served as MCP Apps UI resources.
 *
 * Two halves make a tool show a screen:
 * 1. A RESOURCE with a ui:// address whose content is the widget's HTML, with
 *    the MCP Apps MIME type. That type tells the host to render it in a
 *    sandboxed iframe. Registered here.
 * 2. A TOOL whose _meta.ui.resourceUri points at that address (src/server.ts).
 *
 * A host without MCP Apps ignores _meta.ui and shows the tool's text, which
 * every tool still returns. The HTML holds code only, never data: the data
 * arrives in the tool result, scoped to the caller's company.
 */
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import dashboardHtml from "../dist/widgets/inventory-dashboard/index.html";
import planUsageHtml from "../dist/widgets/plan-usage/index.html";
import poCardHtml from "../dist/widgets/po-card/index.html";
import reorderFormHtml from "../dist/widgets/reorder-form/index.html";
import stockTableHtml from "../dist/widgets/stock-table/index.html";

/** The ui:// addresses tools point at. Change one here, and both halves follow. */
export const WIDGET_URIS = {
  stockTable: "ui://stockroom-inventory/stock-table.html",
  reorderForm: "ui://stockroom-inventory/reorder-form.html",
  poCard: "ui://stockroom-inventory/po-card.html",
  dashboard: "ui://stockroom-inventory/inventory-dashboard.html",
  planUsage: "ui://stockroom-inventory/plan-usage.html",
} as const;

const WIDGETS = [
  { uri: WIDGET_URIS.stockTable, name: "Stock table", description: "Products with stock on hand, reorder point and status, with Show more.", html: stockTableHtml },
  { uri: WIDGET_URIS.reorderForm, name: "Reorder form", description: "Low products by supplier with suggested quantities; raises purchase orders.", html: reorderFormHtml },
  { uri: WIDGET_URIS.poCard, name: "Purchase order", description: "One purchase order: supplier, status, lines and total.", html: poCardHtml },
  { uri: WIDGET_URIS.dashboard, name: "Inventory dashboard", description: "KPIs, weekly sales, top sellers and items to reorder.", html: dashboardHtml },
  { uri: WIDGET_URIS.planUsage, name: "Plan and usage", description: "The company's plan, this month's units used and left, and the plans on offer.", html: planUsageHtml },
];

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description, mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}
