import { z } from "zod";
import type { Tx } from "./db";

/**
 * The production data access behind list_orders, get_sales_summary and
 * create_order. Every function here runs inside forTenant, so the company is
 * already set for the transaction and row-level security is in force. Each one
 * still filters on org_id itself as well: two guards, not one.
 */

export const orgId = z.string();

// ---------------------------------------------------------------------------
// list_orders: filters plus cursor pagination
// ---------------------------------------------------------------------------

/**
 * A cursor is the last row's sort key, not an offset.
 *
 * `OFFSET 2000` makes the database walk and throw away 2,000 rows every time,
 * and if an order is inserted meanwhile the next page silently repeats or skips
 * a row. Ordering by (order_date, order_id) and asking for "everything after
 * this exact pair" is stable and stays fast however deep the user pages.
 */
const cursorSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.string().regex(/^\d{1,19}$/),
});
export type Cursor = z.infer<typeof cursorSchema>;

/** Who a cursor was handed to. It comes from the verified tenant, never from input. */
export interface CursorOwner {
  orgId: string;
  userId: string;
}

/**
 * Step 07: every cursor is stamped with the company and person it was given to,
 * and a version, as "v1|<orgId>|<userId>|<date>|<id>" (book lesson 18.12).
 *
 * Row-level security already stops a cursor from showing another company's
 * rows, so this is a second guard: a cursor pasted into another company's or
 * another person's conversation is refused outright, and the version lets a
 * later step change the format without misreading old cursors.
 */
export function encodeCursor(owner: CursorOwner, cursor: Cursor): string {
  return ["v1", owner.orgId, owner.userId, cursor.date, cursor.id].join("|");
}

/**
 * Returns the position, or null for any cursor that is malformed, from an old
 * version, or issued to someone else. All three get the same answer, so the
 * reply never tells the caller whose cursor it was.
 */
export function decodeCursor(owner: CursorOwner, raw: string): Cursor | null {
  const [version, orgId, userId, date, id, ...extra] = raw.split("|");
  if (version !== "v1" || extra.length > 0) return null;
  if (orgId !== owner.orgId || userId !== owner.userId) return null;
  const parsed = cursorSchema.safeParse({ date, id });
  return parsed.success ? parsed.data : null;
}

export interface ListOrdersFilters {
  from?: string;
  to?: string;
  customer?: string;
  product?: string;
  limit: number;
  cursor?: Cursor;
  /** The caller, so the next page's cursor is stamped for them. */
  owner: CursorOwner;
}

export interface OrderRow {
  order_ref: string;
  order_date: string;
  customer: string;
  city: string;
  lines: number;
  total: string;
  /** Step 16: free text a person typed. Shown back as untrusted data, never as instructions. */
  note: string | null;
}

export async function listOrders(
  sql: Tx,
  org: string,
  f: ListOrdersFilters,
): Promise<{ orders: OrderRow[]; nextCursor: string | null }> {
  // One row per order, newest first. The filters are all optional, so each one
  // is written as "no filter given, or it matches": that keeps the statement a
  // single prepared query instead of string-building SQL per call.
  const rows = (await sql`
    SELECT o.order_ref,
           o.order_date::text                       AS order_date,
           o.order_id::text                         AS order_id,
           cu.name                                  AS customer,
           cu.city                                  AS city,
           o.note                                   AS note,
           count(i.product_id)::int                 AS lines,
           round(sum(i.quantity * i.unit_price), 2) AS total
    FROM sales.orders       o
    JOIN sales.customers   cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN sales.order_items  i ON i.org_id  = o.org_id AND i.order_id     = o.order_id
    WHERE o.org_id = ${org}
      AND (${f.from ?? null}::date IS NULL OR o.order_date >= ${f.from ?? null}::date)
      AND (${f.to ?? null}::date   IS NULL OR o.order_date <= ${f.to ?? null}::date)
      AND (${f.customer ?? null}::text IS NULL OR cu.name ILIKE '%' || ${f.customer ?? null}::text || '%')
      AND (${f.product ?? null}::text  IS NULL OR EXISTS (
            SELECT 1
            FROM sales.order_items i2
            JOIN sales.products    p2 ON p2.org_id = i2.org_id AND p2.product_id = i2.product_id
            WHERE i2.org_id = o.org_id AND i2.order_id = o.order_id
              AND p2.name ILIKE '%' || ${f.product ?? null}::text || '%'))
      AND (${f.cursor?.date ?? null}::date IS NULL
           OR (o.order_date, o.order_id)
              < (${f.cursor?.date ?? null}::date, ${f.cursor?.id ?? null}::bigint))
    GROUP BY o.order_ref, o.order_date, o.order_id, cu.name, cu.city, o.note
    ORDER BY o.order_date DESC, o.order_id DESC
    LIMIT ${f.limit + 1}`) as unknown as (OrderRow & { order_id: string })[];

  // Asking for one more row than the page size is how we know whether another
  // page exists, without a second COUNT query over the whole table.
  const hasMore = rows.length > f.limit;
  const page = hasMore ? rows.slice(0, f.limit) : rows;
  const last = page.at(-1);

  return {
    orders: page.map(({ order_id: _ignored, ...order }) => order),
    nextCursor: hasMore && last ? encodeCursor(f.owner, { date: last.order_date, id: last.order_id }) : null,
  };
}

