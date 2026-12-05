import type { Tx } from "./db";

/**
 * The ten business questions `answer_business_question` can answer.
 *
 * Each one is a query WE wrote and reviewed. The model picks a question by
 * name; it never sends SQL, and it never sends a company id. The company comes
 * from the verified token and is bound as a parameter, so there is nothing a
 * model or a user could type that changes which rows come back.
 *
 * Revenue is always `quantity * unit_price` from order_items: the price that
 * was actually paid, not today's catalogue price.
 *
 * Every query still filters on org_id itself, even though row-level security
 * would do it anyway. Two guards, not one: the filter is the intent, and the
 * policy is what saves us the day a filter is forgotten.
 */
type Sql = Tx;

export interface BusinessQuestion {
  /** Shown to the model, so it can pick the right question. */
  description: string;
  run: (sql: Sql, orgId: string, limit: number) => Promise<Record<string, unknown>[]>;
}

export const QUESTIONS = {
  monthly_revenue: {
    description: "Total revenue for each month, newest first.",
    run: (sql, orgId, limit) => sql`
      SELECT to_char(o.order_date, 'YYYY-MM')        AS month,
             round(sum(i.quantity * i.unit_price), 2) AS revenue,
             count(DISTINCT o.order_id)               AS orders
      FROM sales.orders o
      JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
      WHERE o.org_id = ${orgId}
      GROUP BY month
      ORDER BY month DESC
      LIMIT ${limit}`,
  },

  top_products: {
    description: "Best-selling products by revenue, with units sold.",
    run: (sql, orgId, limit) => sql`
      SELECT p.name                                   AS product,
             c.name                                   AS category,
             sum(i.quantity)                          AS units_sold,
             round(sum(i.quantity * i.unit_price), 2) AS revenue
      FROM sales.order_items i
      JOIN sales.products   p ON p.org_id = i.org_id AND p.product_id  = i.product_id
      JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = ${orgId}
      GROUP BY p.name, c.name
      ORDER BY revenue DESC
      LIMIT ${limit}`,
  },

  top_customers: {
    description: "Customers who have spent the most, with their order count.",
    run: (sql, orgId, limit) => sql`
      SELECT cu.name                                  AS customer,
             cu.city                                  AS city,
             count(DISTINCT o.order_id)               AS orders,
             round(sum(i.quantity * i.unit_price), 2) AS revenue
      FROM sales.orders     o
      JOIN sales.customers  cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN sales.order_items i ON i.org_id  = o.org_id AND i.order_id     = o.order_id
      WHERE o.org_id = ${orgId}
      GROUP BY cu.name, cu.city
      ORDER BY revenue DESC
      LIMIT ${limit}`,
  },

  revenue_by_category: {
    description: "Revenue for each product category, with its default margin.",
    run: (sql, orgId, limit) => sql`
      SELECT c.name                                   AS category,
             c.default_margin_pct                     AS default_margin_pct,
             round(sum(i.quantity * i.unit_price), 2) AS revenue
      FROM sales.order_items i
      JOIN sales.products   p ON p.org_id = i.org_id AND p.product_id  = i.product_id
      JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE i.org_id = ${orgId}
      GROUP BY c.name, c.default_margin_pct
      ORDER BY revenue DESC
      LIMIT ${limit}`,
  },

  revenue_by_city: {
    description: "Revenue for each customer city.",
    run: (sql, orgId, limit) => sql`
      SELECT cu.city                                  AS city,
             count(DISTINCT cu.customer_id)           AS customers,
             round(sum(i.quantity * i.unit_price), 2) AS revenue
      FROM sales.orders      o
      JOIN sales.customers  cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN sales.order_items i ON i.org_id  = o.org_id AND i.order_id     = o.order_id
      WHERE o.org_id = ${orgId}
      GROUP BY cu.city
      ORDER BY revenue DESC
      LIMIT ${limit}`,
  },

  orders_per_month: {
    description: "How many orders were placed each month, newest first.",
    run: (sql, orgId, limit) => sql`
      SELECT to_char(order_date, 'YYYY-MM') AS month,
             count(*)                       AS orders
      FROM sales.orders
      WHERE org_id = ${orgId}
      GROUP BY month
      ORDER BY month DESC
      LIMIT ${limit}`,
  },

  average_order_value: {
    description: "The average, smallest and largest order value, over all orders.",
    run: (sql, orgId, _limit) => sql`
      SELECT count(*)                      AS orders,
             round(avg(order_total), 2)    AS average_order_value,
             round(min(order_total), 2)    AS smallest_order,
             round(max(order_total), 2)    AS largest_order
      FROM (
        SELECT o.order_id, sum(i.quantity * i.unit_price) AS order_total
        FROM sales.orders o
        JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
        WHERE o.org_id = ${orgId}
        GROUP BY o.order_id
      ) per_order`,
  },

  recent_orders: {
    description: "The most recent orders with their customer, line count and total.",
    run: (sql, orgId, limit) => sql`
      SELECT o.order_ref                              AS order_ref,
             o.order_date                             AS order_date,
             cu.name                                  AS customer,
             count(i.product_id)                      AS lines,
             round(sum(i.quantity * i.unit_price), 2) AS total
      FROM sales.orders      o
      JOIN sales.customers  cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
      JOIN sales.order_items i ON i.org_id  = o.org_id AND i.order_id     = o.order_id
      WHERE o.org_id = ${orgId}
      GROUP BY o.order_ref, o.order_date, cu.name
      ORDER BY o.order_date DESC, o.order_ref DESC
      LIMIT ${limit}`,
  },

  customers_without_orders: {
    description:
      "Customers who have never placed an order. The old spreadsheet could not store these at all.",
    run: (sql, orgId, limit) => sql`
      SELECT cu.name AS customer, cu.email AS email, cu.city AS city
      FROM sales.customers cu
      WHERE cu.org_id = ${orgId}
        AND NOT EXISTS (
          SELECT 1 FROM sales.orders o
          WHERE o.org_id = cu.org_id AND o.customer_id = cu.customer_id
        )
      ORDER BY cu.name
      LIMIT ${limit}`,
  },

  products_never_sold: {
    description:
      "Products in the catalogue that have never been sold. The old spreadsheet could not store these at all.",
    run: (sql, orgId, limit) => sql`
      SELECT p.name AS product, c.name AS category, p.list_price AS list_price
      FROM sales.products   p
      JOIN sales.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = ${orgId}
        AND NOT EXISTS (
          SELECT 1 FROM sales.order_items i
          WHERE i.org_id = p.org_id AND i.product_id = p.product_id
        )
      ORDER BY p.name
      LIMIT ${limit}`,
  },
} satisfies Record<string, BusinessQuestion>;

export type QuestionName = keyof typeof QUESTIONS;

export const QUESTION_NAMES = Object.keys(QUESTIONS) as [QuestionName, ...QuestionName[]];

/** The enum list, with each question's purpose, for the tool description. */
export const QUESTION_LIST = QUESTION_NAMES.map((name) => `- ${name}: ${QUESTIONS[name].description}`).join("\n");
