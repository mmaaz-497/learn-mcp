import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import {
  decodeCursor,
  listCustomers,
  listOrders,
  listProducts,
  salesSummary,
  type SummaryGroup,
} from "./orders";
import { QUESTIONS, QUESTION_LIST, QUESTION_NAMES } from "./queries";
import { registerCompanyTools } from "./company";
import { registerPlaybookTools } from "./playbook";
import { attachSkills } from "./skills";
import { embedderFor } from "./embed";
import { registerSearchTools } from "./search";
import { sqlFrom, tenantFrom } from "./tenant";
import { asText, toolError } from "./tool-result";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { WIDGET_URIS, registerWidgets } from "./widgets";
import { placeOrder, registerDraftTools } from "./draft";
import { checkWriteLimit } from "./user-state";
import { registerImportTools } from "./imports";
import { registerReportTools } from "./reports";
import { registerTaskTools } from "./tasks";
import { registerDashboardTool } from "./dashboard";
import { registerBillingTools } from "./billing";
import { registerEventMethods } from "./events";
import { guardTools } from "./guard";
import { CONTROL_CHARS, isRealDate } from "./validation";

/*
 * The production sales server.
 *
 * Every tool below runs its queries inside forTenant(), which opens one
 * transaction and sets app.tenant_id from the VERIFIED TOKEN. Row-level
 * security then filters every statement in that transaction to the caller's
 * company, and refuses to write a row for anyone else. The queries also carry
 * their own org_id filters: the filter says what we meant, the policy saves us
 * when a filter is forgotten.
 *
 * The model still never writes SQL. It picks a tool, a question name or a
 * filter value, and the server runs a statement we wrote, with every value
 * bound as a parameter.
 */

const limit = z.number().int().min(1).max(50).default(10).describe("How many rows to return, 1 to 50. Defaults to 10.");
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD.")
  // Step 16: the shape alone let "2026-13-45" through, and Postgres then
  // refused the cast with an error the model could not act on. A real
  // calendar date is checked here, before any query.
  .refine(isRealDate, "That is not a real calendar date.")
  .describe("A date as YYYY-MM-DD.");