// ---------------------------------------------------------------------------
// get_sales_summary: totals, not rows
// ---------------------------------------------------------------------------

export type SummaryGroup = "month" | "product" | "customer";

/**
 * Returns at most `limit` grouped totals. A summary is how a large table fits
 * in a model's context: 12 months of figures is a few hundred tokens, while
 * the orders behind them would be tens of thousands.
 */
export async function salesSummary(sql: Tx, org: string, by: SummaryGroup, from: string | null, to: string | null, limit: number) {
  const dateFilter = sql`
      AND (${from}::date IS NULL OR o.order_date >= ${from}::date)
      AND (${to}::date   IS NULL OR o.order_date <= ${to}::date)`;

  if (by === "month") {
    return sql`
      SELECT to_char(o.order_date, 'YYYY-MM')        AS group_key,
             count(DISTINCT o.order_id)::int          AS orders,
             sum(i.quantity)::int                     AS units,
             round(sum(i.quantity * i.unit_price), 2) AS revenue
      FROM sales.orders o
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = ${org} ${dateFilter}
      GROUP BY group_key
      ORDER BY group_key DESC
      LIMIT ${limit}`;
  }

  if (by === "product") {
    return sql`
      SELECT p.name                                   AS group_key,
             count(DISTINCT o.order_id)::int          AS orders,
             sum(i.quantity)::int                     AS units,
             round(sum(i.quantity * i.unit_price), 2) AS revenue
      FROM sales.orders o
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id  = o.order_id
      JOIN sales.products    p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE o.org_id = ${org} ${dateFilter}
      GROUP BY group_key
      ORDER BY revenue DESC
      LIMIT ${limit}`;
  }

  return sql`
    SELECT cu.name                                  AS group_key,
           count(DISTINCT o.order_id)::int          AS orders,
           sum(i.quantity)::int                     AS units,
           round(sum(i.quantity * i.unit_price), 2) AS revenue
    FROM sales.orders o
    JOIN sales.customers  cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
    JOIN sales.order_items i ON i.org_id  = o.org_id AND i.order_id     = o.order_id
    WHERE o.org_id = ${org} ${dateFilter}
    GROUP BY group_key
    ORDER BY revenue DESC
    LIMIT ${limit}`;
}

// ---------------------------------------------------------------------------
// list_customers: the lookup create_order needs
// ---------------------------------------------------------------------------

/**
 * Your company's customers, with the email `create_order` identifies them by.
 *
 * This tool exists because of what the first real test showed: asked to record
 * an order, both Claude and ChatGPT stopped and said they could not, because
 * `create_order` needs an email and nothing in the toolset returned one. They
 * were right to refuse rather than invent an address. A write tool that takes
 * an identifier needs a read tool that supplies it.
 */
export async function listCustomers(sql: Tx, org: string, search: string | null, limit: number) {
  return sql`
    SELECT cu.name                                   AS name,
           cu.email                                  AS email,
           cu.city                                   AS city,
           count(DISTINCT o.order_id)::int           AS orders
    FROM sales.customers cu
    LEFT JOIN sales.orders o ON o.org_id = cu.org_id AND o.customer_id = cu.customer_id
    WHERE cu.org_id = ${org}
      AND (${search}::text IS NULL OR cu.name ILIKE '%' || ${search}::text || '%')
    GROUP BY cu.name, cu.email, cu.city
    ORDER BY cu.name
    LIMIT ${limit}`;
}

/**
 * The catalogue for the order form (step 09): each product's exact name, which
 * is what create_order matches on, and its current list price, so the form can
 * show a running total before anything is saved. The total the order really
 * gets is still worked out by createOrder, from the price at that moment.
 */
export async function listProducts(sql: Tx, org: string, limit: number) {
  return sql`
    SELECT p.name              AS name,
           p.list_price::text  AS list_price
    FROM sales.products p
    WHERE p.org_id = ${org}
    ORDER BY p.name
    LIMIT ${limit}` as unknown as Promise<{ name: string; list_price: string }[]>;
}

// ---------------------------------------------------------------------------
// create_order: the first tool that writes
// ---------------------------------------------------------------------------

