import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant } from "./db";
import {
  OrderError,
  createOrder,
  decodeCursor,
  listCustomers,
  listOrders,
  salesSummary,
  type SummaryGroup,
} from "./orders";
import { QUESTIONS, QUESTION_LIST, QUESTION_NAMES } from "./queries";
import { registerCompanyTools } from "./company";
import { embedderFor } from "./embed";
import { registerSearchTools } from "./search";
import { sqlFrom, tenantFrom } from "./tenant";
import { asText, toolError } from "./tool-result";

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
  .describe("A date as YYYY-MM-DD.");


export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  const orgId = tenant.orgId;
  const sql = sqlFrom(ctx.authInfo);
  const server = new McpServer({ name: "learn-mcp-step-08", version: "0.8.0" });

  // ---- list_orders: filters and cursor pagination ----
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, with the customer, the number of lines and the order total. " +
        "Filter by date range, customer name or product name. Returns one page; if the result has a nextCursor, " +
        "call again with that cursor for the next page. For totals rather than individual orders, use get_sales_summary.",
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
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total your company's sales grouped by month, product or customer, optionally within a date range. " +
        "Use this for questions about totals or trends; use list_orders when the individual orders are what matters.",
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
        "Name the customer by name or by email; the customer must already exist, and every product name must match your catalogue exactly. " +
        "The price charged is the product's current list price, saved on the order so later price changes do not alter it. " +
        "The order and all its lines are saved together or not at all.",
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
    async ({ customer, customerEmail, orderDate, lines }) => {
      const customerRef = customer ?? customerEmail;
      if (!customerRef) {
        return toolError(
          'Say which customer this order is for, in `customer`: a name such as "Karachi Foods", or the customer\'s email.',
        );
      }
      const duplicates = lines.map((line) => line.product).filter((name, i, all) => all.indexOf(name) !== i);
      if (duplicates.length > 0) {
        return toolError(
          `Each product may appear only once in an order. Repeated: ${[...new Set(duplicates)].join(", ")}. Add the quantities together instead.`,
        );
      }
      try {
        const order = await forTenant(sql, orgId, (tx) => createOrder(tx, orgId, customerRef, orderDate, lines));
        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.orderRef} for ${order.customer}: ${order.lines} line(s), total ${order.total}.`,
            },
          ],
          structuredContent: order,
        };
      } catch (error) {
        // A validation problem the caller can fix. Anything else is a real
        // fault and is left to throw, so it is not reported as a tool result.
        if (error instanceof OrderError) return toolError(error.message);
        throw error;
      }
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

  return server;
}