export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  const orgId = tenant.orgId;
  const sql = sqlFrom(ctx.authInfo);
  const server = new McpServer({ name: "learn-mcp-step-20", version: "0.20.0" });

  // ---- Step 16: one gate in front of every tool (src/guard.ts) ----
  // Installed FIRST, so every tool registered below is permission-checked and
  // written to the audit log. A tool registered before this line would skip it.
  guardTools(server, tenant, ctx.authInfo?.scopes ?? [], sql);

  // ---- The widgets' ui:// resources (step 09) ----
  registerWidgets(server);

  // ---- list_orders: filters and cursor pagination ----
  // registerAppTool is registerTool plus the MCP Apps link: _meta.ui.resourceUri
  // tells the host which widget to render with this tool's result.
  registerAppTool(
    server,
    "list_orders",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
      title: "List orders",
      description:
        "List your company's orders, newest first, with the customer, the number of lines and the order total, " +
        "and show them as a table in the chat. Use this when the user wants to see or check individual orders " +
        "(\"show me last week's orders\", \"orders from Karachi Foods\"). " +
        "Filter by date range, customer name or product name. Returns one page at a time, with a nextCursor for " +
        "the next page (the table also has a Show more button). " +
        "For totals or trends use get_sales_summary; to record a new order use add_to_draft, create_order or open_order_form.",
      inputSchema: z.object({
        from: isoDate.optional().describe("Only orders on or after this date."),
        to: isoDate.optional().describe("Only orders on or before this date."),
        customer: z.string().trim().min(1).max(100).optional().describe("Part of the customer's name, for example \"Karachi\"."),
        product: z.string().trim().min(1).max(100).optional().describe("Part of a product name; returns orders containing it."),
        cursor: z.string().max(200).optional().describe("The nextCursor from the previous page. Leave out for the first page."),
        limit,
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_ref: z.string(),
            order_date: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number(),
            total: z.string(),
            note: z.string().nullable(),
          }),
        ),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, cursor, limit }) => {
      const owner = { orgId, userId: tenant.userId };
      const parsedCursor = cursor ? decodeCursor(owner, cursor) : null;
      if (cursor && !parsedCursor) {
        return toolError(
          "That cursor is not valid for this connection. Call list_orders again without a cursor to start from the first page.",
        );
      }
      const result = await forTenant(sql, orgId, (tx) =>
        listOrders(tx, orgId, { from, to, customer, product, cursor: parsedCursor ?? undefined, limit, owner }),
      );
      if (result.orders.length === 0) {
        return toolError("No orders match those filters. Try a wider date range, or list_orders with no filters.");
      }
      const more = result.nextCursor ? ` More pages are available: call again with cursor "${result.nextCursor}".` : "";
      return {
        content: [{ type: "text", text: `${result.orders.length} order(s).${more}\n${asText(result.orders)}` }],
        structuredContent: result,
      };
    },
  );

  // ---- get_sales_summary: totals that fit in context ----
  registerAppTool(
    server,
    "get_sales_summary",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
      title: "Summarize sales",
      description:
        "Total your company's sales grouped by ONE of month, product or customer, optionally within a date range, " +
        "and show them as a single bar chart in the chat, with up to 50 rows. Use this when the user wants one view " +
        "in depth (\"chart our sales by month, every month\", \"rank ALL our customers by revenue\"). " +
        // Step 19: ChatGPT picked this tool for "show me sales for the first half of 2026", an overview
        // question, because this description used to claim every trend and "top" question.
        "For overview questions (\"show me sales for a period\", \"how did we do last quarter?\", \"best customers\", " +
        "\"forecast\") use show_sales_dashboard, which shows KPIs, the trend and the top five together. " +
        "Use list_orders instead when the user wants to see the individual orders.",
      inputSchema: z.object({
        by: z.enum(["month", "product", "customer"]).describe("What to group the totals by."),
        from: isoDate.optional().describe("Only include orders on or after this date."),
        to: isoDate.optional().describe("Only include orders on or before this date."),
        limit,
      }),
      outputSchema: z.object({
        by: z.string(),
        rows: z.array(
          z.object({
            group_key: z.string(),
            orders: z.number(),
            units: z.number(),
            revenue: z.string(),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ by, from, to, limit }) => {
      const rows = await forTenant(sql, orgId, (tx) =>
        salesSummary(tx, orgId, by as SummaryGroup, from ?? null, to ?? null, limit),
      );
      if (rows.length === 0) {
        return toolError("No sales match that range. Try a wider date range, or leave the dates out.");
      }
      return {
        content: [{ type: "text", text: `Sales by ${by} (${rows.length} rows):\n${asText(rows)}` }],
        structuredContent: { by, rows },
      };
    },
  );

  // ---- list_customers: the lookup create_order needs ----
  server.registerTool(
    "list_customers",
    {
      title: "List customers",
      description:
        "List your company's customers with their email address, city and how many orders they have placed. " +
        "Use this to find the email that create_order needs, or to answer questions about who your customers are.",
      inputSchema: z.object({
        search: z.string().trim().min(1).max(100).optional().describe('Part of a customer name, for example "Karachi".'),
        limit,
      }),
      outputSchema: z.object({
        customers: z.array(
          z.object({ name: z.string(), email: z.string(), city: z.string(), orders: z.number() }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ search, limit }) => {
      const customers = await forTenant(sql, orgId, (tx) => listCustomers(tx, orgId, search ?? null, limit));
      if (customers.length === 0) {
        return toolError(
          search ? `No customer in your company matches "${search}".` : "Your company has no customers yet.",
        );
      }
      return {
        content: [{ type: "text", text: `${customers.length} customer(s):\n${asText(customers)}` }],
        structuredContent: { customers },
      };
    },
  );

  // ---- create_order: the first tool that writes ----
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new sales order for an existing customer, with one or more product lines. " +
        "Call this directly only when the user has already given the customer, the date and every product with its quantity; " +
        "when details are missing or the user is building the order over several messages, use add_to_draft instead " +
        "(or open_order_form if they ask for the form). " +
        "Name the customer by name or by email; the customer must already exist, and every product name must match your catalogue exactly. " +
        "The price charged is the product's current list price, saved on the order so later price changes do not alter it. " +
        "The order and all its lines are saved together or not at all. Saving it raises an order.created event " +
        "(and sales.threshold_reached when the month reaches its sales target).",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1)
          .max(254)
          .optional()
          .describe('An existing customer in your company, by name ("Karachi Foods") or by email.'),
        // The field this tool used to require. A client that cached the older
        // tool definition keeps sending it, and refusing that call would break
        // it for no reason. Renaming a required field is a breaking change, so
        // the old name stays accepted.
        customerEmail: z
          .string()
          .trim()
          .min(1)
          .max(254)
          .optional()
          .describe("Deprecated alias for `customer`. Prefer `customer`, which also accepts a name."),
        orderDate: isoDate.describe("The date of the order, as YYYY-MM-DD."),
        lines: z
          .array(
            z.object({
              product: z.string().trim().min(1).max(200).describe("The product's exact name."),
              quantity: z.number().int().min(1).max(10000).describe("How many units, 1 to 10000."),
            }),
          )
          .min(1)
          .max(50)
          .describe("The order's lines, 1 to 50. Each product may appear only once."),
        // Step 16: free text, so tightly bounded: at most 500 characters and no
        // control characters (the table checks the same, as a second guard).
        note: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .refine((text) => !CONTROL_CHARS.test(text), "The note may not contain control characters.")
          .optional()
          .describe("An optional note the user wants kept with the order, e.g. \"deliver after 5 pm\". Up to 500 characters."),
      }),
      outputSchema: z.object({
        orderRef: z.string(),
        orderDate: z.string(),
        customer: z.string(),
        lines: z.number(),
        total: z.number(),
      }),
      // It writes, so no readOnlyHint. It is not destructive: it adds a row and
      // removes nothing. Not idempotent: calling twice records two orders.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, customerEmail, orderDate, lines, note }) => {
      // Step 11: every write tool takes a slot from the user's rate limit first.
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      const customerRef = customer ?? customerEmail;
      if (!customerRef) {
        return toolError(
          'Say which customer this order is for, in `customer`: a name such as "Karachi Foods", or the customer\'s email.',
        );
      }
      // The checks and the insert are shared with submit_draft (src/draft.ts).
      return placeOrder(sql, tenant, customerRef, orderDate, lines, note);
    },
  );

  // ---- Draft orders, kept in the user's Durable Object (step 11) ----
  registerDraftTools(server, tenant, sql);

  // ---- Step 12: bulk_import_orders and get_import_status (src/imports.ts) ----
  registerImportTools(server, tenant, sql);

  // ---- Step 13: start_sales_report, get_report_status and approve_report (src/reports.ts) ----
  // The work itself runs in the SalesReportWorkflow (src/report-workflow.ts).
  registerReportTools(server, tenant, sql);

  // ---- Step 14: generate_sales_report as an MCP task, plus tasks/get,
  // tasks/update and tasks/cancel (src/tasks.ts). The same Workflow does the work.
  registerTaskTools(server, tenant, sql);

  // ---- Step 19: the intent-driven dashboard (src/dashboard.ts) ----
  registerDashboardTool(server, tenant, sql);

  // ---- Step 20: get_my_plan and upgrade_plan (src/billing.ts) ----
  registerBillingTools(server, tenant);

  // ---- Step 15: events (order.created, sales.threshold_reached): events/list,
  // events/poll, events/subscribe, events/unsubscribe, and list_recent_events
  // for clients without the extension (src/events.ts).
  registerEventMethods(server, tenant, sql);

  // ---- open_order_form: the order-entry screen (step 09) ----
  // It reads and changes nothing itself. It hands the form the lists it needs
  // (customers and the catalogue); the FORM then calls create_order through the
  // host when the user presses Save. That call arrives at /mcp with the same
  // user's token, so create_order resolves the company again and row-level
  // security applies exactly as for a call the model makes.
  registerAppTool(
    server,
    "open_order_form",
    {
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
      title: "Open the order form",
      description:
        "Show an order-entry form in the chat, with your company's customers and products to pick from, " +
        "so the user can fill in and save a new order themselves. Use this ONLY when the user asks for the form " +
        "or wants to fill the order in by hand (\"show me the order form\", \"let me enter an order myself\"). " +
        "When the user starts or builds an order in the conversation (\"start an order for Karachi Foods\", " +
        "\"add 10 of the LP-220\"), use add_to_draft instead. Pass `customer` if the user named one. " +
        "The form saves only when the user presses its Save button; you cannot submit it for them, and " +
        "it is separate from the draft order. Opening it records nothing.",
      inputSchema: z.object({
        customer: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Part of a customer's name to pre-select in the form, if the user named one."),
      }),
      outputSchema: z.object({
        customers: z.array(z.object({ name: z.string(), email: z.string() })),
        products: z.array(z.object({ name: z.string(), list_price: z.string() })),
        preselectedCustomer: z.string().nullable(),
        today: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ customer }) => {
      // 50 of each keeps the result small for the chat; a company with a
      // bigger catalogue would need a search box that calls back for more.
      const { customers, products } = await forTenant(sql, orgId, async (tx) => ({
        customers: (await listCustomers(tx, orgId, null, 50)).map((c) => ({
          name: c.name as string,
          email: c.email as string,
        })),
        products: await listProducts(tx, orgId, 50),
      }));
      if (customers.length === 0 || products.length === 0) {
        return toolError(
          "Your company needs at least one customer and one product before an order can be entered.",
        );
      }
      const wanted = customer?.toLowerCase();
      const preselectedCustomer = wanted
        ? (customers.find((c) => c.name.toLowerCase().includes(wanted))?.email ?? null)
        : null;
      const today = new Date().toISOString().slice(0, 10);
      return {
        content: [
          {
            type: "text",
            text:
              `Opened the order form with ${customers.length} customer(s) and ${products.length} product(s). ` +
              "Nothing is saved until the user presses Save in the form. " +
              "If no form is visible, ask the user for the customer, the date and each product with its quantity, then call create_order.",
          },
        ],
        structuredContent: { customers, products, preselectedCustomer, today },
      };
    },
  );

  // ---- The schema and the named questions, from step 05 ----
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "List the sales tables with their columns, primary keys and foreign keys. " +
        "Use this to explain how the data is organised. It returns structure only, never any company's data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            table: z.string(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(z.object({ columns: z.array(z.string()), references: z.string() })),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const { columns, keys } = await forTenant(sql, orgId, async (tx) => ({
        columns: await tx`
          SELECT table_name, column_name, data_type, is_nullable
          FROM information_schema.columns
          WHERE table_schema = 'sales'
          ORDER BY table_name, ordinal_position`,
        keys: await tx`
          SELECT tc.table_name, tc.constraint_type, kcu.column_name, ccu.table_name AS referenced_table
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
          LEFT JOIN information_schema.constraint_column_usage ccu
            ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
          WHERE tc.table_schema = 'sales' AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')
          ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`,
      }));

      const tables = [...new Set(columns.map((c) => c.table_name as string))].map((table) => ({
        table,
        columns: columns
          .filter((c) => c.table_name === table)
          .map((c) => ({ name: c.column_name as string, type: c.data_type as string, nullable: c.is_nullable === "YES" })),
        primaryKey: keys.filter((k) => k.table_name === table && k.constraint_type === "PRIMARY KEY").map((k) => k.column_name as string),
        foreignKeys: Object.values(
          keys
            .filter((k) => k.table_name === table && k.constraint_type === "FOREIGN KEY")
            .reduce<Record<string, { columns: string[]; references: string }>>((grouped, k) => {
              const target = k.referenced_table as string;
              grouped[target] ??= { columns: [], references: `sales.${target}` };
              grouped[target].columns.push(k.column_name as string);
              return grouped;
            }, {}),
        ),
      }));

      const summary = tables
        .map((t) => `sales.${t.table} (${t.columns.map((c) => c.name).join(", ")}) PK(${t.primaryKey.join(", ")})`)
        .join("\n");
      return { content: [{ type: "text", text: `${summary}\n\n${asText(tables)}` }], structuredContent: { tables } };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of these questions about your company's sales, using a query written and reviewed by the server:\n" +
        `${QUESTION_LIST}\n` +
        "Pick the closest question by name. For paging through orders use list_orders, and for totals in a date range use get_sales_summary.",
      inputSchema: z.object({
        question: z.enum(QUESTION_NAMES).describe("Which of the listed questions to answer."),
        limit,
      }),
      outputSchema: z.object({
        question: z.string(),
        rowCount: z.number(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, limit }) => {
      const rows = await forTenant(sql, orgId, (tx) => QUESTIONS[question].run(tx, orgId, limit));
      if (rows.length === 0) {
        return toolError(`No data for "${question}" in your company yet.`);
      }
      return {
        content: [{ type: "text", text: `${question} (${rows.length} rows):\n${asText(rows)}` }],
        structuredContent: { question, rowCount: rows.length, rows },
      };
    },
  );

  // ---- The admin-only tool from step 04 ----
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in your company with their email and role (admin or member). Only company admins can use this tool.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ name: z.string(), email: z.string(), role: z.string(), joinedAt: z.string() })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (tenant.role !== "admin") {
        return toolError(
          "Forbidden (403): only company admins can list members. Your role is member. Ask a company admin if you need this list.",
        );
      }
      const { results } = await env.DB.prepare(
        `SELECT u.name AS name, u.email AS email, m.role AS role, m.createdAt AS joinedAt
           FROM member m JOIN user u ON u.id = m.userId
          WHERE m.organizationId = ?
          ORDER BY m.createdAt
          LIMIT 100`,
      )
        .bind(orgId)
        .all<{ name: string; email: string; role: string; joinedAt: string | number }>();
      const members = results.map((m) => ({ ...m, joinedAt: String(m.joinedAt) }));
      return {
        content: [{ type: "text", text: `Your company has ${members.length} member(s):\n${asText(members)}` }],
        structuredContent: { members },
      };
    },
  );

  // ---- The company tools from step 07 (settings, members, which company) ----
  registerCompanyTools(server, tenant, sql);

  // ---- Search by meaning (step 08) ----
  // The embedder is passed in rather than reached for inside the tools, so a
  // test can hand over the deterministic one and run without the network.
  registerSearchTools(server, tenant, sql, embedderFor(env));

  // ---- The company playbook, and the skills built from it (step 10) ----
  registerPlaybookTools(server, tenant, sql);
  // Must happen before the handler connects this server, which is why it is
  // here and not in a tool call. The source it installs reads the playbook
  // for THIS request's company only.
  attachSkills(server, tenant, sql);

  return server;
}