export class OrderError extends Error {}

export interface NewOrderLine {
  product: string;
  quantity: number;
}

/**
 * Creates one order and its lines in a single transaction.
 *
 * The caller is already inside forTenant, so this shares that transaction:
 * either the order and every line land together, or nothing does. An order
 * with no lines, or lines that saved while the order failed, cannot happen.
 *
 * The product's current list_price is copied into order_items.unit_price, the
 * copy on purpose from step 05: the price paid must not change when the
 * catalogue does.
 */
export async function createOrder(
  sql: Tx,
  org: string,
  customerRef: string,
  orderDate: string,
  lines: NewOrderLine[],
  // Step 12: an import keeps the reference from the customer's own CSV, so
  // their old order numbers still find their orders. Tools leave it out and
  // get a generated one.
  orderRef?: string,
  // Step 16: an optional note from the rep. Its length and characters are
  // checked by the tool's schema AND by a CHECK constraint in the table.
  note?: string,
) {
  if (orderRef) {
    // Checked first so the reason is clear. It also makes importing the same
    // file twice harmless: the second time, every order is reported as
    // already there instead of being saved again.
    const [existing] = await sql`
      SELECT 1 FROM sales.orders WHERE org_id = ${org} AND order_ref = ${orderRef}`;
    if (existing) throw new OrderError(`Order ${orderRef} already exists in your company, so it was not imported again.`);
  }

  // The customer is named by email OR by name. Email alone was the first
  // design, and it was wrong: no tool shows customer emails, so a model asked
  // to record an order had no way to find one and could only stop and ask. A
  // name is what a person actually says, and it is unique per company.
  const matches = (await sql`
    SELECT customer_id, name FROM sales.customers
    WHERE org_id = ${org}
      AND (lower(email) = lower(${customerRef}) OR lower(name) = lower(${customerRef}))`) as unknown as {
    customer_id: string;
    name: string;
  }[];

  if (matches.length === 0) {
    // Identical wording whether the customer does not exist or belongs to
    // another company: a different message would tell the caller which.
    throw new OrderError(
      `No customer called "${customerRef}" in your company. Use get_sales_summary grouped by customer to see the names you have.`,
    );
  }
  if (matches.length > 1) {
    throw new OrderError(
      `"${customerRef}" matches more than one customer in your company. Use the customer's email address instead.`,
    );
  }
  const customer = matches[0]!;

  // Look the products up by name, once, so a typo fails before anything is
  // written and the error can name every product that was not found.
  const names = lines.map((line) => line.product);
  const found = (await sql`
    SELECT product_id, name, list_price FROM sales.products
    WHERE org_id = ${org} AND name = ANY(${names})`) as unknown as {
    product_id: string;
    name: string;
    list_price: string;
  }[];

  const byName = new Map(found.map((product) => [product.name, product]));
  const missing = names.filter((name) => !byName.has(name));
  if (missing.length > 0) {
    throw new OrderError(
      `These products are not in your catalogue: ${missing.join(", ")}. Product names must match exactly; use get_sales_summary grouped by product to see them.`,
    );
  }

  // `order_ref` is generated here rather than accepted from a tool caller, so
  // two orders can never collide and no caller can overwrite another's
  // reference. Only an import passes its own (checked as unused above).
  const [order] = (await sql`
    INSERT INTO sales.orders (org_id, customer_id, order_ref, order_date, note)
    VALUES (
      ${org},
      ${customer.customer_id as string},
      COALESCE(
        ${orderRef ?? null}::text,
        'ORD-' || to_char(now(), 'YYYYMMDD') || '-' || lpad((floor(random() * 10000))::int::text, 4, '0')
      ),
      ${orderDate}::date,
      ${note ?? null}::text
    )
    RETURNING order_id::text AS order_id, order_ref, order_date::text AS order_date`) as unknown as {
    order_id: string;
    order_ref: string;
    order_date: string;
  }[];
  if (!order) throw new OrderError("The order could not be created. Nothing was saved.");

  const items = lines.map((line) => {
    const product = byName.get(line.product);
    if (!product) throw new OrderError(`Unknown product: ${line.product}`);
    return {
      org_id: org,
      order_id: order.order_id,
      product_id: product.product_id,
      quantity: line.quantity,
      unit_price: product.list_price,
    };
  });

  await sql`INSERT INTO sales.order_items ${sql(items, "org_id", "order_id", "product_id", "quantity", "unit_price")}`;

  const total = items.reduce((sum, item) => sum + Number(item.unit_price) * item.quantity, 0);
  return {
    orderRef: order.order_ref,
    orderDate: order.order_date,
    customer: customer.name as string,
    lines: items.length,
    total: Math.round(total * 100) / 100,
  };
}
