import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { db } from "./db";
import { QUESTIONS, QUESTION_LIST, QUESTION_NAMES } from "./queries";
import { tenantFrom } from "./tenant";

/*
 * The sales server. Three read-only tools over the Neon database, plus the
 * admin-only members tool from step 04.
 *
 * The rule that matters most here: the model never writes SQL. It picks a
 * question by name, and the server runs a query we wrote, with the company id
 * from the verified token bound as a parameter. There is nothing the model can
 * type that changes which rows come back, or which company's rows they are.
 */

const limit = z
  .number()
  .int()
  .min(1)
  .max(50)
  .default(10)
  .describe("How many rows to return, 1 to 50. Defaults to 10.");

function toolError(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/** Numbers come back from Postgres as strings; make them readable for the model. */
function asText(rows: Record<string, unknown>[]): string {
  return JSON.stringify(rows, null, 2);
}

export function createServer(ctx: McpRequestContext): McpServer {
  const tenant = tenantFrom(ctx.authInfo);
  const orgId = tenant.orgId;
  const sql = db();
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.5.0" });

  // ---- 1. The shape of the database ----
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "List the sales tables with their columns, primary keys and foreign keys. " +
        "Use this to explain how the data is organised, or before answering a question about the design. " +
        "It returns structure only, never any company's data; use answer_business_question for figures.",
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
      const columns = await sql`
        SELECT table_name, column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'sales'
        ORDER BY table_name, ordinal_position`;

      const keys = await sql`
        SELECT tc.table_name,
               tc.constraint_type,
               kcu.column_name,
               kcu.ordinal_position,
               ccu.table_name AS referenced_table
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
        LEFT JOIN information_schema.constraint_column_usage ccu
          ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
        WHERE tc.table_schema = 'sales'
          AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY')
        ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position`;

      const tables = [...new Set(columns.map((c) => c.table_name as string))].map((table) => ({
        table,
        columns: columns
          .filter((c) => c.table_name === table)
          .map((c) => ({ name: c.column_name as string, type: c.data_type as string, nullable: c.is_nullable === "YES" })),
        primaryKey: keys
          .filter((k) => k.table_name === table && k.constraint_type === "PRIMARY KEY")
          .map((k) => k.column_name as string),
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
      return {
        content: [{ type: "text", text: `${summary}\n\n${asText(tables)}` }],
        structuredContent: { tables },
      };
    },
  );

  // ---- 2. Ten named business questions ----
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of these questions about your company's sales, using a query written and reviewed by the server:\n" +
        `${QUESTION_LIST}\n` +
        "Pick the closest question by name. If none fits, say so rather than guessing; this tool does not accept SQL.",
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
      const rows = await QUESTIONS[question].run(sql, orgId, limit);
      if (rows.length === 0) {
        return toolError(
          `No data for "${question}" in your company yet. If this company was just created, its sales data has not been loaded.`,
        );
      }
      return {
        content: [{ type: "text", text: `${question} (${rows.length} rows):\n${asText(rows)}` }],
        structuredContent: { question, rowCount: rows.length, rows },
      };
    },
  );

  // ---- 3. The old spreadsheet against the normalized tables ----
  server.registerTool(
    "compare_designs",
    {
      title: "Compare the spreadsheet with the normalized tables",
      description:
        "Show what the original flat spreadsheet gets wrong that the normalized tables get right. Comparisons:\n" +
        "- customer_cities: how many different cities each customer has in each design (the update anomaly)\n" +
        "- product_catalogue: how many distinct products each design thinks exist (multi-value cells invent products)\n" +
        "- revenue_total: total revenue in each design, and why they differ\n" +
        "Use this to explain why the data was normalized, not to answer ordinary sales questions.",
      inputSchema: z.object({
        comparison: z
          .enum(["customer_cities", "product_catalogue", "revenue_total"])
          .describe("Which comparison to run."),
      }),
      outputSchema: z.object({
        comparison: z.string(),
        flat: z.array(z.record(z.string(), z.unknown())),
        normalized: z.array(z.record(z.string(), z.unknown())),
        finding: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ comparison }) => {
      let flat: Record<string, unknown>[];
      let normalized: Record<string, unknown>[];
      let finding: string;

      if (comparison === "customer_cities") {
        flat = await sql`
          SELECT customer_name AS customer, count(DISTINCT customer_city) AS cities,
                 string_agg(DISTINCT customer_city, ', ') AS city_values
          FROM staging.flat_sales
          GROUP BY customer_name
          HAVING count(DISTINCT customer_city) > 1`;
        normalized = await sql`
          SELECT name AS customer, 1 AS cities, city AS city_values
          FROM sales.customers
          WHERE org_id = ${orgId}
          ORDER BY name`;
        finding =
          flat.length > 0
            ? `In the spreadsheet ${flat.length} customer(s) have more than one city, because the city is copied onto every order line. In the normalized tables the city is stored once per customer, and UNIQUE (org_id, email) makes a second row for the same customer impossible.`
            : "No customer in the spreadsheet currently has two cities, but nothing stops it: the city is stored once per order line.";
      } else if (comparison === "product_catalogue") {
        flat = await sql`
          SELECT count(DISTINCT products) AS distinct_product_values,
                 count(*) FILTER (WHERE products LIKE '%,%') AS rows_with_several_products_in_one_cell
          FROM staging.flat_sales`;
        normalized = await sql`
          SELECT count(*) AS products,
                 count(*) FILTER (WHERE NOT EXISTS (
                   SELECT 1 FROM sales.order_items i
                   WHERE i.org_id = p.org_id AND i.product_id = p.product_id)) AS products_never_sold
          FROM sales.products p
          WHERE p.org_id = ${orgId}`;
        finding =
          "The spreadsheet counts a cell like 'USB Cable 2m, Scanner Stand SS-1' as one more product that does not exist, and it cannot hold a product nobody has ordered yet (the insert anomaly). The products table holds one row per real product, whether or not it has ever been sold.";
      } else {
        flat = await sql`
          SELECT round(sum(line_total), 2) AS revenue, count(*) AS rows
          FROM staging.flat_sales`;
        normalized = await sql`
          SELECT round(sum(i.quantity * i.unit_price), 2) AS revenue, count(*) AS order_lines
          FROM sales.order_items i
          WHERE i.org_id = ${orgId}`;
        finding =
          "The grand totals agree, so normalizing lost no money. What the spreadsheet cannot do is break that revenue down by product: a cell holding two products carries one combined price, and the split between them was never recorded. The normalized tables answer the breakdown; the spreadsheet never can.";
      }

      return {
        content: [
          {
            type: "text",
            text: `${comparison}\n\nFlat spreadsheet:\n${asText(flat)}\n\nNormalized tables:\n${asText(normalized)}\n\n${finding}`,
          },
        ],
        structuredContent: { comparison, flat, normalized, finding },
      };
    },
  );

  // ---- The admin-only tool from step 04, unchanged ----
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

  return server;
}
