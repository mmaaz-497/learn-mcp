/**
 * The widgets, served as MCP Apps UI resources.
 *
 * Two halves make a tool show a screen:
 * 1. A RESOURCE with a ui:// address whose content is the widget's HTML, with
 *    the MCP Apps MIME type ("text/html;profile=mcp-app"). That type is how the
 *    host knows to render the HTML in a sandboxed iframe instead of showing it
 *    as text. Registered here.
 * 2. A TOOL whose _meta.ui.resourceUri points at that address. Set where each
 *    tool is registered (src/server.ts), with registerAppTool.
 *
 * When the model calls the tool, the host reads the resource, renders it, and
 * passes the tool's result into it. A host without MCP Apps ignores _meta.ui
 * and shows the tool's text content, which every tool still returns.
 *
 * The HTML is built by `npm run build:widgets` (scripts/build-widgets.ts) and
 * imported as a string: Wrangler bundles .html files as text by default. Each
 * file holds no data, only code, so it is the same for every company and safe
 * to cache. The data arrives later, in the tool result, scoped to the caller.
 */
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import ordersTableHtml from "../dist/widgets/orders-table/index.html";
import salesChartHtml from "../dist/widgets/sales-chart/index.html";
import orderFormHtml from "../dist/widgets/order-form/index.html";
import taskStatusHtml from "../dist/widgets/task-status/index.html";
import salesDashboardHtml from "../dist/widgets/sales-dashboard/index.html";
import planUsageHtml from "../dist/widgets/plan-usage/index.html";

/** The ui:// addresses tools point at. Change one here, and both halves follow. */
export const WIDGET_URIS = {
  ordersTable: "ui://stockroom/orders-table.html",
  salesChart: "ui://stockroom/sales-chart.html",
  orderForm: "ui://stockroom/order-form.html",
  // Step 14: a sales report's progress, then its totals.
  taskStatus: "ui://stockroom/task-status.html",
  // Step 19: the dashboard the model composes from approved panels.
  salesDashboard: "ui://stockroom/sales-dashboard.html",
  // Step 20: the plan and this month's usage. No checkout inside it.
  planUsage: "ui://stockroom/plan-usage.html",
} as const;

const WIDGETS = [
  {
    uri: WIDGET_URIS.ordersTable,
    name: "Orders table",
    description: "A table of the company's orders, with a button to load the next page.",
    html: ordersTableHtml,
  },
  {
    uri: WIDGET_URIS.salesChart,
    name: "Sales chart",
    description: "A bar chart of sales totals by month, product or customer.",
    html: salesChartHtml,
  },
  {
    uri: WIDGET_URIS.orderForm,
    name: "Order form",
    description: "A form for entering a new order, which saves it through create_order.",
    html: orderFormHtml,
  },
  {
    uri: WIDGET_URIS.taskStatus,
    name: "Report status",
    description: "A sales report's progress while it is built, then its totals.",
    html: taskStatusHtml,
  },
  {
    uri: WIDGET_URIS.salesDashboard,
    name: "Sales dashboard",
    description:
      "A dashboard of one to four panels (KPI cards, revenue trend with forecast, top products or customers, " +
      "recent orders, draft order, import and report status), chosen for the user's question.",
    html: salesDashboardHtml,
  },
  {
    uri: WIDGET_URIS.planUsage,
    name: "Plan and usage",
    description: "The company's plan, this month's units used and left, and the plans on offer.",
    html: planUsageHtml,
  },
];

export function registerWidgets(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(
      server,
      widget.name,
      widget.uri,
      { description: widget.description, mimeType: RESOURCE_MIME_TYPE },
      async () => ({
        contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
      }),
    );
  }
}
